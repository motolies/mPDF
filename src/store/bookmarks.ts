// 책갈피 스토어입니다. 책갈피는 PDF 파일 안의 문서 상태 묶음(`DocState`)에 보관하고, 주석처럼 저장해야 파일에 남습니다.
// - 이 스토어는 화면 값만 들고 있습니다. 바뀐 값을 코어에 보내고 미저장 여부를 정하는 일은 이 스토어를 구독하는 `doc-state.ts` 가 합니다.
// - 탭이 열리면 파일의 묶음(`DocumentInfo.docState`)에서 읽습니다. 파일에 묶음이 없으면 앱 데이터에 경로별로 보관하던
//   옛 책갈피(`bookmarks(path)`)를 보여 주고, 묶음을 PDF에 쓴 뒤 `clearLegacyBookmarks` 로 지웁니다.
// - 한 쪽에 책갈피는 하나이고, 목록은 항상 쪽 순서입니다.
// - 쪽 편집 뒤에는 쪽 작업이 새 쪽 번호의 묶음을 파일에 쓰고, `doc-state.ts` 가 `replaceAll` 로 목록을 통째로 맞춥니다.
// - 이름을 고치는 중인 책갈피(`renaming`)도 여기 둡니다. 도구 막대·⌘D 로 단 직후 사이드바가 그 항목의 입력란을 바로 엽니다.
import { create } from 'zustand';

import { pageLabelText } from '../chrome/page-labels';
import { getBackend, type Bookmark } from '../ipc';
import type { DocTab } from './contract';
import { isTabMoving, onTabAdopting, useDocsStore } from './docs';

/** 이름을 고치는 중인 책갈피입니다. `origin` 이 'new' 면 방금 단 책갈피(끝나면 문서로 포커스를 돌려줌)입니다. */
export interface BookmarkRename {
  tabId: string;
  page: number;
  origin: 'new' | 'panel';
}

/** 탭 하나의 책갈피 상태입니다. */
export interface TabBookmarks {
  /** 쪽 순서의 책갈피입니다. */
  list: readonly Bookmark[];
  /** 처음 읽기를 마쳤는지 여부입니다. */
  loaded: boolean;
}

export interface BookmarkState {
  /** 탭 id → 책갈피 상태입니다. 탭이 닫히면 지웁니다. */
  tabs: ReadonlyMap<string, TabBookmarks>;
  /** 이름을 고치는 중인 책갈피입니다. 한 번에 하나이며, 그 책갈피가 지워지거나 탭이 닫히면 풀립니다. */
  renaming: BookmarkRename | null;

  /**
   * 쪽의 책갈피를 켜거나 끕니다. 켜면 이름 없는 책갈피를 만듭니다.
   * `rename` 이 true 이고 새로 달았으면 목록을 바꾸는 순간 그 책갈피의 이름 고치기를 시작합니다(origin 'new').
   */
  toggle(tabId: string, page: number, options?: { rename?: boolean }): Promise<void>;
  /** 책갈피 이름을 바꿉니다. 줄바꿈은 빈칸으로, 앞뒤 공백은 지웁니다(빈 이름이면 화면이 'N쪽'으로 보여 줌). */
  rename(tabId: string, page: number, label: string): Promise<void>;
  /** 책갈피의 이름 고치기를 시작합니다. 그 책갈피가 없으면 아무 일도 하지 않습니다. */
  startRename(tabId: string, page: number, origin?: BookmarkRename['origin']): void;
  /**
   * 이름 고치기를 끝냅니다. `value` 가 null 이면 취소(이름을 바꾸지 않음), 문자열이면 확정입니다.
   * 고치는 중이 아니면 아무 일도 하지 않습니다. 끝낸 대상(없으면 null)을 돌려줍니다.
   */
  finishRename(value: string | null): BookmarkRename | null;
  /** 책갈피를 지웁니다. */
  remove(tabId: string, page: number): Promise<void>;
  /**
   * 탭의 책갈피 전체를 같은 틱에서 바꿉니다(쪽 편집 뒤 새 쪽 번호로 옮길 때, 지난 변경을 되살릴 때).
   * 아직 처음 읽기 중이어도 바로 바꾸며, 늦게 끝난 읽기가 이 목록을 덮어쓰지 않습니다.
   */
  replaceAll(tabId: string, list: readonly Bookmark[]): Promise<void>;
}

