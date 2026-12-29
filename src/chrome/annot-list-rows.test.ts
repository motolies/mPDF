import { describe, expect, it } from 'vitest';

import type { Annotation } from '../ipc';
import { DEFAULT_STYLES } from '../store/annot-styles';
import {
  NO_FILTER,
  annotationExcerpt,
  annotationFacets,
  annotationMeta,
  annotationModifiedHint,
  buildAnnotationRows,
  colorKey,
  colorName,
  effectiveFilter,
  isFiltering,
  scrollToRowBelowHeader,
  stickyHeaderAt,
  toggleInSet,
  type AnnotationRow,
} from './annot-list-rows';
import { prefixOffsets, scrollToRow, visibleRows } from './virtual-list';

/** 시험용 주석입니다. */
function annot(id: string, page: number, overrides: Partial<Annotation> = {}): Annotation {
  return {
    id,
    page,
    kind: 'note',
    rect: { left: 0, bottom: 0, right: 20, top: 20 },
    quads: [],
    points: [],
    style: { ...DEFAULT_STYLES.note },
    contents: '',
    textLines: [],
    modified: '',
    foreign: false,
    ...overrides,
  };
}

describe('buildAnnotationRows', () => {
  it('쪽 순서로 머리줄과 주석 줄을 펼치고, 주석이 없는 쪽은 뺍니다', () => {
    const byPage = new Map([
      [5, [annot('e', 5)]],
      [0, [annot('a', 0), annot('b', 0)]],
      [3, []],
    ]);
    const rows = buildAnnotationRows(byPage);
    expect(rows.map((row) => (row.type === 'header' ? `h${row.page}:${row.count}` : row.annotation.id))).toEqual([
      'h0:2',
      'a',
      'b',
      'h5:1',
      'e',
    ]);
    expect(buildAnnotationRows(undefined)).toEqual([]);
  });
});

describe('발췌와 둘째 줄', () => {
  it('긴 수정 일시 앞에 읽기 전용을 두고 전체 연도와 시각은 툴팁에 넣습니다', () => {
    const note = annot('foreign', 0, { contents: '메모입니다', foreign: true, modified: '2026-12-24T09:00:00Z' });
    expect(annotationMeta(note)).toMatch(/^읽기 전용 · 메모 · [^:]+$/);
    expect(annotationModifiedHint(note)).toMatch(/2026.*:.*수정$/);
    expect(annotationModifiedHint({ ...note, modified: '' })).toBeUndefined();
    expect(annotationMeta({ ...note, foreign: false })).not.toContain('읽기 전용');
  });

  it('내용이 있으면 발췌(60자)와 종류를, 없으면 종류 이름만 첫 줄에 씁니다', () => {
    const long = annot('t', 0, { contents: '가'.repeat(80), foreign: true });
    expect(annotationExcerpt(long)).toBe(`${'가'.repeat(60)}…`);
    expect(annotationMeta(long)).toBe('읽기 전용 · 메모');
    const empty = annot('e', 0, { kind: 'square' });
    expect(annotationExcerpt(empty)).toBe('사각형');
    expect(annotationMeta(empty)).toBe('');
  });
});

describe('virtual-list', () => {
  it('줄 높이로 위치를 누적하고 보이는 범위와 스크롤 위치를 계산합니다', () => {
    const offsets = prefixOffsets([26, 44, 44, 26, 44]);
    expect([...offsets]).toEqual([0, 26, 70, 114, 140, 184]);
    expect(visibleRows(offsets, 0, 60, 0)).toEqual({ start: 0, end: 2 });
    expect(visibleRows(offsets, 100, 40, 1)).toEqual({ start: 1, end: 5 });
    expect(visibleRows(prefixOffsets([]), 0, 100)).toEqual({ start: 0, end: 0 });
    expect(scrollToRow(offsets, 4, 0, 100)).toBe(84);
    expect(scrollToRow(offsets, 1, 50, 100)).toBe(26);
    expect(scrollToRow(offsets, 2, 0, 200)).toBeNull();
  });
});

/** 줄 목록을 짧은 글자로 줄입니다(머리줄은 h쪽:개수). */
function shape(rows: readonly AnnotationRow[]): string[] {
  return rows.map((row) => (row.type === 'header' ? `h${row.page}:${row.count}` : row.annotation.id));
}

