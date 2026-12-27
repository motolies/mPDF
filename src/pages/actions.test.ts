import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { createRecordingHandle, installViewerHandle, resetViewerDouble } from '../chrome/testing/viewer-double';
import { IpcFailure, setBackend, type Annotation, type Backend, type DocState, type PageEdit } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { isSplit, setActivePane, toggleSplit } from '../viewer/panes';
import { DEFAULT_STYLES } from '../store/annot-styles';
import { resetAnnotStore, useAnnotStore } from '../store/annots';
import { resetBookmarkStore, useBookmarkStore } from '../store/bookmarks';
import { resetCloseGuards } from '../store/close-guard';
import { resetDocViewStore } from '../store/doc-view';
import { resetDocsStore, useDocsStore } from '../store/docs';
import { createMemoryStorage, setPrefStorage } from '../store/prefs';
import {
  applyPageEditsFlow,
  confirmCloseOverview,
  dirtyOpenTitles,
  extractToFile,
  installPagesCloseGuard,
  mergeToFile,
  printDocumentFlow,
  resetPagesCloseGuard,
  splitToFolder,
  suggestedFileName,
} from './actions';
import { resetPagesDialogs, settlePagesDialog, usePagesDialogStore, type PagesDialogRequest } from './dialogs';
import { insertBlank, moveItems, rotateItems, toggleDeleteItems } from './edit-model';
import { resetPagesStore, usePagesStore } from './pages-store';

/** 마이크로태스크를 여러 번 돌려 대기 중인 약속을 풉니다. */
async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

/**
 * 시험용 백엔드입니다. 쪽 편집을 기록하고, 적용 뒤의 쪽 수(끼운 빈 쪽 포함)를 쪽 크기 목록에 반영합니다.
 * `file` 은 여는 문서의 파일에 저장돼 있는 문서 상태 묶음입니다.
 */
function setup(overrides: Partial<Backend> = {}, file: DocState | null = null) {
  const mock = createMockBackend();
  const pageCounts = new Map<number, number>();
  const calls = {
    applied: [] as Array<{ docId: number; edit: PageEdit; targetPath: string | undefined; docState: DocState | undefined }>,
    bookmarksWritten: [] as string[],
    printed: [] as number[],
    saved: [] as number[],
  };
  const backend: Backend = {
    ...mock,
    openDocument: async (path) => {
      const info = await mock.openDocument(path);
      pageCounts.set(info.docId, 10);
      return { ...info, pageCount: 10, docState: file };
    },
    pageSizes: async (docId) => Array.from({ length: pageCounts.get(docId) ?? 10 }, () => ({ width: 595, height: 842 })),
    applyPageEdits: async (docId, edit, targetPath, docState) => {
      calls.applied.push({ docId, edit, targetPath, docState });
      const info = await mock.applyPageEdits(docId, edit, targetPath, docState);
      const pageCount = edit.pages.length + (edit.blanks?.length ?? 0);
      pageCounts.set(docId, pageCount);
      return { ...info, pageCount };
    },
    setBookmarks: async (path, list) => {
      calls.bookmarksWritten.push(path);
      return mock.setBookmarks(path, list);
    },
    print: async (docId) => {
      calls.printed.push(docId);
    },
    save: async (docId) => {
      calls.saved.push(docId);
      return mock.save(docId);
    },
    ...overrides,
  };
  setBackend(backend);
  return { backend, calls };
}

/** 문서를 열고 쪽 편집 상태를 준비합니다. */
async function openTab(path = '/책.pdf'): Promise<string> {
  const tabId = (await useDocsStore.getState().openPath(path)) ?? '';
  await flush();
  usePagesStore.getState().ensureTab(tabId, 10, 0);
  return tabId;
}

/** 시험용 주석입니다. */
function annot(id: string): Annotation {
  return {
    id,
    page: 0,
    kind: 'square',
    rect: { left: 10, bottom: 10, right: 60, top: 60 },
    quads: [],
    points: [],
    style: { ...DEFAULT_STYLES.square },
    contents: '',
    textLines: [],
    modified: '',
    foreign: false,
  };
}

