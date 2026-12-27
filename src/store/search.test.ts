import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import {
  createRecordingHandle,
  installViewerHandle,
  resetViewerDouble,
  type RecordingHandle,
} from '../chrome/testing/viewer-double';
import { setBackend, type Backend, type SearchChunk, type SearchHit } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { ViewerController } from '../viewer/controller';
import { setActivePane, toggleSplit } from '../viewer/panes';
import { registerViewer } from '../viewer/registry';
import { resetDocsStore, useDocsStore } from './docs';
import { goBack, resetNavHistory } from './nav-history';
import { SEARCH_CHUNK_PAGES, resetSearchStore, useSearchStore } from './search';

interface SearchCall {
  query: string;
  fromPage: number;
  pageCount: number;
  resolve: (chunk: SearchChunk) => void;
  reject: (error: unknown) => void;
}

/** 검색 응답을 테스트가 직접 풀어 주는 백엔드입니다. 쪽 수와 텍스트 유무를 고를 수 있습니다. */
function controlledBackend(pageCount: number, hasText = true) {
  const mock = createMockBackend();
  const searches: SearchCall[] = [];
  const backend: Backend = {
    ...mock,
    openDocument: async (path) => ({ ...(await mock.openDocument(path)), pageCount }),
    pageSizes: async () => Array.from({ length: pageCount }, () => ({ width: 595, height: 842 })),
    pageInfo: async (docId, page) => ({ ...(await mock.pageInfo(docId, page)), hasText }),
    search: (_docId, query, _options, fromPage, count) =>
      new Promise<SearchChunk>((resolve, reject) => {
        searches.push({ query, fromPage, pageCount: count, resolve, reject });
      }),
  };
  return { backend, searches };
}

/** 쪽 하나짜리 검색 결과를 만듭니다. */
function hit(page: number, query = 'q'): SearchHit {
  return { page, snippet: `${query}@${page}`, rects: [{ left: 10, bottom: 10, right: 20, top: 20 }] };
}

/** 대기 중인 약속들이 처리되도록 몇 번 양보합니다. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

/** 문서를 열고 그 탭에 기록용 뷰어 핸들을 붙입니다. */
async function openWithHandle(path: string, currentPage = 0): Promise<{ tabId: string; handle: RecordingHandle }> {
  const tabId = (await useDocsStore.getState().openPath(path)) ?? '';
  const handle = createRecordingHandle({ page: currentPage, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 });
  installViewerHandle(tabId, handle);
  return { tabId, handle };
}

/** 핸들에 기록된 특정 메서드 호출의 인자 목록입니다. */
function argsOf(handle: RecordingHandle, method: keyof RecordingHandle): unknown[][] {
  return handle.calls.filter((call) => call.method === method).map((call) => call.args);
}

beforeEach(() => {
  resetDocsStore();
  resetSearchStore();
  resetViewerDouble();
});

afterEach(() => {
  setBackend(null);
  vi.restoreAllMocks();
});

