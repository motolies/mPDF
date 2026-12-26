// 문서 상태 묶음(책갈피·책 쪽 번호 맞춤·읽던 자리) 스토어입니다. 묶음은 PDF 파일 안에 보관합니다(`DocState`).
// - 책갈피와 책 쪽 번호 맞춤은 주석처럼 미저장 변경입니다. 파일에 저장된 묶음과 다르면 탭이 미저장 상태가 됩니다.
//   달았다가 지워 다시 같아지면 미저장이 아니지만, 코어에는 변경이 남으므로 다음 저장이 기록해 비웁니다.
// - 읽던 자리(`view`)는 미저장으로 치지 않고, 파일에 쓰는 저장이 일어날 때 함께 기록합니다.
// - 화면 값의 원본은 책갈피 스토어(`bookmarks.ts`)와 보기 스토어(`doc-view.ts`)입니다. 이 파일은 두 스토어를 구독해
//   바뀔 때마다 지금 묶음을 코어에 보내고(`setDocState`, 탭마다 순서대로. 비정상 종료 때 저널에서 복구), 미저장 여부를 계산합니다.
// - 저장은 주석 스토어가 맡고, 저장 앞뒤로 `prepareDocStateWrite`·`commitDocStateWrite` 를 부릅니다.
// - 파일에 묶음이 없으면 앱 데이터의 옛 책갈피·옛 쪽 번호 맞춤이 화면 값이자 기준값입니다(미저장 아님).
//   같은 파일에 묶음을 쓰는 데 성공하면 그 경로의 옛 값을 지웁니다. 다른 이름으로 저장은 원본의 옛 값을 지우지 않습니다.
// - 옛 값을 읽지 못했으면 그 탭에서는 묶음을 만들지도 쓰지도 않습니다(주석만 저장). 빈 묶음을 쓰면 남아 있을 옛 값이 가려집니다.
// - 의존 방향은 주석 스토어 → 이 파일 → 책갈피·보기 스토어 → 문서 스토어 한쪽뿐입니다. 이 파일은 주석 스토어를 import 하지 않습니다.
// - `currentDocState`·`adoptWrittenDocState` 의 시그니처는 쪽 작업(`src/pages`)과 맺은 계약입니다.
import { getBackend, type Bookmark, type DocState, type StateView } from '../ipc';
import {
  clearLegacyBookmarks,
  hasLegacyBookmarks,
  legacyBookmarksOf,
  legacyBookmarksUnread,
  normalizeBookmarks,
  useBookmarkStore,
  whenBookmarksLoaded,
} from './bookmarks';
import type { DocTab } from './contract';
import {
  clearLegacyBookPageStart,
  hasLegacyBookPageStart,
  legacyBookPageStartOf,
  legacyBookPageStartUnread,
  useDocViewStore,
  whenDocViewLoaded,
} from './doc-view';
import { onTabAdopting, readViewerView, useDocsStore } from './docs';

/** 미저장 여부를 정하는 값입니다(`view` 는 비교하지 않으므로 없음). */
interface EditableValues {
  bookmarks: readonly Bookmark[];
  bookPageStart: number | null;
}

/** 탭별 내부 자료입니다. */
interface TabData {
  /** 탭을 연 경로입니다. 앱 데이터의 옛 값은 이 경로의 것입니다. */
  path: string;
  /** 파일에 저장된 묶음입니다. 없으면 null 입니다. */
  stored: DocState | null;
  /** 마지막으로 코어에 보냈거나 이미 코어·파일에 있는 화면 값입니다. 처음 읽기가 끝나기 전에는 null 입니다. */
  last: EditableValues | null;
  /** 코어에 보내는 일을 순서대로 잇는 사슬입니다. */
  writes: Promise<unknown>;
  /** 아직 끝나지 않은 전송의 수입니다. */
  sending: number;
  /** 코어에 쌓은 묶음의 번호입니다(보낼 때마다 늘어남). */
  seq: number;
  /** 파일에 기록된 마지막 번호입니다. `seq` 보다 작으면 코어에 미저장 묶음이 남아 있습니다. */
  savedSeq: number;
  /** 스토어 값을 파일·코어에 있는 값으로 맞추는 중이면 true 입니다(사용자가 바꾼 것으로 보지 않음). */
  applying: boolean;
  /** 지난 실행의 묶음을 되살렸으면 true 입니다. 온전한 묶음이므로 옛 값을 읽지 못했어도 쓸 수 있습니다. */
  restored: boolean;
  /** 쪽 편집을 파일에 쓰는 동안의 멈춤입니다(`holdDocState`). 풀리면 약속이 끝납니다. 멈추지 않았으면 null 입니다. */
  held: Promise<void> | null;
}