/** 대화상자가 뜰 때까지 기다렸다가 `value` 로 답하고, 그 요청을 돌려줍니다. */
async function answer(value: string): Promise<PagesDialogRequest> {
  await vi.waitFor(() => expect(usePagesDialogStore.getState().queue.length).toBeGreaterThan(0));
  const request = usePagesDialogStore.getState().queue.at(-1);
  if (!request) throw new Error('대화상자가 없습니다');
  settlePagesDialog(request.id, value);
  return request;
}

/** 시험용 문서 상태 묶음입니다. 책갈피는 쪽 번호로만 적습니다. */
function docState(pages: number[], rest: Partial<Omit<DocState, 'bookmarks'>> = {}): DocState {
  return { bookmarks: pages.map((page) => ({ page, label: `표시 ${page}`, createdAt: page })), bookPageStart: null, view: null, ...rest };
}

/** 탭의 책갈피 쪽 번호입니다. */
const bookmarkPages = (tabId: string) => useBookmarkStore.getState().tabs.get(tabId)?.list.map((bookmark) => bookmark.page);
/** 탭이 미저장인지 봅니다. */
const isTabDirty = (tabId: string) => useDocsStore.getState().tabs.find((tab) => tab.id === tabId)?.dirty;

/** 탭의 편집 상태입니다. */
const editorOf = (tabId: string) => usePagesStore.getState().tabs.get(tabId);
beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  resetDocsStore();
  resetAnnotStore();
  resetBookmarkStore();
  resetPagesStore();
  resetPagesDialogs();
  resetCloseGuards();
  resetPagesCloseGuard();
  resetViewerDouble();
  resetDocViewStore();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  setBackend(null);
  setPrefStorage(null);
});

