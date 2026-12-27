import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { createRecordingHandle, installViewerHandle, resetViewerDouble } from '../chrome/testing/viewer-double';
import { IpcFailure, setBackend, type Backend, type SavedView } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { getActivePane, isSplit, setActivePane, toggleSplit } from '../viewer/panes';
import { registerCloseGuard, resetCloseGuards, type CloseGuard } from './close-guard';
import { VIEW_SAVE_DELAY_MS, defaultInitialView, isStartCovering, onTabRefreshed, resetDocsStore, useDocsStore } from './docs';
import { createMemoryStorage, setPrefStorage } from './prefs';
import { useSettingsStore } from './settings';

/** 호출 순서를 기록하는 목 백엔드를 만듭니다. `overrides` 로 일부 메서드를 바꿉니다. */
function trackedBackend(overrides: Partial<Backend> = {}) {
  const base = { ...createMockBackend(), ...overrides };
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const backend = Object.fromEntries(
    Object.entries(base).map(([name, fn]) => [
      name,
      (...args: unknown[]) => {
        calls.push({ name, args });
        return (fn as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as Backend;
  const names = () => calls.map((call) => call.name);
  return { backend, calls, names };
}

const viewA: SavedView = { page: 7, pageOffset: 0.25, zoomMode: 'custom', zoom: 1.5 };
/** 저장된 보기 상태에는 저장 시각이 붙습니다. */
const stamped = (view: SavedView) => ({ ...view, savedAt: expect.any(Number) as number });

beforeEach(() => {
  // 설정은 테스트마다 기본값으로 시작합니다.
  setPrefStorage(createMemoryStorage());
  useSettingsStore.getState().reload();
  resetDocsStore();
  resetCloseGuards();
  resetViewerDouble();
  // 알림을 쌓을 때 남기는 오류 로그는 테스트 출력에서 가립니다.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setBackend(null);
});

describe('문서 열기', () => {
  it('openDocument → pageSizes → 탭 생성 → touchRecent 순으로 부르고 새 탭을 활성화합니다', async () => {
    const { backend, names } = trackedBackend();
    setBackend(backend);

    const tabId = await useDocsStore.getState().openPath('/docs/보고서.pdf');

    const state = useDocsStore.getState();
    expect(names().filter((name) => name !== 'recentFiles')).toEqual([
      'openDocument',
      'pageSizes',
      'touchRecent',
      'notifyWindows',
    ]);
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]).toMatchObject({ id: tabId, title: '보고서.pdf', dirty: false });
    expect(state.tabs[0]?.pageSizes).toHaveLength(40);
    expect(state.activeTabId).toBe(tabId);
    expect(state.recentFiles.map((recent) => recent.path)).toEqual(['/docs/보고서.pdf']);
    expect(state.opening).toEqual([]);
  });

  it('Windows 경로에서도 파일 이름만 탭 제목으로 씁니다', async () => {
    setBackend(trackedBackend().backend);
    await useDocsStore.getState().openPath('C:\\Users\\me\\책.pdf');
    expect(useDocsStore.getState().tabs[0]?.title).toBe('책.pdf');
  });

  it('이미 열린 경로를 다시 열면 새 세션을 만들지 않고 그 탭으로 전환합니다', async () => {
    const { backend, names } = trackedBackend();
    setBackend(backend);
    const { openPath } = useDocsStore.getState();

    const first = await openPath('/a.pdf');
    await openPath('/b.pdf');
    const again = await openPath('/a.pdf');

    expect(again).toBe(first);
    expect(useDocsStore.getState().tabs).toHaveLength(2);
    expect(useDocsStore.getState().activeTabId).toBe(first);
    expect(names().filter((name) => name === 'openDocument')).toHaveLength(2);
  });

  it('같은 경로를 동시에 두 번 열면 한 번만 엽니다', async () => {
    const { backend, names } = trackedBackend();
    setBackend(backend);
    const { openPath } = useDocsStore.getState();

    const [first, second] = await Promise.all([openPath('/a.pdf'), openPath('/a.pdf')]);

    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(useDocsStore.getState().tabs).toHaveLength(1);
    expect(names().filter((name) => name === 'openDocument')).toHaveLength(1);
  });

  it('백엔드가 정규화한 경로가 이미 열려 있으면 새 세션을 닫고 기존 탭으로 전환합니다', async () => {
    const mock = createMockBackend();
    const { backend, calls } = trackedBackend({
      openDocument: async (path) => {
        const info = await mock.openDocument(path);
        return path === '/x/../a.pdf' ? { ...info, path: '/a.pdf' } : info;
      },
    });
    setBackend(backend);
    const { openPath } = useDocsStore.getState();

    const first = await openPath('/a.pdf');
    await openPath('/b.pdf');
    const again = await openPath('/x/../a.pdf');

    expect(again).toBe(first);
    expect(useDocsStore.getState().tabs).toHaveLength(2);
    const closed = calls.filter((call) => call.name === 'closeDocument');
    expect(closed).toHaveLength(1);
    expect(closed[0]?.args[0]).toBe(3);
  });

  it('열기에 실패하면 탭을 만들지 않고 사용자에게 보이는 알림을 남깁니다', async () => {
    const { backend } = trackedBackend({
      openDocument: async () => {
        throw new Error('파일이 손상되었습니다');
      },
    });
    setBackend(backend);

    const result = await useDocsStore.getState().openPath('/broken.pdf');

    const state = useDocsStore.getState();
    expect(result).toBeNull();
    expect(state.tabs).toEqual([]);
    expect(state.opening).toEqual([]);
    expect(state.notices).toHaveLength(1);
    expect(state.notices[0]).toMatchObject({ message: '파일을 열 수 없습니다: broken.pdf', detail: '파일이 손상되었습니다' });
  });

  it('쪽 정보를 못 받으면 연 세션을 닫고 알림을 남깁니다', async () => {
    const { backend, names } = trackedBackend({
      pageSizes: async () => {
        throw new Error('boom');
      },
    });
    setBackend(backend);

    await useDocsStore.getState().openPath('/a.pdf');

    expect(useDocsStore.getState().tabs).toEqual([]);
    expect(names()).toContain('closeDocument');
    expect(useDocsStore.getState().notices[0]?.message).toContain('쪽 정보를 읽을 수 없습니다');
  });

  it('최근 파일에 기억된 보기 상태를 initialView 로 넘기고, 명시한 값이 있으면 그것을 씁니다', async () => {
    const { backend } = trackedBackend();
    setBackend(backend);
    const docs = useDocsStore.getState();

    const first = await docs.openPath('/a.pdf');
    installViewerHandle(first ?? '', createRecordingHandle(viewA));
    await docs.closeTab(first ?? '');

    const reopened = await docs.openPath('/a.pdf');
    expect(useDocsStore.getState().initialViews[reopened ?? '']).toEqual(viewA);

    await docs.closeTab(reopened ?? '');
    // 기억한 위치를 쓰지 않으라고 하면 첫 쪽을 설정의 확대 방식으로 엽니다.
    const fresh = await docs.openPath('/a.pdf', { initialView: null });
    expect(useDocsStore.getState().initialViews[fresh ?? '']).toEqual(defaultInitialView('fit-width'));
  });

  it('기억한 위치가 없으면 설정의 처음 배율로 열고, 설정이 "항상 첫 쪽" 이면 기억한 위치를 무시합니다', async () => {
    setBackend(trackedBackend().backend);
    const docs = useDocsStore.getState();
    useSettingsStore.getState().update('view', { zoomMode: 'fit-page' });

    const first = await docs.openPath('/a.pdf');
    expect(useDocsStore.getState().initialViews[first ?? '']).toEqual({ page: 0, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 });
    installViewerHandle(first ?? '', createRecordingHandle(viewA));
    await docs.closeTab(first ?? '');

    useSettingsStore.getState().update('view', { openAt: 'first' });
    const reopened = await docs.openPath('/a.pdf');
    expect(useDocsStore.getState().initialViews[reopened ?? '']).toEqual(defaultInitialView('fit-page'));
    await docs.closeTab(reopened ?? '');

    // 명시한 위치(세션 복원 등)도 "항상 첫 쪽" 설정을 따릅니다.
    const explicit = await docs.openPath('/a.pdf', { initialView: viewA });
    expect(useDocsStore.getState().initialViews[explicit ?? '']).toEqual(defaultInitialView('fit-page'));
  });
});

describe('처음 자리 고르기(PDF에 기록된 자리와 앱 데이터)', () => {
  /** 앱 데이터의 자리(`local`)와 PDF의 자리(쪽 번호 20, 시각 1000)가 있는 문서를 열고 처음 보기를 돌려줍니다. */
  async function openWith(local: SavedView | null, lastOpened = 1, options?: { initialView?: SavedView | null }) {
    const mock = createMockBackend();
    setBackend(
      trackedBackend({
        openDocument: async (path) => ({
          ...(await mock.openDocument(path)),
          docState: { bookmarks: [], bookPageStart: null, view: { page: 20, pageOffset: 0.5, savedAt: 1000 } },
        }),
        recentFiles: async () => (lastOpened ? [{ path: '/a.pdf', name: 'a.pdf', lastOpened, view: local, pinned: false }] : []),
      }).backend,
    );
    const tabId = await useDocsStore.getState().openPath('/a.pdf', options);
    return useDocsStore.getState().initialViews[tabId ?? ''];
  }

  it('PDF가 최근이면 그 쪽을 쓰되 배율은 앱 데이터의 값을 씁니다', async () => {
    expect(await openWith({ ...viewA, savedAt: 999 })).toEqual({ ...viewA, page: 20, pageOffset: 0.5 });
  });

  it('앱 데이터가 최근이면 앱 데이터의 자리를 씁니다', async () => {
    expect(await openWith({ ...viewA, savedAt: 1001 })).toEqual(viewA);
  });

  it('저장 시각이 없는 옛 기록은 마지막으로 연 시각으로 견줍니다', async () => {
    expect(await openWith(viewA, 2000)).toEqual(viewA);
    resetDocsStore();
    expect(await openWith(viewA, 500)).toEqual({ ...viewA, page: 20, pageOffset: 0.5 });
  });

  it('앱 데이터에 기록이 없으면(다른 PC) PDF의 자리를 설정의 확대 방식으로 엽니다', async () => {
    expect(await openWith(null, 0)).toEqual({ ...defaultInitialView('fit-width'), page: 20, pageOffset: 0.5 });
    resetDocsStore();
    // 자리를 기억하지 못한 기록만 있으면 연 시각이 더 최근이어도 PDF의 자리를 씁니다.
    expect(await openWith(null, 5000)).toMatchObject({ page: 20 });
  });

  it('첫 쪽 설정이면 둘 다 무시하고, 명시한 자리가 있으면 그것을 씁니다', async () => {
    expect(await openWith(viewA, 1, { initialView: { ...viewA, page: 3 } })).toEqual({ ...viewA, page: 3 });
    resetDocsStore();
    useSettingsStore.getState().update('view', { openAt: 'first' });
    expect(await openWith(viewA)).toEqual(defaultInitialView('fit-width'));
  });
});

describe('탭의 미저장 표시', () => {
  it('출처(주석·문서 상태)별로 받아 합치고, 바뀌지 않으면 구독자에게 알리지 않습니다', async () => {
    setBackend(trackedBackend().backend);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const { setTabDirty } = useDocsStore.getState();
    const dirty = () => useDocsStore.getState().tabs[0]?.dirty;
    setTabDirty(tabId, true);
    const seen = vi.fn();
    const off = useDocsStore.subscribe(seen);
    setTabDirty(tabId, true, 'doc-state');
    setTabDirty(tabId, false, 'annots');
    expect(dirty()).toBe(true);
    expect(seen).not.toHaveBeenCalled();
    setTabDirty(tabId, false, 'doc-state');
    expect(dirty()).toBe(false);
    off();
  });
});

describe('쪽 편집 뒤 탭 갱신(refreshTab)', () => {
  it('새 문서 정보로 쪽 크기를 다시 읽고 탭의 문서·제목을 바꿉니다', async () => {
    const mock = createMockBackend();
    let sizes = 40;
    setBackend(
      trackedBackend({
        pageSizes: async (docId) => (await mock.pageSizes(docId)).slice(0, sizes),
      }).backend,
    );
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const before = useDocsStore.getState().tabs[0];
    expect(before?.pageSizes).toHaveLength(40);

    sizes = 38;
    const info = { ...(before?.doc ?? (await mock.openDocument('/a.pdf'))), path: '/a-편집.pdf', pageCount: 38 };
    expect(await useDocsStore.getState().refreshTab(tabId, info)).toBe(true);

    const after = useDocsStore.getState().tabs[0];
    expect(after?.pageSizes).toHaveLength(38);
    expect(after?.doc.path).toBe('/a-편집.pdf');
    expect(after?.title).toBe('a-편집.pdf');
  });

  it('읽어 둔 목차를 다시 읽고, 늦게 온 이전 목차 결과는 버립니다', async () => {
    const outlines = [[{ title: '옛 목차', page: 0, children: [] }], [{ title: '새 목차', page: 3, children: [] }]];
    let release: (() => void) | null = null;
    let calls = 0;
    setBackend(
      trackedBackend({
        outline: async () => {
          calls += 1;
          const result = outlines[calls - 1] ?? [];
          // 첫 읽기는 테스트가 풀 때까지 붙잡아, 다시 읽기보다 늦게 끝나게 합니다.
          if (calls === 1) await new Promise<void>((resolve) => (release = resolve));
          return result;
        },
      }).backend,
    );
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    void useDocsStore.getState().loadOutline(tabId);
    const tab = useDocsStore.getState().tabs[0];
    if (!tab) throw new Error('탭이 없습니다');

    await useDocsStore.getState().refreshTab(tabId, { ...tab.doc, pageCount: 38 });
    await vi.waitFor(() => expect(useDocsStore.getState().outlines[tabId]).toMatchObject({ status: 'ready' }));
    (release as (() => void) | null)?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls).toBe(2);
    expect(useDocsStore.getState().outlines[tabId]).toEqual({ status: 'ready', nodes: outlines[1] });
  });

  it('목차를 읽은 적이 없으면 다시 읽지 않습니다(목차 패널이 열릴 때 읽음)', async () => {
    const { backend, names } = trackedBackend();
    setBackend(backend);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const tab = useDocsStore.getState().tabs[0];
    if (!tab) throw new Error('탭이 없습니다');
    await useDocsStore.getState().refreshTab(tabId, tab.doc);
    expect(names()).not.toContain('outline');
  });

  it('갱신 구독자(onTabRefreshed)를 기다리고, 실패한 구독자는 알림으로 남깁니다', async () => {
    setBackend(trackedBackend().backend);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const tab = useDocsStore.getState().tabs[0];
    if (!tab) throw new Error('탭이 없습니다');
    const seen: string[] = [];
    const offSlow = onTabRefreshed(async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push(`느림:${id}`);
    });
    const offBroken = onTabRefreshed(() => {
      throw new Error('다시 읽기 실패');
    });
    try {
      expect(await useDocsStore.getState().refreshTab(tabId, tab.doc)).toBe(true);
      expect(seen).toEqual([`느림:${tabId}`]);
      expect(useDocsStore.getState().notices.at(-1)).toMatchObject({
        message: '쪽 편집 뒤 화면을 새로 고치지 못했습니다.',
        detail: '다시 읽기 실패',
      });
    } finally {
      offSlow();
      offBroken();
    }
  });

  it('없는 탭이면 false 이고, 쪽 크기를 못 읽으면 알림을 남기고 탭을 그대로 둡니다', async () => {
    const mock = createMockBackend();
    let fail = false;
    setBackend(
      trackedBackend({
        pageSizes: async (docId) => {
          if (fail) throw new Error('boom');
          return mock.pageSizes(docId);
        },
      }).backend,
    );
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const tab = useDocsStore.getState().tabs[0];
    if (!tab) throw new Error('탭이 없습니다');

    expect(await useDocsStore.getState().refreshTab('없는-탭', tab.doc)).toBe(false);

    fail = true;
    expect(await useDocsStore.getState().refreshTab(tabId, { ...tab.doc, path: '/b.pdf' })).toBe(false);
    expect(useDocsStore.getState().tabs[0]).toEqual(tab);
    expect(useDocsStore.getState().notices.at(-1)?.message).toContain('쪽 정보를 다시 읽지 못했습니다');
  });
});

describe('최근 파일과의 순서', () => {
  it('최근 목록을 아직 읽지 않았으면 탭을 만들기 전에 읽어 initialView 를 준비합니다', async () => {
    const remembered: SavedView = { page: 12, pageOffset: 0.5, zoomMode: 'fit-page', zoom: 1 };
    const { backend } = trackedBackend({
      recentFiles: async () => [{ path: '/a.pdf', name: 'a.pdf', lastOpened: 1, view: remembered, pinned: false }],
    });
    setBackend(backend);
    // 탭이 처음 생기는 순간(뷰어가 마운트되는 순간)의 initialView 를 기록합니다.
    let atMount: SavedView | null | undefined;
    const off = useDocsStore.subscribe((state) => {
      const tab = state.tabs[0];
      if (tab && atMount === undefined) atMount = state.initialViews[tab.id];
    });

    await useDocsStore.getState().openPath('/a.pdf');
    off();

    expect(atMount).toEqual(remembered);
  });

  it('touchRecent 가 끝나기 전에 탭을 닫아도 saveView 는 touchRecent 가 끝난 뒤에 보냅니다', async () => {
    const mock = createMockBackend();
    const events: string[] = [];
    let finishTouch: () => void = () => {};
    const { backend } = trackedBackend({
      touchRecent: (path) =>
        new Promise<void>((resolve) => {
          finishTouch = () => {
            void mock.touchRecent(path).then(() => {
              events.push('touchRecent:done');
              resolve();
            });
          };
        }),
      saveView: async (path, view) => {
        events.push('saveView');
        await mock.saveView(path, view);
      },
    });
    setBackend(backend);

    const opening = useDocsStore.getState().openPath('/a.pdf');
    await vi.waitFor(() => expect(useDocsStore.getState().tabs).toHaveLength(1));
    const tabId = useDocsStore.getState().tabs[0]?.id ?? '';
    installViewerHandle(tabId, createRecordingHandle(viewA));

    const closing = useDocsStore.getState().closeTab(tabId);
    await Promise.resolve();
    expect(events).toEqual([]);

    finishTouch();
    await Promise.all([opening, closing]);
    expect(events).toEqual(['touchRecent:done', 'saveView']);
    expect((await mock.recentFiles())[0]?.view).toEqual(stamped(viewA));
  });
});

describe('탭 순서', () => {
  it('앞·뒤로 옮기고, 범위를 벗어나면 끝에 맞추며, 활성 탭은 그대로입니다', async () => {
    setBackend(createMockBackend());
    const docs = useDocsStore.getState();
    await docs.openPaths(['/a.pdf', '/b.pdf', '/c.pdf']);
    const [a = '', , c = ''] = useDocsStore.getState().tabs.map((tab) => tab.id);
    const order = () => useDocsStore.getState().tabs.map((tab) => tab.title[0]).join('');

    docs.moveTab(a, 1);
    expect(order()).toBe('bac');
    docs.moveTab(c, 0);
    expect(order()).toBe('cba');
    docs.moveTab(c, 99);
    expect(order()).toBe('bac');
    docs.moveTab(c, -5);
    expect(order()).toBe('cba');
    expect(useDocsStore.getState().activeTabId).toBe(c);

    // 같은 자리이거나 없는 탭이면 상태를 그대로 둡니다.
    const before = useDocsStore.getState().tabs;
    docs.moveTab(c, 0);
    docs.moveTab('없음', 1);
    expect(useDocsStore.getState().tabs).toBe(before);

    docs.showStart();
    docs.moveTab(c, 2);
    expect(useDocsStore.getState()).toMatchObject({ activeTabId: null, resumeTabId: c });
  });
});

describe('여러 창', () => {
  it('다른 창에 열린 파일이면 알림도 탭도 만들지 않고 null 입니다', async () => {
    const { backend, names } = trackedBackend({
      openDocument: async () => {
        throw new IpcFailure('already-open', '이미 열린 문서입니다');
      },
    });
    setBackend(backend);
    expect(await useDocsStore.getState().openPath('/a.pdf')).toBeNull();
    expect(useDocsStore.getState()).toMatchObject({ tabs: [], notices: [], opening: [] });
    expect(names()).toEqual(['openDocument']);
  });

  it('activateDoc 은 그 문서의 탭을 활성화하고(시작 화면이 덮고 있어도), 없는 번호는 무시합니다', async () => {
    setBackend(createMockBackend());
    const first = await useDocsStore.getState().openPath('/a.pdf');
    const second = await useDocsStore.getState().openPath('/b.pdf');
    const docId = useDocsStore.getState().tabs[0]!.doc.docId;

    useDocsStore.getState().activateDoc(9999);
    expect(useDocsStore.getState().activeTabId).toBe(second);
    useDocsStore.getState().activateDoc(docId);
    expect(useDocsStore.getState().activeTabId).toBe(first);

    useDocsStore.getState().showStart();
    useDocsStore.getState().activateDoc(docId);
    expect(useDocsStore.getState()).toMatchObject({ activeTabId: first, resumeTabId: null });
  });

  it('최근 파일을 바꾼 뒤에만 다른 창에 알리고, 다시 읽기만 할 때와 실패했을 때는 알리지 않습니다', async () => {
    const { backend, calls } = trackedBackend();
    setBackend(backend);
    const announced = () => calls.splice(0).filter((call) => call.name === 'notifyWindows').map((call) => call.args[0]);
    const docs = useDocsStore.getState();

    const tabId = (await docs.openPath('/a.pdf')) ?? '';
    expect(announced()).toEqual(['recents']);
    await docs.setRecentPinned('/a.pdf', true);
    expect(announced()).toEqual(['recents']);
    await docs.removeRecent('/a.pdf');
    expect(announced()).toEqual(['recents']);
    await docs.loadRecent();
    expect(announced()).toEqual([]);

    // 읽던 자리가 바뀌므로 닫을 때도 알립니다.
    installViewerHandle(tabId, createRecordingHandle(viewA));
    await docs.closeTab(tabId);
    expect(announced()).toEqual(['recents']);

    backend.setRecentPinned = async () => {
      throw new Error('disk full');
    };
    await docs.setRecentPinned('/a.pdf', false);
    expect(announced()).toEqual([]);
  });

  it('알리지 못해도 최근 파일은 그대로 바뀝니다', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setBackend(trackedBackend({ notifyWindows: () => Promise.reject(new Error('ipc 끊김')) }).backend);
    await useDocsStore.getState().openPath('/a.pdf');
    expect(useDocsStore.getState().recentFiles).toHaveLength(1);
    expect(useDocsStore.getState().notices).toEqual([]);
  });
});

