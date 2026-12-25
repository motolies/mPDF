import { describe, expect, it } from 'vitest';

import {
  clampSelection,
  clearSelection,
  clickSelect,
  emptySelection,
  lastChosen,
  moveFocus,
  pruneSelection,
  selectAll,
  sortedSelection,
  toggleFocused,
  type Selection,
} from './selection';

/** 선택한 쪽을 화면 순서와 무관하게 오름차순으로 봅니다. */
const picked = (selection: Selection) => sortedSelection(selection);

describe('쪽 선택', () => {
  // 화면 순서가 원래 순서와 다른 경우(쪽을 옮긴 뒤)를 기본으로 시험합니다.
  const order = [4, 0, 1, 3, 2];

  it('클릭은 그 쪽만 고르고 기준·포커스를 옮깁니다', () => {
    const next = clickSelect(clickSelect(emptySelection(), order, 1), order, 3);
    expect(picked(next)).toEqual([3]);
    expect(next.anchor).toBe(3);
    expect(next.focus).toBe(3);
  });

  it('Shift+클릭은 기준 쪽부터 화면 순서의 범위를 고릅니다', () => {
    let selection = clickSelect(emptySelection(), order, 0);
    selection = clickSelect(selection, order, 2, { shift: true });
    // 화면 순서 0,1,3,2
    expect(picked(selection)).toEqual([0, 1, 2, 3]);
    expect(selection.anchor).toBe(0);
    // 기준은 그대로라 반대쪽으로 다시 Shift+클릭하면 범위가 바뀝니다.
    selection = clickSelect(selection, order, 4, { shift: true });
    expect(picked(selection)).toEqual([0, 4]);
  });

  it('Cmd/Ctrl+클릭은 하나씩 더하거나 빼고, Cmd+Shift+클릭은 범위를 더합니다', () => {
    let selection = clickSelect(emptySelection(), order, 4);
    selection = clickSelect(selection, order, 3, { mod: true });
    expect(picked(selection)).toEqual([3, 4]);
    selection = clickSelect(selection, order, 4, { mod: true });
    expect(picked(selection)).toEqual([3]);
    // 기준은 마지막으로 Cmd+클릭한 쪽입니다.
    selection = clickSelect(selection, order, 1, { mod: true });
    expect(selection.anchor).toBe(1);
    // 화면 순서 1 → 3 범위(1, 3)를 기존 선택에 더합니다.
    selection = clickSelect(selection, order, 3, { mod: true, shift: true });
    expect(picked(selection)).toEqual([1, 3]);
    selection = clickSelect(selection, order, 2, { mod: true, shift: true });
    expect(picked(selection)).toEqual([1, 2, 3]);
  });

  it('방향키는 선택이 포커스를 따라가고, Shift 는 범위를 넓히고, Cmd 는 포커스만 옮깁니다', () => {
    let selection = emptySelection(0);
    selection = moveFocus(selection, order, 1);
    expect(selection.focus).toBe(1);
    expect(picked(selection)).toEqual([1]);
    selection = moveFocus(selection, order, 2, { shift: true });
    expect(picked(selection)).toEqual([1, 2, 3]);
    // 포커스는 화면 순서 맨 끝(2)에서 세 칸 앞(0)으로 갑니다.
    selection = moveFocus(selection, order, -3, { mod: true });
    expect(selection.focus).toBe(0);
    expect(picked(selection)).toEqual([1, 2, 3]);
    selection = toggleFocused(selection);
    expect(picked(selection)).toEqual([0, 1, 2, 3]);
  });

  it('포커스는 목록 끝에서 멈추고, 칸 번호로 바로 옮길 수 있습니다(Home/End)', () => {
    expect(moveFocus(emptySelection(2), order, 10).focus).toBe(2);
    expect(moveFocus(emptySelection(4), order, -10).focus).toBe(4);
    expect(moveFocus(emptySelection(1), order, 0, {}, order.length - 1).focus).toBe(2);
    expect(moveFocus(emptySelection(1), order, 0, {}, 0).focus).toBe(4);
    // 포커스가 없으면 첫 칸에서 시작합니다.
    expect(moveFocus(emptySelection(), order, 1).focus).toBe(4);
  });

  it('모두 고르기와 풀기는 포커스를 바꾸지 않습니다', () => {
    const all = selectAll(emptySelection(3), order);
    expect(picked(all)).toEqual([0, 1, 2, 3, 4]);
    expect(all.focus).toBe(3);
    const cleared = clearSelection(all);
    expect(cleared.selected.size).toBe(0);
    expect(cleared.focus).toBe(3);
    expect(clearSelection(cleared)).toBe(cleared);
  });

  it('쪽 수가 줄면 없는 쪽을 선택과 포커스에서 뺍니다', () => {
    const selection: Selection = { selected: new Set([0, 3, 5]), anchor: 5, focus: 5 };
    const clamped = clampSelection(selection, 4);
    expect(picked(clamped)).toEqual([0, 3]);
    expect(clamped.anchor).toBeNull();
    expect(clamped.focus).toBe(0);
  });

  it('새 쪽을 넣을 기준은 마지막으로 고른 쪽이고, 포커스가 고른 쪽이 아니면 고른 쪽 중 화면 순서로 맨 뒤 쪽입니다', () => {
    expect(lastChosen(emptySelection(3), order)).toBeNull();
    // 3 을 누른 뒤 Shift+클릭으로 4 까지 고르면 마지막으로 고른 쪽은 4 입니다(화면 순서로는 4 가 맨 앞).
    const range = clickSelect(clickSelect(emptySelection(), order, 3), order, 4, { shift: true });
    expect(lastChosen(range, order)).toBe(4);
    // Cmd+클릭으로 포커스한 쪽을 빼면 남은 쪽 중 화면 순서로 맨 뒤(3)입니다.
    const unpicked = clickSelect(range, order, 4, { mod: true });
    expect(unpicked.focus).toBe(4);
    expect(lastChosen(unpicked, order)).toBe(3);
  });

  it('목록에서 빠진 쪽(빈 쪽)을 선택·기준에서 빼고, 포커스는 앞쪽의 가장 가까운 남은 쪽으로 옮깁니다', () => {
    const before = [0, 1, -1, -2, 2];
    const after = [0, 1, 2];
    const selection: Selection = { selected: new Set([1, -1, -2]), anchor: -1, focus: -2 };
    const pruned = pruneSelection(selection, after, before);
    expect(picked(pruned)).toEqual([1]);
    expect(pruned.anchor).toBeNull();
    expect(pruned.focus).toBe(1);
    // 앞쪽에 남은 쪽이 없으면 뒤쪽으로 갑니다.
    expect(pruneSelection({ selected: new Set(), anchor: null, focus: -1 }, [0, 1], [-1, 0, 1]).focus).toBe(0);
    // 빠진 것이 없으면 같은 객체입니다.
    const kept: Selection = { selected: new Set([0]), anchor: 0, focus: 2 };
    expect(pruneSelection(kept, after, before)).toBe(kept);
  });
});
