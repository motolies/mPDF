// 문서 검색 세션의 스토어입니다.
// 검색은 쪽 묶음 단위로 이어 호출해 결과를 점진적으로 채우고, 새 검색이 시작되면 진행 중인 검색을 버립니다.
import { create } from 'zustand';

import { getBackend, type SearchHit, type SearchOptions } from '../ipc';
import { getViewer } from '../viewer';
import type { ViewerHandle } from '../viewer/contract';
import { onViewerRegistered } from '../viewer/registry';
import type { DocTab } from './contract';
import { errorMessage, onTabRefreshed, useDocsStore } from './docs';
import { jumpTo } from './nav-history';

/** 한 번의 `search` 호출로 훑는 쪽 수입니다. */
export const SEARCH_CHUNK_PAGES = 20;

export type SearchStatus = 'idle' | 'searching' | 'done' | 'error';

export interface SearchState {
  open: boolean;
  query: string;
  options: SearchOptions;
  /** 결과가 속한 탭입니다. */
  tabId: string | null;
  hits: SearchHit[];
  activeIndex: number | null;
  status: SearchStatus;
  /** 지금까지 훑은 쪽 수입니다(진행 표시용). */
  searchedPages: number;
  totalPages: number;
  /** 결과가 없고 문서에 텍스트 레이어도 없어 보이면 true 입니다. */
  noTextLayer: boolean;
  error: string | null;
  /** 검색 입력란에 포커스를 줘야 할 때마다 1씩 늘어납니다. */
  focusRequest: number;

  /** 검색 막대를 열고 입력란에 포커스를 요청합니다. 검색어가 있으면 활성 탭에서 다시 검색합니다. */
  openSearch(): void;
  /** 검색 막대를 닫고 진행 중인 검색과 강조를 지웁니다. 검색어는 다음에 열 때를 위해 남깁니다. */
  closeSearch(): void;
  /** 검색어만 바꿉니다. 검색 시작은 `start` 로 합니다(입력 디바운스는 화면이 맡음). */
  setQuery(query: string): void;
  /** 옵션을 바꾸고 바로 다시 검색합니다. */
  setOptions(options: Partial<SearchOptions>): void;
  /** 현재 검색어·옵션으로 탭을 검색합니다. 쪽 편집 뒤에는 자리를 복원하므로 결과를 강조만 합니다. */
  start(tabId?: string | null, options?: { reveal?: boolean }): Promise<void>;
  next(): void;
  prev(): void;
  /**
   * 결과를 골라 그 위치로 갑니다. `record` 가 true 면 이동 기록(뒤로·앞으로)에 남깁니다(결과 목록을 눌러 고른 경우).
   * 주지 않으면 이번 검색에서 그 화면의 첫 이동만 남깁니다. 이전·다음 결과와 목록의 방향키 이동은 결과 사이를 훑는 것이라
   * 첫 이동이 아니면 남기지 않습니다.
   */
  selectHit(index: number, options?: { record?: boolean }): void;
}

/** 검색을 시작할 때마다 늘어나는 세대 번호입니다. 늦게 도착한 이전 검색의 결과를 걸러 냅니다. */
let generation = 0;
/** 검색 막대가 열린 동안 화면마다 첫 이동만 기록합니다. 닫힌 화면의 핸들은 붙잡지 않습니다. */
let jumpedViewers = new WeakSet<ViewerHandle>();

/** 탭 id 로 탭을 찾습니다. */
function findTab(tabId: string | null): DocTab | null {
  if (!tabId) return null;
  return useDocsStore.getState().tabs.find((tab) => tab.id === tabId) ?? null;
}

/** 뷰어의 현재 쪽을 돌려줍니다. 뷰어가 없으면 0 입니다. */
function currentPageOf(tabId: string): number {
  try {
    return getViewer(tabId)?.getSavedView().page ?? 0;
  } catch {
    // 보기 상태를 못 읽으면 첫 쪽부터의 첫 결과를 고릅니다.
    return 0;
  }
}

