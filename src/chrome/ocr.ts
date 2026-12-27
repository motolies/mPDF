// 문서 글자 인식은 창마다 화면 상태를 유지하고, 앱 전체의 동시 실행 제한은 셸이 담당합니다.
import { create } from 'zustand';

import { getBackend, isCancelled, toIpcError, type OcrProgress, type PageRange } from '../ipc';
import { baseNameOf } from '../pages/actions';
import { parsePageRanges } from '../pages/page-ranges';
import { hasPendingEdits } from '../pages/pages-store';
import { isTabMoving, useAnnotStore, useDocsStore, type DocTab } from '../store';
import { getViewer } from '../viewer';
import { endTextEditing, nextFrame } from './close-flow';
import { askConfirm } from './dialogs';
import { describeError } from './error-messages';

interface OcrState {
  tab: DocTab | null;
  current: number;
  phase: 'edit' | 'preparing' | 'running' | 'cancelling' | 'done' | 'failed';
  background: boolean;
  jobId: string;
  path: string;
  progress: OcrProgress | null;
  started: number;
  elapsed: number;
  message: string;
}

const initial: OcrState = {
  tab: null, current: 0, phase: 'edit', background: false, jobId: '', path: '',
  progress: null, started: 0, elapsed: 0, message: '',
};
export const useOcr = create<OcrState>(() => initial);
const { getState, setState } = useOcr;

/** 진행 중인 작업이 있으면 어느 탭에서 열어도 그 작업을 보여 줍니다. */
export function showOcr(tabId: string): void {
  if (getState().tab) {
    setState({ background: false });
    return;
  }
  const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
  if (tab && !isTabMoving(tabId)) setState({ tab, current: getViewer(tabId)?.getSavedView().page ?? 0 });
}

/** 작업 중에는 원본 탭의 닫기와 다른 창으로 보내기를 보류합니다. */
export function keepOcrSource(tabId: string): boolean {
  const { tab, phase } = getState();
  if (tab?.id !== tabId || !['preparing', 'running', 'cancelling'].includes(phase)) return false;
  setState({ background: false, message: '인식을 마치거나 취소한 뒤 원본 탭을 닫거나 옮길 수 있습니다.' });
  return true;
}

/** 실행 중 Esc 는 백그라운드 전환으로 처리합니다. */
export function dismissOcr(): void {
  const { phase } = getState();
  if (phase === 'preparing') return;
  if (phase === 'running' || phase === 'cancelling') setState({ background: true, message: '' });
  else setState(initial);
}

/** 범위를 정렬하고 겹치거나 연속한 구간을 합쳐 처리 쪽 수를 계산합니다. */
export function ocrRanges(text: string, count: number) {
  const parsed = parsePageRanges(text, count);
  if (!parsed.ok) return parsed;
  const ranges: PageRange[] = [];
  for (const range of parsed.ranges.sort((a, b) => a.first - b.first)) {
    const previous = ranges.at(-1);
    if (previous && previous.last + 1 >= range.first) previous.last = Math.max(previous.last, range.last);
    else ranges.push(range);
  }
  return { ok: true as const, ranges, total: ranges.reduce((n, range) => n + range.last - range.first + 1, 0) };
}

/** 미저장 변경이 있다면 원본 저장을 먼저 확인하고 새 경로에만 작업합니다. */
export async function runOcr(ranges: PageRange[], total: number): Promise<void> {
  const { tab, phase } = getState();
  if (!tab || phase !== 'edit') return;
  setState({ phase: 'preparing', message: '' });
  const backend = getBackend();
  try {
    if (endTextEditing([tab.id])) await nextFrame();
    const current = () => useDocsStore.getState().tabs.find((item) => item.id === tab.id);
    const path = await backend.pickSavePath(`${baseNameOf(tab.doc.path)}-OCR.pdf`);
    if (!path) return;
    if (useDocsStore.getState().tabs.some((item) => item.doc.path === path)) {
      setState({ message: '열린 문서와 다른 새 파일 이름을 선택해 주세요.' });
      return;
    }
    if (current()?.dirty) {
      if (!(await askConfirm({
        title: '원본에 변경 사항을 저장할까요?',
        message: '주석과 책갈피 등 변경 사항을 원본에 저장한 뒤 글자 인식 사본을 만듭니다.',
        confirmLabel: '저장하고 인식', tone: 'primary',
      }))) return;
      if (!(await useAnnotStore.getState().save(tab.id))) {
        setState({ message: '원본을 저장하지 못했습니다. 저장 상태를 확인해 주세요.' });
        return;
      }
    }
    if (current()?.doc.path !== tab.doc.path || current()?.dirty || hasPendingEdits(tab.id) || isTabMoving(tab.id)) {
      setState({ message: '문서 변경이나 쪽 편집을 마친 후 다시 시작해 주세요.' });
      return;
    }
    const jobId = crypto.randomUUID();
    const started = Date.now();
    setState({
      phase: 'running', jobId, started, path, message: '',
      progress: { processed: 0, total, recognized: 0, skipped: 0, phase: 'recognizing' },
    });
    const progress = await backend.startDocumentOcr(tab.doc.docId, path, ranges, jobId, (update) => {
      const state = getState();
      if (state.jobId === jobId && state.phase === 'running') setState({ progress: update });
    });
    setState({ phase: 'done', progress, elapsed: Date.now() - started, message: '' });
  } catch (error) {
    if (isCancelled(error)) {
      setState(initial);
      return;
    }
    const { code } = toIpcError(error);
    const { title, hint } = describeError(code, 'export');
    // 사본을 만들기 전에 거절된 경우에는 선택한 범위를 그대로 두고 다시 시도하게 합니다.
    if (code === 'target-exists' || code === 'ocr-busy') {
      setState({ phase: 'edit', message: [title, hint].join(' '), background: false, jobId: '', progress: null });
      return;
    }
    const message = code === 'unsupported'
      ? '이 문서의 글자 인식을 지원하지 않습니다. 암호화 또는 전자 서명 여부를 확인해 주세요.'
      : [title, hint].filter(Boolean).join(' ');
    setState({ phase: 'failed', message });
    useDocsStore.getState().pushNotice('문서 글자 인식을 마치지 못했습니다.', error, { situation: 'export' });
  } finally {
    if (getState().phase === 'preparing') setState({ phase: 'edit' });
  }
}

/** 결과 확정과 취소 요청이 엇갈려도 시작 명령이 알려 준 결과를 유지합니다. */
export async function cancelOcr(): Promise<void> {
  const { phase, jobId } = getState();
  if (phase !== 'running') return;
  setState({ phase: 'cancelling' });
  try {
    await getBackend().cancelDocumentOcr(jobId);
  } catch {
    if (getState().jobId === jobId && getState().phase === 'cancelling') {
      setState({ phase: 'running', message: '취소 요청을 보내지 못했습니다. 다시 시도해 주세요.' });
    }
  }
}