describe('쪽 편집 적용', () => {
  it('참고 화면이 활성일 때 적용하면 분할을 닫고 기본 화면의 위치로 옮깁니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    const primary = createRecordingHandle({ page: 3, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 });
    const reference = createRecordingHandle({ ...primary.view, page: 8 });
    installViewerHandle(tabId, primary);
    installViewerHandle(tabId, reference, 'reference');
    toggleSplit(tabId);
    setActivePane(tabId, 'reference');
    usePagesStore.getState().edit(tabId, (state) => moveItems(state, new Set([3]), 0));
    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(true);
    expect(isSplit(tabId)).toBe(false);
    expect(calls.applied[0]?.docState?.view?.page).toBe(0);
    await vi.waitFor(() => expect(primary.calls.at(-1)).toEqual({ method: 'goToPage', args: [0] }));
    expect(reference.calls).toEqual([]);
  });

  it('순서·회전을 적용하면 묻지 않고 파일에 쓰고, 옮긴 책갈피를 함께 기록하고, 현재 쪽을 옮기고, 편집을 새로 시작합니다', async () => {
    const { calls } = setup({}, docState([3, 9], { view: { page: 3, pageOffset: 0.4, savedAt: 1 } }));
    const tabId = await openTab();
    const handle = createRecordingHandle({ page: 3, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 });
    installViewerHandle(tabId, handle);
    const before = Date.now();
    // 3쪽을 맨 앞으로, 9쪽을 오른쪽으로 돌립니다.
    usePagesStore.getState().edit(tabId, (state) => rotateItems(moveItems(state, new Set([3]), 0), new Set([9]), 90));
    const revision = editorOf(tabId)?.revision ?? 0;

    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(true);

    expect(usePagesDialogStore.getState().queue).toHaveLength(0);
    expect(calls.applied).toHaveLength(1);
    expect(calls.applied[0]?.targetPath).toBeUndefined();
    expect(calls.applied[0]?.edit.pages.map((page) => page.source)).toEqual([3, 0, 1, 2, 4, 5, 6, 7, 8, 9]);
    expect(calls.applied[0]?.edit.pages.at(-1)).toEqual({ source: 9, rotateBy: 90 });
    // 빈 쪽이 없으면 지금과 같은 요청입니다(blanks 없음).
    expect(calls.applied[0]?.edit).not.toHaveProperty('blanks');
    // 3쪽 책갈피는 새 0쪽, 9쪽은 그대로 9쪽입니다.
    const written = calls.applied[0]?.docState;
    expect(written?.bookmarks).toEqual([
      { page: 0, label: '표시 3', createdAt: 3 },
      { page: 9, label: '표시 9', createdAt: 9 },
    ]);
    expect(written?.view).toMatchObject({ page: 0, pageOffset: 0 });
    expect(written?.view?.savedAt).toBeGreaterThanOrEqual(before);
    // 파일에 쓴 묶음을 화면 값으로 삼고, 앱 데이터에 책갈피를 따로 쓰지 않습니다.
    expect(bookmarkPages(tabId)).toEqual([0, 9]);
    expect(isTabDirty(tabId)).toBe(false);
    expect(calls.bookmarksWritten).toEqual([]);
    const editor = editorOf(tabId);
    expect(editor?.past).toHaveLength(0);
    expect(editor?.present.items.every((item, index) => item.source === index && item.rotateBy === 0)).toBe(true);
    expect(editor?.revision).toBe(revision + 1);
    expect(editor?.busy).toBe(false);
    // 보던 3쪽은 새 0쪽입니다. 옛 타일을 버린 뒤 이동합니다.
    await vi.waitFor(() => expect(handle.calls.filter((call) => call.method === 'goToPage').at(-1)?.args).toEqual([0]));
    const methods = handle.calls.map((call) => call.method);
    expect(methods.lastIndexOf('invalidate')).toBeLessThan(methods.lastIndexOf('goToPage'));
    expect(methods).toContain('invalidate');
  });

  it('열린 파일에서 쪽을 지우면 먼저 확인하고, 취소하면 아무것도 쓰지 않고 편집을 남깁니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set([1, 2])));

    const pending = applyPageEditsFlow(tabId, 'replace');
    const request = await answer('cancel');
    expect(request).toMatchObject({ kind: 'choice', title: '2쪽을 지웁니다' });
    expect(await pending).toBe(false);
    expect(calls.applied).toHaveLength(0);
    expect(editorOf(tabId)?.present.items.filter((item) => item.deleted)).toHaveLength(2);
    expect(editorOf(tabId)?.busy).toBe(false);
  });

  it('지우기를 확인하면 적용하고, 지운 쪽의 책갈피는 버리고, 탭의 쪽 수가 바뀝니다', async () => {
    const { calls } = setup({}, docState([1, 5]));
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set([1, 2])));

    const pending = applyPageEditsFlow(tabId, 'replace');
    await answer('apply');
    expect(await pending).toBe(true);

    expect(calls.applied[0]?.edit.pages.map((page) => page.source)).toEqual([0, 3, 4, 5, 6, 7, 8, 9]);
    expect(calls.applied[0]?.docState?.bookmarks.map((bookmark) => bookmark.page)).toEqual([3]);
    const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.doc.pageCount).toBe(8);
    expect(tab?.pageSizes).toHaveLength(8);
    expect(editorOf(tabId)?.pageCount).toBe(8);
  });

  it('빈 쪽을 끼우면 결과 쪽 번호와 이웃 쪽 크기로 요청하고, 책갈피·현재 쪽·책 쪽 번호 맞춤을 밀린 번호로 옮깁니다', async () => {
    const { calls } = setup({}, docState([3, 9], { bookPageStart: 2 }));
    const tabId = await openTab();
    const handle = createRecordingHandle({ page: 3, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 });
    installViewerHandle(tabId, handle);
    const sizes = useDocsStore.getState().tabs.find((tab) => tab.id === tabId)?.pageSizes ?? [];
    // 0쪽 뒤와 맨 끝에 빈 쪽을 넣습니다: 0 B 1 2 … 9 B
    usePagesStore.getState().edit(tabId, (state) => insertBlank(state, 0, (source) => sizes[source]));
    usePagesStore.getState().edit(tabId, (state) => insertBlank(state, null, (source) => sizes[source]));

    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(true);

    // 지우는 쪽이 없으므로 묻지 않습니다.
    expect(usePagesDialogStore.getState().queue).toHaveLength(0);
    const edit = calls.applied[0]?.edit;
    expect(edit?.pages.map((page) => page.source)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(edit?.blanks).toEqual([
      { index: 1, width: 595, height: 842 },
      { index: 11, width: 595, height: 842 },
    ]);
    expect(useDocsStore.getState().tabs.find((tab) => tab.id === tabId)?.doc.pageCount).toBe(12);
    expect(calls.applied[0]?.docState?.bookmarks.map((bookmark) => bookmark.page)).toEqual([4, 10]);
    expect(calls.applied[0]?.docState).toMatchObject({ bookPageStart: 3, view: { page: 4, pageOffset: 0 } });
    expect(editorOf(tabId)?.present.items).toHaveLength(12);
    await vi.waitFor(() => expect(handle.calls.filter((call) => call.method === 'goToPage').at(-1)?.args).toEqual([4]));
  });

  it('책 쪽 번호 맞춤의 쪽을 지우면 뒤쪽의 가장 가까운 남은 쪽으로 옮기고, 뒤에 남은 쪽이 없으면 풉니다', async () => {
    let saved = 0;
    const { calls } = setup({ pickSavePath: async () => `/새 책 ${++saved}.pdf` }, docState([], { bookPageStart: 5 }));
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set([4, 5])));
    // 다른 이름으로 적용하면 지우기를 묻지 않습니다.
    expect(await applyPageEditsFlow(tabId, 'save-as')).toBe(true);
    expect(calls.applied[0]?.docState?.bookPageStart).toBe(4);

    // 8쪽(0부터 7)이 남은 문서에서 맞춘 쪽 4부터 끝까지 지우면 뒤에 남은 쪽이 없어 맞춤을 풉니다.
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set([4, 5, 6, 7])));
    expect(await applyPageEditsFlow(tabId, 'save-as')).toBe(true);
    expect(calls.applied[1]?.docState?.bookPageStart).toBeNull();
  });

  it('원래 쪽을 모두 지우면 빈 쪽이 남아도 적용하지 않습니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) =>
      insertBlank(toggleDeleteItems(state, new Set(state.items.map((item) => item.source))), null, () => undefined),
    );

    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(false);
    expect(calls.applied).toHaveLength(0);
  });

  it('모든 쪽을 지우는 편집은 적용하지 않습니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set(state.items.map((item) => item.source))));

    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(false);
    expect(calls.applied).toHaveLength(0);
    expect(editorOf(tabId)?.status?.text).toContain('모든 쪽을 지울 수는 없습니다');
  });

  it('미저장 변경이 있으면 저장할지 묻고, 취소하면 적용하지 않으며, 저장을 고르면 저장한 뒤 적용합니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    const annots = useAnnotStore.getState();
    annots.ensurePage(tabId, 0);
    await flush();
    annots.commit(tabId, [{ type: 'create', annotation: annot('a') }]);
    usePagesStore.getState().edit(tabId, (state) => rotateItems(state, new Set([0]), 90));

    const cancelled = applyPageEditsFlow(tabId, 'replace');
    expect(await answer('')).toMatchObject({ title: '저장하지 않은 변경이 있습니다' });
    expect(await cancelled).toBe(false);
    expect(calls.saved).toHaveLength(0);
    expect(calls.applied).toHaveLength(0);

    const saved = applyPageEditsFlow(tabId, 'replace');
    await answer('save');
    expect(await saved).toBe(true);
    expect(calls.saved).toHaveLength(1);
    expect(calls.applied).toHaveLength(1);
  });

  it('책갈피만 바뀌었어도 묻고, 저장한 뒤의 묶음을 바탕으로 적용합니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    await useBookmarkStore.getState().toggle(tabId, 2);
    expect(isTabDirty(tabId)).toBe(true);
    const original = useAnnotStore.getState().save;
    const save = vi.fn(original);
    useAnnotStore.setState({ save });
    try {
      usePagesStore.getState().edit(tabId, (state) => rotateItems(state, new Set([0]), 90));
      const pending = applyPageEditsFlow(tabId, 'replace');
      const request = await answer('save');
      expect(request).toMatchObject({ paragraphs: expect.arrayContaining([expect.stringContaining('책갈피')]) });
      expect(await pending).toBe(true);
    } finally {
      useAnnotStore.setState({ save: original });
    }
    // 앱이 부르는 저장이므로 `explicit` 을 넘기지 않습니다.
    expect(save.mock.calls).toEqual([[tabId]]);
    expect(calls.saved).toHaveLength(1);
    expect(calls.applied[0]?.docState?.bookmarks.map((bookmark) => bookmark.page)).toEqual([2]);
  });

  it('응답에 묶음이 없으면 옮긴 책갈피를 옛 번호로 되돌리지 않고 미저장으로 남깁니다', async () => {
    setup(
      { applyPageEdits: async (docId, edit) => ({ docId, path: '/책.pdf', pageCount: edit.pages.length, fileSize: 0, recoverableOps: 0 }) },
      docState([3]),
    );
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => moveItems(state, new Set([3]), 0));

    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(true);
    expect(bookmarkPages(tabId)).toEqual([0]);
    expect(isTabDirty(tabId)).toBe(true);
  });

  it('주석을 바꿨다가 되돌린 뒤에는 묻지 않고 남은 연산을 기록해 비운 뒤 적용합니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    const annots = useAnnotStore.getState();
    annots.ensurePage(tabId, 0);
    await flush();
    annots.commit(tabId, [{ type: 'create', annotation: annot('a') }]);
    annots.undo(tabId);
    await flush(20);
    // 사용자가 보기에는 바뀐 것이 없지만(dirty 아님), 코어에는 만들기·지우기 연산이 미저장으로 남아 있습니다.
    expect(useAnnotStore.getState().tabs.get(tabId)?.dirty).toBe(false);
    usePagesStore.getState().edit(tabId, (state) => rotateItems(state, new Set([0]), 90));

    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(true);

    expect(usePagesDialogStore.getState().queue).toHaveLength(0);
    expect(calls.saved).toHaveLength(1);
    expect(calls.applied).toHaveLength(1);
    expect(useDocsStore.getState().notices).toHaveLength(0);
  });

  it('다른 이름으로 적용하면 새 경로에 쓰고, 지우기 확인 없이, 옮긴 책갈피는 새 파일을 쓸 때 함께 기록합니다', async () => {
    const { calls } = setup({ pickSavePath: async () => '/새 책.pdf' }, docState([4]));
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set([0])));

    expect(await applyPageEditsFlow(tabId, 'save-as')).toBe(true);

    expect(usePagesDialogStore.getState().queue).toHaveLength(0);
    expect(calls.applied[0]?.targetPath).toBe('/새 책.pdf');
    expect(calls.applied[0]?.docState?.bookmarks.map((bookmark) => bookmark.page)).toEqual([3]);
    expect(bookmarkPages(tabId)).toEqual([3]);
    expect(isTabDirty(tabId)).toBe(false);
    const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.doc.path).toBe('/새 책.pdf');
    expect(tab?.title).toBe('새 책.pdf');
  });

  it('탭 갱신이 실패해도 적용은 성공으로 끝내고, 화면 값은 파일에 쓴 묶음으로 맞춥니다', async () => {
    const { backend, calls } = setup({ pickSavePath: async () => '/새 책.pdf' }, docState([4]));
    let failSizes = false;
    setBackend({
      ...backend,
      pageSizes: async (docId) => {
        if (failSizes) throw new Error('쪽 크기를 읽을 수 없음');
        return backend.pageSizes(docId);
      },
    });
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set([0])));
    failSizes = true;

    expect(await applyPageEditsFlow(tabId, 'save-as')).toBe(true);

    expect(useDocsStore.getState().notices.some((notice) => notice.message.includes('쪽 정보를 다시 읽지 못했습니다'))).toBe(true);
    expect(calls.applied[0]?.docState?.bookmarks.map((bookmark) => bookmark.page)).toEqual([3]);
    expect(bookmarkPages(tabId)).toEqual([3]);
    expect(isTabDirty(tabId)).toBe(false);
  });

  it('다른 이름으로 적용에서 저장 대화상자를 취소하면 아무것도 하지 않습니다', async () => {
    const { calls } = setup({ pickSavePath: async () => null });
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => rotateItems(state, new Set([0]), 90));

    expect(await applyPageEditsFlow(tabId, 'save-as')).toBe(false);
    expect(calls.applied).toHaveLength(0);
    expect(editorOf(tabId)?.past).toHaveLength(1);
  });

  it('다른 탭에서 열려 있는 파일에는 다른 이름으로 적용하지 않습니다', async () => {
    const { calls } = setup({ pickSavePath: async () => '/다른.pdf' });
    await useDocsStore.getState().openPath('/다른.pdf');
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => rotateItems(state, new Set([0]), 90));

    expect(await applyPageEditsFlow(tabId, 'save-as')).toBe(false);
    expect(calls.applied).toHaveLength(0);
    expect(useDocsStore.getState().notices.at(-1)?.message).toContain('다른 탭에서 열려 있는 파일');
  });

  it('백엔드가 거절하면 알림을 띄우고 편집 상태를 그대로 둡니다', async () => {
    setup(
      {
        applyPageEdits: async () => {
          throw new Error('디스크가 가득 찼습니다');
        },
      },
      docState([5]),
    );
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => rotateItems(state, new Set([2]), 90));

    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(false);
    expect(useDocsStore.getState().notices.at(-1)).toMatchObject({
      message: expect.stringContaining('쪽 편집을 적용하지 못했습니다'),
      detail: '디스크가 가득 찼습니다',
    });
    expect(editorOf(tabId)?.present.items[2]?.rotateBy).toBe(90);
    expect(editorOf(tabId)?.busy).toBe(false);
    expect(editorOf(tabId)?.progress).toBeNull();
    expect(bookmarkPages(tabId)).toEqual([5]);
    expect(isTabDirty(tabId)).toBe(false);
  });

  it('묻는 동안에는 진행 문구를 띄우지 않고, 파일에 쓰는 동안에만 띄웁니다', async () => {
    let release: () => void = () => {};
    const progressDuringWrite: Array<string | null> = [];
    setup({
      applyPageEdits: async (docId, edit) => {
        progressDuringWrite.push(editorOf(useDocsStore.getState().tabs[0]?.id ?? '')?.progress ?? null);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { docId, path: '/책.pdf', pageCount: edit.pages.length, fileSize: 0, recoverableOps: 0 };
      },
    });
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set([0])));

    const pending = applyPageEditsFlow(tabId, 'replace');
    await vi.waitFor(() => expect(usePagesDialogStore.getState().queue).toHaveLength(1));
    expect(editorOf(tabId)).toMatchObject({ busy: true, progress: null });
    await answer('apply');
    await vi.waitFor(() => expect(progressDuringWrite).toHaveLength(1));
    expect(progressDuringWrite[0]).toBe('쪽 편집을 적용하는 중…');
    release();
    expect(await pending).toBe(true);
    expect(editorOf(tabId)).toMatchObject({ busy: false, progress: null });
  });
});

