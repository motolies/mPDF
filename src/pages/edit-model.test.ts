import { describe, expect, it } from 'vitest';

import type { PageSize } from '../ipc/types';
import {
  FALLBACK_BLANK_SIZE,
  MAX_BLANK_SIDE,
  indexOfSource,
  initialEdit,
  insertBlank,
  isBlank,
  isEdited,
  moveItems,
  moveItemsBy,
  movedPositions,
  nextBlankId,
  normalizeRotation,
  pageMapping,
  rotateItems,
  summarizeEdit,
  toPageEdit,
  toggleDeleteItems,
  type EditState,
} from './edit-model';

/** 화면 순서의 원래 쪽 번호입니다. */
const order = (state: EditState) => state.items.map((item) => item.source);

describe('편집 모델', () => {
  it('처음 상태는 편집이 없고 그대로 적용하면 모든 쪽이 순서대로 남습니다', () => {
    const state = initialEdit(4);
    expect(isEdited(state)).toBe(false);
    expect(toPageEdit(state).pages).toEqual([0, 1, 2, 3].map((source) => ({ source, rotateBy: 0 })));
    expect(pageMapping(state).newIndexOf).toEqual([0, 1, 2, 3]);
  });

  it('회전은 90도 단위로 쌓이고 한 바퀴 돌면 편집이 없는 것으로 봅니다', () => {
    let state = initialEdit(3);
    state = rotateItems(state, new Set([1]), 90);
    expect(state.items[1]?.rotateBy).toBe(90);
    state = rotateItems(state, new Set([1, 2]), -90);
    expect(state.items.map((item) => item.rotateBy)).toEqual([0, 0, 270]);
    state = rotateItems(state, new Set([2]), 90);
    expect(isEdited(state)).toBe(false);
    expect(normalizeRotation(-450)).toBe(270);
  });

  it('고른 쪽이 없거나 돌릴 각도가 0이면 같은 객체를 돌려줍니다(실행 취소 기록이 쌓이지 않게)', () => {
    const state = initialEdit(3);
    expect(rotateItems(state, new Set(), 90)).toBe(state);
    expect(rotateItems(state, new Set([0]), 360)).toBe(state);
    expect(toggleDeleteItems(state, new Set([9]))).toBe(state);
    expect(moveItems(state, new Set([0]), 0)).toBe(state);
    expect(moveItems(state, new Set([0]), 1)).toBe(state);
  });

  it('삭제는 표시만 하고, 고른 쪽이 모두 삭제 예정이면 되살립니다', () => {
    let state = initialEdit(4);
    state = toggleDeleteItems(state, new Set([1]));
    expect(state.items.map((item) => item.deleted)).toEqual([false, true, false, false]);
    // 하나라도 삭제 예정이 아니면 모두 삭제 예정으로 둡니다.
    state = toggleDeleteItems(state, new Set([1, 2]));
    expect(state.items.map((item) => item.deleted)).toEqual([false, true, true, false]);
    state = toggleDeleteItems(state, new Set([1, 2]));
    expect(isEdited(state)).toBe(false);
  });

  it('지울 쪽은 결과에서 빠지고 대응은 -1, 남은 쪽은 앞으로 당겨집니다', () => {
    let state = initialEdit(5);
    state = toggleDeleteItems(state, new Set([0, 3]));
    expect(toPageEdit(state).pages.map((page) => page.source)).toEqual([1, 2, 4]);
    expect(pageMapping(state).newIndexOf).toEqual([-1, 0, 1, -1, 2]);
    expect(summarizeEdit(state)).toEqual({ rotated: 0, deleted: 2, inserted: 0, remaining: 3, reordered: false });
  });

  it('지울 쪽의 회전은 편집으로 세지 않습니다', () => {
    let state = rotateItems(initialEdit(3), new Set([1]), 90);
    state = toggleDeleteItems(state, new Set([1]));
    expect(summarizeEdit(state).rotated).toBe(0);
    expect(toPageEdit(state).pages).toEqual([
      { source: 0, rotateBy: 0 },
      { source: 2, rotateBy: 0 },
    ]);
  });

  it('여러 쪽을 칸 사이 번호로 옮기면 떨어져 있던 쪽도 원래 순서대로 한데 모입니다', () => {
    const state = initialEdit(6);
    // 0 1 2 3 4 5 에서 1·4 를 5 앞(칸 사이 5)으로
    const moved = moveItems(state, new Set([4, 1]), 5);
    expect(order(moved)).toEqual([0, 2, 3, 1, 4, 5]);
    expect(summarizeEdit(moved).reordered).toBe(true);
    // 맨 앞, 맨 뒤
    expect(order(moveItems(state, new Set([3]), 0))).toEqual([3, 0, 1, 2, 4, 5]);
    expect(order(moveItems(state, new Set([0, 1]), 6))).toEqual([2, 3, 4, 5, 0, 1]);
    // 범위를 넘는 번호는 끝으로 자릅니다.
    expect(order(moveItems(state, new Set([0]), 99))).toEqual([1, 2, 3, 4, 5, 0]);
  });

  it('옮긴 뒤 대응은 새 순서를 따르고 회전·삭제 표시는 쪽과 함께 갑니다', () => {
    let state = rotateItems(initialEdit(4), new Set([3]), 90);
    state = toggleDeleteItems(state, new Set([1]));
    state = moveItems(state, new Set([3]), 0);
    expect(order(state)).toEqual([3, 0, 1, 2]);
    expect(toPageEdit(state).pages).toEqual([
      { source: 3, rotateBy: 90 },
      { source: 0, rotateBy: 0 },
      { source: 2, rotateBy: 0 },
    ]);
    expect(pageMapping(state).newIndexOf).toEqual([1, -1, 2, 0]);
    expect(indexOfSource(state, 2)).toBe(3);
  });

  it('키보드 이동은 묶음을 한 칸씩 옮기고 끝에서 멈춥니다', () => {
    const state = initialEdit(5);
    expect(order(moveItemsBy(state, new Set([2]), 1))).toEqual([0, 1, 3, 2, 4]);
    expect(order(moveItemsBy(state, new Set([2]), -1))).toEqual([0, 2, 1, 3, 4]);
    expect(order(moveItemsBy(state, new Set([1, 2]), 1))).toEqual([0, 3, 1, 2, 4]);
    expect(order(moveItemsBy(state, new Set([1, 3]), -1))).toEqual([1, 3, 0, 2, 4]);
    // 한 줄(3칸) 아래로
    expect(order(moveItemsBy(state, new Set([0]), 3))).toEqual([1, 2, 3, 0, 4]);
    // 이미 끝이면 그대로
    expect(moveItemsBy(state, new Set([4]), 1)).toBe(state);
    expect(moveItemsBy(state, new Set([0]), -1)).toBe(state);
  });

  it('옮긴 쪽만 새 번호를 표시하고, 앞쪽을 지워 번호만 당겨진 쪽은 표시하지 않습니다', () => {
    const deletedOnly = toggleDeleteItems(initialEdit(5), new Set([0]));
    expect([...movedPositions(deletedOnly)]).toEqual([-1, -1, -1, -1, -1]);
    // 0 1 2 3 4 5 에서 4 를 1 앞으로: 0 4 1 2 3 5 → 4 는 새 1쪽, 1·2·3 은 한 칸씩 밀림, 5 는 그대로
    const moved = moveItems(initialEdit(6), new Set([4]), 1);
    expect([...movedPositions(moved)]).toEqual([-1, 1, 2, 3, 4, -1]);
    // 지운 쪽과 옮긴 쪽이 함께 있을 때
    const both = toggleDeleteItems(moveItems(initialEdit(4), new Set([3]), 0), new Set([1]));
    expect(order(both)).toEqual([3, 0, 1, 2]);
    expect([...movedPositions(both)]).toEqual([0, 1, -1, 2]);
  });

  it('대응은 원래 쪽 수만큼 만들고 편집에 없는 쪽은 -1 입니다', () => {
    expect(pageMapping(initialEdit(2), 3).newIndexOf).toEqual([0, 1, -1]);
  });
});

