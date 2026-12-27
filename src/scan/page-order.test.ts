import { describe, expect, it } from 'vitest';
import { movePages, rangeIds, removeBlanks } from './page-order';
import { fresh, layout, type Page } from './model';

const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
const pages: Page[] = ids.map((id, order) => ({
  id,
  order,
  rotation: 0,
  edit: { scale: 100 + order },
  source: { path: id, frame: 0, w: 100, h: 200, dpi: 300, stamp: '', bytes: 10, pdf: false },
}));

describe('썸네일 범위 선택', () => {
  it('앞뒤 어느 방향이든 시작과 끝을 포함합니다', () => {
    expect(rangeIds(ids, 'a', 'e')).toEqual(ids.slice(0, 5));
    expect(rangeIds(ids, 'e', 'a')).toEqual(ids.slice(0, 5));
  });
  it('현재 보이는 순서만 따르고 기준 쪽이 사라지면 클릭한 쪽만 선택합니다', () => {
    expect(rangeIds(['e', 'b', 'd'], 'd', 'e')).toEqual(['e', 'b', 'd']);
    expect(rangeIds(['a', 'c'], 'b', 'c')).toEqual(['c']);
  });
});

describe('썸네일 순서 변경', () => {
  it('체크한 순서와 관계없이 책 순서를 유지하고 이동한 만큼 삽입점을 보정합니다', () => {
    const next = movePages(pages, 'b', ['d', 'b'], 5);
    expect(next.map((p) => p.id)).toEqual(['a', 'c', 'e', 'b', 'd', 'f']);
    expect(next[3]).toBe(pages[1]);
    expect(pages.map((p) => p.id)).toEqual(ids);
    expect(movePages(pages, 'd', ['d', 'b'], 0).map((p) => p.id)).toEqual(['b', 'd', 'a', 'c', 'e', 'f']);
  });
  it('체크하지 않은 쪽은 혼자 이동하고 홀짝과 개별 배율이 올바르게 적용됩니다', () => {
    const next = movePages(pages, 'a', ['b', 'c'], pages.length);
    expect(next.map((p) => p.id)).toEqual(['b', 'c', 'd', 'e', 'f', 'a']);
    const { rows } = layout({ ...fresh(), pages: next });
    expect(rows[0]).toMatchObject({ group: 'odd', edit: { scale: 101 } });
    expect(rows[5]).toMatchObject({ group: 'even', edit: { scale: 100 } });
  });
  it('제자리 또는 잘못된 위치에서는 이력을 만들지 않습니다', () => {
    for (const gap of [-1, 1, 2, 3, 7]) expect(movePages(pages, 'b', ['b', 'c'], gap)).toBe(pages);
  });
});

it('1~5쪽에서 표지와 감지한 빈 원본을 보존하고 직접 넣은 빈 쪽만 제거합니다', () => {
  const book = pages.map((q, i) =>
    i > 0 && i < 5
      ? { ...q, source: { ...q.source, path: '' }, analysis: { blank: true } }
      : { ...q, analysis: { blank: true } },
  );
  const selected = rangeIds(ids, 'a', 'e');
  const moved = movePages(book, 'a', selected, 6);
  expect(moved.map((q) => q.id)).toEqual(['f', 'a', 'b', 'c', 'd', 'e']);
  const result = removeBlanks(book, selected, 4);
  expect(result.pages.map((q) => q.id)).toEqual(['a', 'f']);
  expect(result.index).toBe(1);
  expect(book).toHaveLength(6);
  expect(removeBlanks(book, ['a'], 0).pages).toEqual(book);
});