/**
 * 결과가 하나도 없을 때 문서에 텍스트 레이어가 없는지 짐작합니다.
 * 처음·가운데·끝 쪽을 확인해 모두 텍스트가 없으면 true 입니다. 확인하지 못하면 false 입니다.
 */
async function looksTextless(tab: DocTab): Promise<boolean> {
  const count = tab.doc.pageCount;
  if (count === 0) return true;
  const samples = [...new Set([0, Math.floor(count / 2), count - 1])];
  try {
    const infos = await Promise.all(samples.map((page) => getBackend().pageInfo(tab.doc.docId, page)));
    return infos.every((info) => !info.hasText);
  } catch (error) {
    // 안내 문구를 고르는 보조 정보이므로 실패해도 '결과 없음' 으로 표시합니다.
    console.warn('텍스트 레이어 확인에 실패했습니다', error);
    return false;
  }
}

const EMPTY_RESULT = {
  hits: [] as SearchHit[],
  activeIndex: null,
  searchedPages: 0,
  totalPages: 0,
  noTextLayer: false,
  error: null,
} as const;

export const useSearchStore = create<SearchState>()((set, get) => {
  /** 결과 강조를 뷰어에 반영합니다. */
  function syncViewer(tabId: string | null, hits: SearchHit[], activeIndex: number | null): void {
    if (!tabId) return;
    getViewer(tabId, 'primary')?.setSearchHits(hits, activeIndex);
    getViewer(tabId, 'reference')?.setSearchHits(hits, activeIndex);
  }

  /**
   * 활성 결과로 이동합니다. `record` 를 주지 않으면 이번 검색의 첫 이동만 이동 기록에 남깁니다.
   */
  function revealHit(tabId: string | null, hit: SearchHit | undefined, record?: boolean): void {
    if (!tabId || !hit) return;
    const viewer = getViewer(tabId);
    if (!viewer) return;
    jumpTo(tabId, hit.page, hit.rects[0], { record: record ?? !jumpedViewers.has(viewer) });
    jumpedViewers.add(viewer);
  }

  /** 진행 중인 검색을 버리고 결과·강조를 지웁니다. */
  function discard(): void {
    generation += 1;
    syncViewer(get().tabId, [], null);
  }

  return {
    open: false,
    query: '',
    options: { matchCase: false, wholeWord: false },
    tabId: null,
    status: 'idle',
    focusRequest: 0,
    ...EMPTY_RESULT,

    openSearch: () => {
      const wasOpen = get().open;
      set((state) => ({ open: true, focusRequest: state.focusRequest + 1 }));
      const activeTabId = useDocsStore.getState().activeTabId;
      if (!wasOpen && get().query) void get().start(activeTabId);
    },

    closeSearch: () => {
      discard();
      jumpedViewers = new WeakSet();
      set({ open: false, status: 'idle', tabId: null, ...EMPTY_RESULT });
    },

    setQuery: (query) => set({ query }),

    setOptions: (options) => {
      set((state) => ({ options: { ...state.options, ...options } }));
      void get().start();
    },

    start: async (tabId, { reveal: autoReveal = true } = {}) => {
      const targetId = tabId === undefined ? (get().tabId ?? useDocsStore.getState().activeTabId) : tabId;
      discard();
      const myGeneration = generation;
      const tab = findTab(targetId);
      const { query, options } = get();

      if (!tab || query.trim() === '') {
        set({ tabId: tab?.id ?? null, status: 'idle', ...EMPTY_RESULT });
        return;
      }

      const startPage = currentPageOf(tab.id);
      const total = tab.doc.pageCount;
      set({ tabId: tab.id, status: 'searching', ...EMPTY_RESULT, totalPages: total });

      let hits: SearchHit[] = [];
      let fromPage: number | null = 0;
      try {
        while (fromPage !== null) {
          const chunk = await getBackend().search(tab.doc.docId, query, options, fromPage, SEARCH_CHUNK_PAGES);
          if (myGeneration !== generation) return;
          if (chunk.nextPage !== null && chunk.nextPage <= fromPage) {
            throw new Error(`검색이 진행하지 않습니다(${fromPage}쪽에서 다음 ${chunk.nextPage}쪽).`);
          }

          // 기다리는 사이 사용자가 이전/다음으로 고른 결과가 있으면 그대로 둡니다.
          let activeIndex = get().activeIndex;
          if (chunk.hits.length > 0) {
            hits = [...hits, ...chunk.hits];
            let reveal = false;
            // 처음 고르는 결과는 지금 보고 있는 쪽 이후의 첫 결과입니다.
            if (activeIndex === null) {
              const index = hits.findIndex((hit) => hit.page >= startPage);
              if (index >= 0) {
                activeIndex = index;
                reveal = true;
              }
            }
            syncViewer(tab.id, hits, activeIndex);
            if (autoReveal && reveal && activeIndex !== null) revealHit(tab.id, hits[activeIndex]);
          }
          set({ hits, activeIndex, searchedPages: chunk.nextPage ?? total });
          fromPage = chunk.nextPage;
        }

        // 현재 쪽 뒤에 결과가 없으면 처음 결과로 돌아갑니다.
        if (get().activeIndex === null && hits.length > 0) {
          set({ activeIndex: 0 });
          syncViewer(tab.id, hits, 0);
          if (autoReveal) revealHit(tab.id, hits[0]);
        }

        const noTextLayer = hits.length === 0 ? await looksTextless(tab) : false;
        if (myGeneration !== generation) return;
        set({ status: 'done', noTextLayer });
      } catch (error) {
        if (myGeneration !== generation) return;
        set({ status: 'error', error: errorMessage(error) });
      }
    },

    next: () => {
      const { hits, activeIndex } = get();
      if (hits.length === 0) return;
      get().selectHit(activeIndex === null ? 0 : (activeIndex + 1) % hits.length);
    },

    prev: () => {
      const { hits, activeIndex } = get();
      if (hits.length === 0) return;
      get().selectHit(activeIndex === null ? hits.length - 1 : (activeIndex - 1 + hits.length) % hits.length);
    },

    selectHit: (index, options) => {
      const { hits, tabId } = get();
      if (index < 0 || index >= hits.length) return;
      set({ activeIndex: index });
      syncViewer(tabId, hits, index);
      revealHit(tabId, hits[index], options?.record);
    },
  };
});