describe('최근 파일', () => {
  it('문서를 열 때와 경로·쪽 수가 바뀔 때 그 문서의 쪽 수를 함께 기록합니다', async () => {
    const { backend, calls } = trackedBackend();
    setBackend(backend);
    const touches = () => calls.filter((call) => call.name === 'touchRecent').map((call) => call.args);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const doc = useDocsStore.getState().tabs[0]!.doc;

    await useDocsStore.getState().replaceTabDoc(tabId, { ...doc, path: '/b.pdf' });
    await useDocsStore.getState().refreshTab(tabId, { ...doc, path: '/b.pdf', pageCount: 30 });
    // 아무것도 바뀌지 않았으면 기록하지 않습니다.
    await useDocsStore.getState().refreshTab(tabId, { ...doc, path: '/b.pdf', pageCount: 30 });

    expect(touches()).toEqual([
      ['/a.pdf', 40],
      ['/b.pdf', 40],
      ['/b.pdf', 30],
    ]);
    expect(useDocsStore.getState().recentFiles.find((file) => file.path === '/b.pdf')?.pageCount).toBe(30);
  });

  it('즐겨찾기를 바꾸거나 제거하면 목록을 다시 읽습니다', async () => {
    const mock = createMockBackend();
    setBackend(mock);
    await mock.touchRecent('/a.pdf', 40);
    await useDocsStore.getState().setRecentPinned('/a.pdf', true);
    expect(useDocsStore.getState().recentFiles).toMatchObject([{ path: '/a.pdf', pinned: true, pageCount: 40 }]);
    await useDocsStore.getState().removeRecent('/a.pdf');
    expect(useDocsStore.getState().recentFiles).toEqual([]);
  });

  it('실패하면 알림을 남기고 목록을 그대로 둡니다', async () => {
    const fail = async () => {
      throw new Error('disk full');
    };
    const { backend, names } = trackedBackend({ setRecentPinned: fail, removeRecent: fail, revealRecent: fail });
    setBackend(backend);
    const { setRecentPinned, removeRecent, revealRecent } = useDocsStore.getState();
    await setRecentPinned('/a.pdf', true);
    await setRecentPinned('/a.pdf', false);
    await removeRecent('/a.pdf');
    expect(useDocsStore.getState().notices.map((notice) => notice.message)).toEqual([
      '즐겨찾기에 추가하지 못했습니다.',
      '즐겨찾기를 해제하지 못했습니다.',
      '목록에서 제거하지 못했습니다: a.pdf',
    ]);
    await revealRecent('/책/b.pdf');
    expect(useDocsStore.getState().notices.at(-1)?.message).toBe('파일 위치를 열지 못했습니다: b.pdf');
    expect(names()).not.toContain('recentFiles');
  });

  it('목록 읽기는 실패해도 끝난 것으로 표시합니다', async () => {
    setBackend(
      trackedBackend({
        recentFiles: async () => {
          throw new Error('broken');
        },
      }).backend,
    );
    expect(useDocsStore.getState().recentReady).toBe(false);
    await useDocsStore.getState().loadRecent();
    expect(useDocsStore.getState().recentReady).toBe(true);
  });
});