describe('검색 진행', () => {
  it('이미 나온 결과도 새 화면에 강조하고 이동은 활성 화면에만 기록합니다', async () => {
    resetNavHistory();
    const { backend, searches } = controlledBackend(60);
    setBackend(backend);
    const { tabId, handle } = await openWithHandle('/a.pdf');
    const search = useSearchStore.getState();
    search.openSearch();
    search.setQuery('q');
    const done = search.start(tabId);
    const hits = [hit(10), hit(30)];
    searches[0]?.resolve({ hits, nextPage: null });
    await done;

    toggleSplit(tabId);
    const tab = useDocsStore.getState().tabs[0]!;
    const controller = new ViewerController(tab, null, 'continuous', undefined, backend);
    const unregister = registerViewer(tabId, controller, 'reference');
    try {
      expect(controller.getSnapshot().hits.size).toBe(2);
      expect(controller.getState().page).toBe(0);
    } finally {
      unregister();
    }

    const reference = createRecordingHandle();
    installViewerHandle(tabId, reference, 'reference');
    setActivePane(tabId, 'reference');
    search.next();
    expect(argsOf(handle, 'goToPage')).toEqual([[10, hits[0]?.rects[0]]]);
    expect(argsOf(reference, 'goToPage')).toEqual([[30, hits[1]?.rects[0]]]);
    expect(argsOf(handle, 'setSearchHits').at(-1)).toEqual([hits, 1]);
    expect(argsOf(reference, 'setSearchHits').at(-1)).toEqual([hits, 1]);
    expect(goBack(tabId)).toBe(true);
    expect(goBack(tabId)).toBe(false);
    setActivePane(tabId, 'primary');
    expect(goBack(tabId)).toBe(true);
    search.closeSearch();
    expect(argsOf(handle, 'setSearchHits').at(-1)).toEqual([[], null]);
    expect(argsOf(reference, 'setSearchHits').at(-1)).toEqual([[], null]);
  });

  it('쪽 묶음 단위로 이어 호출하며 결과를 점진적으로 채우고 뷰어에 강조를 넘깁니다', async () => {
    const { backend, searches } = controlledBackend(50);
    setBackend(backend);
    const { tabId, handle } = await openWithHandle('/a.pdf');
    const search = useSearchStore.getState();
    search.setQuery('q');

    const done = search.start(tabId);
    expect(useSearchStore.getState().status).toBe('searching');
    expect(searches.map((call) => [call.fromPage, call.pageCount])).toEqual([[0, SEARCH_CHUNK_PAGES]]);

    searches[0]?.resolve({ hits: [hit(3)], nextPage: 20 });
    await flush();
    expect(useSearchStore.getState()).toMatchObject({ searchedPages: 20, activeIndex: 0 });
    expect(useSearchStore.getState().hits).toHaveLength(1);
    expect(searches.map((call) => call.fromPage)).toEqual([0, 20]);

    searches[1]?.resolve({ hits: [], nextPage: 40 });
    await flush();
    searches[2]?.resolve({ hits: [hit(41), hit(45)], nextPage: null });
    await done;

    const state = useSearchStore.getState();
    expect(state.status).toBe('done');
    expect(state.hits.map((item) => item.page)).toEqual([3, 41, 45]);
    expect(state.searchedPages).toBe(50);
    // 첫 결과로 한 번만 이동하고, 강조는 결과가 늘 때마다 누적 배열로 갱신합니다.
    expect(argsOf(handle, 'goToPage')).toEqual([[3, hit(3).rects[0]]]);
    const highlights = argsOf(handle, 'setSearchHits').map(([hits, active]) => [(hits as SearchHit[]).length, active]);
    expect(highlights).toEqual([
      [1, 0],
      [3, 0],
    ]);
  });

  it('지금 보고 있는 쪽 이후의 첫 결과를 고르고, 뒤에 결과가 없으면 처음 결과로 돌아갑니다', async () => {
    const { backend, searches } = controlledBackend(40);
    setBackend(backend);
    const { tabId, handle } = await openWithHandle('/a.pdf', 25);
    useSearchStore.getState().setQuery('q');

    const done = useSearchStore.getState().start(tabId);
    searches[0]?.resolve({ hits: [hit(2), hit(10)], nextPage: 20 });
    await flush();
    expect(useSearchStore.getState().activeIndex).toBeNull();
    searches[1]?.resolve({ hits: [hit(30)], nextPage: null });
    await done;
    expect(useSearchStore.getState().activeIndex).toBe(2);
    expect(argsOf(handle, 'goToPage')).toEqual([[30, hit(30).rects[0]]]);

    // 현재 쪽 뒤에 결과가 없는 경우
    handle.view = { ...handle.view, page: 35 };
    const again = useSearchStore.getState().start(tabId);
    searches[2]?.resolve({ hits: [hit(5)], nextPage: 20 });
    await flush();
    searches[3]?.resolve({ hits: [], nextPage: null });
    await again;
    expect(useSearchStore.getState().activeIndex).toBe(0);
    expect(argsOf(handle, 'goToPage').at(-1)).toEqual([5, hit(5).rects[0]]);
  });

  it('검색어가 바뀌면 진행 중인 검색을 버리고, 늦게 도착한 이전 결과를 섞지 않습니다', async () => {
    const { backend, searches } = controlledBackend(60);
    setBackend(backend);
    const { tabId } = await openWithHandle('/a.pdf');
    const search = useSearchStore.getState();

    search.setQuery('old');
    const oldRun = search.start(tabId);
    search.setQuery('new');
    const newRun = search.start(tabId);
    expect(searches.map((call) => call.query)).toEqual(['old', 'new']);

    searches[1]?.resolve({ hits: [hit(1, 'new')], nextPage: null });
    await newRun;
    // 이전 검색의 응답이 나중에 도착해도 무시하고, 다음 묶음도 요청하지 않습니다.
    searches[0]?.resolve({ hits: [hit(9, 'old')], nextPage: 20 });
    await oldRun;

    const state = useSearchStore.getState();
    expect(state.hits.map((item) => item.snippet)).toEqual(['new@1']);
    expect(state.status).toBe('done');
    expect(searches).toHaveLength(2);
  });

  it('검색 도중 사용자가 고른 결과는 다음 묶음이 와도 그대로 둡니다', async () => {
    const { backend, searches } = controlledBackend(40);
    setBackend(backend);
    const { tabId } = await openWithHandle('/a.pdf');
    useSearchStore.getState().setQuery('q');

    const done = useSearchStore.getState().start(tabId);
    searches[0]?.resolve({ hits: [hit(1), hit(2)], nextPage: 20 });
    await flush();
    useSearchStore.getState().next();
    expect(useSearchStore.getState().activeIndex).toBe(1);

    searches[1]?.resolve({ hits: [hit(30)], nextPage: null });
    await done;
    expect(useSearchStore.getState().activeIndex).toBe(1);
    expect(useSearchStore.getState().hits).toHaveLength(3);
  });

  it('다음/이전은 양 끝에서 순환하며 그 결과로 이동합니다', async () => {
    const { backend, searches } = controlledBackend(20);
    setBackend(backend);
    const { tabId, handle } = await openWithHandle('/a.pdf');
    useSearchStore.getState().setQuery('q');
    const done = useSearchStore.getState().start(tabId);
    searches[0]?.resolve({ hits: [hit(1), hit(5), hit(9)], nextPage: null });
    await done;

    const { next, prev } = useSearchStore.getState();
    const order: Array<number | null> = [];
    next();
    order.push(useSearchStore.getState().activeIndex);
    next();
    order.push(useSearchStore.getState().activeIndex);
    next();
    order.push(useSearchStore.getState().activeIndex);
    prev();
    order.push(useSearchStore.getState().activeIndex);

    expect(order).toEqual([1, 2, 0, 2]);
    expect(argsOf(handle, 'goToPage').map(([page]) => page)).toEqual([1, 5, 9, 1, 9]);
    expect(argsOf(handle, 'setSearchHits').at(-1)?.[1]).toBe(2);
  });

  it('검색마다 첫 이동과 목록에서 누른 결과만 이동 기록에 남기고, 이전·다음 결과는 남기지 않습니다', async () => {
    resetNavHistory();
    const { backend, searches } = controlledBackend(60);
    setBackend(backend);
    const { tabId } = await openWithHandle('/a.pdf');
    const search = useSearchStore.getState();
    search.openSearch();
    search.setQuery('q');
    const done = search.start(tabId);
    searches[0]?.resolve({ hits: [hit(10), hit(30), hit(50)], nextPage: null });
    await done;
    const backSteps = () => {
      let steps = 0;
      while (goBack(tabId)) steps += 1;
      return steps;
    };

    // 첫 결과로 뛴 것만 남습니다(검색어를 다시 쳐서 다시 검색해도 같은 검색 안에서는 더 남기지 않음).
    useSearchStore.getState().next();
    useSearchStore.getState().prev();
    const again = useSearchStore.getState().start(tabId);
    searches[1]?.resolve({ hits: [hit(10)], nextPage: null });
    await again;
    expect(backSteps()).toBe(1);

    useSearchStore.getState().selectHit(0, { record: true });
    expect(backSteps()).toBe(1);

    // 닫고 다시 검색하면 그 검색의 첫 이동을 다시 남깁니다.
    useSearchStore.getState().closeSearch();
    useSearchStore.getState().openSearch();
    searches[2]?.resolve({ hits: [hit(30)], nextPage: null });
    await vi.waitFor(() => expect(useSearchStore.getState().status).toBe('done'));
    expect(backSteps()).toBe(1);
  });

  it('결과가 없고 텍스트 레이어도 없으면 그 사실을 표시합니다', async () => {
    const textless = controlledBackend(20, false);
    setBackend(textless.backend);
    const first = await openWithHandle('/scan.pdf');
    useSearchStore.getState().setQuery('q');
    const run = useSearchStore.getState().start(first.tabId);
    textless.searches[0]?.resolve({ hits: [], nextPage: null });
    await run;
    expect(useSearchStore.getState()).toMatchObject({ status: 'done', noTextLayer: true });

    resetDocsStore();
    const texty = controlledBackend(20, true);
    setBackend(texty.backend);
    const second = await openWithHandle('/text.pdf');
    const run2 = useSearchStore.getState().start(second.tabId);
    texty.searches[0]?.resolve({ hits: [], nextPage: null });
    await run2;
    expect(useSearchStore.getState()).toMatchObject({ status: 'done', noTextLayer: false });
  });

  it('검색이 실패하면 오류 상태가 되고, 빈 검색어는 백엔드를 부르지 않습니다', async () => {
    const { backend, searches } = controlledBackend(20);
    setBackend(backend);
    const { tabId } = await openWithHandle('/a.pdf');

    useSearchStore.getState().setQuery('   ');
    await useSearchStore.getState().start(tabId);
    expect(searches).toHaveLength(0);
    expect(useSearchStore.getState().status).toBe('idle');

    useSearchStore.getState().setQuery('q');
    const run = useSearchStore.getState().start(tabId);
    searches[0]?.reject(new Error('엔진 오류'));
    await run;
    expect(useSearchStore.getState()).toMatchObject({ status: 'error', error: '엔진 오류' });
  });

  it('검색을 닫으면 강조를 지우고 진행 중인 검색을 버리며, 다시 열면 같은 검색어로 검색합니다', async () => {
    const { backend, searches } = controlledBackend(40);
    setBackend(backend);
    const { tabId, handle } = await openWithHandle('/a.pdf');
    const search = useSearchStore.getState();
    search.openSearch();
    search.setQuery('q');
    const run = search.start(tabId);

    search.closeSearch();
    searches[0]?.resolve({ hits: [hit(1)], nextPage: 20 });
    await run;

    expect(useSearchStore.getState()).toMatchObject({ open: false, status: 'idle', hits: [] });
    expect(argsOf(handle, 'setSearchHits').at(-1)).toEqual([[], null]);
    expect(searches).toHaveLength(1);

    useSearchStore.getState().openSearch();
    expect(useSearchStore.getState().query).toBe('q');
    expect(searches).toHaveLength(2);
  });
});