/** 탭별 내부 자료입니다. */
interface TabData {
  path: string;
  /** 처음 읽기 약속입니다. 읽기 전에 바꾸면 이것을 기다린 뒤 반영합니다. */
  loading: Promise<void>;
  /** 앱 데이터에서 읽은 옛 책갈피입니다(지금 쪽 수 안의 것). 읽기 전이면 null, 파일에 묶음이 있으면 빈 목록입니다. */
  legacy: readonly Bookmark[] | null;
  /** 앱 데이터에 지워야 할 옛 책갈피가 있는지 여부입니다. */
  hasLegacy: boolean;
  /** 앱 데이터의 옛 책갈피를 읽지 못했으면 true 입니다(있는지 없는지 모름). */
  unread: boolean;
  /** 처음 읽기가 끝나기 전에 목록을 통째로 바꿨으면 true 입니다(늦게 온 읽기 결과를 버림). */
  replaced: boolean;
}

/** 다른 창에 넘기는 탭의 책갈피 상태입니다(JSON 으로 왕복). 이름을 고치던 입력은 넘기지 않습니다. */
export interface BookmarkTabSnapshot {
  path: string;
  list: Bookmark[];
  legacy: Bookmark[];
  hasLegacy: boolean;
  unread: boolean;
}

const tabData = new Map<string, TabData>();
/** 다른 창에서 받아 둔 상태입니다. 탭이 생기면 옮기고 지웁니다. */
const adopted = new Map<string, BookmarkTabSnapshot>();

/** 목록이 바뀐 뒤에도 고치던 이름 입력을 남길지 정합니다. 다른 탭이거나 그 책갈피가 남아 있으면 그대로 둡니다. */
function keepRenaming(renaming: BookmarkRename | null, tabId: string, list: readonly Bookmark[]): BookmarkRename | null {
  if (!renaming || renaming.tabId !== tabId) return renaming;
  return list.some((bookmark) => bookmark.page === renaming.page) ? renaming : null;
}

/** 쪽 순서로 정렬하고 같은 쪽은 뒤의 것을 남깁니다(묶음의 규칙과 같음). */
export function normalizeBookmarks(list: readonly Bookmark[]): Bookmark[] {
  const byPage = new Map(list.map((bookmark) => [bookmark.page, bookmark]));
  return [...byPage.values()].sort((a, b) => a.page - b.page);
}

/** 저장할 책갈피 이름으로 다듬습니다. 줄바꿈(붙여 넣은 여러 줄 포함)은 빈칸 하나로, 앞뒤 공백은 지웁니다. */
export function normalizeBookmarkName(text: string): string {
  return text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ').trim();
}

/**
 * 책갈피의 화면 이름입니다. 이름이 없으면 'N쪽' 이며, 쪽 번호는 책 쪽 번호 맞춤(`bookPageStart`)을 따릅니다.
 * 저장된 이름은 그대로 둡니다(맞춤을 바꿔도 사용자가 붙인 이름은 바뀌지 않음).
 */
export function bookmarkLabel(bookmark: Bookmark, bookPageStart: number | null = null): string {
  return bookmark.label.trim() || pageLabelText(bookmark.page, bookPageStart);
}

