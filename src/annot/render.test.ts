import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { buildBox, buildInk, type DraftContext } from './geometry';
import { AnnotationShape, isHighlightKind, type TextRenderInfo } from './render';

const CONTEXT: DraftContext = {
  id: 'm',
  page: 0,
  style: { color: '#ffd400', fillColor: null, opacity: 0.4, strokeWidth: 12, fontSize: 14 },
  now: '',
};
/** 글자를 그리지 않는 종류만 시험하므로 글꼴 값은 쓰이지 않습니다. */
const NO_TEXT = {} as TextRenderInfo;

describe('자유 형광펜 그리기', () => {
  const marker = buildInk(CONTEXT, [[{ x: 0, y: 0 }, { x: 10, y: 0 }], [{ x: 0, y: 5 }, { x: 10, y: 5 }]], 'marker');

  it('획마다 경로 하나를 둥근 끝·이음의 반투명 선으로 긋습니다', () => {
    const svg = renderToStaticMarkup(createElement(AnnotationShape, { annotation: marker, text: NO_TEXT }));
    expect(svg.match(/<path /g)).toHaveLength(2);
    for (const attribute of ['fill="none"', 'stroke="#ffd400"', 'stroke-opacity="0.4"', 'stroke-width="12"']) expect(svg).toContain(attribute);
    expect(svg).toContain('stroke-linecap="round"');
    expect(svg).toContain('stroke-linejoin="round"');
  });

  it('곱하기 층에 그리는 형광펜에 들어가고, 펜·도형은 들어가지 않습니다', () => {
    expect(isHighlightKind(marker)).toBe(true);
    expect(isHighlightKind(buildInk(CONTEXT, marker.points))).toBe(false);
    expect(isHighlightKind(buildBox('square', CONTEXT, { x: 0, y: 0 }, { x: 9, y: 9 }))).toBe(false);
  });
});
