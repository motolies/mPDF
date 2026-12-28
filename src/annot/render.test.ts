import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { buildBox, buildFreeText, buildInk, type DraftContext } from './geometry';
import { AnnotationShape, isHighlightKind, type TextRenderInfo } from './render';

const CONTEXT: DraftContext = {
  id: 'm',
  page: 0,
  style: { color: '#ffd400', fillColor: null, opacity: 0.4, strokeWidth: 12, fontSize: 14 },
  now: '',
};
/** 형광펜 시험에는 글꼴 값이 쓰이지 않습니다. */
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

describe('텍스트 상자 배경', () => {
  const text = { font: { family: 'AppleGothic', lineHeight: 1.4 }, metrics: { ascent: 0.88, descent: 0.12 } };
  const rect = { left: 10, bottom: 20, right: 210, top: 90 };

  it('빨간 글자 뒤에서 상자 전체를 흰색으로 가리고 투명 배경이면 칠하지 않습니다', () => {
    const style = { ...CONTEXT.style, color: '#e03131', fillColor: '#ffffff', opacity: 1 };
    const annotation = buildFreeText({ ...CONTEXT, style }, rect, '질문', ['질문']);
    const render = () => renderToStaticMarkup(createElement(AnnotationShape, { annotation, text }));
    const svg = render();
    expect(svg).toContain('fill="#e03131"');
    expect(svg).toContain('<rect x="10" y="20" width="200" height="70" fill="#ffffff"');
    expect(svg.indexOf('<rect')).toBeLessThan(svg.indexOf('<text'));
    annotation.style.fillColor = null;
    expect(render()).not.toContain('<rect');
  });
});
