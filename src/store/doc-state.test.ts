import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { createRecordingHandle, installViewerHandle, resetViewerDouble } from '../chrome/testing/viewer-double';
import { EMPTY_DOC_SETTINGS, setBackend, type Backend, type Bookmark, type DocState, type SavedView } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { setActivePane, toggleSplit } from '../viewer/panes';
import { hasUnsavedAnnotationOps, resetAnnotStore, useAnnotStore } from './annots';
import { useBookmarkStore } from './bookmarks';
import { adoptWrittenDocState, currentDocState } from './doc-state';
import { docViewOf, useDocViewStore } from './doc-view';
import { resetDocsStore, useDocsStore } from './docs';
import { createMemoryStorage, setPrefStorage } from './prefs';
import { useSettingsStore } from './settings';

const mark = (page: number, label = ''): Bookmark => ({ page, label, createdAt: 1 });
const view: SavedView = { page: 7, pageOffset: 0.25, zoomMode: 'fit-width', zoom: 1 };
const fileState: DocState = { bookmarks: [mark(3, '3장')], bookPageStart: 2, view: { page: 7, pageOffset: 0.25, savedAt: 1 } };

/** 호출을 기록하는 목 백엔드를 끼웁니다. `file` 은 `/a.pdf` 안에 저장된 묶음, `legacy` 는 앱 데이터의 옛 값입니다. */
async function stateBackend(options: { file?: DocState; legacy?: { bookmarks?: Bookmark[]; bookPageStart?: number } } = {}) {
  const mock = createMockBackend();
  if (options.file) {
    const { docId } = await mock.openDocument('/a.pdf');
    await mock.setDocState(docId, options.file);
    await mock.save(docId);
  }
  if (options.legacy?.bookmarks) await mock.setBookmarks('/a.pdf', options.legacy.bookmarks);
  if (options.legacy?.bookPageStart !== undefined) {
    await mock.setDocSettings('/a.pdf', { ...EMPTY_DOC_SETTINGS, bookPageStart: options.legacy.bookPageStart });
  }
  const calls: string[] = [];
  const sent: DocState[] = [];
  const backend: Backend = {
    ...mock,
    setDocState: async (docId, state) => {
      calls.push('setDocState');
      sent.push(state);
      await mock.setDocState(docId, state);
    },
    save: async (docId) => {
      calls.push('save');
      return mock.save(docId);
    },
    saveAs: async (docId, path) => {
      calls.push('saveAs');
      return mock.saveAs(docId, path);
    },
    pickSavePath: async () => '/copy.pdf',
  };
  setBackend(backend);
  return { mock, backend, calls, sent, inFile: async (path = '/a.pdf') => (await mock.openDocument(path)).docState };
}

/** `/a.pdf` 를 열고 옛 값 읽기까지 기다립니다. `at` 을 주면 그 자리를 보는 뷰어를 붙입니다. */
async function openTab(at?: SavedView): Promise<string> {
  const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
  await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(true));
  if (at) installViewerHandle(tabId, createRecordingHandle(at));
  return tabId;
}

const tab = () => useDocsStore.getState().tabs[0];
const pages = (tabId: string) => useBookmarkStore.getState().tabs.get(tabId)?.list.map((bookmark) => bookmark.page);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const save = (tabId: string, explicit = false) => useAnnotStore.getState().save(tabId, explicit ? { explicit } : undefined);

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  useSettingsStore.getState().reload();
  resetDocsStore();
  resetAnnotStore();
  resetViewerDouble();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  setBackend(null);
  setPrefStorage(null);
});

