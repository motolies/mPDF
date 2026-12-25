import { describe, expect, it } from 'vitest';

import type { AnnotStyle, PdfRect } from '../ipc';
import {
  arrowWingLength,
  arrowWings,
  ARROW_HALF_ANGLE_DEG,
  buildBox,
  buildFreeText,
  buildInk,
  buildLine,
  buildMarkup,
  buildNote,
  clampPoint,
  constrain45,
  constrainSquare,
  distance,
  markupLine,
  NOTE_SIZE,
  pageBounds,
  rectFromCorners,
  rectsIntersect,
  selectionBounds,
  shapeStrokeRect,
  unionRects,
  visualBounds,
  type DraftContext,
} from './geometry';

const STYLE: AnnotStyle = { color: '#ff0000', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 14 };
const CONTEXT: DraftContext = { id: 'a1', page: 3, style: STYLE, now: '2026-12-24T00:00:00.000Z' };
const PAGE: PdfRect = { left: 0, bottom: 0, right: 595, top: 842 };

describe('사각형 도우미', () => {
  it('두 사각형의 겹침은 맞닿은 변도 겹친 것으로 봅니다', () => {
    const a = { left: 0, bottom: 0, right: 10, top: 10 };
    expect(rectsIntersect(a, { left: 10, bottom: 5, right: 20, top: 6 })).toBe(true);
    expect(rectsIntersect(a, { left: 10.1, bottom: 5, right: 20, top: 6 })).toBe(false);
    expect(rectsIntersect(a, { left: 2, bottom: 2, right: 3, top: 3 })).toBe(true);
  });

  it('여러 주석의 묶음 경계는 각 주석의 그린 경계(선 굵기 포함)를 합칩니다', () => {
    const line = buildLine('line', CONTEXT, { x: 10, y: 10 }, { x: 50, y: 10 });
    const box = buildBox('square', CONTEXT, { x: 100, y: 100 }, { x: 120, y: 130 });
    expect(selectionBounds([line, box])).toEqual({ left: 9, bottom: 9, right: 120, top: 130 });
  });

  it('두 점·여러 사각형의 경계를 구하고 쪽 경계를 정리합니다', () => {
    expect(rectFromCorners({ x: 30, y: 10 }, { x: 5, y: 40 })).toEqual({ left: 5, bottom: 10, right: 30, top: 40 });
    expect(unionRects([{ left: 1, bottom: 2, right: 3, top: 4 }, { left: 0, bottom: 3, right: 5, top: 9 }])).toEqual({
      left: 0,
      bottom: 2,
      right: 5,
      top: 9,
    });
    expect(pageBounds({ rotation: 90, cropBox: { left: 50, bottom: 800, right: 10, top: 20 } })).toEqual({
      left: 10,
      bottom: 20,
      right: 50,
      top: 800,
    });
    expect(clampPoint({ x: -5, y: 900 }, PAGE)).toEqual({ x: 0, y: 842 });
  });
});

describe('Shift 고정', () => {
  it('정사각: 긴 축 길이로 맞추고 쪽 밖이면 정사각을 유지한 채 줄입니다', () => {
    expect(constrainSquare({ x: 100, y: 100 }, { x: 160, y: 120 }, PAGE)).toEqual({ x: 160, y: 160 });
    expect(constrainSquare({ x: 100, y: 100 }, { x: 40, y: 130 }, PAGE)).toEqual({ x: 40, y: 160 });
    // 아래로 100 이 필요하지만 쪽 아래까지 20 뿐 → 변 20 으로 줄어듭니다.
    const clipped = constrainSquare({ x: 100, y: 20 }, { x: 200, y: 0 }, PAGE);
    expect(clipped).toEqual({ x: 120, y: 0 });
  });

  it('45도: 가장 가까운 45도 배수 방향으로 맞추고 길이를 유지합니다', () => {
    const origin = { x: 100, y: 100 };
    const horizontal = constrain45(origin, { x: 200, y: 110 }, PAGE);
    expect(horizontal.y).toBeCloseTo(100, 9);
    expect(horizontal.x).toBeCloseTo(100 + Math.hypot(100, 10), 9);
    const diagonal = constrain45(origin, { x: 160, y: 150 }, PAGE);
    expect(diagonal.x - origin.x).toBeCloseTo(diagonal.y - origin.y, 9);
    const vertical = constrain45(origin, { x: 95, y: 20 }, PAGE);
    expect(vertical.x).toBeCloseTo(100, 9);
    expect(vertical.y).toBeLessThan(100);
    // 쪽 밖으로 나가면 각도를 유지한 채 줄입니다.
    const clipped = constrain45({ x: 10, y: 10 }, { x: -50, y: -40 }, PAGE);
    expect(clipped.x).toBeCloseTo(0, 9);
    expect(clipped.y).toBeCloseTo(0, 9);
    expect(constrain45(origin, origin, PAGE)).toEqual(origin);
  });
});

