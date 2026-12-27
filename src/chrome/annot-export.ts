// 주석이 있는 쪽(PDF)과 전체 주석 요약(Markdown)을 내보냅니다.
// - 쪽별로 종류·내용·수정 시각을 적고, 형광펜·밑줄·취소선은 대상 글자를 `textRects` 로 얻을 수 있으면 인용으로 넣습니다.
// - 쪽 제목은 책 쪽 번호 맞춤(`bookPageStart`)을 따릅니다(맞춤 앞쪽은 'iv쪽' 처럼 로마 숫자).
// - 문서는 `pickSavePath` 로 고른 경로에 `writeTextFile` 로 씁니다(UTF-8).
import { getBackend, type AnnotKind, type Annotation, type Backend, type DocId, type PdfRect } from '../ipc';
import { groupPageRanges } from '../pages/page-ranges';
import { docViewOf, fileNameOf, selectActiveTab, useAnnotStore, useDocsStore } from '../store';
import { isAnnotTabSettled } from '../store/annots';
import { KIND_LABELS } from './annot-meta';
import { endTextEditing, nextFrame } from './close-flow';
import { askConfirm } from './dialogs';
import { errorText } from './error-messages';
import { pageLabelText } from './page-labels';

/** 대상 글자를 읽는 종류(글자 위에 긋는 주석)입니다. */
const TEXT_MARKUP: ReadonlySet<AnnotKind> = new Set(['highlight', 'underline', 'strikeout']);
/** 대상 글자를 한꺼번에 몇 개씩 읽을지입니다. */
const TEXT_FETCH_BATCH = 8;

/** Markdown 문서를 만들 재료입니다. */
export interface AnnotationSummaryInput {
  /** 문서 이름(제목에 씀)입니다. */
  title: string;
  path: string;
  /** 쪽 → 주석 목록입니다. */
  byPage: ReadonlyMap<number, readonly Annotation[]>;
  /** 주석 id → 대상 글자입니다(형광펜 등). 없으면 넣지 않습니다. */
  targetTexts?: ReadonlyMap<string, string>;
  exportedAt: Date;
  /** 책 쪽 번호 맞춤입니다(쪽 제목). 없으면 PDF 순번입니다. */
  bookPageStart?: number | null;
  /** 시각 표시 방식입니다(테스트에서 바꿈). 기본은 내 컴퓨터 시간대의 'YYYY-MM-DD HH:mm' 입니다. */
  formatTime?: (date: Date) => string;
}

/** 'YYYY-MM-DD HH:mm'(내 컴퓨터 시간대)로 씁니다. */
export function formatLocalTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Markdown 서식으로 읽힐 수 있는 글자를 글자 그대로 보이게 막습니다. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]<>#|]/g, (char) => `\\${char}`);
}

/** 여러 줄 글을 인용 블록(들여쓰기 포함)으로 바꿉니다. */
function quoteBlock(text: string, indent: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `${indent}> ${escapeMarkdown(line.trimEnd())}`.trimEnd())
    .join('\n');
}

/** 같은 쪽 안의 읽는 순서입니다: 위에서 아래(PDF 좌표는 위가 큼), 같은 높이면 왼쪽부터. */
function readingOrder(a: Annotation, b: Annotation): number {
  const dy = b.rect.top - a.rect.top;
  if (Math.abs(dy) > 2) return dy;
  return a.rect.left - b.rect.left;
}

