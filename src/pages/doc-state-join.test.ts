// 문서 상태(책갈피·책 쪽 번호 맞춤·읽던 자리) 스토어와 쪽 편집·닫기·저장 명령이 맞물리는지 봅니다.
// 스토어를 대역으로 바꾸지 않고, 목 백엔드에 저장된 것을 파일로 여기고 확인합니다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { registerAnnotCommands } from '../chrome/annot-commands';
import { registerAnnotCloseHandling } from '../chrome/close-flow';
import { runCommand } from '../chrome/commands';
import { resetDialogs, settleDialog, useDialogStore } from '../chrome/dialogs';
import { createRecordingHandle, installViewerHandle, resetViewerDouble } from '../chrome/testing/viewer-double';
import { EMPTY_DOC_SETTINGS, setBackend, type Backend, type Bookmark, type DocState } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import {
  createMemoryStorage,
  docViewOf,
  hasUnsavedAnnotationOps,
  resetAnnotStore,
  resetCloseGuards,
  resetDocsStore,
  setPrefStorage,
  useAnnotStore,
  useBookmarkStore,
  useDocsStore,
  useDocViewStore,
  useSettingsStore,
} from '../store';
import { applyPageEditsFlow, type ApplyMode } from './actions';
import { resetPagesDialogs, settlePagesDialog, usePagesDialogStore } from './dialogs';
import { moveItems, toggleDeleteItems } from './edit-model';
import { resetPagesStore, usePagesStore } from './pages-store';

const PATH = '/책.pdf';
const COPY = '/새 책.pdf';
const mark = (page: number, label = ''): Bookmark => ({ page, label, createdAt: 1 });
const fileState: DocState = { bookmarks: [mark(3, '3장'), mark(9)], bookPageStart: 5, view: { page: 0, pageOffset: 0, savedAt: 1 } };

/** 목 백엔드를 끼웁니다. `file` 은 파일에 든 묶음, `legacy` 는 앱 데이터의 옛 책갈피·옛 책 쪽 번호입니다. */
async function setup(options: { file?: DocState; legacy?: { bookmarks: Bookmark[]; bookPageStart: number | null } } = {}) {
  const mock = createMockBackend();
  if (options.file) {
    const { docId } = await mock.openDocument(PATH);
    await mock.setDocState(docId, options.file);
    await mock.save(docId);
  }
  if (options.legacy) {
    await mock.setBookmarks(PATH, options.legacy.bookmarks);
    await mock.setDocSettings(PATH, { ...EMPTY_DOC_SETTINGS, bookPageStart: options.legacy.bookPageStart });
  }
  const save = vi.fn(mock.save);
  const applied: Array<DocState | undefined> = [];
  const backend: Backend = {
    ...mock,
    save,
    pickSavePath: async () => COPY,
    applyPageEdits: async (docId, edit, targetPath, docState) => {
      applied.push(docState);
      return mock.applyPageEdits(docId, edit, targetPath, docState);
    },
  };
  setBackend(backend);
  return { mock, backend, save, applied, inFile: async (path = PATH) => (await mock.openDocument(path)).docState };
}

/** 문서를 열고 쪽 편집 상태를 준비합니다. 뷰어는 첫 쪽을 봅니다. */
async function openTab(page = 0): Promise<string> {
  const tabId = (await useDocsStore.getState().openPath(PATH)) ?? '';
  installViewerHandle(tabId, createRecordingHandle({ page, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 }));
  usePagesStore.getState().ensureTab(tabId, 40, 0);
  return tabId;
}

const tab = () => useDocsStore.getState().tabs[0];
const pages = (tabId: string) => useBookmarkStore.getState().tabs.get(tabId)?.list.map((bookmark) => bookmark.page);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const toggle = (tabId: string, page: number) => useBookmarkStore.getState().toggle(tabId, page);

/** 쪽 작업 대화상자가 뜨면 `value` 로 답합니다. */
async function answerPages(value: string): Promise<string> {
  await vi.waitFor(() => expect(usePagesDialogStore.getState().queue).toHaveLength(1));
  const request = usePagesDialogStore.getState().queue[0];
  settlePagesDialog(request?.id ?? 0, value);
  return request?.kind === 'choice' ? request.title : '';
}

/** 닫기 확인이 뜨면 `value` 로 답합니다. */
async function answerClose(value: string): Promise<void> {
  await vi.waitFor(() => expect(useDialogStore.getState().queue).toHaveLength(1));
  settleDialog(useDialogStore.getState().queue[0]?.id ?? 0, value);
}

/** 쪽을 지우는 편집을 적용합니다. 지우기 확인에는 '적용'으로 답합니다. */
async function applyDelete(tabId: string, deleted: number[], mode: ApplyMode = 'replace'): Promise<boolean> {
  usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, new Set(deleted)));
  const applying = applyPageEditsFlow(tabId, mode);
  if (mode === 'replace') await answerPages('apply');
  return applying;
}