export const useBookmarkStore = create<BookmarkState>()((set, get) => {
  /** 탭 상태 하나를 바꿉니다. */
  function setTab(tabId: string, next: TabBookmarks): void {
    set((state) => {
      if (!state.tabs.has(tabId)) return state;
      const tabs = new Map(state.tabs);
      tabs.set(tabId, next);
      return { tabs };
    });
  }

  /**
   * 읽기를 마친 뒤 목록을 바꿉니다. `renameAfter` 는 바뀌기 전 목록을 받아, 목록과 같은 갱신에서 시작할 이름 고치기를 돌려줍니다.
   * 고치는 중이던 책갈피가 목록에서 빠지면 이름 고치기를 풉니다.
   */
  async function update(
    tabId: string,
    change: (list: readonly Bookmark[]) => Bookmark[],
    renameAfter?: (before: readonly Bookmark[]) => BookmarkRename | null,
  ): Promise<void> {
    const data = tabData.get(tabId);
    if (!data) return;
    await data.loading;
    if (tabData.get(tabId) !== data || isTabMoving(tabId)) return;
    const current = get().tabs.get(tabId);
    if (!current) return;
    const list = normalizeBookmarks(change(current.list));
    const started = renameAfter?.(current.list) ?? null;
    set((state) => {
      if (!state.tabs.has(tabId)) return state;
      const tabs = new Map(state.tabs);
      tabs.set(tabId, { list, loaded: true });
      return { tabs, renaming: started ?? keepRenaming(state.renaming, tabId, list) };
    });
  }

  return {
    tabs: new Map(),
    renaming: null,

    toggle: (tabId, page, options = {}) =>
      update(
        tabId,
        (list) =>
          list.some((bookmark) => bookmark.page === page)
            ? list.filter((bookmark) => bookmark.page !== page)
            : [...list, { page, label: '', createdAt: Date.now() }],
        (before) => (options.rename && !before.some((bookmark) => bookmark.page === page) ? { tabId, page, origin: 'new' } : null),
      ),

    rename: (tabId, page, label) =>
      update(tabId, (list) =>
        list.map((bookmark) => (bookmark.page === page ? { ...bookmark, label: normalizeBookmarkName(label) } : bookmark)),
      ),

    remove: (tabId, page) => update(tabId, (list) => list.filter((bookmark) => bookmark.page !== page)),

    replaceAll: async (tabId, list) => {
      const data = tabData.get(tabId);
      if (!data || !get().tabs.has(tabId)) return;
      data.replaced = true;
      const next = normalizeBookmarks(list);
      setTab(tabId, { list: next, loaded: true });
      // 쪽 번호가 통째로 바뀌므로 고치던 이름 입력은 닫습니다.
      if (get().renaming?.tabId === tabId) set({ renaming: null });
    },

    startRename: (tabId, page, origin = 'panel') => {
      const list = get().tabs.get(tabId)?.list ?? [];
      if (!list.some((bookmark) => bookmark.page === page)) return;
      set({ renaming: { tabId, page, origin } });
    },

    finishRename: (value) => {
      const target = get().renaming;
      if (!target) return null;
      set({ renaming: null });
      const bookmark = get().tabs.get(target.tabId)?.list.find((item) => item.page === target.page);
      if (value !== null && bookmark && normalizeBookmarkName(value) !== bookmark.label) {
        void get().rename(target.tabId, target.page, value);
      }
      return target;
    },
  };
});

/** 탭의 책갈피 상태를 통째로 넣습니다. */
function putTab(tabId: string, next: TabBookmarks): void {
  useBookmarkStore.setState((state) => {
    const tabs = new Map(state.tabs);
    tabs.set(tabId, next);
    return { tabs };
  });
}

/** 새 탭의 책갈피를 읽습니다. 파일에 묶음이 있으면 그 값을 바로 쓰고(옛 책갈피는 무시), 없으면 앱 데이터의 옛 책갈피를 읽습니다. */
function loadTab(tab: DocTab): void {
  const data: TabData = { path: tab.doc.path, loading: Promise.resolve(), legacy: null, hasLegacy: false, unread: false, replaced: false };
  tabData.set(tab.id, data);
  const received = adopted.get(tab.id);
  if (received) {
    adopted.delete(tab.id);
    const { path, legacy, hasLegacy, unread, list } = received;
    Object.assign(data, { path, legacy, hasLegacy, unread });
    putTab(tab.id, { list, loaded: true });
    return;
  }
  if (tab.doc.docState) {
    data.legacy = [];
    putTab(tab.id, { list: normalizeBookmarks(tab.doc.docState.bookmarks), loaded: true });
    return;
  }
  putTab(tab.id, { list: [], loaded: false });
  /** 읽은 옛 목록을 넣습니다. 읽는 사이 목록을 통째로 바꿨으면(replaceAll) 화면 목록은 두고 기준값이 정해졌음만 알립니다. */
  const finish = (legacy: readonly Bookmark[]) => {
    data.legacy = legacy;
    const list = data.replaced ? (useBookmarkStore.getState().tabs.get(tab.id)?.list ?? []) : legacy;
    putTab(tab.id, { list, loaded: true });
  };
  data.loading = getBackend()
    .bookmarks(tab.doc.path)
    .then(
      (list) => {
        if (tabData.get(tab.id) !== data) return;
        data.hasLegacy = list.length > 0;
        // 쪽 수를 넘는 책갈피는 코어가 받지 않으므로 뺍니다(파일이 밖에서 바뀐 경우).
        finish(normalizeBookmarks(list.filter((bookmark) => bookmark.page < tab.doc.pageCount)));
      },
      (error: unknown) => {
        if (tabData.get(tab.id) !== data) return;
        // 읽지 못한 옛 책갈피는 지우지 않습니다(`hasLegacy` 는 false 로 둠).
        data.unread = true;
        finish([]);
        useDocsStore.getState().pushNotice('책갈피를 읽지 못했습니다. 이 문서에서는 책갈피·책 쪽 번호 변경이 저장되지 않습니다. 문서를 닫았다가 다시 열어 주세요.', error);
      },
    );
}