describe('미저장 판정과 코어 전송', () => {
  it('책갈피를 달면 미저장이 되고, 다시 지우면 풀리지만 코어에 남은 변경은 저장해야 비워집니다', async () => {
    const env = await stateBackend({ file: fileState });
    const tabId = await openTab(view);
    expect(tab()?.dirty).toBe(false);

    await useBookmarkStore.getState().toggle(tabId, 9);
    expect(tab()?.dirty).toBe(true);
    await useBookmarkStore.getState().toggle(tabId, 9);
    expect(tab()?.dirty).toBe(false);
    expect(hasUnsavedAnnotationOps(tabId)).toBe(true);

    expect(await save(tabId)).toBe(true);
    expect(env.calls.at(-1)).toBe('save');
    expect(hasUnsavedAnnotationOps(tabId)).toBe(false);
  });

  it('이름과 책 쪽 번호 맞춤의 변경은 미저장이고, 읽던 자리만 바뀌면 아닙니다', async () => {
    const env = await stateBackend({ file: fileState });
    const tabId = await openTab({ ...view, page: 20 });
    expect(tab()?.dirty).toBe(false);

    await useBookmarkStore.getState().rename(tabId, 3, '새 이름');
    expect(tab()?.dirty).toBe(true);
    await useBookmarkStore.getState().rename(tabId, 3, '3장');
    expect(tab()?.dirty).toBe(false);
    useDocViewStore.getState().setBookPageStart(tabId, 5);
    expect(tab()?.dirty).toBe(true);
    useDocViewStore.getState().setBookPageStart(tabId, 2);
    expect(tab()?.dirty).toBe(false);
    await settle();
    expect(env.sent).toHaveLength(4);
  });

  it('바뀔 때마다 앞 전송이 끝난 뒤에 지금 묶음 전체를 순서대로 보냅니다', async () => {
    const env = await stateBackend();
    const releases: Array<() => void> = [];
    env.backend.setDocState = async (_docId, state) => {
      env.sent.push(state);
      await new Promise<void>((resolve) => releases.push(resolve));
    };
    const tabId = await openTab(view);
    await useBookmarkStore.getState().toggle(tabId, 1);
    useDocViewStore.getState().setBookPageStart(tabId, 4);
    await settle();
    expect(env.sent).toHaveLength(1);
    releases.shift()?.();
    await settle();
    expect(env.sent.map((state) => [state.bookmarks.map((item) => item.page), state.bookPageStart])).toEqual([
      [[1], null],
      [[1], 4],
    ]);
    expect(env.sent[1]?.view).toMatchObject({ page: 7, pageOffset: 0.25 });
    releases.shift()?.();
  });

  it('보내지 못하면 알림을 남기고, 저장도 실패하며 미저장으로 둡니다', async () => {
    const env = await stateBackend();
    env.backend.setDocState = async () => {
      throw new Error('저널을 쓸 수 없습니다');
    };
    const tabId = await openTab(view);
    await useBookmarkStore.getState().toggle(tabId, 1);
    await vi.waitFor(() => expect(useDocsStore.getState().notices).toHaveLength(1));
    expect(await save(tabId)).toBe(false);
    expect(env.calls).not.toContain('save');
    expect(tab()?.dirty).toBe(true);
  });
});