/** 주석 요약 Markdown 을 만듭니다. 주석이 없는 쪽은 넣지 않습니다. */
export function buildAnnotationMarkdown(input: AnnotationSummaryInput): string {
  const format = input.formatTime ?? formatLocalTime;
  const pages = [...input.byPage.entries()].filter(([, list]) => list.length > 0).sort(([a], [b]) => a - b);
  const total = pages.reduce((sum, [, list]) => sum + list.length, 0);
  const lines: string[] = [
    `# 주석 요약: ${escapeMarkdown(input.title)}`,
    '',
    `- 파일: ${escapeMarkdown(input.path)}`,
    `- 내보낸 시각: ${format(input.exportedAt)}`,
    `- 주석: ${total}개${total > 0 ? ` (${pages.length}쪽)` : ''}`,
  ];
  if (total === 0) {
    lines.push('', '이 문서에는 주석이 없습니다.');
    return `${lines.join('\n')}\n`;
  }
  for (const [page, list] of pages) {
    lines.push('', `## ${pageLabelText(page, input.bookPageStart ?? null)}`, '');
    for (const annotation of [...list].sort(readingOrder)) {
      const modified = new Date(annotation.modified);
      const meta = [
        Number.isFinite(modified.getTime()) ? `${format(modified)} 수정` : '',
        annotation.foreign ? '다른 프로그램에서 만듦' : '',
      ].filter(Boolean);
      lines.push(`- **${KIND_LABELS[annotation.kind]}**${meta.length > 0 ? ` (${meta.join(', ')})` : ''}`);
      const target = input.targetTexts?.get(annotation.id)?.trim();
      if (target) lines.push(quoteBlock(target, '  '));
      const contents = (annotation.contents || annotation.textLines.join('\n')).trim();
      if (contents) {
        // 대상 글자 인용과 구별되도록 내용은 '메모:' 로 시작합니다(텍스트 상자·메모는 내용 자체).
        const isBody = annotation.kind === 'freeText' || annotation.kind === 'note';
        const body = contents.split(/\r?\n/).map((line) => escapeMarkdown(line.trimEnd()));
        lines.push(`  ${isBody ? '' : '메모: '}${body[0] ?? ''}`, ...body.slice(1).map((line) => `  ${line}`));
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/** 저장 경로가 Markdown 파일이 되게 맞춥니다(.md·.markdown·.txt 는 그대로, .pdf 는 .md 로 바꿈, 확장자가 없으면 .md). */
export function ensureMarkdownPath(path: string): string {
  if (/\.(md|markdown|txt)$/i.test(path)) return path;
  if (/\.pdf$/i.test(path)) return path.replace(/\.pdf$/i, '.md');
  return `${path}.md`;
}

/** 내보낼 파일의 제안 이름입니다: '<문서 이름>-주석.md'. */
export function suggestedSummaryName(title: string): string {
  return `${title.replace(/\.pdf$/i, '')}-주석.md`;
}

/** 글자 위 주석의 사각형들로 대상 글자를 읽을 두 점(첫 사각형 왼쪽 가운데, 끝 사각형 오른쪽 가운데)을 정합니다. */
export function markupEndpoints(quads: readonly PdfRect[]): { from: { x: number; y: number }; to: { x: number; y: number } } | null {
  const first = quads[0];
  const last = quads[quads.length - 1];
  if (!first || !last) return null;
  // 경계에서 살짝 안쪽 점을 써서 옆 글자가 끼지 않게 합니다.
  const insetFirst = Math.min(0.5, (first.right - first.left) / 4);
  const insetLast = Math.min(0.5, (last.right - last.left) / 4);
  return {
    from: { x: first.left + insetFirst, y: (first.top + first.bottom) / 2 },
    to: { x: last.right - insetLast, y: (last.top + last.bottom) / 2 },
  };
}

/** 글자 위 주석들의 대상 글자를 읽습니다. 읽지 못한 것은 빼고, 나머지는 계속 읽습니다. */
export async function collectTargetTexts(
  backend: Pick<Backend, 'textRects'>,
  docId: DocId,
  annotations: readonly Annotation[],
): Promise<Map<string, string>> {
  const targets = annotations.filter((annotation) => TEXT_MARKUP.has(annotation.kind) && annotation.quads.length > 0);
  const texts = new Map<string, string>();
  for (let start = 0; start < targets.length; start += TEXT_FETCH_BATCH) {
    const batch = targets.slice(start, start + TEXT_FETCH_BATCH);
    const results = await Promise.allSettled(
      batch.map(async (annotation) => {
        const points = markupEndpoints(annotation.quads);
        if (!points) return null;
        const selection = await backend.textRects(docId, annotation.page, points.from, points.to);
        return selection.text.replace(/\s+/g, ' ').trim();
      }),
    );
    results.forEach((result, index) => {
      const annotation = batch[index];
      if (annotation && result.status === 'fulfilled' && result.value) texts.set(annotation.id, result.value);
    });
  }
  return texts;
}

/**
 * 모든 쪽의 주석을 다 읽을 때까지 기다립니다.
 * `loadAllAnnotations` 는 이미 읽는 중이면 바로 돌아오므로(목록 패널이 먼저 시작함) 진행 상태가 끝날 때까지 구독해 기다립니다.
 * 기다리는 사이 탭이 닫히면(진행 상태가 지워짐) 바로 끝납니다.
 */
export async function loadAllAnnotationsAndWait(tabId: string): Promise<void> {
  await useAnnotStore.getState().loadAllAnnotations(tabId);
  const settled = () => useAnnotStore.getState().listings.get(tabId)?.status !== 'loading';
  if (settled()) return;
  await new Promise<void>((resolve) => {
    const off = useAnnotStore.subscribe(() => {
      if (!settled()) return;
      off();
      resolve();
    });
  });
}

/** 내보내기 결과입니다. 실패의 `message` 는 사용자 문구이고, 원문은 알림의 '자세히'에 있습니다. */
export type ExportOutcome = { status: 'saved'; path: string; count: number } | { status: 'cancelled' } | { status: 'failed'; message: string };

/**
 * 탭의 주석 요약을 Markdown 으로 내보냅니다. 모든 쪽의 주석을 다 읽은 뒤(미저장 변경 포함) 만들고,
 * 저장 대화상자에서 고른 경로에 씁니다. 실패하면 알림을 남깁니다.
 */
export async function exportAnnotationSummary(tabId: string): Promise<ExportOutcome> {
  const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
  if (!tab) return { status: 'failed', message: '문서가 닫혔습니다.' };
  const backend = getBackend();
  try {
    // 저장 위치를 먼저 물어 바로 반응하고, 그동안 남은 쪽의 주석을 읽습니다.
    const loading = loadAllAnnotationsAndWait(tabId);
    // 취소해서 기다리지 않게 되어도 읽기 실패가 처리되지 않은 거부로 남지 않게 합니다(아래에서 기다리면 그대로 던짐).
    loading.catch(() => undefined);
    const picked = await backend.pickSavePath(suggestedSummaryName(tab.title));
    if (!picked) return { status: 'cancelled' };
    const path = ensureMarkdownPath(picked);

    await loading;
    const listing = useAnnotStore.getState().listings.get(tabId);
    if (listing?.status === 'error') throw new Error(listing.error ?? '주석 목록을 읽지 못했습니다.');
    const byPage = useAnnotStore.getState().tabs.get(tabId)?.byPage ?? new Map<number, readonly Annotation[]>();
    const all = [...byPage.values()].flat();

    const targetTexts = await collectTargetTexts(backend, tab.doc.docId, all);
    const markdown = buildAnnotationMarkdown({
      title: tab.title,
      path: tab.doc.path,
      byPage,
      targetTexts,
      exportedAt: new Date(),
      bookPageStart: docViewOf(tabId).bookPageStart,
    });
    await backend.writeTextFile(path, markdown);
    return { status: 'saved', path, count: all.length };
  } catch (error) {
    useDocsStore.getState().pushNotice(`주석 요약을 내보내지 못했습니다: ${fileNameOf(tab.doc.path)}`, error, { situation: 'export', tabId });
    return { status: 'failed', message: errorText(error, 'export') };
  }
}

/** 목록에서 고른 쪽을 원본 순서로 내보냅니다. 쪽 안의 주석은 조건에 관계없이 모두 보존합니다. */
export async function exportAnnotatedPages(pages: readonly number[]): Promise<void> {
  const tab = selectActiveTab(useDocsStore.getState());
  if (!tab) return;
  const { id: tabId, doc } = tab;
  const { pushNotice } = useDocsStore.getState();
  const annotations = useAnnotStore.getState();
  const snapshot = annotations.tabs.get(tabId);
  const byPage = snapshot?.byPage;
  if (!byPage || annotations.listings.get(tabId)?.status !== 'done') {
    pushNotice('주석 목록을 모두 읽은 뒤 다시 내보내 주세요.');
    return;
  }
  if (pages.length === 0 || pages.some((page) => !byPage.get(page)?.length)) {
    pushNotice('내보낼 주석이 있는 쪽이 없습니다.');
    return;
  }
  const ranges = groupPageRanges(pages);
  // 쪽 편집·다른 이름으로 저장은 doc을, 주석 편집·실행 취소는 byPage를 교체합니다.
  const stillCurrent = () => {
    const current = selectActiveTab(useDocsStore.getState());
    const state = useAnnotStore.getState();
    const latest = state.tabs.get(tabId);
    if (
      current?.id === tabId &&
      current.doc === doc &&
      latest?.byPage === byPage &&
      latest.dirty === snapshot.dirty &&
      state.listings.get(tabId)?.status === 'done' &&
      isAnnotTabSettled(tabId)
    ) return true;
    pushNotice('문서나 주석이 바뀌었습니다. 목록을 확인하고 다시 내보내 주세요.');
    return false;
  };

  try {
    if (endTextEditing([tabId])) await nextFrame();
    if (!(await annotations.settleTab(tabId))) {
      pushNotice('주석 변경을 아직 보관하지 못했습니다. 잠시 뒤 다시 내보내 주세요.');
      return;
    }
    if (!stillCurrent()) return;
    if (doc.encrypted) {
      const confirmed = await askConfirm({
        title: '보호가 해제된 PDF를 만들까요?',
        message: '발췌한 PDF에는 원본의 암호화와 사용 제한이 적용되지 않습니다. 파일을 가진 누구나 열 수 있습니다.',
        confirmLabel: '보호 없이 내보내기',
      });
      if (!confirmed || !stillCurrent()) return;
    }
    const backend = getBackend();
    const suggested = `${tab.title.replace(/\.pdf$/i, '')}-주석발췌.pdf`;
    const target = await backend.pickSavePath(suggested, { exactPath: true });
    if (!target || !stillCurrent()) return;
    if (!/\.pdf$/i.test(target)) {
      pushNotice('파일 이름 끝에 .pdf를 붙여 다시 내보내 주세요.');
      return;
    }
    if (useDocsStore.getState().tabs.some((item) => item.doc.path === target)) {
      pushNotice('열려 있는 PDF에는 내보낼 수 없습니다. 다른 이름을 골라 주세요.');
      return;
    }
    const count = await backend.exportAnnotatedPages(doc.docId, ranges, target);
    pushNotice(`${fileNameOf(target)} 파일로 ${count}쪽을 내보냈습니다.`, undefined, { tone: 'info', tabId });
  } catch (error) {
    pushNotice(`주석이 있는 쪽을 내보내지 못했습니다: ${tab.title}`, error, { situation: 'export', tabId });
  }
}