describe('개요 닫기 확인', () => {
  it('편집이 없으면 묻지 않고 닫고, 있으면 묻고 버리기를 고르면 되돌린 뒤 닫습니다', async () => {
    setup();
    const tabId = await openTab();
    expect(await confirmCloseOverview(tabId)).toBe('close');

    usePagesStore.getState().edit(tabId, (state) => rotateItems(state, new Set([0]), 90));
    const stay = confirmCloseOverview(tabId);
    await answer('cancel');
    expect(await stay).toBe('stay');
    expect(editorOf(tabId)?.past).toHaveLength(1);

    const discard = confirmCloseOverview(tabId);
    await answer('discard');
    expect(await discard).toBe('close');
    expect(editorOf(tabId)?.present.items[0]?.rotateBy).toBe(0);
  });

  it('적용하고 닫기를 고르면 적용에 성공했을 때만 닫습니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => rotateItems(state, new Set([0]), 90));

    const closing = confirmCloseOverview(tabId);
    await answer('apply');
    expect(await closing).toBe('close');
    expect(calls.applied).toHaveLength(1);
  });

  it('적용하지 않은 편집이 있는 탭을 닫으려 하면 가드가 묻고, 취소하면 닫지 않습니다', async () => {
    setup();
    installPagesCloseGuard();
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set([0])));

    const cancelled = useDocsStore.getState().closeTab(tabId);
    expect(await answer('cancel')).toMatchObject({ list: ['책.pdf'] });
    expect(await cancelled).toBe(false);

    const discarded = useDocsStore.getState().closeTab(tabId);
    await answer('discard');
    expect(await discarded).toBe(true);
    await flush();
    expect(usePagesStore.getState().tabs.has(tabId)).toBe(false);
  });
});

