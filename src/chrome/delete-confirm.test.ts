import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { setBackend, type Annotation } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import {
  DEFAULT_STYLES,
  createMemoryStorage,
  resetAnnotStore,
  resetBookmarkStore,
  resetDocViewStore,
  resetDocsStore,
  setPrefStorage,
  useAnnotStore,
  useBookmarkStore,
  useDocViewStore,
  useDocsStore,
} from '../store';
import {
  annotationDeleteRequest,
  bookmarkDeleteRequest,
  canDeleteAnnotation,
  confirmDeleteAnnotations,
  confirmDeleteBookmark,
} from './delete-confirm';
import { resetDialogs, settleDialog, useDialogStore } from './dialogs';
import { resetViewerDouble } from './testing/viewer-double';

/** 시험용 주석입니다. */
function annot(id: string, page: number, init: Partial<Annotation> = {}): Annotation {
  return {
    id,
    page,
    kind: 'highlight',
    rect: { left: 10, bottom: 10, right: 60, top: 60 },
    quads: [],
    points: [],
    style: { ...DEFAULT_STYLES.highlight },
    contents: '',
    textLines: [],
    modified: '',
    foreign: false,
    ...init,
  };
}

/** 대기열 맨 앞의 확인 요청입니다. */
function pendingConfirm() {
  const request = useDialogStore.getState().queue[0];
  if (!request || request.kind !== 'confirm') throw new Error('확인 창이 떠 있어야 합니다');
  return request;
}

/** 문서를 열고 탭 id 를 돌려줍니다. */
async function openTab(path = '/a.pdf'): Promise<string> {
  const tabId = (await useDocsStore.getState().openPath(path)) ?? '';
  if (!tabId) throw new Error('탭을 열지 못했습니다');
  return tabId;
}

/** 탭 한 쪽의 주석 id 목록입니다. */
function idsOn(tabId: string, page: number): string[] {
  return useAnnotStore.getState().tabs.get(tabId)?.byPage.get(page)?.map((item) => item.id) ?? [];
}

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  setBackend(createMockBackend());
  resetDocsStore();
  resetAnnotStore();
  resetBookmarkStore();
  resetDocViewStore();
  resetViewerDouble();
  resetDialogs();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  resetDialogs();
  vi.restoreAllMocks();
  setBackend(null);
  setPrefStorage(null);
});

describe('확인 문구', () => {
  it('책갈피는 이름과 되돌릴 수 없음을, 이름이 없으면 책 쪽 번호를 보여 줍니다', () => {
    expect(bookmarkDeleteRequest({ page: 9, label: '결론', createdAt: 0 }, null)).toEqual({
      title: '책갈피 지우기',
      message: '‘결론’ 책갈피를 지울까요? 되돌릴 수 없습니다.',
      confirmLabel: '지우기',
    });
    expect(bookmarkDeleteRequest({ page: 9, label: '', createdAt: 0 }, 4).message).toContain('‘6쪽’ 책갈피');
  });

  it('주석은 하나면 쪽·종류·발췌를, 여러 개면 개수를 보여 주고 되돌릴 수 있다고 알립니다', () => {
    const plain = annotationDeleteRequest([annot('a', 2)], null);
    expect(plain.message).toMatch(/^3쪽의 이 형광펜 주석을 지울까요\? .*Z로 되돌릴 수 있습니다\.$/);
    const withText = annotationDeleteRequest([annot('b', 0, { kind: 'note', contents: '중요한 메모' })], 1);
    expect(withText.message).toContain('i쪽의 이 메모 주석(‘중요한 메모’)을 지울까요?');
    const many = annotationDeleteRequest([annot('a', 0), annot('b', 1)], null);
    expect(many).toMatchObject({ message: expect.stringContaining('선택한 주석 2개를 지울까요?'), confirmLabel: '2개 지우기' });
  });

  it('다른 프로그램이 만든 읽기 전용 주석에는 삭제 단추를 두지 않습니다', () => {
    expect(canDeleteAnnotation(annot('mine', 0))).toBe(true);
    expect(canDeleteAnnotation(annot('theirs', 0, { foreign: true }))).toBe(false);
  });
});