/** 탭의 책갈피 상태를 넘길 모양으로 꺼냅니다. 처음 읽기를 마치지 않았거나 탭이 없으면 null 입니다. */
export function exportBookmarkTab(tabId: string): BookmarkTabSnapshot | null {
  const data = tabData.get(tabId);
  const tab = useBookmarkStore.getState().tabs.get(tabId);
  if (!data?.legacy || !tab?.loaded) return null;
  const { path, legacy, hasLegacy, unread } = data;
  return { path, list: [...tab.list], legacy: [...legacy], hasLegacy, unread };
}

/** 넘겨받은 상태를 새 탭의 것으로 받아 둡니다. 탭을 목록에 넣기 전에 부릅니다. */
export function importBookmarkTab(tabId: string, snapshot: BookmarkTabSnapshot): void {
  adopted.set(tabId, snapshot);
}

/** 탭의 처음 읽기가 끝날 때까지 기다립니다. */
export function whenBookmarksLoaded(tabId: string): Promise<void> {
  return tabData.get(tabId)?.loading ?? Promise.resolve();
}

/** 앱 데이터에서 읽은 옛 책갈피입니다. 아직 읽지 못했거나 탭이 없으면 null 입니다. */
export function legacyBookmarksOf(tabId: string): readonly Bookmark[] | null {
  return tabData.get(tabId)?.legacy ?? null;
}

/** 앱 데이터에 아직 PDF로 옮기지 않은 옛 책갈피가 있는지 봅니다. */
export function hasLegacyBookmarks(tabId: string): boolean {
  return tabData.get(tabId)?.hasLegacy ?? false;
}

/** 앱 데이터의 옛 책갈피를 읽지 못했는지 봅니다. 파일에 묶음이 있으면 옛 책갈피를 읽지 않으므로 false 입니다. */
export function legacyBookmarksUnread(tabId: string): boolean {
  return tabData.get(tabId)?.unread ?? false;
}

/** 묶음을 PDF에 쓴 뒤 연 경로의 옛 책갈피를 앱 데이터에서 지웁니다. 없으면 아무 일도 하지 않고, 실패하면 알림만 남깁니다. */
export async function clearLegacyBookmarks(tabId: string): Promise<void> {
  const data = tabData.get(tabId);
  if (!data) return;
  await data.loading;
  if (!data.hasLegacy) return;
  data.hasLegacy = false;
  try {
    await getBackend().setBookmarks(data.path, []);
  } catch (error) {
    useDocsStore.getState().pushNotice('PDF로 옮긴 책갈피의 옛 기록을 지우지 못했습니다.', error);
  }
}

/** 열린 탭에 맞춰 책갈피 상태를 만들고 지웁니다. */
function syncWithDocs(tabs: readonly DocTab[]): void {
  const open = new Set(tabs.map((tab) => tab.id));
  for (const tab of tabs) {
    if (!tabData.has(tab.id)) loadTab(tab);
  }
  const closed = [...tabData.keys()].filter((tabId) => !open.has(tabId));
  if (closed.length === 0) return;
  for (const tabId of closed) tabData.delete(tabId);
  useBookmarkStore.setState((state) => {
    const next = new Map(state.tabs);
    for (const tabId of closed) next.delete(tabId);
    const renaming = state.renaming && closed.includes(state.renaming.tabId) ? null : state.renaming;
    return { tabs: next, renaming };
  });
}

useDocsStore.subscribe((state, previous) => {
  if (state.tabs !== previous.tabs) syncWithDocs(state.tabs);
});
onTabAdopting((tabId, _docId, stores) => importBookmarkTab(tabId, stores.bookmarks));

/** 스토어와 내부 자료를 처음으로 되돌립니다(테스트용). */
export function resetBookmarkStore(): void {
  tabData.clear();
  adopted.clear();
  useBookmarkStore.setState({ tabs: new Map(), renaming: null });
  syncWithDocs(useDocsStore.getState().tabs);
}