// 이미 찾은 결과를 새로 연 참고 화면에도 강조합니다. 쪽 이동은 사용자가 요청한 화면에서만 합니다.
onViewerRegistered((tabId, viewer) => {
  const search = useSearchStore.getState();
  if (search.tabId === tabId && search.hits.length > 0) viewer.setSearchHits(search.hits, search.activeIndex);
});

/**
 * 쪽 편집 뒤 탭이 새로 고쳐지면(쪽 번호가 가리키는 내용이 바뀜) 그 탭의 검색 결과를 다시 만듭니다.
 * 검색이 열려 있고 검색어가 있으면 같은 검색어로 다시 검색하고, 아니면 결과만 비웁니다.
 * 뷰어가 새 쪽 크기를 반영하며 강조를 비운 뒤에 다시 채우도록 한 틱 미룹니다. 검색이 끝날 때까지 기다리지는 않습니다.
 */
onTabRefreshed(async (tabId) => {
  if (useSearchStore.getState().tabId !== tabId) return;
  // 이전 쪽 번호로 검색한 응답은 새 배치를 기다리는 동안에도 적용하지 않습니다.
  const refresh = ++generation;
  useSearchStore.setState({ status: 'idle', ...EMPTY_RESULT });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const search = useSearchStore.getState();
  if (generation !== refresh || search.tabId !== tabId) return;
  if (search.open && search.query.trim()) void search.start(tabId, { reveal: false });
});

/** 스토어를 처음으로 되돌리고 진행 중인 검색을 버립니다(테스트용). */
export function resetSearchStore(): void {
  generation += 1;
  jumpedViewers = new WeakSet();
  useSearchStore.setState(useSearchStore.getInitialState(), true);
}