/** 다른 창에 넘기는 탭의 문서 상태 자료입니다(JSON 으로 왕복). 화면 값은 책갈피·보기 스토어가 넘깁니다. */
export interface DocStateTabSnapshot {
  path: string;
  stored: DocState | null;
  last: { bookmarks: Bookmark[]; bookPageStart: number | null } | null;
  seq: number;
  savedSeq: number;
  restored: boolean;
}

/** 저장 직전에 코어에 보낸 묶음입니다. 저장이 성공하면 `commitDocStateWrite` 에 돌려줍니다. */
export interface DocStateWrite {
  state: DocState;
  seq: number;
}

/** 같은 자리로 볼 쪽 안 위치의 차이입니다. 다시 열 때 스크롤 위치가 픽셀에 맞춰지며 생기는 차이를 거릅니다. */
const VIEW_OFFSET_TOLERANCE = 0.001;

const NO_BOOKMARKS: readonly Bookmark[] = [];
const tabData = new Map<string, TabData>();
/** 다른 창에서 받아 둔 자료입니다. 탭이 생기면 옮기고 지웁니다. */
const adopted = new Map<string, DocStateTabSnapshot>();

/** 탭을 찾습니다. */
function findTab(tabId: string): DocTab | undefined {
  return useDocsStore.getState().tabs.find((tab) => tab.id === tabId);
}

/** 묶음의 책갈피를 쪽 순서로 맞춥니다. */
function normalizeState(state: DocState): DocState {
  return { ...state, bookmarks: normalizeBookmarks(state.bookmarks) };
}

/** 화면에 보이는 값이 같은지 봅니다. 만든 시각은 보이지 않으므로 견주지 않습니다(지웠다가 다시 달면 같음). */
function sameValues(a: EditableValues, b: EditableValues): boolean {
  if (a.bookPageStart !== b.bookPageStart || a.bookmarks.length !== b.bookmarks.length) return false;
  return a.bookmarks.every((bookmark, index) => {
    const other = b.bookmarks[index];
    return other !== undefined && bookmark.page === other.page && bookmark.label === other.label;
  });
}

/** 옛 값을 읽지 못해 지금 값을 믿을 수 없는지 봅니다. 파일에 묶음이 있거나 지난 묶음을 되살렸으면 옛 값이 필요 없습니다. */
function isUnreadable(tabId: string): boolean {
  const data = tabData.get(tabId);
  if (!data || data.stored || data.restored) return false;
  return legacyBookmarksUnread(tabId) || legacyBookPageStartUnread(tabId);
}

/** 지금 화면 값입니다. 책갈피나 책 설정을 아직 다 읽지 못했거나 읽기에 실패했으면 null 입니다. */
function screenValues(tabId: string): EditableValues | null {
  if (isUnreadable(tabId)) return null;
  const bookmarks = useBookmarkStore.getState().tabs.get(tabId);
  const view = useDocViewStore.getState().tabs.get(tabId);
  if (!bookmarks?.loaded || !view || legacyBookPageStartOf(tabId) === undefined) return null;
  return { bookmarks: bookmarks.list, bookPageStart: view.settings.bookPageStart };
}

/** 미저장을 가르는 기준값입니다. 파일의 묶음, 없으면 연 경로의 옛 값, 그것도 아니면(새 파일로 옮겨 감) 빈 값입니다. */
function baselineOf(tabId: string, data: TabData): EditableValues {
  if (data.stored) return data.stored;
  if (findTab(tabId)?.doc.path !== data.path) return { bookmarks: NO_BOOKMARKS, bookPageStart: null };
  return {
    bookmarks: legacyBookmarksOf(tabId) ?? NO_BOOKMARKS,
    bookPageStart: legacyBookPageStartOf(tabId) ?? null,
  };
}