/** 쪽 편집을 파일에 쓰는 도중에 멈추는 백엔드로 바꿉니다. 돌려준 함수를 부르면 이어집니다. */
function pauseApply(env: Awaited<ReturnType<typeof setup>>): { started: Promise<void>; resume: () => void } {
  let resume: () => void = () => {};
  let begin: () => void = () => {};
  const started = new Promise<void>((resolve) => (begin = resolve));
  const gate = new Promise<void>((resolve) => (resume = resolve));
  const apply = env.backend.applyPageEdits;
  env.backend.applyPageEdits = async (...args) => {
    const info = await apply(...args);
    begin();
    await gate;
    return info;
  };
  return { started, resume };
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  useSettingsStore.getState().reload();
  resetDocsStore();
  resetAnnotStore();
  resetPagesStore();
  resetPagesDialogs();
  resetDialogs();
  resetCloseGuards();
  resetViewerDouble();
  cleanups.push(registerAnnotCommands(), registerAnnotCloseHandling());
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const off of cleanups.splice(0)) off();
  vi.restoreAllMocks();
  setBackend(null);
  setPrefStorage(null);
});

describe('저장과 닫기', () => {
  it('책갈피를 달면 미저장이 되고, 저장 명령이 파일에 쓰고 풉니다', async () => {
    const env = await setup();
    const tabId = await openTab();
    await toggle(tabId, 7);
    expect(tab()?.dirty).toBe(true);

    runCommand('save', 'shortcut');
    await vi.waitFor(() => expect(tab()?.dirty).toBe(false));
    expect((await env.inFile())?.bookmarks.map((bookmark) => bookmark.page)).toEqual([7]);
  });

  it('책갈피만 바뀐 탭을 닫을 때 취소하면 남고, 저장을 고르면 파일에 쓰고 닫습니다', async () => {
    const env = await setup({ file: fileState });
    const tabId = await openTab();
    await toggle(tabId, 7);

    const cancelled = useDocsStore.getState().closeTab(tabId);
    await answerClose('cancel');
    expect(await cancelled).toBe(false);
    expect(env.save).not.toHaveBeenCalled();

    const closing = useDocsStore.getState().closeTab(tabId);
    await answerClose('save');
    expect(await closing).toBe(true);
    expect(useDocsStore.getState().tabs).toHaveLength(0);
    expect((await env.inFile())?.bookmarks.map((bookmark) => bookmark.page)).toEqual([3, 7, 9]);
  });

  it('저장하지 않고 닫으면 책갈피 변경을 버립니다', async () => {
    const env = await setup({ file: fileState });
    const tabId = await openTab();
    await toggle(tabId, 7);
    const closing = useDocsStore.getState().closeTab(tabId);
    await answerClose('discard');
    expect(await closing).toBe(true);
    expect(env.save).not.toHaveBeenCalled();
    expect(await env.inFile()).toEqual(fileState);
    expect(pages(await openTab())).toEqual([3, 9]);
  });

  it('읽던 자리만 바뀌면 묻지 않고 닫고, 앱이 부른 저장은 쓰지 않으며, 저장 명령은 씁니다', async () => {
    const env = await setup({ file: fileState });
    const tabId = await openTab(12);
    expect(tab()?.dirty).toBe(false);
    expect(await useAnnotStore.getState().save(tabId)).toBe(true);
    expect(env.save).not.toHaveBeenCalled();

    runCommand('save', 'shortcut');
    await vi.waitFor(async () => expect((await env.inFile())?.view?.page).toBe(12));
    expect(await useDocsStore.getState().closeTab(tabId)).toBe(true);
    expect(useDialogStore.getState().queue).toHaveLength(0);
  });

  it('되살린 책갈피는 쪽 편집 앞에서 저장을 거치고, 버리면 파일의 값으로 바로 적용합니다', async () => {
    for (const restore of [true, false]) {
      resetDocsStore();
      resetPagesStore();
      const env = await setup({ file: fileState });
      const recovered: DocState = { ...fileState, bookmarks: [mark(1), ...fileState.bookmarks] };
      env.backend.openDocument = async (path) => {
        const info = await env.mock.openDocument(path);
        await env.mock.setDocState(info.docId, recovered);
        return { ...info, recoverableOps: 1 };
      };
      env.backend.takeRecoveredOps = async () => ({ ops: [], docState: recovered });
      // 목 백엔드는 복구 자료를 따로 두지 않으므로, 버리기는 남은 묶음을 파일 값으로 되돌려 비우는 것으로 흉내 냅니다.
      env.backend.discardRecoveredOps = async (docId) => {
        await env.mock.setDocState(docId, fileState);
        await env.mock.save(docId);
      };
      const tabId = await openTab();
      expect(useAnnotStore.getState().recovery).toHaveLength(1);
      await useAnnotStore.getState().resolveRecovery(tabId, restore);
      expect(tab()?.dirty).toBe(restore);
      expect(pages(tabId)).toEqual(restore ? [1, 3, 9] : [3, 9]);

      usePagesStore.getState().edit(tabId, (state) => moveItems(state, new Set([3]), 0));
      const applying = applyPageEditsFlow(tabId, 'replace');
      if (restore) expect(await answerPages('save')).toBe('저장하지 않은 변경이 있습니다');
      expect(await applying).toBe(true);
      expect(pages(tabId)).toEqual(restore ? [0, 2, 9] : [0, 9]);
      expect(tab()?.dirty).toBe(false);
    }
  });
});