describe('인쇄', () => {
  it('미저장 주석이 없으면 바로 인쇄합니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    await printDocumentFlow(tabId);
    expect(calls.printed).toEqual([1]);
    expect(usePagesDialogStore.getState().queue).toHaveLength(0);
  });

  it('책갈피만 바뀌었으면 인쇄물에 나오지 않으므로 묻지 않고 인쇄합니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    await useBookmarkStore.getState().toggle(tabId, 2);
    expect(isTabDirty(tabId)).toBe(true);
    await printDocumentFlow(tabId);
    expect(calls.printed).toEqual([1]);
    expect(usePagesDialogStore.getState().queue).toHaveLength(0);
  });

  it('미저장 주석이 있으면 저장하고 인쇄·저장하지 않고 인쇄·취소 중에서 고릅니다', async () => {
    const { calls } = setup();
    const tabId = await openTab();
    const annots = useAnnotStore.getState();
    annots.ensurePage(tabId, 0);
    await flush();
    annots.commit(tabId, [{ type: 'create', annotation: annot('a') }]);

    const cancelled = printDocumentFlow(tabId);
    await answer('');
    await cancelled;
    expect(calls.printed).toHaveLength(0);

    const unsaved = printDocumentFlow(tabId);
    await answer('print');
    await unsaved;
    expect(calls.printed).toHaveLength(1);
    expect(calls.saved).toHaveLength(0);

    const saved = printDocumentFlow(tabId);
    await answer('save');
    await saved;
    expect(calls.saved).toHaveLength(1);
    expect(calls.printed).toHaveLength(2);
  });

  it('인쇄에 실패하면 알림을 띄웁니다', async () => {
    setup({
      print: async () => {
        throw new Error('프린터 없음');
      },
    });
    const tabId = await openTab();
    await printDocumentFlow(tabId);
    expect(useDocsStore.getState().notices.at(-1)).toMatchObject({ message: '인쇄하지 못했습니다: 책.pdf', detail: '프린터 없음' });
  });
});