/** 뷰어의 지금 자리입니다. 코어가 거절하지 않게 쪽 범위 안으로 맞춥니다. 뷰어가 없으면 null 입니다. */
function viewerPosition(tab: DocTab): StateView | null {
  const view = readViewerView(tab.id);
  if (!view) return null;
  return {
    page: Math.max(0, Math.min(tab.doc.pageCount - 1, view.page)),
    pageOffset: Math.max(0, Math.min(1, view.pageOffset)),
    savedAt: Date.now(),
  };
}

/** 묶음을 코어에 보냅니다. 같은 탭의 앞 전송이 끝난 뒤에 보내고, 실패하면 `failure` 알림을 남깁니다. 보냈으면 true 입니다. */
function send(tabId: string, data: TabData, state: DocState, failure: string): Promise<boolean> {
  data.seq += 1;
  data.sending += 1;
  const sent = data.writes.then(async () => {
    const tab = findTab(tabId);
    if (!tab || tabData.get(tabId) !== data) return false;
    try {
      await getBackend().setDocState(tab.doc.docId, state);
      return true;
    } catch (error) {
      // 보내는 사이 탭이 닫혔으면 버린 변경이므로 알리지 않습니다.
      if (tabData.get(tabId) === data) useDocsStore.getState().pushNotice(failure, error);
      return false;
    }
  }).finally(() => {
    data.sending -= 1;
  });
  data.writes = sent;
  return sent;
}

/**
 * 화면 값이 바뀌었으면 코어에 보내고, 탭의 미저장 표시를 다시 계산합니다. 처음 읽기 전이면 읽은 뒤로 미루고,
 * 멈춘 동안(`holdDocState`)에는 미저장 표시만 맞추고 보내는 것은 풀린 뒤로 미룹니다.
 */
function evaluate(tabId: string): void {
  const data = tabData.get(tabId);
  if (!data || data.applying) return;
  const now = screenValues(tabId);
  if (!now) return;
  const base = baselineOf(tabId, data);
  data.last ??= base;
  if (!data.held && !sameValues(now, data.last)) {
    data.last = now;
    const state = currentDocState(tabId);
    if (state) void send(tabId, data, state, '책갈피·책 쪽 번호 변경을 임시 보관하지 못했습니다. 저장할 때 다시 보냅니다.');
  }
  useDocsStore.getState().setTabDirty(tabId, !sameValues(now, base), 'doc-state');
}

/** 화면 값(책갈피 목록, 책 쪽 번호 맞춤)을 묶음의 값으로 맞춥니다. 코어에는 보내지 않습니다. */
function showState(tabId: string, data: TabData, state: DocState): void {
  data.applying = true;
  try {
    // 두 스토어 모두 같은 틱에서 값을 바꿉니다.
    void useBookmarkStore.getState().replaceAll(tabId, state.bookmarks);
    useDocViewStore.getState().setBookPageStart(tabId, state.bookPageStart);
  } finally {
    data.applying = false;
  }
  data.last = { bookmarks: state.bookmarks, bookPageStart: state.bookPageStart };
}

/** 연 경로의 옛 값을 앱 데이터에서 지웁니다. 실패는 알림만 남깁니다(파일에 묶음이 있어 옛 값은 더 읽지 않음). */
function clearLegacy(tabId: string): void {
  void clearLegacyBookmarks(tabId);
  void clearLegacyBookPageStart(tabId);
}

/**
 * 지금 화면 값으로 조립한 묶음입니다(책갈피 스토어의 목록, 책 쪽 번호 맞춤, 뷰어의 지금 쪽·쪽 안 위치, savedAt 은 지금).
 * 미저장 변경도 들어 있습니다. 뷰어가 없으면 `view` 는 저장된 묶음의 것입니다. 그 탭이 없거나 책갈피를
 * 아직 다 읽지 못했거나 읽기에 실패했으면 null 입니다(읽지 못한 옛 책갈피를 빈 묶음으로 덮어쓰지 않게).
 * 쪽 편집이 새 쪽 번호의 묶음을 만들 때 바탕으로 씁니다.
 */
