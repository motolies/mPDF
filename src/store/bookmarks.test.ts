import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { setBackend, type Backend, type Bookmark } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { bookmarkLabel, normalizeBookmarks, resetBookmarkStore, useBookmarkStore } from './bookmarks';
import { resetDocsStore, useDocsStore } from './docs';

/** 책갈피 호출을 기록하는 목 백엔드를 끼웁니다. `initial` 은 경로별 처음 책갈피입니다. */
function bookmarkBackend(initial: Record<string, Bookmark[]> = {}) {
  const mock = createMockBackend();
  const writes: Array<{ path: string; list: Bookmark[] }> = [];
  for (const [path, list] of Object.entries(initial)) void mock.setBookmarks(path, list);
  let releaseRead: (() => void) | null = null;
  const backend: Backend = {
    ...mock,
    setBookmarks: async (path, list) => {
      writes.push({ path, list });
      await mock.setBookmarks(path, list);
    },
  };
  setBackend(backend);
  return {
    backend,
    writes,
    mock,
    /** 다음 bookmarks() 읽기를 테스트가 풀 때까지 붙잡습니다. */
    holdNextRead: () => {
      const original = backend.bookmarks;
      backend.bookmarks = async (path) => {
        await new Promise<void>((resolve) => (releaseRead = resolve));
        backend.bookmarks = original;
        return original(path);
      };
      return () => releaseRead?.();
    },
  };
}

/** 문서를 열고 책갈피 읽기가 끝날 때까지 기다립니다. */
async function openTab(path = '/a.pdf'): Promise<string> {
  const tabId = (await useDocsStore.getState().openPath(path)) ?? '';
  await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(true));
  return tabId;
}

/** 탭의 책갈피 쪽·이름 목록입니다. */
function pagesOf(tabId: string) {
  return useBookmarkStore.getState().tabs.get(tabId)?.list.map((bookmark) => [bookmark.page, bookmark.label]);
}

beforeEach(() => {
  resetDocsStore();
  resetBookmarkStore();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  setBackend(null);
});