describe('쪽 편집', () => {
  it('쪽을 지우면 새 쪽 번호의 묶음을 같은 호출로 쓰고, 화면 값도 새 번호이며 미저장이 아닙니다', async () => {
    const env = await setup({ file: fileState });
    const tabId = await openTab();
    expect(await applyDelete(tabId, [1, 3])).toBe(true);

    expect(env.applied).toHaveLength(1);
    expect(env.applied[0]).toMatchObject({ bookmarks: [{ page: 7 }], bookPageStart: 3 });
    expect(await env.inFile()).toEqual(env.applied[0]);
    expect(pages(tabId)).toEqual([7]);
    expect(docViewOf(tabId).bookPageStart).toBe(3);
    expect(tab()).toMatchObject({ dirty: false, doc: { docState: env.applied[0] } });
    expect(hasUnsavedAnnotationOps(tabId)).toBe(false);
    expect(env.save).not.toHaveBeenCalled();
  });

  it('쪽을 옮겨 책갈피의 순서가 뒤집혀도 쪽 순서·쪽당 하나로 보냅니다', async () => {
    const env = await setup({ file: fileState });
    const tabId = await openTab();
    usePagesStore.getState().edit(tabId, (state) => moveItems(state, new Set([9]), 0));
    expect(await applyPageEditsFlow(tabId, 'replace')).toBe(true);
    expect(env.applied[0]?.bookmarks).toEqual([mark(0), mark(4, '3장')]);
  });

  it('미저장 책갈피가 있으면 저장 확인을 거친 뒤 적용하고, 취소하면 그대로 둡니다', async () => {
    const env = await setup({ file: fileState });
    const tabId = await openTab();
    await toggle(tabId, 20);
    usePagesStore.getState().edit(tabId, (state) => moveItems(state, new Set([20]), 0));

    const cancelled = applyPageEditsFlow(tabId, 'replace');
    expect(await answerPages('cancel')).toBe('저장하지 않은 변경이 있습니다');
    expect(await cancelled).toBe(false);
    expect(tab()?.dirty).toBe(true);
    expect(env.applied).toHaveLength(0);

    const applying = applyPageEditsFlow(tabId, 'replace');
    await answerPages('save');
    expect(await applying).toBe(true);
    expect(env.save).toHaveBeenCalledTimes(1);
    expect(pages(tabId)).toEqual([0, 4, 10]);
    expect(tab()?.dirty).toBe(false);
  });

  it('다른 이름으로 적용하면 새 파일에만 새 번호로 쓰고, 원본의 묶음은 그대로입니다', async () => {
    const env = await setup({ file: fileState });
    const tabId = await openTab();
    expect(await applyDelete(tabId, [0], 'save-as')).toBe(true);
    expect((await env.inFile(COPY))?.bookmarks.map((bookmark) => bookmark.page)).toEqual([2, 8]);
    expect(await env.inFile()).toEqual(fileState);
    expect(tab()).toMatchObject({ dirty: false, doc: { path: COPY } });
    expect(pages(tabId)).toEqual([2, 8]);
  });

  it('옛 책갈피만 있는 문서는 묶음으로 옮기고 앱 데이터의 옛 값을 지우며, 다른 이름으로 적용하면 옛 값을 둡니다', async () => {
    const legacy = { bookmarks: [mark(3), mark(39)], bookPageStart: 39 };
    for (const mode of ['replace', 'save-as'] as const) {
      resetDocsStore();
      resetPagesStore();
      const env = await setup({ legacy });
      const tabId = await openTab();
      expect(tab()?.dirty).toBe(false);
      expect(await applyDelete(tabId, [0], mode)).toBe(true);
      await settle();

      const target = mode === 'replace' ? PATH : COPY;
      expect(await env.inFile(target)).toMatchObject({ bookmarks: [{ page: 2 }, { page: 38 }], bookPageStart: 38 });
      expect(tab()).toMatchObject({ dirty: false, doc: { path: target } });
      expect(pages(tabId)).toEqual([2, 38]);
      expect(docViewOf(tabId).bookPageStart).toBe(38);
      expect(await env.mock.bookmarks(PATH)).toEqual(mode === 'replace' ? [] : legacy.bookmarks);
      expect((await env.mock.docSettings(PATH)).bookPageStart).toBe(mode === 'replace' ? null : 39);
      expect((await env.mock.docSettings(COPY)).bookPageStart).toBeNull();
      if (mode === 'save-as') expect(await env.inFile()).toBeNull();
    }
  });

  it('옛 책갈피를 읽는 중이면 다 읽은 뒤에 적용합니다', async () => {
    const env = await setup({ legacy: { bookmarks: [mark(3)], bookPageStart: null } });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    env.backend.bookmarks = async (path) => {
      await gate;
      return env.mock.bookmarks(path);
    };
    const tabId = await openTab();
    const applying = applyDelete(tabId, [0]);
    await settle();
    expect(env.applied).toHaveLength(0);
    release();
    expect(await applying).toBe(true);
    expect(env.applied[0]?.bookmarks).toEqual([mark(2)]);
  });

  it('옛 책갈피나 옛 책 쪽 번호를 읽지 못했으면 저장한 뒤에도 적용하지 않고 알립니다', async () => {
    for (const failing of ['bookmarks', 'docSettings'] as const) {
      resetDocsStore();
      resetPagesStore();
      const env = await setup();
      env.backend[failing] = async () => {
        throw new Error('앱 데이터를 읽을 수 없습니다');
      };
      const tabId = await openTab();
      expect(await useAnnotStore.getState().save(tabId, { explicit: true })).toBe(true);
      expect(await applyDelete(tabId, [0])).toBe(false);
      expect(env.applied).toHaveLength(0);
      expect(useDocsStore.getState().notices.at(-1)?.message).toContain('쪽 편집을 적용하지 못했습니다');
      expect(usePagesStore.getState().tabs.get(tabId)).toMatchObject({ busy: false });
    }
  });

  it('파일에 쓰는 사이 바꾼 책갈피와 쪽 번호 맞춤은 새 쪽 번호의 미저장 변경으로 남습니다', async () => {
    const env = await setup({ file: fileState });
    const pause = pauseApply(env);
    const sent = vi.fn(env.mock.setDocState);
    env.backend.setDocState = sent;
    const tabId = await openTab();
    const applying = applyDelete(tabId, [0]);
    await pause.started;
    await toggle(tabId, 20);
    await toggle(tabId, 9);
    useDocViewStore.getState().setBookPageStart(tabId, 6);
    // 옛 쪽 번호의 묶음이 편집이 끝난 문서에 쌓이지 않게, 쓰는 동안에는 보내지 않습니다.
    await settle();
    expect(sent).not.toHaveBeenCalled();
    pause.resume();
    expect(await applying).toBe(true);
    await settle();

    expect(pages(tabId)).toEqual([2, 19]);
    expect(docViewOf(tabId).bookPageStart).toBe(5);
    expect(tab()?.dirty).toBe(true);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(await useAnnotStore.getState().save(tabId)).toBe(true);
    expect(await env.inFile()).toMatchObject({ bookmarks: [{ page: 2 }, { page: 19 }], bookPageStart: 5 });
    expect(tab()?.dirty).toBe(false);
  });

  it('파일에 쓰는 사이 누른 저장은 끝난 뒤 새 쪽 번호로 씁니다', async () => {
    const env = await setup({ file: fileState });
    const pause = pauseApply(env);
    const tabId = await openTab(12);
    const applying = applyDelete(tabId, [0]);
    await pause.started;
    const saving = useAnnotStore.getState().save(tabId, { explicit: true });
    await settle();
    expect(env.save).not.toHaveBeenCalled();
    pause.resume();
    expect(await applying).toBe(true);
    expect(await saving).toBe(true);
    expect((await env.inFile())?.bookmarks.map((bookmark) => bookmark.page)).toEqual([2, 8]);
    expect(pages(tabId)).toEqual([2, 8]);
    expect(tab()?.dirty).toBe(false);
  });

  it('적용에 실패하면 쓰는 사이 바꾼 책갈피를 옛 쪽 번호 그대로 미저장으로 둡니다', async () => {
    const env = await setup({ file: fileState });
    env.backend.applyPageEdits = async () => {
      await toggle(tabId, 20);
      throw new Error('디스크가 가득 찼습니다');
    };
    const tabId = await openTab();
    expect(await applyDelete(tabId, [0])).toBe(false);
    expect(pages(tabId)).toEqual([3, 9, 20]);
    expect(tab()?.dirty).toBe(true);
    expect(hasUnsavedAnnotationOps(tabId)).toBe(true);
  });
});