describe('나누기·합치기', () => {
  it('쪽 범위를 새 파일로 쓰고, 저장 대화상자의 기본 이름은 "원래 이름-발췌" 입니다', async () => {
    const extracted: unknown[] = [];
    const suggested: string[] = [];
    setup({
      pickSavePath: async (name) => {
        suggested.push(name);
        return '/발췌.pdf';
      },
      extractPages: async (docId, ranges, target) => {
        extracted.push({ docId, ranges, target });
        return 3;
      },
    });
    const tabId = await openTab();
    const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
    if (!tab) throw new Error('탭이 없습니다');

    const result = await extractToFile(tab, [{ first: 0, last: 2 }]);
    expect(result).toEqual({ status: 'done', paths: ['/발췌.pdf'], pageCount: 3 });
    expect(suggested).toEqual(['책-발췌.pdf']);
    expect(extracted).toEqual([{ docId: tab.doc.docId, ranges: [{ first: 0, last: 2 }], target: '/발췌.pdf' }]);
    expect(suggestedFileName('C:\\문서\\보고서.PDF', '편집')).toBe('보고서-편집.pdf');
  });

  it('저장 대화상자를 취소하면 취소, 지금 파일을 고르거나 백엔드가 거절하면 오류입니다', async () => {
    let target: string | null = null;
    setup({
      pickSavePath: async () => target,
      extractPages: async () => {
        throw new IpcFailure('permission-denied', '쓸 수 없는 폴더입니다');
      },
    });
    const tabId = await openTab();
    const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
    if (!tab) throw new Error('탭이 없습니다');

    expect(await extractToFile(tab, [{ first: 0, last: 0 }])).toEqual({ status: 'cancelled' });
    target = '/책.pdf';
    expect(await extractToFile(tab, [{ first: 0, last: 0 }])).toMatchObject({ status: 'error' });
    target = '/다른.pdf';
    // 백엔드 원문 대신 오류 종류에 맞춘 사용자 문구를 돌려줍니다.
    expect(await extractToFile(tab, [{ first: 0, last: 0 }])).toEqual({
      status: 'error',
      message: '고른 위치에 쓸 권한이 없습니다. 다른 폴더를 골라 주세요.',
    });
  });

  it('합치기 안내에는 미저장 주석이 있는 문서만 넣고, 책갈피만 바뀐 문서는 넣지 않습니다', async () => {
    setup();
    const bookmarkOnly = await openTab('/책갈피.pdf');
    await useBookmarkStore.getState().toggle(bookmarkOnly, 2);
    expect(isTabDirty(bookmarkOnly)).toBe(true);
    const annotated = await openTab('/주석.pdf');
    const annots = useAnnotStore.getState();
    annots.ensurePage(annotated, 0);
    await flush();
    annots.commit(annotated, [{ type: 'create', annotation: annot('a') }]);
    expect(dirtyOpenTitles(['/책갈피.pdf', '/주석.pdf'])).toEqual(['주석.pdf']);
  });

  it('N쪽씩 나누면 고른 폴더에 원래 이름으로 만든 파일 경로를 돌려줍니다', async () => {
    setup({ pickFolder: async () => '/나눔' });
    const tabId = await openTab();
    const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
    if (!tab) throw new Error('탭이 없습니다');

    const result = await splitToFolder(tab, 20);
    expect(result).toMatchObject({ status: 'done', paths: ['/나눔/책-001.pdf', '/나눔/책-002.pdf'] });
  });

  it('합치기는 둘 이상의 파일을 받고, 원본이나 열린 문서의 파일에는 쓰지 않습니다', async () => {
    let target = '/합침.pdf';
    const merged: unknown[] = [];
    setup({
      pickSavePath: async () => target,
      mergeFiles: async (paths, path) => {
        merged.push({ paths, path });
        return 12;
      },
    });
    await openTab('/열림.pdf');

    expect(await mergeToFile(['/a.pdf'])).toMatchObject({ status: 'error' });
    expect(await mergeToFile(['/a.pdf', '/b.pdf'])).toEqual({ status: 'done', paths: ['/합침.pdf'], pageCount: 12 });
    expect(merged).toEqual([{ paths: ['/a.pdf', '/b.pdf'], path: '/합침.pdf' }]);
    target = '/A.pdf';
    expect(await mergeToFile(['/a.pdf', '/b.pdf'])).toMatchObject({ status: 'error', message: expect.stringContaining('합칠 파일 중 하나') });
    target = '/열림.pdf';
    expect(await mergeToFile(['/a.pdf', '/b.pdf'])).toMatchObject({ status: 'error', message: expect.stringContaining('열려 있는 문서') });
    expect(merged).toHaveLength(1);
  });
});