describe('저장', () => {
  it('참고 화면이 활성일 때도 PDF 안의 읽던 자리는 기본 화면만 기록합니다', async () => {
    const env = await stateBackend();
    const tabId = await openTab(view);
    toggleSplit(tabId);
    installViewerHandle(tabId, createRecordingHandle({ ...view, page: 21, pageOffset: 0.8 }), 'reference');
    setActivePane(tabId, 'reference');
    await useBookmarkStore.getState().toggle(tabId, 21);
    expect(await save(tabId)).toBe(true);
    expect(await env.inFile()).toMatchObject({ bookmarks: [{ page: 21 }], view: { page: 7, pageOffset: 0.25 } });
  });

  it('미저장 책갈피를 지금 자리와 함께 쓰고, 탭의 문서 정보와 미저장 표시를 맞춥니다', async () => {
    const env = await stateBackend();
    const tabId = await openTab(view);
    await useBookmarkStore.getState().toggle(tabId, 9);
    installViewerHandle(tabId, createRecordingHandle({ ...view, page: 12 }));

    expect(await save(tabId)).toBe(true);
    const written = await env.inFile();
    expect(written).toMatchObject({ bookmarks: [{ page: 9 }], bookPageStart: null, view: { page: 12, pageOffset: 0.25 } });
    expect(tab()).toMatchObject({ dirty: false, doc: { docState: written } });
  });

  it('주석만 바뀌어도 묶음을 함께 씁니다', async () => {
    const env = await stateBackend({ file: fileState });
    const tabId = await openTab({ ...view, page: 30 });
    useAnnotStore.getState().ensurePage(tabId, 0);
    await vi.waitFor(() => expect(useAnnotStore.getState().tabs.get(tabId)?.byPage.has(0)).toBe(true));
    useAnnotStore.getState().commit(tabId, [{ type: 'delete', id: 'mock-square', page: 0 }]);
    expect(tab()?.dirty).toBe(true);
    expect(await save(tabId)).toBe(true);
    expect(env.calls).toEqual(['setDocState', 'save']);
    expect(await env.inFile()).toMatchObject({ bookmarks: fileState.bookmarks, view: { page: 30 } });
    expect(tab()?.dirty).toBe(false);
  });

  it('자리만 바뀌면 직접 누른 저장만 쓰고, 자리도 그대로면 직접 눌러도 쓰지 않습니다', async () => {
    const env = await stateBackend({ file: fileState });
    const tabId = await openTab(view);
    expect(await save(tabId, true)).toBe(true);
    expect(env.calls).toEqual([]);

    installViewerHandle(tabId, createRecordingHandle({ ...view, page: 8 }));
    expect(await save(tabId)).toBe(true);
    expect(env.calls).toEqual([]);
    expect(await save(tabId, true)).toBe(true);
    expect(env.calls).toEqual(['setDocState', 'save']);
    expect((await env.inFile())?.view?.page).toBe(8);
    await save(tabId, true);
    expect(env.calls).toHaveLength(2);
  });

  it('파일에 쓰지 못하면 미저장과 저장된 묶음을 그대로 둡니다', async () => {
    const env = await stateBackend({ file: fileState });
    env.backend.save = async () => {
      throw new Error('디스크가 가득 찼습니다');
    };
    const tabId = await openTab(view);
    await useBookmarkStore.getState().toggle(tabId, 9);
    expect(await save(tabId)).toBe(false);
    expect(tab()).toMatchObject({ dirty: true, doc: { docState: fileState } });
    expect(hasUnsavedAnnotationOps(tabId)).toBe(true);
  });

  it('저장하는 사이 단 책갈피는 미저장으로 남습니다', async () => {
    const env = await stateBackend();
    const tabId = await openTab(view);
    await useBookmarkStore.getState().toggle(tabId, 1);
    let release: () => void = () => {};
    env.backend.save = async (docId) => {
      const outcome = await env.mock.save(docId);
      await new Promise<void>((resolve) => (release = resolve));
      return outcome;
    };
    const saving = save(tabId);
    await settle();
    await useBookmarkStore.getState().toggle(tabId, 2);
    release();
    expect(await saving).toBe(true);
    expect(tab()?.dirty).toBe(true);
    expect(tab()?.doc.docState?.bookmarks.map((item) => item.page)).toEqual([1]);
    expect(hasUnsavedAnnotationOps(tabId)).toBe(true);
  });

  it('다른 이름으로 저장하면 새 파일에 쓰고, 원본 경로의 옛 값은 그대로 둡니다', async () => {
    const env = await stateBackend({ legacy: { bookmarks: [mark(4)], bookPageStart: 3 } });
    const tabId = await openTab(view);
    await useBookmarkStore.getState().toggle(tabId, 9);
    expect(await useAnnotStore.getState().saveAs(tabId)).toBe(true);
    await settle();
    expect(tab()).toMatchObject({ dirty: false, doc: { path: '/copy.pdf' } });
    expect(tab()?.doc.docState).toMatchObject({ bookmarks: [{ page: 4 }, { page: 9 }], bookPageStart: 3 });
    expect(await env.inFile()).toBeNull();
    expect(await env.mock.bookmarks('/a.pdf')).toEqual([mark(4)]);
    expect((await env.mock.docSettings('/a.pdf')).bookPageStart).toBe(3);
    expect((await env.mock.docSettings('/copy.pdf')).bookPageStart).toBeNull();
  });
});