describe('주석 목록 필터', () => {
  const yellow = '#ffd400';
  const red = '#e03131';
  const byPage = new Map([
    [0, [annot('n1', 0), annot('h1', 0, { kind: 'highlight', style: { ...DEFAULT_STYLES.highlight, color: '#FFD400' } })]],
    [2, [annot('h2', 2, { kind: 'highlight', style: { ...DEFAULT_STYLES.highlight, color: red } })]],
    [4, [annot('s1', 4, { kind: 'square', style: { ...DEFAULT_STYLES.square, color: '#123456' } })]],
  ]);

  it('종류끼리·색끼리는 또는, 두 묶음 사이는 그리고로 거르고 머리줄 개수도 거른 수입니다', () => {
    expect(shape(buildAnnotationRows(byPage, { ...NO_FILTER, kinds: new Set(['highlight']), colors: new Set() }))).toEqual([
      'h0:1',
      'h1',
      'h2:1',
      'h2',
    ]);
    expect(shape(buildAnnotationRows(byPage, { ...NO_FILTER, kinds: new Set(['highlight', 'square']), colors: new Set() }))).toEqual([
      'h0:1',
      'h1',
      'h2:1',
      'h2',
      'h4:1',
      's1',
    ]);
    // 색은 대소문자를 가리지 않습니다.
    expect(shape(buildAnnotationRows(byPage, { ...NO_FILTER, kinds: new Set(['highlight']), colors: new Set([yellow]) }))).toEqual(['h0:1', 'h1']);
    expect(shape(buildAnnotationRows(byPage, { ...NO_FILTER, kinds: new Set(['note']), colors: new Set([red]) }))).toEqual([]);
    expect(shape(buildAnnotationRows(byPage, NO_FILTER))).toEqual(['h0:2', 'n1', 'h1', 'h2:1', 'h2', 'h4:1', 's1']);
  });

  it('발췌 밖의 긴 메모와 텍스트 상자의 모든 줄을 대소문자와 공백 차이 없이 검색합니다', () => {
    const data = new Map([
      [4, [annot('note', 4, { contents: '가'.repeat(90) + '다시\n  Check'.normalize('NFD') })]],
      [1, [
        annot('box', 1, { kind: 'freeText', textLines: ['다시', 'CHECK'], foreign: true }),
        annot('other', 1, { contents: '다시\tcheck' }),
        annot('empty', 1),
      ]],
    ]);
    const search = { ...NO_FILTER, query: ' 다시  cHeCk ' };
    expect(shape(buildAnnotationRows(data, search))).toEqual(['h1:2', 'box', 'other', 'h4:1', 'note']);
    expect(isFiltering({ ...search, query: '   ' })).toBe(false);
    expect(shape(buildAnnotationRows(data, { ...search, query: '' }))).toContain('empty');
  });

  it('종류·색·검색어를 함께 적용하고 칩이 사라져도 검색어는 유지합니다', () => {
    const data = new Map([[0, [
      annot('yes', 0, { contents: '복습' }),
      annot('kind', 0, { contents: '복습', kind: 'square' }),
      annot('color', 0, { contents: '복습', style: { ...DEFAULT_STYLES.note, color: red } }),
      annot('text', 0, { contents: '완료' }),
    ]]]);
    const filter = { kinds: new Set(['note'] as const), colors: new Set([yellow]), query: '복습' };
    expect(shape(buildAnnotationRows(data, filter))).toEqual(['h0:1', 'yes']);
    expect(effectiveFilter(filter, annotationFacets(undefined)).query).toBe('복습');
  });

  it('실제로 있는 종류(정해진 순서)와 쓰인 색(미리 정한 색 먼저)만 모읍니다', () => {
    const facets = annotationFacets(byPage);
    expect(facets.kinds).toEqual(['highlight', 'square', 'note']);
    // 메모 기본색은 노랑입니다. 처음 나온 순서(노랑 → 빨강)가 아니라 미리 정한 색 순서(빨강 → 노랑)이고, 그 밖의 색은 뒤입니다.
    expect(colorKey(DEFAULT_STYLES.note.color)).toBe(yellow);
    expect(facets.colors).toEqual([red, yellow, '#123456']);
    expect(facets.pages).toEqual([0, 2, 4]);
    expect(facets.total).toBe(4);
    expect(annotationFacets(undefined)).toEqual({ kinds: [], colors: [], pages: [], total: 0 });
    expect(colorName('#FFD400')).toBe('노랑');
    expect(colorName('#123456')).toBe('#123456');
  });

  it('목록에서 사라진 종류·색과 선택지가 하나뿐인 묶음의 조건은 풉니다', () => {
    const facets = annotationFacets(byPage);
    const chosen = { ...NO_FILTER, kinds: new Set(['highlight', 'ink'] as const), colors: new Set([yellow]) };
    const effective = effectiveFilter(chosen, facets);
    expect([...effective.kinds]).toEqual(['highlight']);
    expect([...effective.colors]).toEqual([yellow]);
    // 바뀐 것이 없으면 같은 객체입니다(메모가 흔들리지 않게).
    const stable = { ...NO_FILTER, kinds: new Set(['highlight'] as const), colors: new Set<string>() };
    expect(effectiveFilter(stable, facets)).toBe(stable);

    const single = annotationFacets(new Map([[0, [annot('a', 0), annot('b', 0)]]]));
    const loose = effectiveFilter({ ...NO_FILTER, kinds: new Set(['note'] as const), colors: new Set([colorKey(DEFAULT_STYLES.note.color)]) }, single);
    expect(isFiltering(loose)).toBe(false);
  });

  it('집합의 값을 켜고 끕니다', () => {
    const once = toggleInSet(new Set(['a']), 'b');
    expect([...once]).toEqual(['a', 'b']);
    expect([...toggleInSet(once, 'a')]).toEqual(['b']);
    expect(isFiltering(NO_FILTER)).toBe(false);
  });
});

