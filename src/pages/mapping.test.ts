import { describe, expect, it } from 'vitest';

import type { Bookmark } from '../ipc/types';
import { initialEdit, insertBlank, moveItems, pageMapping, toggleDeleteItems } from './edit-model';
import { isIdentityMapping, mapBookPageStart, mapPageAfterEdit, remapBookmarks } from './mapping';

/** 시험용 책갈피입니다. */
const bookmark = (page: number, label = ''): Bookmark => ({ page, label, createdAt: page });

describe('쪽 대응', () => {
  it('남은 쪽은 새 번호로, 지운 쪽은 뒤쪽의 가장 가까운 남은 쪽으로 갑니다', () => {
    const mapping = { newIndexOf: [2, -1, -1, 0, 1] };
    expect(mapPageAfterEdit(mapping, 0)).toBe(2);
    expect(mapPageAfterEdit(mapping, 1)).toBe(0);
    expect(mapPageAfterEdit(mapping, 4)).toBe(1);
  });

  it('뒤에 남은 쪽이 없으면 앞쪽에서 찾고, 범위를 벗어난 번호는 끝으로 자릅니다', () => {
    const mapping = { newIndexOf: [0, 1, -1, -1] };
    expect(mapPageAfterEdit(mapping, 3)).toBe(1);
    expect(mapPageAfterEdit(mapping, 99)).toBe(1);
    expect(mapPageAfterEdit(mapping, -5)).toBe(0);
    expect(mapPageAfterEdit({ newIndexOf: [-1, -1] }, 1)).toBe(0);
  });

  it('책갈피는 새 쪽으로 옮기고 지운 쪽의 책갈피는 버린 뒤 쪽 순서로 정렬합니다', () => {
    const mapping = { newIndexOf: [2, -1, 0, 1] };
    const moved = remapBookmarks([bookmark(0, '표지'), bookmark(1, '지움'), bookmark(3, '끝')], mapping);
    expect(moved).toEqual([
      { page: 1, label: '끝', createdAt: 3 },
      { page: 2, label: '표지', createdAt: 0 },
    ]);
  });

  it('번호가 하나도 바뀌지 않는 대응을 알아봅니다', () => {
    expect(isIdentityMapping({ newIndexOf: [0, 1, 2] })).toBe(true);
    expect(isIdentityMapping({ newIndexOf: [0, 1, -1] })).toBe(false);
    expect(isIdentityMapping({ newIndexOf: [1, 0] })).toBe(false);
  });

  it('책갈피는 끼운 빈 쪽만큼 밀린 번호로 옮깁니다', () => {
    const size = () => ({ width: 595, height: 842 });
    // 0 1 2 3 → B 0 1 B 2 3 (맨 앞과 1쪽 뒤에 빈 쪽)
    let state = insertBlank(initialEdit(4), 1, size);
    state = moveItems(insertBlank(state, null, size), new Set([-2]), 0);
    const mapping = pageMapping(state, 4);
    expect(mapping.newIndexOf).toEqual([1, 2, 4, 5]);
    expect(remapBookmarks([bookmark(0), bookmark(2), bookmark(3)], mapping).map((item) => item.page)).toEqual([1, 4, 5]);
    expect(isIdentityMapping(mapping)).toBe(false);
  });

  it('책 쪽 번호 맞춤은 새 번호로 옮기고, 그 쪽이 지워졌으면 뒤쪽의 가장 가까운 남은 쪽, 뒤에 없으면 풉니다', () => {
    const size = () => ({ width: 595, height: 842 });
    // 0 1 2 3 4 에서 0쪽 뒤에 빈 쪽, 2쪽과 4쪽 삭제 → 0 B 1 (2) 3 (4)
    const state = toggleDeleteItems(insertBlank(initialEdit(5), 0, size), new Set([2, 4]));
    const mapping = pageMapping(state, 5);
    expect(mapping.newIndexOf).toEqual([0, 2, -1, 3, -1]);
    expect(mapBookPageStart(mapping, 1)).toBe(2);
    expect(mapBookPageStart(mapping, 2)).toBe(3);
    expect(mapBookPageStart(mapping, 4)).toBeNull();
    expect(mapBookPageStart(mapping, null)).toBeNull();
    expect(mapBookPageStart(mapping, 99)).toBeNull();
  });
});