describe('화살촉', () => {
  it('굵기 2pt 에서 날개 12pt(스파이크 값), 반각 25도입니다', () => {
    expect(arrowWingLength(2)).toBe(12);
    expect(arrowWingLength(0.5)).toBe(8);
    expect(arrowWingLength(6)).toBe(24);
    const start = { x: 120, y: 380 };
    const end = { x: 420, y: 300 };
    const [w1, w2] = arrowWings(start, end, 2);
    // 스파이크(q3-line.json) PDFium 외형의 날개 좌표와 같습니다.
    expect(w1.x).toBeCloseTo(410.798, 2);
    expect(w1.y).toBeCloseTo(307.702, 2);
    expect(w2.x).toBeCloseTo(408.185, 2);
    expect(w2.y).toBeCloseTo(297.902, 2);
    expect(distance(w1, end)).toBeCloseTo(12, 9);
    const lineAngle = Math.atan2(end.y - start.y, end.x - start.x);
    const wingAngle = Math.atan2(end.y - w1.y, end.x - w1.x);
    expect(Math.abs(wingAngle - lineAngle) * (180 / Math.PI)).toBeCloseTo(ARROW_HALF_ANGLE_DEG, 6);
  });

  it('짧은 선에서는 날개가 선 길이의 절반을 넘지 않습니다', () => {
    const [w1] = arrowWings({ x: 0, y: 0 }, { x: 10, y: 0 }, 2);
    expect(distance(w1, { x: 10, y: 0 })).toBeCloseTo(5, 9);
  });
});

describe('밑줄·취소선·도형 선 위치(PDFium 외형과 같음)', () => {
  it('밑줄은 아래 변 + 1pt, 취소선은 세로 가운데입니다', () => {
    const quad = { left: 61.328, bottom: 638.896, right: 258.816, top: 653.056 };
    expect(markupLine('underline', quad)[0].y).toBeCloseTo(639.896, 6);
    const strike = { left: 60.464, bottom: 598.896, right: 268.448, top: 613.056 };
    expect(markupLine('strikeout', strike)[0].y).toBeCloseTo(605.976, 6);
    expect(markupLine('strikeout', strike)[1].x).toBe(268.448);
  });

  it('사각형·타원 선은 굵기의 절반만큼 안쪽입니다', () => {
    expect(shapeStrokeRect({ left: 330, bottom: 420, right: 450, top: 490 }, 3)).toEqual({
      left: 331.5,
      bottom: 421.5,
      right: 448.5,
      top: 488.5,
    });
  });
});

describe('끌기 → 주석', () => {
  it('종류별 위치 값 규칙을 지킵니다', () => {
    const square = buildBox('square', CONTEXT, { x: 50, y: 60 }, { x: 10, y: 20 });
    expect(square).toMatchObject({ kind: 'square', page: 3, rect: { left: 10, bottom: 20, right: 50, top: 60 }, quads: [], points: [] });
    const area = buildBox('areaHighlight', CONTEXT, { x: 0, y: 0 }, { x: 5, y: 5 });
    expect(area.quads).toEqual([area.rect]);

    const arrow = buildLine('arrow', CONTEXT, { x: 10, y: 10 }, { x: 40, y: 0 });
    expect(arrow.points).toEqual([[{ x: 10, y: 10 }, { x: 40, y: 0 }]]);
    expect(arrow.rect).toEqual({ left: 10, bottom: 0, right: 40, top: 10 });

    const ink = buildInk(CONTEXT, [[{ x: 1, y: 2 }, { x: 5, y: 9 }], [], [{ x: -1, y: 4 }]]);
    expect(ink.points).toHaveLength(2);
    expect(ink.rect).toEqual({ left: -1, bottom: 2, right: 5, top: 9 });

    const markup = buildMarkup('underline', CONTEXT, [
      { left: 10, bottom: 100, right: 200, top: 112 },
      { left: 10, bottom: 80, right: 90, top: 92 },
    ]);
    expect(markup.rect).toEqual({ left: 10, bottom: 80, right: 200, top: 112 });

    const text = buildFreeText(CONTEXT, { left: 0, bottom: 0, right: 100, top: 20 }, '가나다', ['가나다']);
    expect(text).toMatchObject({ contents: '가나다', textLines: ['가나다'], foreign: false, modified: CONTEXT.now });
    expect(text.style).not.toBe(STYLE); // 모양은 복사본입니다.
  });

  it('자유 형광펜은 펜과 같은 위치 값이고, 화면 경계에 굵기의 절반을 더합니다', () => {
    const marker = buildInk({ ...CONTEXT, style: { ...STYLE, strokeWidth: 12 } }, [[{ x: 100, y: 100 }, { x: 200, y: 100 }]], 'marker');
    expect(marker).toMatchObject({ kind: 'marker', quads: [], rect: { left: 100, bottom: 100, right: 200, top: 100 } });
    expect(marker.points).toEqual([[{ x: 100, y: 100 }, { x: 200, y: 100 }]]);
    expect(visualBounds(marker)).toEqual({ left: 94, bottom: 94, right: 206, top: 106 });
  });

  it('메모는 20×20pt 아이콘 가운데가 클릭 위치에 오고 쪽 밖으로 나가지 않습니다', () => {
    const note = buildNote(CONTEXT, { x: 100, y: 100 }, PAGE, '내용');
    expect(note.rect).toEqual({ left: 90, bottom: 90, right: 110, top: 110 });
    expect(note.contents).toBe('내용');
    const corner = buildNote(CONTEXT, { x: 2, y: 840 }, PAGE);
    expect(corner.rect).toEqual({ left: 0, bottom: 842 - NOTE_SIZE, right: NOTE_SIZE, top: 842 });
  });

  it('화면 경계는 선 굵기와 화살촉을 포함합니다', () => {
    const arrow = buildLine('arrow', CONTEXT, { x: 100, y: 100 }, { x: 200, y: 100 });
    const bounds = visualBounds(arrow);
    expect(bounds.left).toBeCloseTo(99, 9);
    expect(bounds.top).toBeGreaterThan(101); // 날개가 위아래로 벌어집니다.
    expect(visualBounds(buildBox('square', CONTEXT, { x: 0, y: 0 }, { x: 10, y: 10 }))).toEqual({
      left: 0,
      bottom: 0,
      right: 10,
      top: 10,
    });
  });
});
