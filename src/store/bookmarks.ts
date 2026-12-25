// 책갈피 스토어입니다. 책갈피는 PDF 가 아니라 앱 데이터에 파일 경로별로 보관합니다
// (파일을 바꾸지 않으므로 주석의 저장·미저장 상태와 무관합니다).
// - 탭이 열리면 `bookmarks(path)` 로 읽고, 바뀔 때마다 `setBookmarks(path, 목록)` 으로 씁니다(탭마다 순서대로).
// - 다른 이름으로 저장해 탭의 경로가 바뀌면 지금 목록을 새 경로에도 씁니다(원래 파일의 책갈피는 그대로 둠).
// - 한 쪽에 책갈피는 하나이고, 목록은 항상 쪽 순서입니다.
// - 쪽 편집 뒤에는 쪽 작업 화면이 `replaceAll` 로 새 쪽 번호의 목록을 통째로 씁니다.
// - 이름을 고치는 중인 책갈피(`renaming`)도 여기 둡니다. 도구 막대·⌘D 로 단 직후 사이드바가 그 항목의 입력란을 바로 엽니다.
import { create } from 'zustand';

import { pageLabelText } from '../chrome/page-labels';
import { getBackend, type Bookmark } from '../ipc';
import type { DocTab } from './contract';
import { useDocsStore } from './docs';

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
  /** 파일에서 읽기를 마쳤는지 여부입니다. */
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
   * 탭의 책갈피 전체를 바꾸고 씁니다(쪽 편집 뒤 책갈피를 새 쪽 번호로 옮길 때).
   * 아직 처음 읽기 중이어도 바로 바꾸며, 늦게 끝난 읽기가 이 목록을 덮어쓰지 않습니다.
   */
  replaceAll(tabId: string, list: readonly Bookmark[]): Promise<void>;
}

/** 탭별 내부 자료입니다. */
interface TabData {
  path: string;
  /** 처음 읽기 약속입니다. 읽기 전에 바꾸면 이것을 기다린 뒤 반영합니다. */
  loading: Promise<void>;
  /** 쓰기를 순서대로 잇는 사슬입니다. */
  writes: Promise<void>;
  /** 처음 읽기가 끝나기 전에 목록을 통째로 바꿨으면 true 입니다(늦게 온 읽기 결과를 버림). */
  replaced: boolean;
}

const tabData = new Map<string, TabData>();

/** 목록이 바뀐 뒤에도 고치던 이름 입력을 남길지 정합니다. 다른 탭이거나 그 책갈피가 남아 있으면 그대로 둡니다. */
function keepRenaming(renaming: BookmarkRename | null, tabId: string, list: readonly Bookmark[]): BookmarkRename | null {
  if (!renaming || renaming.tabId !== tabId) return renaming;
  return list.some((bookmark) => bookmark.page === renaming.page) ? renaming : null;
}

/** 쪽 순서로 정렬하고 같은 쪽은 뒤의 것을 남깁니다(백엔드 보관 규칙과 같음). */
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

  /** 경로에 목록을 씁니다. 같은 탭의 앞 쓰기가 끝난 뒤에 씁니다. 실패하면 알림만 남깁니다. */
  function write(data: TabData, path: string, list: readonly Bookmark[]): Promise<void> {
    const snapshot = [...list];
    data.writes = data.writes.then(async () => {
      try {
        await getBackend().setBookmarks(path, snapshot);
      } catch (error) {
        useDocsStore.getState().pushNotice('책갈피를 저장하지 못했습니다.', error);
      }
    });
    return data.writes;
  }

  /**
   * 읽기를 마친 뒤 목록을 바꾸고 씁니다. `renameAfter` 는 바뀌기 전 목록을 받아, 목록과 같은 갱신에서 시작할 이름 고치기를 돌려줍니다.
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
    if (tabData.get(tabId) !== data) return;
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
    await write(data, data.path, list);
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
      await write(data, data.path, next);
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

/** 새 탭의 책갈피를 읽습니다. */
function loadTab(tab: DocTab): void {
  const data: TabData = { path: tab.doc.path, loading: Promise.resolve(), writes: Promise.resolve(), replaced: false };
  tabData.set(tab.id, data);
  useBookmarkStore.setState((state) => {
    const tabs = new Map(state.tabs);
    tabs.set(tab.id, { list: [], loaded: false });
    return { tabs };
  });
  data.loading = getBackend()
    .bookmarks(tab.doc.path)
    .then(
      (list) => {
        // 읽는 사이 탭이 닫혔거나 목록을 통째로 바꿨으면(replaceAll) 읽은 값을 버립니다.
        if (tabData.get(tab.id) !== data || data.replaced) return;
        useBookmarkStore.setState((state) => {
          const tabs = new Map(state.tabs);
          tabs.set(tab.id, { list: normalizeBookmarks(list), loaded: true });
          return { tabs };
        });
      },
      (error: unknown) => {
        if (tabData.get(tab.id) !== data || data.replaced) return;
        useBookmarkStore.setState((state) => {
          const tabs = new Map(state.tabs);
          tabs.set(tab.id, { list: [], loaded: true });
          return { tabs };
        });
        useDocsStore.getState().pushNotice('책갈피를 읽지 못했습니다.', error);
      },
    );
}

/** 탭 경로가 바뀌었으면(다른 이름으로 저장) 지금 목록을 새 경로에도 씁니다. */
function followPath(tab: DocTab): void {
  const data = tabData.get(tab.id);
  if (!data || data.path === tab.doc.path) return;
  data.path = tab.doc.path;
  const path = tab.doc.path;
  void data.loading.then(() => {
    if (tabData.get(tab.id) !== data) return;
    const list = useBookmarkStore.getState().tabs.get(tab.id)?.list ?? [];
    if (list.length === 0) return;
    data.writes = data.writes.then(async () => {
      try {
        await getBackend().setBookmarks(path, [...list]);
      } catch (error) {
        useDocsStore.getState().pushNotice('책갈피를 새 파일로 옮기지 못했습니다.', error);
      }
    });
  });
}

/** 열린 탭에 맞춰 책갈피 상태를 만들고, 지우고, 경로 변경을 따라갑니다. */
function syncWithDocs(tabs: readonly DocTab[]): void {
  const open = new Set(tabs.map((tab) => tab.id));
  for (const tab of tabs) {
    if (tabData.has(tab.id)) followPath(tab);
    else loadTab(tab);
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

/** 스토어와 내부 자료를 처음으로 되돌립니다(테스트용). */
export function resetBookmarkStore(): void {
  tabData.clear();
  useBookmarkStore.setState({ tabs: new Map(), renaming: null });
  syncWithDocs(useDocsStore.getState().tabs);
}