describe('옛 값 이전', () => {
  it('파일에 묶음이 없으면 옛 값을 미저장 없이 보여 주고, 직접 저장하면 PDF로 옮긴 뒤 옛 값을 지웁니다', async () => {
    const env = await stateBackend({ legacy: { bookmarks: [mark(4, '표')], bookPageStart: 3 } });
    const tabId = await openTab();
    expect(pages(tabId)).toEqual([4]);
    expect(docViewOf(tabId).bookPageStart).toBe(3);
    expect(tab()?.dirty).toBe(false);
    // 앱이 부르는 저장은 옮기지 않습니다.
    await save(tabId);
    expect(env.calls).toEqual([]);

    expect(await save(tabId, true)).toBe(true);
    await settle();
    expect(await env.inFile()).toMatchObject({ bookmarks: [mark(4, '표')], bookPageStart: 3 });
    expect(await env.mock.bookmarks('/a.pdf')).toEqual([]);
    expect(await env.mock.docSettings('/a.pdf')).toEqual(EMPTY_DOC_SETTINGS);
    expect(tab()?.dirty).toBe(false);
    expect(docViewOf(tabId).bookPageStart).toBe(3);
  });

  it('저장에 실패하면 옛 값을 지우지 않고, 옛 값을 지우지 못하면 알림만 남깁니다', async () => {
    const env = await stateBackend({ legacy: { bookmarks: [mark(4)] } });
    const failing = env.backend.save;
    env.backend.save = async () => {
      throw new Error('실패');
    };
    env.backend.setBookmarks = async () => {
      throw new Error('앱 데이터를 쓸 수 없습니다');
    };
    const tabId = await openTab();
    expect(await save(tabId, true)).toBe(false);
    expect(await env.mock.bookmarks('/a.pdf')).toEqual([mark(4)]);

    env.backend.save = failing;
    expect(await save(tabId, true)).toBe(true);
    await settle();
    expect(useDocsStore.getState().notices.map((notice) => notice.message)).toContain(
      'PDF로 옮긴 책갈피의 옛 기록을 지우지 못했습니다.',
    );
    expect(tab()?.dirty).toBe(false);
  });

  it('파일에 묶음이 있으면 옛 값을 무시하고, 쪽 수를 넘는 옛 책갈피는 버립니다', async () => {
    await stateBackend({ file: fileState, legacy: { bookmarks: [mark(4)], bookPageStart: 9 } });
    const tabId = await openTab();
    expect(pages(tabId)).toEqual([3]);
    expect(docViewOf(tabId).bookPageStart).toBe(2);
    expect(tab()?.dirty).toBe(false);

    resetDocsStore();
    await stateBackend({ legacy: { bookmarks: [mark(4), mark(400)] } });
    expect(pages(await openTab())).toEqual([4]);
  });

  it('옛 책갈피를 읽는 사이 주석을 저장해도 읽은 뒤에 묶음을 씁니다', async () => {
    const env = await stateBackend({ legacy: { bookmarks: [mark(4)] } });
    let release: () => void = () => {};
    env.backend.bookmarks = async (path) => {
      await new Promise<void>((resolve) => (release = resolve));
      return env.mock.bookmarks(path);
    };
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    expect(currentDocState(tabId)).toBeNull();
    const saving = useAnnotStore.getState().saveAs(tabId);
    await settle();
    expect(env.calls).toEqual([]);
    release();
    expect(await saving).toBe(true);
    expect(tab()?.doc.docState?.bookmarks).toEqual([mark(4)]);
  });
});