/** 시험용 쪽 크기입니다: 2쪽(0부터)만 가로, 나머지는 A5 세로입니다. */
const sizes: PageSize[] = [
  { width: 420, height: 595 },
  { width: 420, height: 595 },
  { width: 842, height: 595 },
  { width: 420, height: 595 },
  { width: 420, height: 595 },
];
const sizeOf = (source: number) => sizes[source];

describe('빈 쪽 끼우기', () => {
  it('고른 쪽 바로 뒤에 넣고, 크기는 앞쪽의 크기를 따르며 식별자는 음수입니다', () => {
    const state = insertBlank(initialEdit(5), 2, sizeOf);
    expect(order(state)).toEqual([0, 1, 2, -1, 3, 4]);
    const blank = state.items[3];
    expect(blank && isBlank(blank)).toBe(true);
    expect(blank?.blank).toEqual({ width: 842, height: 595 });
    expect(blank?.rotateBy).toBe(0);
    expect(blank?.deleted).toBe(false);
  });

  it('기준 쪽이 없거나 목록에 없으면 맨 끝에 넣습니다', () => {
    expect(order(insertBlank(initialEdit(3), null, sizeOf))).toEqual([0, 1, 2, -1]);
    expect(order(insertBlank(initialEdit(3), 42, sizeOf))).toEqual([0, 1, 2, -1]);
  });

  it('앞쪽의 결과 크기를 쓰므로 90° 돌릴 쪽 뒤에는 가로·세로를 바꾼 크기로 넣습니다', () => {
    const rotated = rotateItems(initialEdit(5), new Set([1]), 90);
    expect(insertBlank(rotated, 1, sizeOf).items[2]?.blank).toEqual({ width: 595, height: 420 });
  });

  it('앞쪽 크기를 모르면 뒤쪽 크기를, 둘 다 모르면 A4 를 씁니다', () => {
    const unknownFirst = (source: number) => (source === 0 ? undefined : sizes[source]);
    // 0쪽 뒤에 넣으면 앞은 0쪽(크기 모름), 뒤는 1쪽입니다.
    expect(insertBlank(initialEdit(3), 0, unknownFirst).items[1]?.blank).toEqual({ width: 420, height: 595 });
    expect(insertBlank(initialEdit(0), null, sizeOf).items[0]?.blank).toEqual(FALLBACK_BLANK_SIZE);
  });

  it('쓸 수 없는 크기(0·NaN)는 건너뛰고, 한 변이 PDF 한도를 넘으면 한도로 줄입니다', () => {
    const odd = (source: number): PageSize | undefined =>
      source === 0 ? { width: 0, height: 842 } : source === 1 ? { width: Number.NaN, height: 10 } : { width: 20000, height: 500.5 };
    // 0쪽 뒤: 앞(0쪽)은 너비 0, 뒤(1쪽)는 NaN 이라 A4 입니다.
    expect(insertBlank(initialEdit(3), 0, odd).items[1]?.blank).toEqual(FALLBACK_BLANK_SIZE);
    expect(insertBlank(initialEdit(3), 2, odd).items[3]?.blank).toEqual({ width: MAX_BLANK_SIDE, height: 500.5 });
  });

  it('빈 쪽 뒤에 이어 넣으면 그 빈 쪽의 크기를 따르고, 식별자는 겹치지 않습니다', () => {
    let state = insertBlank(initialEdit(5), 2, sizeOf);
    expect(nextBlankId(state)).toBe(-2);
    state = insertBlank(state, -1, sizeOf);
    expect(order(state)).toEqual([0, 1, 2, -1, -2, 3, 4]);
    expect(state.items[4]?.blank).toEqual({ width: 842, height: 595 });
    expect(nextBlankId(initialEdit(3))).toBe(-1);
  });

  it('빈 쪽만 끼워도 편집이고, 남는 쪽 수에는 원래 쪽만 세며, 순서가 바뀐 것으로 보지 않습니다', () => {
    const state = insertBlank(initialEdit(3), 0, sizeOf);
    expect(isEdited(state)).toBe(true);
    expect(summarizeEdit(state)).toEqual({ rotated: 0, deleted: 0, inserted: 1, remaining: 3, reordered: false });
    // 원래 쪽을 모두 지우면 빈 쪽이 남아도 남는 쪽은 0 입니다(적용할 수 없음).
    const allDeleted = toggleDeleteItems(state, new Set([0, 1, 2]));
    expect(summarizeEdit(allDeleted)).toMatchObject({ remaining: 0, deleted: 3, inserted: 1 });
  });

  it('빈 쪽은 돌리지 않고, 빈 쪽만 고르면 같은 객체를 돌려줍니다', () => {
    const state = insertBlank(initialEdit(3), 0, sizeOf);
    expect(rotateItems(state, new Set([-1]), 90)).toBe(state);
    const turned = rotateItems(state, new Set([-1, 2]), 90);
    expect(turned.items.map((item) => item.rotateBy)).toEqual([0, 0, 0, 90]);
  });

  it('빈 쪽을 지우면 삭제 표시 없이 목록에서 빠지고, 원래 쪽은 함께 삭제 표시를 뒤집습니다', () => {
    let state = insertBlank(insertBlank(initialEdit(4), 1, sizeOf), 3, sizeOf);
    expect(order(state)).toEqual([0, 1, -1, 2, 3, -2]);
    const removed = toggleDeleteItems(state, new Set([-1]));
    expect(order(removed)).toEqual([0, 1, 2, 3, -2]);
    expect(removed.items.some((item) => item.deleted)).toBe(false);
    // 원래 쪽과 빈 쪽을 함께 고르면 원래 쪽은 삭제 예정, 빈 쪽은 빠집니다.
    state = toggleDeleteItems(state, new Set([2, -2]));
    expect(order(state)).toEqual([0, 1, -1, 2, 3]);
    expect(state.items.map((item) => item.deleted)).toEqual([false, false, false, true, false]);
    // 고른 원래 쪽이 모두 삭제 예정이면 되살리면서 빈 쪽은 뺍니다.
    state = toggleDeleteItems(state, new Set([2, -1]));
    expect(order(state)).toEqual([0, 1, 2, 3]);
    expect(isEdited(state)).toBe(false);
  });

  it('빈 쪽이 없으면 지금과 같은 요청(blanks 없음)을 만듭니다', () => {
    const edit = toPageEdit(toggleDeleteItems(rotateItems(initialEdit(3), new Set([2]), 90), new Set([0])));
    expect(edit).toEqual({
      pages: [
        { source: 1, rotateBy: 0 },
        { source: 2, rotateBy: 90 },
      ],
    });
    expect('blanks' in edit).toBe(false);
  });

  it('빈 쪽은 결과 문서에서의 쪽 번호(오름차순)와 크기로 넣고, 원래 쪽은 결과 순서대로 pages 에 둡니다', () => {
    // 0 1 2 3 4 → 맨 앞·가운데 연속 두 개·맨 끝에 빈 쪽, 1쪽 삭제, 4쪽을 맨 앞으로
    let state = insertBlank(initialEdit(5), 2, sizeOf); // 0 1 2 B1 3 4
    state = insertBlank(state, -1, sizeOf); // 0 1 2 B1 B2 3 4
    state = insertBlank(state, 4, sizeOf); // 0 1 2 B1 B2 3 4 B3
    state = insertBlank(state, null, sizeOf); // … B3 B4
    state = moveItems(state, new Set([-4]), 0); // B4 0 1 2 B1 B2 3 4 B3
    state = toggleDeleteItems(state, new Set([1])); // B4 0 (1) 2 B1 B2 3 4 B3
    state = moveItems(state, new Set([4]), 1); // B4 4 0 (1) 2 B1 B2 3 B3
    expect(order(state)).toEqual([-4, 4, 0, 1, 2, -1, -2, 3, -3]);

    const edit = toPageEdit(state);
    expect(edit.pages).toEqual([4, 0, 2, 3].map((source) => ({ source, rotateBy: 0 })));
    // 결과: B4 4 0 2 B1 B2 3 B3 → 빈 쪽은 0, 4, 5, 7 번째
    expect(edit.blanks?.map((blank) => blank.index)).toEqual([0, 4, 5, 7]);
    expect(edit.blanks?.[1]).toEqual({ index: 4, width: 842, height: 595 });
    expect(edit.pages.length + (edit.blanks?.length ?? 0)).toBe(8);
  });

  it('쪽 대응은 빈 쪽으로 밀린 번호를 반영합니다', () => {
    let state = insertBlank(initialEdit(4), null, sizeOf);
    state = moveItems(state, new Set([-1]), 0); // B 0 1 2 3
    state = insertBlank(state, 1, sizeOf); // B 0 1 B 2 3
    state = toggleDeleteItems(state, new Set([2])); // B 0 1 B (2) 3
    expect(pageMapping(state).newIndexOf).toEqual([1, 2, -1, 4]);
  });

  it('빈 쪽은 늘 결과 번호를, 원래 쪽은 빈 쪽으로 번호만 밀렸으면 표시하지 않습니다', () => {
    const inserted = insertBlank(initialEdit(4), 0, sizeOf); // 0 B 1 2 3
    expect([...movedPositions(inserted)]).toEqual([-1, 1, -1, -1, -1]);
    // 빈 쪽과 함께 실제로 옮긴 쪽은 결과 번호(빈 쪽 포함)를 표시합니다: 0 B 3 1 2 → 3 은 새 2쪽
    const moved = moveItems(inserted, new Set([3]), 2);
    expect(order(moved)).toEqual([0, -1, 3, 1, 2]);
    expect([...movedPositions(moved)]).toEqual([-1, 1, 2, 3, 4]);
  });
});