describe('쪽 편집 뒤 다시 검색', () => {
  it('쪽 편집 전 검색 응답을 버리고 새 결과는 위치를 바꾸지 않고 강조합니다', async () => {
    const { backend, searches } = controlledBackend(10);
    setBackend(backend);
    const { tabId, handle } = await openWithHandle('/a.pdf');
    const search = useSearchStore.getState();
    search.openSearch();
    search.setQuery('계약');
    const before = search.start(tabId);
    const tab = useDocsStore.getState().tabs[0]!;
    await useDocsStore.getState().refreshTab(tabId, { ...tab.doc, pageCount: 8 });
    searches[0]?.resolve({ hits: [hit(9)], nextPage: null });
    await before;
    searches[1]?.resolve({ hits: [hit(5)], nextPage: null });
    await vi.waitFor(() => expect(useSearchStore.getState().status).toBe('done'));
    expect(argsOf(handle, 'goToPage')).toEqual([]);
    expect(argsOf(handle, 'setSearchHits').at(-1)).toEqual([[hit(5)], 0]);
    search.selectHit(0);
    expect(argsOf(handle, 'goToPage')).toEqual([[5, hit(5).rects[0]]]);
  });

  it('그 탭에 검색이 열려 있으면 같은 검색어로 다시 검색하고, 다른 탭의 갱신은 무시합니다', async () => {
    const { backend, searches } = controlledBackend(10);
    setBackend(backend);
    const { tabId } = await openWithHandle('/a.pdf');
    const other = (await useDocsStore.getState().openPath('/b.pdf')) ?? '';
    useDocsStore.getState().activateTab(tabId);
    const search = useSearchStore.getState();
    search.openSearch();
    search.setQuery('계약');
    const first = search.start(tabId);
    searches[0]?.resolve({ hits: [hit(2, '계약')], nextPage: null });
    await first;
    expect(searches).toHaveLength(1);

    const otherTab = useDocsStore.getState().tabs.find((tab) => tab.id === other);
    if (!otherTab) throw new Error('탭이 없습니다');
    await useDocsStore.getState().refreshTab(other, otherTab.doc);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(searches).toHaveLength(1);

    const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
    if (!tab) throw new Error('탭이 없습니다');
    await useDocsStore.getState().refreshTab(tabId, { ...tab.doc, pageCount: 8 });
    await vi.waitFor(() => expect(searches).toHaveLength(2));
    expect(searches[1]).toMatchObject({ query: '계약', fromPage: 0 });
    expect(useSearchStore.getState()).toMatchObject({ status: 'searching', tabId });
  });

  it('검색어가 비어 있으면 다시 검색하지 않고 결과를 비웁니다', async () => {
    const { backend, searches } = controlledBackend(10);
    setBackend(backend);
    const { tabId } = await openWithHandle('/a.pdf');
    useSearchStore.getState().openSearch();
    useSearchStore.setState({ tabId, status: 'done', hits: [hit(1)], activeIndex: 0, query: '' });

    const tab = useDocsStore.getState().tabs[0];
    if (!tab) throw new Error('탭이 없습니다');
    await useDocsStore.getState().refreshTab(tabId, tab.doc);
    await vi.waitFor(() => expect(useSearchStore.getState().hits).toEqual([]));
    expect(useSearchStore.getState()).toMatchObject({ status: 'idle', activeIndex: null });
    expect(searches).toHaveLength(0);
  });
});
