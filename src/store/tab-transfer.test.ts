import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { createRecordingHandle, installViewerHandle, resetViewerDouble } from '../chrome/testing/viewer-double';
import { setBackend, type Annotation, type Backend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { isSplit, setActivePane, toggleSplit } from '../viewer/panes';
import { hasUnsavedAnnotationOps, resetAnnotStore, useAnnotStore } from './annots';
import { resetBookmarkStore, useBookmarkStore } from './bookmarks';
import { registerCloseGuard, resetCloseGuards } from './close-guard';
import { hasPendingDocState, resetDocStateStore } from './doc-state';
import { docViewOf, resetDocViewStore, useDocViewStore } from './doc-view';
import { isWindowClosing, resetDocsStore, useDocsStore } from './docs';
import { goBack, jumpTo, navHistoryOf, resetNavHistory } from './nav-history';
import { createMemoryStorage, setPrefStorage } from './prefs';
import { exportTab, isTabSettled, parseTabTransfer, settleTab, type TabTransfer } from './tab-transfer';

const calls: Array<{ name: string; args: unknown[] }> = [];
let backend: Backend;

/** 부른 순서를 기록하는 목 백엔드를 끼웁니다. */
function install(overrides: Partial<Backend> = {}): void {
  const base = { ...createMockBackend(), ...overrides };
  backend = Object.fromEntries(
    Object.entries(base).map(([name, fn]) => [
      name,
      (...args: unknown[]) => {
        calls.push({ name, args });
        return (fn as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as Backend;
  setBackend(backend);
}

const names = () => calls.map((call) => call.name);

/** 스토어를 모두 비웁니다. 백엔드(문서 세션)는 그대로라, 이어서 받으면 다른 창이 받은 것과 같습니다. */
function resetStores(): void {
  resetDocsStore();
  resetBookmarkStore();
  resetDocViewStore();
  resetDocStateStore();
  resetNavHistory();
  resetAnnotStore();
}

/** 견본 사각형 주석입니다. */
function square(id: string, page = 0): Annotation {
  return {
    id,
    page,
    kind: 'square',
    rect: { left: 10, bottom: 10, right: 50, top: 50 },
    quads: [],
    points: [],
    contents: '',
    textLines: [],
    style: { color: '#e03131', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 12 },
    modified: '2026-12-24T00:00:00Z',
    foreign: false,
  };
}

/** 탭을 준비해 JSON 으로 꺼냅니다. */
async function pack(tabId: string, activate = true): Promise<string> {
  expect(await settleTab(tabId)).toBe(true);
  expect(isTabSettled(tabId)).toBe(true);
  return JSON.stringify(exportTab(tabId, activate));
}

/** 탭을 꺼내 스토어를 비운 뒤(다른 창) 받아 확정까지 마칩니다. 새 탭 id 를 돌려줍니다. */
async function moveToOtherWindow(tabId: string, change: (transfer: TabTransfer) => void = () => {}): Promise<string> {
  const transfer = parseTabTransfer(await pack(tabId));
  change(transfer);
  resetStores();
  resetViewerDouble();
  calls.length = 0;
  const next = useDocsStore.getState().adoptTab(transfer);
  useDocsStore.getState().setTabMoving(next, false);
  return next;
}

/** 문서를 열고 첫 쪽의 주석을 읽습니다. */
async function openWithAnnots(path = '/a.pdf'): Promise<string> {
  const tabId = (await useDocsStore.getState().openPath(path)) ?? '';
  useAnnotStore.getState().ensurePage(tabId, 0);
  await vi.waitFor(() => expect(annots(tabId).byPage.has(0)).toBe(true));
  return tabId;
}

const annots = (tabId: string) => useAnnotStore.getState().tabs.get(tabId)!;
const idsOn = (tabId: string, page = 0) => annots(tabId).byPage.get(page)?.map((annotation) => annotation.id);
const tabOf = (tabId: string) => useDocsStore.getState().tabs.find((tab) => tab.id === tabId)!;

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  calls.length = 0;
  install();
  resetCloseGuards();
  resetStores();
  resetViewerDouble();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  resetStores();
  resetCloseGuards();
  setBackend(null);
  setPrefStorage(null);
  vi.restoreAllMocks();
});

describe('주석', () => {
  it('미저장 연산·실행 취소·다시 실행·미저장 표시가 그대로 가고, 받은 창에서 되돌리면 올바른 연산을 보냅니다', async () => {
    const tabId = await openWithAnnots();
    const store = useAnnotStore.getState();
    store.commit(tabId, [{ type: 'create', annotation: square('one') }]);
    store.commit(tabId, [{ type: 'create', annotation: square('two') }]);
    store.undo(tabId);

    const moved = await moveToOtherWindow(tabId);
    expect(idsOn(moved)).toEqual(['mock-square', 'one']);
    expect(annots(moved)).toMatchObject({ canUndo: true, canRedo: true, dirty: true, saving: false });
    expect(tabOf(moved).dirty).toBe(true);
    // 받는 동안 문서를 다시 열거나 이미 보낸 연산을 또 보내지 않습니다.
    expect(names()).not.toEqual(expect.arrayContaining(['openDocument']));
    expect(names()).not.toContain('applyAnnotationOps');
    expect(names()).not.toContain('listAnnotations');

    useAnnotStore.getState().redo(moved);
    useAnnotStore.getState().undo(moved);
    useAnnotStore.getState().undo(moved);
    expect(idsOn(moved)).toEqual(['mock-square']);
    expect(annots(moved).dirty).toBe(false);
    await vi.waitFor(() => expect(names().filter((name) => name === 'applyAnnotationOps')).toHaveLength(3));
    expect(calls.filter((call) => call.name === 'applyAnnotationOps').map((call) => call.args[1])).toMatchObject([
      [{ type: 'create', annotation: { id: 'two' } }],
      [{ type: 'delete', id: 'two' }],
      [{ type: 'delete', id: 'one' }],
    ]);
  });

  it('받은 창에서 저장하면 보낸 창의 주석까지 파일에 들어갑니다', async () => {
    const tabId = await openWithAnnots();
    useAnnotStore.getState().commit(tabId, [{ type: 'create', annotation: square('one') }]);
    const moved = await moveToOtherWindow(tabId);
    expect(await useAnnotStore.getState().save(moved)).toBe(true);
    expect(tabOf(moved).dirty).toBe(false);
    const { annotations } = await backend.listAnnotations(tabOf(moved).doc.docId, 0, 1);
    expect(annotations.map((annotation) => annotation.id)).toEqual(['mock-square', 'one']);
  });

  it('저장한 자리를 기억해, 되돌리면 미저장이 되고 다시 실행하면 풀립니다', async () => {
    const tabId = await openWithAnnots();
    useAnnotStore.getState().commit(tabId, [{ type: 'create', annotation: square('one') }]);
    await useAnnotStore.getState().save(tabId);
    const moved = await moveToOtherWindow(tabId);
    expect(annots(moved).dirty).toBe(false);
    useAnnotStore.getState().undo(moved);
    expect(annots(moved).dirty).toBe(true);
    useAnnotStore.getState().redo(moved);
    expect(annots(moved).dirty).toBe(false);
  });

  it('실행 취소 단계 번호가 받는 창의 것과 겹치지 않아, 지워진 저장 시점과 새 단계를 혼동하지 않습니다', async () => {
    const tabId = await openWithAnnots();
    const store = useAnnotStore.getState();
    store.commit(tabId, [{ type: 'create', annotation: square('one') }]);
    await store.save(tabId);
    store.undo(tabId);
    store.commit(tabId, [{ type: 'create', annotation: square('two') }]);
    const transfer = parseTabTransfer(await pack(tabId));
    const saved = transfer.stores.annots.savedPosition;
    expect(transfer.stores.annots.undo.map((entry) => entry.id)).not.toContain(saved);

    // 저장 시점의 옛 번호가 받는 창이 다음에 매길 번호와 같아지는 경우입니다.
    const next = Number(transfer.stores.annots.undo.at(-1)!.id.slice(1)) + 1;
    transfer.stores.annots.savedPosition = `h${next}`;
    resetStores();
    const moved = useDocsStore.getState().adoptTab(transfer);
    useDocsStore.getState().setTabMoving(moved, false);
    for (let i = 0; i < 4; i += 1) {
      useAnnotStore.getState().commit(moved, [{ type: 'create', annotation: square(`more-${i}`) }]);
      expect(annots(moved).dirty).toBe(true);
    }
  });

  it('되살린 연산(저장 시점 없음)도 미저장으로 남고, 복구를 다시 묻지 않습니다', async () => {
    const tabId = await openWithAnnots();
    backend.takeRecoveredOps = async () => ({ ops: [{ type: 'create', annotation: square('lost') }], docState: null });
    await useAnnotStore.getState().resolveRecovery(tabId, true);
    const moved = await moveToOtherWindow(tabId, (transfer) => {
      transfer.doc.recoverableOps = 3;
    });
    expect(idsOn(moved)).toEqual(['mock-square', 'lost']);
    expect(annots(moved).dirty).toBe(true);
    expect(tabOf(moved).doc.recoverableOps).toBe(0);
    expect(useAnnotStore.getState().recovery).toEqual([]);
  });

  it('코어가 아직 받지 않은 연산이 있으면 기다리고, 받지 못하면 넘기지 않게 합니다', async () => {
    const tabId = await openWithAnnots();
    let accept: () => void = () => {};
    backend.applyAnnotationOps = () => new Promise((resolve) => (accept = resolve));
    useAnnotStore.getState().commit(tabId, [{ type: 'create', annotation: square('one') }]);
    expect(isTabSettled(tabId)).toBe(false);
    const settled = settleTab(tabId);
    accept();
    expect(await settled).toBe(true);
    expect(isTabSettled(tabId)).toBe(true);

    vi.useFakeTimers();
    backend.applyAnnotationOps = async () => {
      throw new Error('ipc 끊김');
    };
    useAnnotStore.getState().commit(tabId, [{ type: 'create', annotation: square('two') }]);
    expect(await settleTab(tabId)).toBe(false);
  });

  it('주석 목록의 검색 조건이 그대로 가고, 조건이 없던 탭에는 만들지 않습니다', async () => {
    const tabId = await openWithAnnots();
    const filter = { query: '단원 2', kinds: new Set(['note'] as const), colors: new Set(['#ffd400']) };
    useAnnotStore.getState().setListFilter(tabId, filter);
    const moved = await moveToOtherWindow(tabId);
    expect(useAnnotStore.getState().listFilters.get(moved)).toEqual(filter);

    resetStores();
    const plain = await moveToOtherWindow(await openWithAnnots('/b.pdf'));
    expect(useAnnotStore.getState().listFilters.has(plain)).toBe(false);
  });
});

describe('책갈피와 문서 상태 묶음', () => {
  it('저장하지 않은 책갈피가 미저장인 채로 가고, 앱 데이터를 읽거나 다시 보내지 않으며, 저장하면 파일에 들어갑니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    await useBookmarkStore.getState().toggle(tabId, 3);
    await useBookmarkStore.getState().rename(tabId, 3, '셋째');
    useDocViewStore.getState().setBookPageStart(tabId, 2);

    const moved = await moveToOtherWindow(tabId);
    expect(useBookmarkStore.getState().tabs.get(moved)).toMatchObject({ loaded: true, list: [{ page: 3, label: '셋째' }] });
    expect(docViewOf(moved).bookPageStart).toBe(2);
    expect(tabOf(moved).dirty).toBe(true);
    expect(hasPendingDocState(moved)).toBe(true);
    expect(names()).toEqual([]);

    expect(await useAnnotStore.getState().save(moved)).toBe(true);
    expect(tabOf(moved).dirty).toBe(false);
    expect(tabOf(moved).doc.docState).toMatchObject({ bookmarks: [{ page: 3, label: '셋째' }], bookPageStart: 2 });
  });

  it('보낸 묶음과 파일에 쓴 묶음의 번호를 이어 가, 달았다가 지워 미저장이 아니어도 코어에 남은 것을 압니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    await useBookmarkStore.getState().toggle(tabId, 3);
    await useBookmarkStore.getState().toggle(tabId, 3);
    const transfer = parseTabTransfer(await pack(tabId));
    expect(transfer.stores.docState).toMatchObject({ seq: 2, savedSeq: 0 });

    const moved = await moveToOtherWindow(tabId);
    expect(tabOf(moved).dirty).toBe(false);
    expect(hasUnsavedAnnotationOps(moved)).toBe(true);
    await useAnnotStore.getState().save(moved);
    expect(hasUnsavedAnnotationOps(moved)).toBe(false);
  });

  it('PDF로 옮기지 않은 옛 책갈피도 이어 가, 받은 창에서 저장하면 앱 데이터에서 지웁니다', async () => {
    await backend.setBookmarks('/a.pdf', [{ page: 5, label: '옛', createdAt: 1 }]);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const moved = await moveToOtherWindow(tabId);
    expect(tabOf(moved).dirty).toBe(false);
    await useAnnotStore.getState().save(moved, { explicit: true });
    await vi.waitFor(async () => expect(await backend.bookmarks('/a.pdf')).toEqual([]));
    expect(tabOf(moved).doc.docState?.bookmarks).toMatchObject([{ page: 5, label: '옛' }]);
  });
});

describe('보기와 이동 기록', () => {
  it('참고 화면을 쓰던 탭을 다른 창으로 옮기면 기본 화면의 위치와 기록만 복원합니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf'))!;
    const primary = createRecordingHandle({ page: 3, pageOffset: 0.2, zoomMode: 'custom', zoom: 1.5 });
    installViewerHandle(tabId, primary);
    jumpTo(tabId, 17);
    primary.view = { ...primary.view, page: 17 };
    toggleSplit(tabId);
    installViewerHandle(tabId, createRecordingHandle({ ...primary.view, page: 28, zoom: 2 }), 'reference');
    setActivePane(tabId, 'reference');
    jumpTo(tabId, 39);
    const moved = await moveToOtherWindow(tabId);
    expect(isSplit(moved)).toBe(false);
    expect(useDocsStore.getState().initialViews[moved]).toEqual(primary.view);
    const handle = createRecordingHandle();
    installViewerHandle(moved, handle);
    expect(goBack(moved)).toBe(true);
    expect(handle.calls.at(-1)?.args).toEqual([{ ...primary.view, page: 3 }]);
    expect(goBack(moved)).toBe(false);
  });

  it('보기 회전·책 설정·읽던 자리·이동 기록이 그대로 갑니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const view = { page: 20, pageOffset: 0.4, zoomMode: 'custom', zoom: 1.7 } as const;
    installViewerHandle(tabId, createRecordingHandle(view));
    useDocViewStore.getState().rotateView(tabId, 90);
    useDocViewStore.getState().setLayoutMode(tabId, 'spread');
    jumpTo(tabId, 30);

    const moved = await moveToOtherWindow(tabId);
    expect(docViewOf(moved)).toMatchObject({ viewRotation: 90, layoutMode: 'spread' });
    expect(useDocsStore.getState().initialViews[moved]).toEqual(view);
    expect(names()).not.toContain('docSettings');
    expect(navHistoryOf(moved)).toEqual({ canBack: true, canForward: false });
    const handle = createRecordingHandle();
    installViewerHandle(moved, handle);
    goBack(moved);
    expect(handle.calls.at(-1)).toEqual({ method: 'restoreView', args: [view] });
  });
});