describe('옛 값을 읽지 못한 문서', () => {
  /** 견본 주석을 지워 주석 변경을 만듭니다. */
  async function deleteSample(tabId: string): Promise<void> {
    useAnnotStore.getState().ensurePage(tabId, 0);
    await vi.waitFor(() => expect(useAnnotStore.getState().tabs.get(tabId)?.byPage.has(0)).toBe(true));
    useAnnotStore.getState().commit(tabId, [{ type: 'delete', id: 'mock-square', page: 0 }]);
  }

  it('책갈피·쪽 번호 변경과 자리는 미저장으로 치지도 쓰지도 않고, 주석만 저장하며, 옛 값은 그대로 둡니다', async () => {
    for (const failing of ['bookmarks', 'docSettings'] as const) {
      resetDocsStore();
      const env = await stateBackend({ legacy: { bookmarks: [mark(4)], bookPageStart: 3 } });
      env.backend[failing] = async () => {
        throw new Error('앱 데이터를 읽을 수 없습니다');
      };
      const tabId = await openTab(view);
      expect(useDocsStore.getState().notices.at(-1)?.message).toContain('변경이 저장되지 않습니다');
      expect(currentDocState(tabId)).toBeNull();

      await useBookmarkStore.getState().toggle(tabId, 9);
      useDocViewStore.getState().setBookPageStart(tabId, 6);
      useDocViewStore.getState().setCoverAlone(tabId, true);
      expect(tab()?.dirty).toBe(false);
      expect(await save(tabId, true)).toBe(true);
      expect(env.calls).toEqual([]);

      await deleteSample(tabId);
      expect(tab()?.dirty).toBe(true);
      expect(await save(tabId, true)).toBe(true);
      expect(env.calls).toEqual(['save']);
      expect(tab()).toMatchObject({ dirty: false, doc: { docState: null } });
      expect(await useAnnotStore.getState().saveAs(tabId)).toBe(true);
      await settle();
      expect(env.sent).toEqual([]);
      expect(await env.inFile()).toBeNull();
      expect(await env.inFile('/copy.pdf')).toBeNull();
      expect(await env.mock.bookmarks('/a.pdf')).toEqual([mark(4)]);
      expect((await env.mock.docSettings('/a.pdf')).bookPageStart).toBe(3);
    }
  });

  it('다시 열어 읽으면 옛 값을 보여 주고 저장할 수 있습니다', async () => {
    const env = await stateBackend({ legacy: { bookmarks: [mark(4)] } });
    env.backend.bookmarks = async () => {
      throw new Error('앱 데이터를 읽을 수 없습니다');
    };
    await useDocsStore.getState().closeTab(await openTab(view));
    env.backend.bookmarks = env.mock.bookmarks;
    const tabId = await openTab(view);
    expect(pages(tabId)).toEqual([4]);
    expect(await save(tabId, true)).toBe(true);
    expect((await env.inFile())?.bookmarks).toEqual([mark(4)]);
  });

  it('파일에 묶음이 있으면 앱 데이터를 읽지 못해도 저장합니다', async () => {
    const env = await stateBackend({ file: fileState });
    env.backend.docSettings = async () => {
      throw new Error('앱 데이터를 읽을 수 없습니다');
    };
    const tabId = await openTab(view);
    await useBookmarkStore.getState().toggle(tabId, 9);
    expect(tab()?.dirty).toBe(true);
    expect(await save(tabId)).toBe(true);
    expect((await env.inFile())?.bookmarks.map((item) => item.page)).toEqual([3, 9]);
  });

  it('지난 실행의 묶음을 되살리면 온전한 값이므로 저장합니다', async () => {
    const env = await stateBackend();
    const state: DocState = { bookmarks: [mark(1)], bookPageStart: 6, view: null };
    env.backend.bookmarks = async () => {
      throw new Error('앱 데이터를 읽을 수 없습니다');
    };
    env.backend.openDocument = async (path) => ({ ...(await env.mock.openDocument(path)), recoverableOps: 1 });
    env.backend.takeRecoveredOps = async () => ({ ops: [], docState: state });
    const tabId = await openTab(view);
    await useAnnotStore.getState().resolveRecovery(tabId, true);
    expect(tab()?.dirty).toBe(true);
    expect(await save(tabId)).toBe(true);
    expect(await env.inFile()).toMatchObject({ bookmarks: [mark(1)], bookPageStart: 6 });
  });
});

