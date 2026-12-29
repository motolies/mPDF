// 검색과 더보기에서 같은 북스캔 빠른 인식 경로를 사용합니다.
import { isTauri } from '@tauri-apps/api/core';

import { openScan } from '../scan/bridge';
import { selectActiveTab, useAnnotStore, useDocsStore, type DocTab, type SearchState } from '../store';
import { askConfirm } from './dialogs';
import { isMacPlatform } from './shortcuts';

/** 일치하는 글자가 없는 경우와 글자층을 찾지 못한 경우를 구별합니다. */
export function needsOcr(state: Pick<SearchState, 'status' | 'noTextLayer' | 'hits' | 'query' | 'tabId'>, tabId: string): boolean {
  return state.tabId === tabId && state.status === 'done' && state.noTextLayer && !state.hits.length && !!state.query.trim();
}

/** 빠른 인식 창에서 처리할 수 없는 이유입니다. */
function ocrUnavailable(tab: DocTab, saving: boolean): string | null {
  if (tab.doc.encrypted) return '암호화된 PDF는 글자를 인식할 수 없습니다.';
  if (!isTauri() || !isMacPlatform()) return '글자 인식은 macOS용 mPDF 앱에서 사용할 수 있습니다.';
  if (saving) return '저장이 끝난 뒤 글자를 인식할 수 있습니다.';
  return null;
}

/** 저장된 PDF를 넘기기 전에 미저장 변경이 빠지는 것을 알리고, 응답 뒤에도 같은 파일인지 확인합니다. */
export async function openQuickOcr(): Promise<void> {
  const docs = useDocsStore.getState();
  const tab = selectActiveTab(docs);
  if (!tab) return;
  const reason = ocrUnavailable(tab, !!useAnnotStore.getState().tabs.get(tab.id)?.saving);
  if (reason) {
    docs.pushNotice(reason);
    return;
  }
  if (tab.dirty) {
    const confirmed = await askConfirm({
      title: '저장된 PDF로 글자를 인식할까요?',
      message: `‘${tab.title}’에 저장하지 않은 변경은 인식 결과에 포함되지 않습니다. 포함하려면 취소하고 문서를 먼저 저장하세요.`,
      confirmLabel: '저장된 PDF로 계속',
      tone: 'primary',
    });
    const current = selectActiveTab(useDocsStore.getState());
    if (!confirmed || current?.id !== tab.id || current.doc.path !== tab.doc.path || useAnnotStore.getState().tabs.get(tab.id)?.saving) return;
  }
  openScan(true);
}

/** 검색 막대와 결과 패널에 표시할 후속 동작입니다. */
export function SearchOcr({ tabId }: { tabId: string }) {
  const tab = useDocsStore(selectActiveTab);
  const saving = useAnnotStore((state) => !!state.tabs.get(tabId)?.saving);
  if (!tab || tab.id !== tabId) return null;
  const reason = ocrUnavailable(tab, saving);
  return (
    <div className="search-ocr">
      <span>검색할 수 있는 글자를 찾지 못했습니다. {reason ?? '글자를 인식하면 문서를 검색할 수 있습니다.'}</span>
      {!reason && (
        <button type="button" className="dialog-button" onClick={() => void openQuickOcr()}>
          글자 인식…
        </button>
      )}
    </div>
  );
}