describe('책갈피 읽기와 쓰기', () => {
  it('문서를 열면 그 경로의 책갈피를 쪽 순서로 읽습니다', async () => {
    bookmarkBackend({
      '/a.pdf': [
        { page: 9, label: '결론', createdAt: 2 },
        { page: 2, label: '', createdAt: 1 },
      ],
    });
    const tabId = await openTab('/a.pdf');
    expect(pagesOf(tabId)).toEqual([
      [2, ''],
      [9, '결론'],
    ]);
  });

  it('켜고 끄고 이름을 바꾸고 지울 때마다 쪽 순서 목록 전체를 그 경로에 씁니다', async () => {
    const env = bookmarkBackend();
    const tabId = await openTab('/a.pdf');
    const store = useBookmarkStore.getState();

    await store.toggle(tabId, 7);
    await store.toggle(tabId, 3);
    await store.rename(tabId, 7, '  부록  ');
    await store.toggle(tabId, 3);
    await store.remove(tabId, 7);

    expect(env.writes.map((write) => [write.path, write.list.map((b) => `${b.page}:${b.label}`)])).toEqual([
      ['/a.pdf', ['7:']],
      ['/a.pdf', ['3:', '7:']],
      ['/a.pdf', ['3:', '7:부록']],
      ['/a.pdf', ['7:부록']],
      ['/a.pdf', []],
    ]);
    expect(pagesOf(tabId)).toEqual([]);
  });

  it('읽기가 끝나기 전에 바꾸면 읽은 목록 위에 반영합니다', async () => {
    const env = bookmarkBackend({ '/a.pdf': [{ page: 1, label: '처음', createdAt: 1 }] });
    const release = env.holdNextRead();
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(false);

    const toggling = useBookmarkStore.getState().toggle(tabId, 5);
    release();
    await toggling;

    expect(pagesOf(tabId)).toEqual([
      [1, '처음'],
      [5, ''],
    ]);
  });

  it('다른 이름으로 저장해 경로가 바뀌면 지금 목록을 새 경로에도 쓰고, 원래 경로의 책갈피는 그대로 둡니다', async () => {
    const env = bookmarkBackend({ '/a.pdf': [{ page: 4, label: '표', createdAt: 1 }] });
    const tabId = await openTab('/a.pdf');
    const tab = useDocsStore.getState().tabs[0];
    if (!tab) throw new Error('탭이 없습니다');

    await useDocsStore.getState().replaceTabDoc(tabId, { ...tab.doc, path: '/copy.pdf' });
    await vi.waitFor(() => expect(env.writes.some((write) => write.path === '/copy.pdf')).toBe(true));

    expect(await env.mock.bookmarks('/copy.pdf')).toEqual([{ page: 4, label: '표', createdAt: 1 }]);
    expect(await env.mock.bookmarks('/a.pdf')).toEqual([{ page: 4, label: '표', createdAt: 1 }]);

    await useBookmarkStore.getState().toggle(tabId, 8);
    expect(env.writes.at(-1)?.path).toBe('/copy.pdf');
  });

  it('읽기·쓰기에 실패하면 알림을 남기고 화면 상태는 유지합니다', async () => {
    const env = bookmarkBackend();
    env.backend.bookmarks = async () => {
      throw new Error('앱 데이터를 읽을 수 없습니다');
    };
    const tabId = await openTab('/a.pdf');
    expect(pagesOf(tabId)).toEqual([]);
    expect(useDocsStore.getState().notices[0]?.message).toBe('책갈피를 읽지 못했습니다.');

    env.backend.setBookmarks = async () => {
      throw new Error('디스크가 가득 찼습니다');
    };
    await useBookmarkStore.getState().toggle(tabId, 2);
    expect(pagesOf(tabId)).toEqual([[2, '']]);
    expect(useDocsStore.getState().notices.map((notice) => notice.message)).toContain('책갈피를 저장하지 못했습니다.');
  });

  it('replaceAll 은 목록 전체를 바꿔 쓰고(쪽 순 정렬), 늦게 끝난 처음 읽기가 덮어쓰지 않습니다', async () => {
    const env = bookmarkBackend({ '/a.pdf': [{ page: 1, label: '옛 쪽', createdAt: 1 }] });
    const release = env.holdNextRead();
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(false);

    const replacing = useBookmarkStore.getState().replaceAll(tabId, [
      { page: 6, label: '옮긴 쪽', createdAt: 1 },
      { page: 0, label: '', createdAt: 2 },
    ]);
    release();
    await replacing;
    // 붙잡았던 읽기가 끝난 뒤에도 바꾼 목록이 남습니다.
    await vi.waitFor(() => expect(env.writes).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(pagesOf(tabId)).toEqual([
      [0, ''],
      [6, '옮긴 쪽'],
    ]);
    expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(true);
    expect(env.writes[0]).toEqual({
      path: '/a.pdf',
      list: [
        { page: 0, label: '', createdAt: 2 },
        { page: 6, label: '옮긴 쪽', createdAt: 1 },
      ],
    });

    // 이어서 켜고 끄면 바꾼 목록 위에 반영합니다.
    await useBookmarkStore.getState().toggle(tabId, 0);
    expect(pagesOf(tabId)).toEqual([[6, '옮긴 쪽']]);
  });

  it('replaceAll 은 없는 탭이면 아무것도 하지 않습니다', async () => {
    const env = bookmarkBackend();
    await useBookmarkStore.getState().replaceAll('없는-탭', [{ page: 1, label: '', createdAt: 1 }]);
    expect(env.writes).toEqual([]);
  });

  it('탭이 닫히면 그 탭의 책갈피 상태를 지웁니다', async () => {
    bookmarkBackend();
    const tabId = await openTab('/a.pdf');
    await useDocsStore.getState().closeTab(tabId);
    expect(useBookmarkStore.getState().tabs.has(tabId)).toBe(false);
  });
});

describe('책갈피 도우미', () => {
  it('같은 쪽은 뒤의 것을 남기고 쪽 순서로 정렬하며, 이름이 없으면 N쪽으로 보여 줍니다', () => {
    const list = normalizeBookmarks([
      { page: 3, label: '옛 이름', createdAt: 1 },
      { page: 0, label: '', createdAt: 2 },
      { page: 3, label: '새 이름', createdAt: 3 },
    ]);
    expect(list.map((bookmark) => bookmark.label)).toEqual(['', '새 이름']);
    expect(bookmarkLabel(list[0] as Bookmark)).toBe('1쪽');
    expect(bookmarkLabel({ page: 4, label: '  ', createdAt: 0 })).toBe('5쪽');
  });

  it('이름이 없으면 책 쪽 번호 맞춤을 따른 쪽 번호를 쓰고, 저장된 이름은 그대로 씁니다', () => {
    expect(bookmarkLabel({ page: 4, label: '', createdAt: 0 }, 2)).toBe('3쪽');
    expect(bookmarkLabel({ page: 0, label: '', createdAt: 0 }, 2)).toBe('i쪽');
    expect(bookmarkLabel({ page: 4, label: '결론', createdAt: 0 }, 2)).toBe('결론');
  });
});

describe('책갈피 이름 고치기', () => {
  it('이름을 다듬을 때 줄바꿈은 빈칸 하나로, 앞뒤 공백은 지웁니다', async () => {
    const { normalizeBookmarkName } = await import('./bookmarks');
    expect(normalizeBookmarkName('  1장\n 개요 \r\n\r\n끝  ')).toBe('1장 개요 끝');
    expect(normalizeBookmarkName('\n\n')).toBe('');
    expect(normalizeBookmarkName('한 줄')).toBe('한 줄');
  });

  it('rename: true 로 새로 달면 목록을 바꾸는 순간 그 책갈피의 이름 고치기(origin new)가 시작됩니다', async () => {
    bookmarkBackend();
    const tabId = await openTab('/a.pdf');
    const seen: Array<unknown> = [];
    const off = useBookmarkStore.subscribe((state) => seen.push([state.tabs.get(tabId)?.list.length, state.renaming?.page]));

    await useBookmarkStore.getState().toggle(tabId, 4, { rename: true });
    off();
    // 목록과 이름 고치기가 한 번의 갱신으로 함께 바뀝니다(입력란이 빈 줄 없이 바로 열림).
    expect(seen).toEqual([[1, 4]]);
    expect(useBookmarkStore.getState().renaming).toEqual({ tabId, page: 4, origin: 'new' });
  });

  it('rename: true 라도 끄는 것이면 이름 고치기를 시작하지 않고, 고치던 책갈피가 지워지면 풉니다', async () => {
    bookmarkBackend();
    const tabId = await openTab('/a.pdf');
    await useBookmarkStore.getState().toggle(tabId, 4, { rename: true });
    expect(useBookmarkStore.getState().renaming?.page).toBe(4);

    await useBookmarkStore.getState().toggle(tabId, 4, { rename: true });
    expect(pagesOf(tabId)).toEqual([]);
    expect(useBookmarkStore.getState().renaming).toBeNull();
  });

  it('빈 채 확정하거나 취소하면 이름 없이(N쪽) 두고, 확정한 이름은 줄바꿈 없이 저장합니다', async () => {
    const env = bookmarkBackend();
    const tabId = await openTab('/a.pdf');
    const store = () => useBookmarkStore.getState();

    await store().toggle(tabId, 2, { rename: true });
    expect(store().finishRename('')).toMatchObject({ page: 2, origin: 'new' });
    expect(store().renaming).toBeNull();
    expect(pagesOf(tabId)).toEqual([[2, '']]);

    store().startRename(tabId, 2);
    expect(store().renaming).toEqual({ tabId, page: 2, origin: 'panel' });
    expect(store().finishRename(null)).toMatchObject({ origin: 'panel' });
    expect(pagesOf(tabId)).toEqual([[2, '']]);

    store().startRename(tabId, 2);
    store().finishRename('  아주 긴\n두 줄 이름  ');
    await vi.waitFor(() => expect(pagesOf(tabId)).toEqual([[2, '아주 긴 두 줄 이름']]));
    expect(env.writes.at(-1)?.list.map((bookmark) => bookmark.label)).toEqual(['아주 긴 두 줄 이름']);
  });

  it('이름이 그대로면 쓰지 않고, 없는 책갈피는 고치기를 시작하지 않으며, 고치는 중이 아니면 끝내기는 null 입니다', async () => {
    const env = bookmarkBackend({ '/a.pdf': [{ page: 1, label: '부록', createdAt: 1 }] });
    const tabId = await openTab('/a.pdf');
    const store = () => useBookmarkStore.getState();
    const writes = env.writes.length;

    store().startRename(tabId, 1);
    store().finishRename(' 부록 ');
    store().startRename(tabId, 30);
    expect(store().renaming).toBeNull();
    expect(store().finishRename('무엇')).toBeNull();
    await Promise.resolve();
    expect(env.writes.length).toBe(writes);
  });

  it('탭이 닫히면 그 탭의 이름 고치기를 풉니다', async () => {
    bookmarkBackend();
    const tabId = await openTab('/a.pdf');
    await useBookmarkStore.getState().toggle(tabId, 0, { rename: true });
    await useDocsStore.getState().closeTab(tabId);
    expect(useBookmarkStore.getState().renaming).toBeNull();
  });
});