describe('복구', () => {
  /** 저장하지 못한 묶음이 남은 문서를 엽니다. */
  async function openRecoverable() {
    const env = await stateBackend({ file: fileState });
    const state: DocState = { bookmarks: [mark(1), mark(3, '3장')], bookPageStart: 6, view: null };
    const discard = vi.fn(async () => {});
    env.backend.openDocument = async (path) => {
      const info = await env.mock.openDocument(path);
      await env.mock.setDocState(info.docId, state);
      return { ...info, recoverableOps: 1 };
    };
    env.backend.takeRecoveredOps = async () => ({ ops: [], docState: state });
    env.backend.discardRecoveredOps = discard;
    return { env, discard, tabId: await openTab() };
  }

  it('되살리면 화면 값으로 넣고 미저장으로 표시하되 코어에 다시 보내지 않습니다', async () => {
    const { env, tabId } = await openRecoverable();
    await useAnnotStore.getState().resolveRecovery(tabId, true);
    await settle();
    expect(pages(tabId)).toEqual([1, 3]);
    expect(docViewOf(tabId).bookPageStart).toBe(6);
    expect(tab()?.dirty).toBe(true);
    expect(hasUnsavedAnnotationOps(tabId)).toBe(true);
    expect(env.sent).toEqual([]);

    expect(await save(tabId)).toBe(true);
    expect(await env.inFile()).toMatchObject({ bookPageStart: 6 });
    expect(tab()?.dirty).toBe(false);
  });

  it('버리면 파일의 값을 그대로 둡니다', async () => {
    const { discard, tabId } = await openRecoverable();
    await useAnnotStore.getState().resolveRecovery(tabId, false);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(pages(tabId)).toEqual([3]);
    expect(tab()?.dirty).toBe(false);
  });
});

describe('파일에 쓴 묶음 받아들이기(adoptWrittenDocState)', () => {
  const moved: DocState = { bookmarks: [mark(1, '3장')], bookPageStart: 0, view: { page: 2, pageOffset: 0, savedAt: 5 } };
  const edit = { pages: Array.from({ length: 10 }, (_, source) => ({ source, rotateBy: 0 as const })) };

  it('화면 값과 저장된 묶음을 맞추고, 미저장도 코어 전송도 만들지 않으며, 같은 파일이면 옛 값을 지웁니다', async () => {
    const env = await stateBackend({ legacy: { bookmarks: [mark(4)], bookPageStart: 3 } });
    const tabId = await openTab();
    const info = await env.backend.applyPageEdits(tab()?.doc.docId ?? 0, edit, undefined, moved);
    await useDocsStore.getState().refreshTab(tabId, info);
    adoptWrittenDocState(tabId, info.docState ?? null);
    await settle();

    expect(pages(tabId)).toEqual([1]);
    expect(docViewOf(tabId).bookPageStart).toBe(0);
    expect(tab()).toMatchObject({ dirty: false, doc: { docState: moved } });
    expect(env.sent).toEqual([]);
    expect(await env.mock.bookmarks('/a.pdf')).toEqual([]);
    expect((await env.mock.docSettings('/a.pdf')).bookPageStart).toBeNull();
  });

  it('새 파일에 썼거나 탭을 새로 고치지 못했으면 원본의 옛 값을 지우지 않습니다', async () => {
    for (const refresh of [true, false]) {
      resetDocsStore();
      const env = await stateBackend({ legacy: { bookmarks: [mark(4)] } });
      const tabId = await openTab();
      const info = await env.backend.applyPageEdits(tab()?.doc.docId ?? 0, edit, '/new.pdf', moved);
      if (refresh) await useDocsStore.getState().refreshTab(tabId, info);
      adoptWrittenDocState(tabId, info.docState ?? null);
      await settle();
      expect(pages(tabId)).toEqual([1]);
      expect(tab()?.dirty).toBe(false);
      expect(await env.mock.bookmarks('/a.pdf')).toEqual([mark(4)]);
    }
  });

  it('null 이면 저장된 묶음만 없는 것으로 하고 화면 값은 둡니다', async () => {
    await stateBackend({ file: fileState });
    const tabId = await openTab();
    adoptWrittenDocState(tabId, null);
    expect(pages(tabId)).toEqual([3]);
    expect(docViewOf(tabId).bookPageStart).toBe(2);
    expect(tab()?.doc.docState).toBeNull();
    expect(currentDocState(tabId)?.view).toBeNull();
  });
});