export function currentDocState(tabId: string): DocState | null {
  const tab = findTab(tabId);
  const data = tabData.get(tabId);
  const now = screenValues(tabId);
  if (!tab || !data || !now) return null;
  return {
    bookmarks: now.bookmarks.map((bookmark) => ({ ...bookmark })),
    bookPageStart: now.bookPageStart,
    view: viewerPosition(tab) ?? data.stored?.view ?? null,
  };
}

/**
 * 파일에 쓴 결과(쪽 편집·다른 이름으로 저장 응답의 `DocumentInfo.docState`)를 그 탭의 저장된 묶음으로 삼고,
 * 화면 값(책갈피 목록, 책 쪽 번호 맞춤)도 그 값으로 맞춥니다. 맞춘 뒤 그 탭의 문서 상태는 미저장이 아닙니다.
 * `state` 가 null 이면 파일에 묶음이 없는 것으로 보고 화면 값은 그대로 둡니다.
 * 탭의 문서 정보를 새 것으로 바꾼 뒤(`refreshTab`)에 부릅니다. 그래야 같은 파일에 썼는지 알고 옛 값을 지웁니다.
 */
export function adoptWrittenDocState(tabId: string, state: DocState | null): void {
  const data = tabData.get(tabId);
  const tab = findTab(tabId);
  if (!data || !tab) return;
  // 탭의 문서 정보가 아직 옛 것이면(갱신 실패) 어느 파일에 썼는지 모르므로 원본의 옛 값을 지우지 않습니다.
  const migrated = data.stored === null && tab.doc.docState != null && tab.doc.path === data.path;
  data.stored = state && normalizeState(state);
  if (data.stored) {
    data.savedSeq = data.seq;
    showState(tabId, data, data.stored);
    if (migrated) clearLegacy(tabId);
  }
  if ((tab.doc.docState ?? null) !== state) void useDocsStore.getState().replaceTabDoc(tabId, { ...tab.doc, docState: state });
  evaluate(tabId);
}

/**
 * 책갈피와 책 설정의 처음 읽기를 기다리고, 지금 묶음(`currentDocState`)을 믿고 옮겨 쓸 수 있으면 true 입니다.
 * 쪽 편집처럼 쪽 번호를 바꾸는 일은 이것을 기다린 뒤 시작합니다. 그러지 않으면 묶음을 넘기지 못해 파일의 책갈피가 옛 쪽 번호로 남습니다.
 * 앱 데이터의 옛 값을 읽지 못했으면 false 입니다.
 */
export async function whenDocStateReady(tabId: string): Promise<boolean> {
  await Promise.all([whenBookmarksLoaded(tabId), whenDocViewLoaded(tabId)]);
  return currentDocState(tabId) !== null;
}

/**
 * 쪽 편집을 파일에 쓰는 동안 묶음을 코어에 보내지 않게 멈춥니다. 그사이 보낸 묶음은 옛 쪽 번호인 채로
 * 편집이 끝난 문서에 쌓이기 때문입니다. 저장도 풀릴 때까지 기다립니다. 돌려준 함수를 부르면 풀고, 바뀐 값이 있으면 보냅니다.
 */
export function holdDocState(tabId: string): () => void {
  const data = tabData.get(tabId);
  if (!data || data.held) return () => {};
  let resolve: () => void = () => {};
  data.held = new Promise<void>((done) => (resolve = done));
  return () => {
    data.held = null;
    resolve();
    if (tabData.get(tabId) === data) evaluate(tabId);
  };
}

/** 코어에 아직 파일로 쓰지 않은 묶음이 남아 있는지 봅니다. 달았다가 지워 미저장이 아니어도 남습니다. */
export function hasPendingDocState(tabId: string): boolean {
  const data = tabData.get(tabId);
  return data !== undefined && data.seq > data.savedSeq;
}