describe('위에 붙는 쪽 머리줄', () => {
  const H = 28;
  const I = 44;
  // h0(0~28) a(28~72) b(72~116) h5(116~144) e(144~188)
  const rows = buildAnnotationRows(
    new Map([
      [0, [annot('a', 0), annot('b', 0)]],
      [5, [annot('e', 5)]],
    ]),
  );
  const offsets = prefixOffsets(rows.map((row) => (row.type === 'header' ? H : I)));

  it('맨 위 줄이 속한 묶음의 머리줄을 고르고, 다음 머리줄이 다가오면 그만큼 밀어 올립니다', () => {
    expect(stickyHeaderAt(rows, offsets, 0, H)).toEqual({ page: 0, count: 2, offset: 0 });
    expect(stickyHeaderAt(rows, offsets, 50, H)).toEqual({ page: 0, count: 2, offset: 0 });
    // 다음 머리줄(116)이 위에서 28 안으로 들어오면 겹치지 않게 밀립니다.
    expect(stickyHeaderAt(rows, offsets, 100, H)).toEqual({ page: 0, count: 2, offset: -12 });
    expect(stickyHeaderAt(rows, offsets, 116, H)).toEqual({ page: 5, count: 1, offset: 0 });
    expect(stickyHeaderAt(rows, offsets, 170, H)).toEqual({ page: 5, count: 1, offset: 0 });
    expect(stickyHeaderAt([], prefixOffsets([]), 0, H)).toBeNull();
  });

  it('줄로 스크롤할 때 위에 붙은 머리줄에 가리지 않게 합니다', () => {
    // b(72~116)를 화면 위쪽에서 보이게 하면 머리줄 높이만큼 더 위로 둡니다.
    expect(scrollToRowBelowHeader(offsets, 2, 100, 60, H)).toBe(44);
    // 아래쪽에서 보이게 할 때는 화면 끝에 맞춥니다.
    expect(scrollToRowBelowHeader(offsets, 4, 0, 100, H)).toBe(88);
    // 머리줄 아래에 다 보이면 그대로 둡니다.
    expect(scrollToRowBelowHeader(offsets, 1, 0, 100, H)).toBeNull();
    // 머리줄에 가린 줄은 보이게 옮깁니다(a 는 28~72, 스크롤 20 이면 머리줄 아래는 48부터).
    expect(scrollToRowBelowHeader(offsets, 1, 20, 100, H)).toBe(0);
  });
});