describe('adoptTab·releaseTab', () => {
  it('정한 자리에 넣고, 합칠 때는 보던 탭을 그대로 두며, 같은 문서나 닫는 창은 거절합니다', async () => {
    const other = (await useDocsStore.getState().openPath('/c.pdf')) ?? '';
    const transfer = parseTabTransfer(await pack(other, false));
    resetStores();
    // 빈 창이면 합치기여도 받은 탭을 보입니다.
    const docs = useDocsStore.getState();
    const alone = docs.adoptTab(transfer);
    expect(useDocsStore.getState().activeTabId).toBe(alone);
    expect(() => docs.adoptTab(transfer)).toThrow('이미 이 창에 있는');

    resetStores();
    const a = await docs.openPath('/a.pdf');
    const b = await docs.openPath('/b.pdf');
    const c = docs.adoptTab(transfer, 1);
    expect(useDocsStore.getState().tabs.map((tab) => tab.id)).toEqual([a, c, b]);
    expect(useDocsStore.getState().activeTabId).toBe(b);
    docs.releaseTab(c);
    docs.adoptTab({ ...transfer, activate: true });
    expect(tabOf(useDocsStore.getState().activeTabId!).title).toBe('c.pdf');
  });

  it('releaseTab 은 세션을 닫지도 자리를 저장하지도 않고 딸린 상태만 치웁니다', async () => {
    vi.useFakeTimers();
    const docs = useDocsStore.getState();
    const a = (await docs.openPath('/a.pdf')) ?? '';
    const b = (await docs.openPath('/b.pdf')) ?? '';
    installViewerHandle(b, createRecordingHandle());
    useAnnotStore.getState().commit(b, [{ type: 'create', annotation: square('one') }]);
    await settleTab(b);
    docs.scheduleViewSave(b);
    calls.length = 0;

    docs.releaseTab(b);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(names()).toEqual([]);
    expect(useDocsStore.getState()).toMatchObject({ activeTabId: a, movingTabs: new Set() });
    expect(useAnnotStore.getState().tabs.has(b)).toBe(false);
    expect(useBookmarkStore.getState().tabs.has(b)).toBe(false);
    expect(useDocViewStore.getState().tabs.has(b)).toBe(false);
  });

  it('옮기는 중인 탭은 편집·저장·닫기를 받지 않고, 풀면 다시 받습니다', async () => {
    const tabId = await openWithAnnots();
    const docs = useDocsStore.getState();
    const store = useAnnotStore.getState();
    store.commit(tabId, [{ type: 'create', annotation: square('one') }]);
    await settleTab(tabId);
    docs.setTabMoving(tabId, true);
    calls.length = 0;

    store.commit(tabId, [{ type: 'create', annotation: square('two') }]);
    store.undo(tabId);
    store.redo(tabId);
    await useBookmarkStore.getState().toggle(tabId, 3);
    useDocViewStore.getState().rotateView(tabId, 90);
    useDocViewStore.getState().setBookPageStart(tabId, 2);
    useDocViewStore.getState().setLayoutMode(tabId, 'single');
    expect(await store.save(tabId)).toBe(false);
    expect(await store.saveAs(tabId)).toBe(false);
    expect(await docs.closeTab(tabId)).toBe(false);
    expect(names()).toEqual([]);
    expect(idsOn(tabId)).toEqual(['mock-square', 'one']);
    expect(useBookmarkStore.getState().tabs.get(tabId)?.list).toEqual([]);
    expect(docViewOf(tabId)).toMatchObject({ viewRotation: 0, bookPageStart: null, layoutMode: 'continuous' });

    docs.setTabMoving(tabId, false);
    store.undo(tabId);
    expect(idsOn(tabId)).toEqual(['mock-square']);
  });
});