/**
 * 주석 쪽에 쓸 것이 없을 때도 문서 상태 때문에 저장해야 하는지 봅니다.
 * - 책갈피·쪽 번호 맞춤이 미저장이거나 코어에 묶음이 남아 있으면 씁니다.
 * - 사용자가 직접 누른 저장(`explicit`)이면 읽던 자리가 저장된 자리와 다르거나 PDF로 옮기지 않은 옛 값이 있을 때도 씁니다.
 */
export function docStateNeedsWrite(tabId: string, explicit: boolean): boolean {
  const data = tabData.get(tabId);
  const tab = findTab(tabId);
  const now = screenValues(tabId);
  if (!data || !tab) return false;
  if (hasPendingDocState(tabId) || (now && !sameValues(now, baselineOf(tabId, data)))) return true;
  if (!explicit || !now) return false;
  if (data.stored === null && tab.doc.path === data.path && (hasLegacyBookmarks(tabId) || hasLegacyBookPageStart(tabId))) return true;
  const view = viewerPosition(tab);
  if (!view) return false;
  const stored = data.stored?.view;
  return !stored || stored.page !== view.page || Math.abs(stored.pageOffset - view.pageOffset) > VIEW_OFFSET_TOLERANCE;
}

/**
 * 저장 직전에 지금 자리를 넣은 묶음을 코어에 보내고, 받을 때까지 기다립니다. 옛 값을 다 읽기 전이면 읽은 뒤에 보냅니다
 * (읽지 못한 옛 값을 빈 묶음으로 덮지 않게). 쪽 편집을 쓰는 중이면 끝난 뒤 새 쪽 번호로 보냅니다.
 * 보내지 못하면 알림을 남기고 null 입니다. 옛 값을 읽지 못한 탭이면 보내지 않고 'unreadable' 입니다(주석만 저장).
 */
export async function prepareDocStateWrite(tabId: string): Promise<DocStateWrite | 'unreadable' | null> {
  const data = tabData.get(tabId);
  if (!data) return null;
  await Promise.all([whenBookmarksLoaded(tabId), whenDocViewLoaded(tabId)]);
  while (data.held) await data.held;
  if (tabData.get(tabId) === data && isUnreadable(tabId)) return 'unreadable';
  const state = currentDocState(tabId);
  if (!state || tabData.get(tabId) !== data) return null;
  data.last = { bookmarks: state.bookmarks, bookPageStart: state.bookPageStart };
  const sent = send(tabId, data, state, '책갈피와 읽던 자리를 보관하지 못해 저장하지 못했습니다. 잠시 뒤 다시 저장해 주세요.');
  const seq = data.seq;
  return (await sent) ? { state, seq } : null;
}

/** 준비한 묶음이 코어에 보낸 마지막 것인지 봅니다. 그사이 책갈피가 바뀌었으면 false 이고 다시 준비해야 합니다. */
export function isLatestDocStateWrite(tabId: string, write: DocStateWrite): boolean {
  return tabData.get(tabId)?.seq === write.seq;
}

/**
 * 저장이 성공한 뒤 쓴 묶음을 저장된 묶음으로 삼고 미저장을 풉니다. 저장하는 사이 바뀐 값은 미저장으로 남습니다.
 * `path` 는 쓴 파일입니다. 연 경로와 같으면 앱 데이터의 옛 값을 지웁니다.
 * 탭의 `doc.docState` 는 부르는 쪽이 `replaceTabDoc` 으로 함께 바꿉니다.
 */
export function commitDocStateWrite(tabId: string, write: DocStateWrite, path: string): void {
  const data = tabData.get(tabId);
  if (!data) return;
  const migrated = data.stored === null && path === data.path;
  data.stored = normalizeState(write.state);
  data.savedSeq = Math.max(data.savedSeq, write.seq);
  if (migrated) clearLegacy(tabId);
  evaluate(tabId);
}

/**
 * 지난 실행에서 저장하지 못한 묶음을 화면 값으로 되살립니다.
 * 코어에 이미 미저장으로 남아 있으므로 다시 보내지 않습니다. 처음 읽기가 끝난 뒤에 넣습니다.
 */
