import { describe, expect, it } from 'vitest';

import { KIND_LABELS, TOOL_META, commonStyleFields, styleFieldsFor } from './annot-meta';

describe('commonStyleFields', () => {
  it('텍스트 상자는 글자색과 배경색을 따로 바꿀 수 있습니다', () => {
    expect(styleFieldsFor('freeText')).toEqual({ color: true, fill: true, fontSize: true, strokeWidth: false, opacity: false });
  });

  it('한 종류면 그 종류의 항목과 같습니다', () => {
    expect(commonStyleFields(['square'])).toEqual(styleFieldsFor('square'));
  });

  it('여러 종류면 모두 가진 항목만 남깁니다(사각형+선 → 색·굵기·불투명도, 채움 없음)', () => {
    expect(commonStyleFields(['square', 'line'])).toEqual({ color: true, fill: false, strokeWidth: true, opacity: true, fontSize: false });
    expect(commonStyleFields(['highlight', 'freeText', 'note'])).toEqual({
      color: true,
      fill: false,
      strokeWidth: false,
      opacity: false,
      fontSize: false,
    });
  });

  it('펜형 형광펜은 색·굵기·불투명도이고, 글자 형광펜과 함께 고르면 굵기는 빠집니다', () => {
    expect(KIND_LABELS.marker).toBe('펜형 형광펜');
    expect(KIND_LABELS.areaHighlight).toBe('사각형 형광펜');
    expect(KIND_LABELS.highlight).toBe('형광펜');
    expect(styleFieldsFor('marker')).toEqual({ color: true, fill: false, strokeWidth: true, opacity: true, fontSize: false });
    expect(commonStyleFields(['marker', 'highlight'])).toMatchObject({ color: true, strokeWidth: false, opacity: true });
  });

  it('종류가 없으면 색만 남깁니다', () => {
    expect(commonStyleFields([])).toEqual({ color: true, fill: false, strokeWidth: false, opacity: false, fontSize: false });
  });
});

describe('TOOL_META', () => {
  it('지우개 도구는 단축키 E 입니다', () => {
    expect(TOOL_META.eraser).toMatchObject({ label: '지우개', shortcut: 'E' });
  });

  it('손 도구는 단축키 G 이고, 주석을 건드리지 않는다는 설명을 툴팁에 붙입니다', () => {
    expect(TOOL_META.hand).toMatchObject({ tool: 'hand', label: '손', shortcut: 'G' });
    expect(TOOL_META.hand.hint).toContain('주석은 건드리지 않음');
  });

  it('도구 단축키 표(스펙 5.2)는 G/V/H/T/R/O/L/A/P/N/E/C 이고 서로 겹치지 않습니다', () => {
    const shortcuts = Object.values(TOOL_META)
      .map((meta) => meta.shortcut)
      .filter((shortcut): shortcut is string => shortcut !== undefined);
    expect(shortcuts.sort()).toEqual(['A', 'C', 'E', 'G', 'H', 'L', 'N', 'O', 'P', 'R', 'T', 'V']);
    expect(new Set(shortcuts).size).toBe(shortcuts.length);
  });
});