describe('탭 닫기와 보기 위치 저장', () => {
  it('탭을 옮겨 다니면 활성 화면을 기억하고 닫은 뒤 다시 열면 기본 화면 위치만 복원합니다', async () => {
    const { backend, calls } = trackedBackend();
    setBackend(backend);
    const docs = useDocsStore.getState();
    const tabId = (await docs.openPath('/a.pdf'))!;
    const reference = createRecordingHandle({ ...viewA, page: 24, zoom: 2.8 });
    installViewerHandle(tabId, createRecordingHandle(viewA));
    installViewerHandle(tabId, reference, 'reference');
    toggleSplit(tabId);
    setActivePane(tabId, 'reference');
    await docs.openPath('/b.pdf');
    docs.activateTab(tabId);
    expect(getActivePane(tabId)).toBe('reference');
    expect(calls.filter((call) => call.name === 'saveView').map((call) => call.args)).toEqual([['/a.pdf', stamped(viewA)]]);
    await docs.closeTab(tabId);
    expect(isSplit(tabId)).toBe(false);
    expect(reference.calls).toEqual([]);
    const reopened = (await docs.openPath('/a.pdf'))!;
    expect(isSplit(reopened)).toBe(false);
    expect(useDocsStore.getState().initialViews[reopened]).toEqual(viewA);
  });

  it('닫기 전에 getSavedView 로 읽은 값을 saveView 로 저장한 뒤 세션을 닫습니다', async () => {
    const { backend, calls } = trackedBackend();
    setBackend(backend);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    installViewerHandle(tabId, createRecordingHandle(viewA));
    calls.length = 0;

    await useDocsStore.getState().closeTab(tabId);

    expect(calls.map((call) => call.name)).toEqual(['saveView', 'notifyWindows', 'closeDocument']);
    expect(calls[0]?.args).toEqual(['/a.pdf', stamped(viewA)]);
    expect(useDocsStore.getState().tabs).toEqual([]);
    expect(useDocsStore.getState().activeTabId).toBeNull();
    expect(useDocsStore.getState().recentFiles[0]?.view).toEqual(stamped(viewA));
  });

  it('활성 탭을 닫으면 오른쪽 탭, 없으면 왼쪽 탭이 활성화되고 비활성 탭을 닫으면 그대로입니다', async () => {
    setBackend(trackedBackend().backend);
    const docs = useDocsStore.getState();
    const a = (await docs.openPath('/a.pdf')) ?? '';
    const b = (await docs.openPath('/b.pdf')) ?? '';
    const c = (await docs.openPath('/c.pdf')) ?? '';

    docs.activateTab(b);
    await docs.closeTab(b);
    expect(useDocsStore.getState().activeTabId).toBe(c);

    await docs.closeTab(c);
    expect(useDocsStore.getState().activeTabId).toBe(a);

    const d = (await docs.openPath('/d.pdf')) ?? '';
    docs.activateTab(a);
    await docs.closeTab(d);
    expect(useDocsStore.getState().activeTabId).toBe(a);
    expect(useDocsStore.getState().tabs.map((tab) => tab.id)).toEqual([a]);
  });

  it('탭을 전환하면 떠나는 탭의 보기 위치를 저장합니다', async () => {
    const { backend, calls } = trackedBackend();
    setBackend(backend);
    const docs = useDocsStore.getState();
    const a = (await docs.openPath('/a.pdf')) ?? '';
    const handleA = createRecordingHandle(viewA);
    installViewerHandle(a, handleA);

    const b = (await docs.openPath('/b.pdf')) ?? '';
    expect(calls.filter((call) => call.name === 'saveView').map((call) => call.args)).toEqual([['/a.pdf', stamped(viewA)]]);

    const viewB: SavedView = { page: 3, pageOffset: 0, zoomMode: 'fit-page', zoom: 0.8 };
    installViewerHandle(b, createRecordingHandle(viewB));
    docs.activateTab(a);
    await Promise.resolve();
    expect(calls.filter((call) => call.name === 'saveView').at(-1)?.args).toEqual(['/b.pdf', stamped(viewB)]);
  });

  it('activateRelativeTab 은 양 끝에서 순환합니다', async () => {
    setBackend(trackedBackend().backend);
    const docs = useDocsStore.getState();
    const a = (await docs.openPath('/a.pdf')) ?? '';
    const b = (await docs.openPath('/b.pdf')) ?? '';

    docs.activateRelativeTab(1);
    expect(useDocsStore.getState().activeTabId).toBe(a);
    docs.activateRelativeTab(-1);
    expect(useDocsStore.getState().activeTabId).toBe(b);
  });

  it('잦은 보기 저장 요청은 디바운스해 한 번만 보내고, 같은 값은 다시 보내지 않습니다', async () => {
    const { backend, calls } = trackedBackend();
    setBackend(backend);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const handle = createRecordingHandle(viewA);
    installViewerHandle(tabId, handle);
    vi.useFakeTimers();

    const { scheduleViewSave } = useDocsStore.getState();
    scheduleViewSave(tabId);
    vi.advanceTimersByTime(VIEW_SAVE_DELAY_MS - 1);
    scheduleViewSave(tabId);
    scheduleViewSave(tabId);
    expect(calls.filter((call) => call.name === 'saveView')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(VIEW_SAVE_DELAY_MS);
    expect(calls.filter((call) => call.name === 'saveView')).toHaveLength(1);

    scheduleViewSave(tabId);
    await vi.advanceTimersByTimeAsync(VIEW_SAVE_DELAY_MS);
    expect(calls.filter((call) => call.name === 'saveView')).toHaveLength(1);
  });

  it('flushViews 는 모든 탭의 보기 위치를 저장합니다(앱 종료 직전)', async () => {
    const { backend, calls } = trackedBackend();
    setBackend(backend);
    const docs = useDocsStore.getState();
    const a = (await docs.openPath('/a.pdf')) ?? '';
    const b = (await docs.openPath('/b.pdf')) ?? '';
    installViewerHandle(a, createRecordingHandle(viewA));
    installViewerHandle(b, createRecordingHandle({ ...viewA, page: 1 }));
    calls.length = 0;

    await docs.flushViews();

    expect(calls.filter((call) => call.name === 'saveView').map((call) => call.args[0])).toEqual(['/a.pdf', '/b.pdf']);
  });

  it('저장에 실패하면 같은 알림을 한 번만 쌓습니다', async () => {
    const { backend } = trackedBackend({
      saveView: async () => {
        throw new Error('disk full');
      },
    });
    setBackend(backend);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    installViewerHandle(tabId, createRecordingHandle(viewA));

    await useDocsStore.getState().saveTabView(tabId);
    await useDocsStore.getState().saveTabView(tabId);

    expect(useDocsStore.getState().notices).toHaveLength(1);
    expect(useDocsStore.getState().notices[0]?.message).toBe('읽던 위치를 저장하지 못했습니다.');
  });
});

describe('시작 화면 켜고 끄기(showStart·leaveStart)', () => {
  /** 탭 셋(a·b·c)을 열고 b 를 활성으로 둡니다. */
  async function openThree() {
    const tracked = trackedBackend();
    setBackend(tracked.backend);
    const docs = useDocsStore.getState();
    const a = (await docs.openPath('/a.pdf')) ?? '';
    const b = (await docs.openPath('/b.pdf')) ?? '';
    const c = (await docs.openPath('/c.pdf')) ?? '';
    docs.activateTab(b);
    return { ...tracked, docs, a, b, c };
  }
  const now = () => useDocsStore.getState();

  it('탭은 둔 채 활성 탭만 비우고, 떠나는 탭의 보기 위치를 저장합니다', async () => {
    const { calls, docs, b } = await openThree();
    installViewerHandle(b, createRecordingHandle(viewA));

    docs.showStart();

    expect(now()).toMatchObject({ activeTabId: null, resumeTabId: b });
    expect(now().tabs).toHaveLength(3);
    expect(isStartCovering(now())).toBe(true);
    await vi.waitFor(() =>
      expect(calls.filter((call) => call.name === 'saveView').at(-1)?.args).toEqual(['/b.pdf', stamped(viewA)]),
    );
  });

  it('leaveStart 는 읽던 탭으로 돌아가고, 덮고 있지 않으면 아무 일도 하지 않습니다', async () => {
    const { docs, a, b } = await openThree();
    docs.showStart();
    docs.leaveStart();
    expect(now()).toMatchObject({ activeTabId: b, resumeTabId: null });

    docs.activateTab(a);
    docs.leaveStart();
    expect(now().activeTabId).toBe(a);
  });

  it('두 번 켜도 돌아갈 탭을 잃지 않습니다', async () => {
    const { docs, b } = await openThree();
    docs.showStart();
    docs.showStart();
    expect(now().resumeTabId).toBe(b);
  });

  it('다른 탭을 닫아도 시작 화면에 머물고, 읽던 탭이 닫혔으면 마지막 탭으로 돌아갑니다', async () => {
    const { docs, a, b, c } = await openThree();
    docs.showStart();

    await docs.closeTab(a);
    expect(now()).toMatchObject({ activeTabId: null, resumeTabId: b });
    await docs.closeTab(b);
    expect(now()).toMatchObject({ activeTabId: null, resumeTabId: null });

    docs.leaveStart();
    expect(now().activeTabId).toBe(c);
  });

  it('탭을 모두 닫으면 돌아갈 탭이 없습니다', async () => {
    const { docs, a, b, c } = await openThree();
    docs.showStart();
    for (const id of [a, c, b]) await docs.closeTab(id);
    docs.leaveStart();
    expect(now()).toMatchObject({ tabs: [], activeTabId: null, resumeTabId: null });
    expect(isStartCovering(now())).toBe(false);
  });

  it('이미 열린 문서를 열거나 새 문서를 열면 시작 화면을 떠납니다', async () => {
    const { docs, a } = await openThree();
    docs.showStart();
    expect(await docs.openPath('/a.pdf')).toBe(a);
    expect(now()).toMatchObject({ activeTabId: a, resumeTabId: null });

    docs.showStart();
    const d = await docs.openPath('/d.pdf');
    expect(now()).toMatchObject({ activeTabId: d, resumeTabId: null });
  });

  it('activateRelativeTab 은 방향과 상관없이 읽던 탭으로 돌아갑니다(탭이 하나여도)', async () => {
    const { docs, a, b, c } = await openThree();
    for (const delta of [1, -1] as const) {
      docs.showStart();
      docs.activateRelativeTab(delta);
      expect(now().activeTabId).toBe(b);
    }
    await docs.closeTab(a);
    await docs.closeTab(c);
    docs.showStart();
    docs.activateRelativeTab(1);
    expect(now().activeTabId).toBe(b);
  });
});

describe('창 닫기와 닫기 전 확인 가드', () => {
  /** 저장이 끝나는 시점을 기록하는 백엔드로 탭 두 개를 열고 각 탭에 보기 상태를 붙입니다. */
  async function openTwo(overrides: Partial<Backend> = {}) {
    const mock = createMockBackend();
    const events: string[] = [];
    const { backend, calls } = trackedBackend({
      touchRecent: (path) => mock.touchRecent(path),
      saveView: async (path, view) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await mock.saveView(path, view);
        events.push(`saved:${path}`);
      },
      ...overrides,
    });
    setBackend(backend);
    const docs = useDocsStore.getState();
    const a = (await docs.openPath('/a.pdf')) ?? '';
    const b = (await docs.openPath('/b.pdf')) ?? '';
    installViewerHandle(a, createRecordingHandle(viewA));
    installViewerHandle(b, createRecordingHandle({ ...viewA, page: 2 }));
    calls.length = 0;
    events.length = 0;
    return { a, b, calls, events, mock };
  }

  it('열린 모든 탭의 보기 위치를 saveView 까지 끝낸 뒤 true 를 돌려줍니다', async () => {
    const { a, events, mock } = await openTwo();
    // 같은 쪽 안에서 세로 위치만 바뀐 경우도 닫을 때 저장됩니다.
    const handleA = createRecordingHandle({ ...viewA, pageOffset: 0.9 });
    installViewerHandle(a, handleA);

    const result = await useDocsStore.getState().prepareWindowClose();

    expect(result).toBe(true);
    expect(events.sort()).toEqual(['saved:/a.pdf', 'saved:/b.pdf']);
    const recents = await mock.recentFiles();
    expect(recents.find((recent) => recent.path === '/a.pdf')?.view).toEqual(stamped({ ...viewA, pageOffset: 0.9 }));
    expect(handleA.calls.some((call) => call.method === 'getSavedView')).toBe(true);
  });

  it('저장이 실패해도 알림만 남기고 true 를 돌려 창 닫기를 막지 않습니다', async () => {
    await openTwo({
      saveView: async () => {
        throw new Error('disk full');
      },
    });

    const result = await useDocsStore.getState().prepareWindowClose();

    expect(result).toBe(true);
    expect(useDocsStore.getState().notices.map((notice) => notice.message)).toContain('읽던 위치를 저장하지 못했습니다.');
  });

  it('가드가 false 를 돌려주면 저장하지 않고 false(닫기 취소)를 돌려줍니다', async () => {
    const { calls } = await openTwo();
    const seen: string[][] = [];
    registerCloseGuard(async (tabs) => {
      seen.push(tabs.map((tab) => tab.title));
      return false;
    });

    const result = await useDocsStore.getState().prepareWindowClose();

    expect(result).toBe(false);
    expect(seen).toEqual([['a.pdf', 'b.pdf']]);
    expect(calls.filter((call) => call.name === 'saveView')).toHaveLength(0);
  });

  it('가드가 오류를 내면 알림을 남기고 닫지 않습니다', async () => {
    await openTwo();
    registerCloseGuard(async () => {
      throw new Error('대화상자 실패');
    });

    expect(await useDocsStore.getState().prepareWindowClose()).toBe(false);
    expect(useDocsStore.getState().notices[0]).toMatchObject({
      message: '닫기 전 확인에 실패해 닫지 않았습니다. 다시 닫으면 저장하지 않고 닫을 수 있습니다.',
      detail: '대화상자 실패',
    });
  });

  it('탭 닫기도 같은 가드를 그 탭 하나로 거치고, 가드가 막으면 탭을 남깁니다', async () => {
    const { a, b, calls } = await openTwo();
    let allow = false;
    const seen: string[][] = [];
    const guard: CloseGuard = async (tabs) => {
      seen.push(tabs.map((tab) => tab.id));
      return allow;
    };
    const off = registerCloseGuard(guard);

    expect(await useDocsStore.getState().closeTab(b)).toBe(false);
    expect(useDocsStore.getState().tabs.map((tab) => tab.id)).toEqual([a, b]);
    expect(calls.filter((call) => call.name === 'closeDocument')).toHaveLength(0);

    allow = true;
    expect(await useDocsStore.getState().closeTab(b)).toBe(true);
    expect(useDocsStore.getState().tabs.map((tab) => tab.id)).toEqual([a]);
    expect(seen).toEqual([[b], [b]]);

    // 해제하면 다시 묻지 않습니다.
    off();
    expect(await useDocsStore.getState().closeTab(a)).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it('가드가 없으면 같은 틱에서 탭을 목록에서 뺍니다(키보드 포커스 이동용)', async () => {
    const { a, b } = await openTwo();
    const closing = useDocsStore.getState().closeTab(b);
    expect(useDocsStore.getState().tabs.map((tab) => tab.id)).toEqual([a]);
    expect(useDocsStore.getState().activeTabId).toBe(a);
    await closing;
  });
});