export async function restoreDocState(tabId: string, state: DocState): Promise<void> {
  const data = tabData.get(tabId);
  if (!data) return;
  data.seq += 1;
  await Promise.all([whenBookmarksLoaded(tabId), whenDocViewLoaded(tabId)]);
  if (tabData.get(tabId) !== data) return;
  data.restored = true;
  showState(tabId, data, normalizeState(state));
  evaluate(tabId);
}

/** 책갈피·책 설정의 처음 읽기, 쪽 편집 쓰기, 묶음 전송이 끝나기를 기다립니다(탭을 다른 창에 넘기기 전). */
export async function settleDocState(tabId: string): Promise<void> {
  const data = tabData.get(tabId);
  if (!data) return;
  await Promise.all([whenBookmarksLoaded(tabId), whenDocViewLoaded(tabId)]);
  while (data.held) await data.held;
  await data.writes;
}

/** 묶음을 보내는 중도 쪽 편집을 쓰는 중도 아니라 지금 넘길 수 있는지 봅니다. */
export function isDocStateSettled(tabId: string): boolean {
  const data = tabData.get(tabId);
  return data !== undefined && data.held === null && data.sending === 0;
}

/** 탭의 문서 상태 자료를 넘길 모양으로 꺼냅니다. 탭이 없으면 null 입니다. */
export function exportDocStateTab(tabId: string): DocStateTabSnapshot | null {
  const data = tabData.get(tabId);
  if (!data) return null;
  const { path, stored, last, seq, savedSeq, restored } = data;
  return { path, stored, last: last && { ...last, bookmarks: [...last.bookmarks] }, seq, savedSeq, restored };
}

/** 넘겨받은 자료를 새 탭의 것으로 받아 둡니다. 탭을 목록에 넣기 전에 부릅니다. */
export function importDocStateTab(tabId: string, snapshot: DocStateTabSnapshot): void {
  adopted.set(tabId, snapshot);
}

/** 열린 탭에 맞춰 자료를 만들고 지웁니다. */
function syncWithDocs(tabs: readonly DocTab[]): void {
  const open = new Set(tabs.map((tab) => tab.id));
  for (const tabId of [...tabData.keys()]) if (!open.has(tabId)) tabData.delete(tabId);
  for (const tab of tabs) {
    if (tabData.has(tab.id)) continue;
    tabData.set(tab.id, {
      path: tab.doc.path,
      stored: tab.doc.docState ? normalizeState(tab.doc.docState) : null,
      last: null,
      writes: Promise.resolve(),
      sending: 0,
      seq: 0,
      savedSeq: 0,
      applying: false,
      restored: false,
      held: null,
      // 받은 값은 코어가 이미 가진 것이므로, 화면 값과 견줘 미저장 표시만 맞고 다시 보내지는 않습니다.
      ...adopted.get(tab.id),
    });
    adopted.delete(tab.id);
    evaluate(tab.id);
  }
}

/** 내부 자료를 처음으로 되돌립니다(테스트용). */
export function resetDocStateStore(): void {
  tabData.clear();
  adopted.clear();
  syncWithDocs(useDocsStore.getState().tabs);
}

// 책갈피·보기 스토어가 먼저 문서 스토어를 구독하므로(위 import), 새 탭의 두 상태는 여기 올 때 이미 만들어져 있습니다.
useDocsStore.subscribe((state, previous) => {
  if (state.tabs !== previous.tabs) syncWithDocs(state.tabs);
});
onTabAdopting((tabId, _docId, stores) => importDocStateTab(tabId, stores.docState));
useBookmarkStore.subscribe((state, previous) => {
  if (state.tabs === previous.tabs) return;
  for (const [tabId, tab] of state.tabs) if (previous.tabs.get(tabId) !== tab) evaluate(tabId);
});
useDocViewStore.subscribe((state, previous) => {
  if (state.tabs === previous.tabs) return;
  for (const [tabId, tab] of state.tabs) if (previous.tabs.get(tabId) !== tab) evaluate(tabId);
});