describe('책갈피 삭제 확인', () => {
  it('확인하면 지우고, 취소하면 그대로 둡니다', async () => {
    const tabId = await openTab();
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(true));
    await useBookmarkStore.getState().toggle(tabId, 3);
    await useBookmarkStore.getState().rename(tabId, 3, '서론');
    const bookmark = useBookmarkStore.getState().tabs.get(tabId)?.list[0];
    if (!bookmark) throw new Error('책갈피가 있어야 합니다');

    const cancelled = confirmDeleteBookmark(tabId, bookmark);
    expect(pendingConfirm().message).toBe('‘서론’ 책갈피를 지울까요? 되돌릴 수 없습니다.');
    settleDialog(pendingConfirm().id, 'cancel');
    expect(await cancelled).toBe(false);
    expect(useBookmarkStore.getState().tabs.get(tabId)?.list).toHaveLength(1);

    const confirmed = confirmDeleteBookmark(tabId, bookmark);
    settleDialog(pendingConfirm().id, 'confirm');
    expect(await confirmed).toBe(true);
    expect(useBookmarkStore.getState().tabs.get(tabId)?.list).toEqual([]);
  });

  it('확인 문구의 쪽 번호는 그 탭의 책 쪽 번호 맞춤을 따릅니다', async () => {
    const tabId = await openTab();
    useDocViewStore.getState().setBookPageStart(tabId, 2);
    void confirmDeleteBookmark(tabId, { page: 1, label: '', createdAt: 0 });
    expect(pendingConfirm().message).toContain('‘ii쪽’ 책갈피');
  });
});

describe('주석 삭제 확인', () => {
  it('확인하면 한 번의 실행 취소 단계로 지우고, 취소하면 그대로 둡니다', async () => {
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 5);
    await vi.waitFor(() => expect(useAnnotStore.getState().tabs.get(tabId)?.byPage.has(5)).toBe(true));
    store.commit(tabId, [
      { type: 'create', annotation: annot('x', 5) },
      { type: 'create', annotation: annot('y', 5) },
    ]);
    const created = useAnnotStore.getState().tabs.get(tabId)?.byPage.get(5)?.filter((item) => ['x', 'y'].includes(item.id)) ?? [];
    expect(created).toHaveLength(2);

    const cancelled = confirmDeleteAnnotations(tabId, created);
    settleDialog(pendingConfirm().id, 'cancel');
    expect(await cancelled).toBe(false);
    expect(idsOn(tabId, 5)).toEqual(expect.arrayContaining(['x', 'y']));

    const confirmed = confirmDeleteAnnotations(tabId, created);
    expect(pendingConfirm().confirmLabel).toBe('2개 지우기');
    settleDialog(pendingConfirm().id, 'confirm');
    expect(await confirmed).toBe(true);
    expect(idsOn(tabId, 5)).not.toContain('x');
    expect(idsOn(tabId, 5)).not.toContain('y');

    useAnnotStore.getState().undo(tabId);
    expect(idsOn(tabId, 5)).toEqual(expect.arrayContaining(['x', 'y']));
  });

  it('읽기 전용 주석은 빼고, 지울 것이 없으면 묻지 않습니다', async () => {
    const tabId = await openTab();
    expect(await confirmDeleteAnnotations(tabId, [annot('theirs', 0, { foreign: true })])).toBe(false);
    expect(useDialogStore.getState().queue).toEqual([]);

    void confirmDeleteAnnotations(tabId, [annot('theirs', 0, { foreign: true }), annot('mine', 0)]);
    expect(pendingConfirm().message).toContain('1쪽의 이 형광펜 주석');
  });
});
