import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { setBackend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { resetDocsStore, useDocsStore } from '../store/docs';
import { createMemoryStorage, setPrefStorage } from '../store/prefs';
import { insertBlank, rotateItems, toggleDeleteItems } from './edit-model';
import { EDIT_HISTORY_LIMIT, THUMB_SIZE_PREF_KEY, hasPendingEdits, resetPagesStore, usePagesStore } from './pages-store';

const store = () => usePagesStore.getState();
const editor = (tabId: string) => store().tabs.get(tabId);

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  setBackend(createMockBackend());
  resetDocsStore();
  resetPagesStore();
});

afterEach(() => {
  setBackend(null);
  setPrefStorage(null);
});

describe('쪽 편집 스토어', () => {
  it('편집마다 실행 취소 한 단계가 쌓이고, 실행 취소·다시 실행으로 오갑니다', () => {
    store().ensureTab('t', 4, 2);
    expect(editor('t')?.selection.focus).toBe(2);
    expect(store().edit('t', (state) => rotateItems(state, new Set([0]), 90), '돌렸습니다')).toBe(true);
    expect(store().edit('t', (state) => toggleDeleteItems(state, new Set([1])))).toBe(true);
    expect(editor('t')?.status?.text).toBe('돌렸습니다');
    expect(hasPendingEdits('t')).toBe(true);

    expect(store().undo('t')).toBe(true);
    expect(editor('t')?.present.items[1]?.deleted).toBe(false);
    expect(store().undo('t')).toBe(true);
    expect(hasPendingEdits('t')).toBe(false);
    expect(store().undo('t')).toBe(false);
    expect(store().redo('t')).toBe(true);
    expect(editor('t')?.present.items[0]?.rotateBy).toBe(90);

    // 새 편집을 하면 다시 실행 기록은 버립니다.
    store().edit('t', (state) => rotateItems(state, new Set([3]), 90));
    expect(store().redo('t')).toBe(false);
  });

  it('안내(announce)는 화면에도 보이고, 편집·실행 취소의 결과 문구는 낭독기에만 읽힙니다', () => {
    store().ensureTab('t', 3);
    store().announce('t', '적용하지 않은 편집이 있어 이동하지 않았습니다.');
    const notice = editor('t')?.status;
    expect(notice).toMatchObject({ text: '적용하지 않은 편집이 있어 이동하지 않았습니다.', visible: true });

    store().edit('t', (state) => rotateItems(state, new Set([0]), 90), '1쪽을 돌렸습니다.');
    expect(editor('t')?.status).toMatchObject({ text: '1쪽을 돌렸습니다.', visible: false });
    expect(editor('t')?.status?.id).toBeGreaterThan(notice?.id ?? Infinity);
    store().undo('t');
    expect(editor('t')?.status?.visible).toBe(false);
    store().revert('t');
    store().announce('t', '쪽 편집을 적용했습니다.');
    expect(editor('t')?.status).toMatchObject({ text: '쪽 편집을 적용했습니다.', visible: true });
  });

  it('바뀐 것이 없는 편집은 기록하지 않고, 기록은 최대 단계 수까지만 둡니다', () => {
    store().ensureTab('t', 2);
    expect(store().edit('t', (state) => state)).toBe(false);
    expect(editor('t')?.past).toHaveLength(0);
    for (let i = 0; i < EDIT_HISTORY_LIMIT + 5; i += 1) store().edit('t', (state) => rotateItems(state, new Set([0]), 90));
    expect(editor('t')?.past).toHaveLength(EDIT_HISTORY_LIMIT);
  });

  it('적용 중에는 편집·실행 취소를 받지 않습니다', () => {
    store().ensureTab('t', 3);
    store().edit('t', (state) => rotateItems(state, new Set([0]), 90));
    store().setBusy('t', true);
    expect(store().edit('t', (state) => rotateItems(state, new Set([1]), 90))).toBe(false);
    expect(store().undo('t')).toBe(false);
    store().revert('t');
    expect(hasPendingEdits('t')).toBe(true);
  });

  it('되돌리기는 기록까지 비우고, 같은 쪽 수로 다시 준비하면 편집을 그대로 둡니다', () => {
    store().ensureTab('t', 3);
    store().edit('t', (state) => rotateItems(state, new Set([0]), 90));
    store().ensureTab('t', 3, 1);
    expect(hasPendingEdits('t')).toBe(true);
    store().revert('t');
    expect(hasPendingEdits('t')).toBe(false);
    expect(editor('t')?.past).toHaveLength(0);
  });

  it('쪽 수가 바뀌면 새로 시작하고 썸네일 번호를 올립니다', () => {
    store().ensureTab('t', 3);
    store().edit('t', (state) => rotateItems(state, new Set([0]), 90));
    store().ensureTab('t', 5, 4);
    expect(editor('t')?.present.items).toHaveLength(5);
    expect(editor('t')?.revision).toBe(1);
    expect(editor('t')?.selection.focus).toBe(4);
    store().restartAfterApply('t', 2, 7);
    expect(editor('t')?.revision).toBe(2);
    expect(editor('t')?.selection.focus).toBe(1);
  });

  it('썸네일 크기를 설정에 기억합니다', () => {
    const storage = createMemoryStorage();
    setPrefStorage(storage);
    store().setThumbSize('large');
    expect(storage.getItem(THUMB_SIZE_PREF_KEY)).toBe('"large"');
    resetPagesStore();
    expect(store().thumbSize).toBe('large');
  });

  it('탭이 닫히면 그 탭의 편집 상태를 지웁니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    store().ensureTab(tabId, 40);
    expect(store().tabs.has(tabId)).toBe(true);
    await useDocsStore.getState().closeTab(tabId);
    expect(store().tabs.has(tabId)).toBe(false);
  });

  it('빈 쪽 넣기·빼기도 실행 취소 한 단계이고, 목록에서 빠진 빈 쪽은 선택에서도 뺍니다', () => {
    const size = () => ({ width: 595, height: 842 });
    store().ensureTab('t', 3, 1);
    expect(store().edit('t', (state) => insertBlank(state, 1, size, -1), '고른 쪽 뒤에 빈 쪽을 넣었습니다.')).toBe(true);
    store().setSelection('t', { selected: new Set([-1]), anchor: -1, focus: -1 });
    expect(hasPendingEdits('t')).toBe(true);
    const order = () => editor('t')?.present.items.map((item) => item.source);
    expect(order()).toEqual([0, 1, -1, 2]);

    // 빼면(넣은 것을 취소) 선택에서도 빠지고 포커스는 앞쪽(1)으로 갑니다.
    expect(store().edit('t', (state) => toggleDeleteItems(state, new Set([-1])))).toBe(true);
    expect(order()).toEqual([0, 1, 2]);
    expect(editor('t')?.selection).toMatchObject({ anchor: null, focus: 1 });
    expect(editor('t')?.selection.selected.size).toBe(0);
    expect(hasPendingEdits('t')).toBe(false);

    // 실행 취소로 되살리고, 다시 실행으로 다시 뺍니다.
    expect(store().undo('t')).toBe(true);
    expect(order()).toEqual([0, 1, -1, 2]);
    store().setSelection('t', { selected: new Set([-1]), anchor: -1, focus: -1 });
    expect(store().undo('t')).toBe(true);
    expect(order()).toEqual([0, 1, 2]);
    expect(editor('t')?.selection.focus).toBe(1);
    expect(store().redo('t')).toBe(true);
    expect(order()).toEqual([0, 1, -1, 2]);

    // 되돌리기는 끼운 빈 쪽을 모두 버립니다.
    store().setSelection('t', { selected: new Set([-1, 2]), anchor: -1, focus: -1 });
    store().revert('t');
    expect(order()).toEqual([0, 1, 2]);
    expect([...(editor('t')?.selection.selected ?? [])]).toEqual([2]);
  });
});