describe('옮기는 중의 창 닫기', () => {
  it('결과를 기다린 뒤 닫아, 넘어간 탭의 세션은 닫지 않습니다', async () => {
    const docs = useDocsStore.getState();
    await docs.openPath('/a.pdf');
    const b = (await docs.openPath('/b.pdf')) ?? '';
    docs.setTabMoving(b, true);
    const guard = vi.fn(async () => true);
    registerCloseGuard(guard);
    calls.length = 0;

    const closing = docs.prepareWindowClose();
    await Promise.resolve();
    expect(guard).not.toHaveBeenCalled();
    expect(isWindowClosing()).toBe(true);
    docs.releaseTab(b);
    expect(await closing).toBe(true);
    expect(calls.filter((call) => call.name === 'closeDocument')).toHaveLength(1);
  });

  it('셸이 세션 닫기를 거절해도(다른 창의 문서) 창 닫기는 계속합니다', async () => {
    await useDocsStore.getState().openPaths(['/a.pdf', '/b.pdf']);
    const close = vi.fn(() => Promise.reject(new Error('다른 창이 쓰는 문서입니다')));
    backend.closeDocument = close;
    expect(await useDocsStore.getState().prepareWindowClose()).toBe(true);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('닫는 중에는 탭을 받지 않고, 취소하면 다시 받습니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/c.pdf')) ?? '';
    const transfer = parseTabTransfer(await pack(tabId));
    resetStores();
    let answer: (ok: boolean) => void = () => {};
    registerCloseGuard(() => new Promise((resolve) => (answer = resolve)));
    const closing = useDocsStore.getState().prepareWindowClose();
    expect(() => useDocsStore.getState().adoptTab(transfer)).toThrow('닫는 중');
    answer(false);
    expect(await closing).toBe(false);
    expect(useDocsStore.getState().adoptTab(transfer)).toBeTruthy();
  });

  it('결과가 끝내 오지 않으면 상한 뒤에 닫되, 누구의 것인지 모르는 세션은 닫지 않습니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    useDocsStore.getState().setTabMoving(tabId, true);
    calls.length = 0;
    vi.useFakeTimers();
    const closing = useDocsStore.getState().prepareWindowClose();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await closing).toBe(true);
    expect(names()).not.toContain('closeDocument');
  });
});

describe('parseTabTransfer', () => {
  it('모르는 모양은 던집니다', () => {
    for (const payload of ['null', '{}', '{"version":2,"doc":{},"stores":{}}', '깨짐']) expect(() => parseTabTransfer(payload)).toThrow();
  });
});
