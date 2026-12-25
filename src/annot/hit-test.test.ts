import { describe, expect, it } from 'vitest';

import type { AnnotStyle, Annotation } from '../ipc';
import { buildBox, buildInk, buildLine, buildMarkup, buildNote, type DraftContext } from './geometry';
import { annotationsInRect, distanceToSegment, hitAnnotation, hitTest } from './hit-test';

const STYLE: AnnotStyle = { color: '#000000', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 12 };
const PAGE = { left: 0, bottom: 0, right: 595, top: 842 };

/** 테스트용 맥락입니다. */
function ctx(id: string, style: Partial<AnnotStyle> = {}): DraftContext {
  return { id, page: 0, style: { ...STYLE, ...style }, now: '' };
}

describe('distanceToSegment', () => {
  it('선분 안쪽은 수직 거리, 바깥은 끝점까지의 거리입니다', () => {
    expect(distanceToSegment({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(3);
    expect(distanceToSegment({ x: 13, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(5);
  });
});

describe('hitAnnotation', () => {
  it('빈 사각형은 테두리 근처만, 채운 사각형은 안쪽도 맞습니다', () => {
    const empty = buildBox('square', ctx('s'), { x: 100, y: 100 }, { x: 200, y: 200 });
    expect(hitAnnotation(empty, { x: 150, y: 150 }, 3)).toBe(false);
    expect(hitAnnotation(empty, { x: 101, y: 150 }, 3)).toBe(true);
    // 선은 101 에 있고 굵기 절반(1) + 허용 폭(3) = 4pt 까지 맞습니다.
    expect(hitAnnotation(empty, { x: 97, y: 150 }, 3)).toBe(true);
    expect(hitAnnotation(empty, { x: 96, y: 150 }, 3)).toBe(false);
    const filled = buildBox('square', ctx('f', { fillColor: '#ffff00' }), { x: 100, y: 100 }, { x: 200, y: 200 });
    expect(hitAnnotation(filled, { x: 150, y: 150 }, 3)).toBe(true);
  });

  it('타원은 둘레 근처(채우면 안쪽도)가 맞습니다', () => {
    const circle = buildBox('circle', ctx('c'), { x: 0, y: 0 }, { x: 200, y: 100 });
    expect(hitAnnotation(circle, { x: 100, y: 99 }, 3)).toBe(true); // 위쪽 둘레
    expect(hitAnnotation(circle, { x: 100, y: 50 }, 3)).toBe(false); // 가운데
    expect(hitAnnotation(circle, { x: 3, y: 3 }, 3)).toBe(false); // 모서리(타원 밖)
  });

  it('선은 굵기의 절반 + 허용 폭 이내, 화살표는 날개도 맞습니다', () => {
    const line = buildLine('line', ctx('l', { strokeWidth: 4 }), { x: 0, y: 0 }, { x: 100, y: 0 });
    expect(hitAnnotation(line, { x: 50, y: 4.9 }, 3)).toBe(true);
    expect(hitAnnotation(line, { x: 50, y: 5.1 }, 3)).toBe(false);
    const arrow = buildLine('arrow', ctx('a'), { x: 0, y: 0 }, { x: 100, y: 0 });
    // 날개 끝(약 89.1, ±5.07) 근처
    expect(hitAnnotation(arrow, { x: 89.5, y: 5 }, 1)).toBe(true);
  });

  it('펜은 획 어느 것이든 가까우면 맞습니다', () => {
    const ink = buildInk(ctx('i'), [
      [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ],
      [
        { x: 50, y: 50 },
        { x: 60, y: 50 },
      ],
    ]);
    expect(hitAnnotation(ink, { x: 55, y: 51 }, 1)).toBe(true);
    expect(hitAnnotation(ink, { x: 30, y: 30 }, 1)).toBe(false);
  });

  it('자유 형광펜은 굵은 선의 안쪽 전체가 맞습니다', () => {
    const marker = buildInk(ctx('m', { strokeWidth: 20 }), [[{ x: 0, y: 0 }, { x: 100, y: 0 }]], 'marker');
    expect(hitAnnotation(marker, { x: 50, y: 9 }, 0)).toBe(true);
    expect(hitAnnotation(marker, { x: 50, y: 12 }, 1)).toBe(false);
  });

  it('텍스트 형광펜류는 쿼드 안, 메모는 아이콘 안이 맞습니다', () => {
    const markup = buildMarkup('highlight', ctx('h'), [
      { left: 0, bottom: 0, right: 100, top: 10 },
      { left: 0, bottom: 20, right: 50, top: 30 },
    ]);
    expect(hitAnnotation(markup, { x: 70, y: 25 }, 0)).toBe(false); // 합집합 rect 안이지만 쿼드 밖
    expect(hitAnnotation(markup, { x: 40, y: 25 }, 0)).toBe(true);
    const note = buildNote(ctx('n'), { x: 100, y: 100 }, PAGE);
    expect(hitAnnotation(note, { x: 109, y: 91 }, 0)).toBe(true);
  });
});

describe('hitTest', () => {
  const below = buildBox('square', ctx('below', { fillColor: '#00ff00' }), { x: 0, y: 0 }, { x: 100, y: 100 });
  const above = buildBox('square', ctx('above', { fillColor: '#0000ff' }), { x: 50, y: 50 }, { x: 150, y: 150 });
  const foreign: Annotation = { ...buildBox('square', ctx('foreign', { fillColor: '#000000' }), { x: 0, y: 0 }, { x: 500, y: 500 }), foreign: true };

  it('겹치면 배열 뒤쪽(위에 그린 것)이 우선이고 남의 주석은 고르지 않습니다', () => {
    expect(hitTest([below, above, foreign], { x: 75, y: 75 }, 1)?.id).toBe('above');
    expect(hitTest([below, above, foreign], { x: 25, y: 25 }, 1)?.id).toBe('below');
    expect(hitTest([below, above, foreign], { x: 400, y: 400 }, 1)).toBeNull();
  });

  it('이미 선택한 주석이 맞으면 위에 겹친 것보다 먼저 고릅니다', () => {
    expect(hitTest([below, above], { x: 75, y: 75 }, 1, 'below')?.id).toBe('below');
  });
});

describe('annotationsInRect', () => {
  it('경계 상자가 겹치면 채움 없는 도형도 고르고, 남의 주석과 떨어진 주석은 고르지 않습니다', () => {
    // 채움 없는 타원의 안쪽(테두리에서 먼 곳)만 덮는 상자도 경계 상자와 겹치므로 고릅니다.
    const circle = buildBox('circle', ctx('circle'), { x: 100, y: 100 }, { x: 300, y: 300 });
    const far = buildBox('square', ctx('far'), { x: 500, y: 500 }, { x: 550, y: 550 });
    const foreign: Annotation = { ...buildBox('square', ctx('foreign'), { x: 0, y: 0 }, { x: 595, y: 842 }), foreign: true };
    const line = buildLine('line', ctx('line', { strokeWidth: 4 }), { x: 0, y: 400 }, { x: 100, y: 400 });
    const picked = annotationsInRect([circle, far, foreign, line], { left: 180, bottom: 180, right: 220, top: 220 });
    expect(picked.map((annotation) => annotation.id)).toEqual(['circle']);
    // 선은 굵기 절반(2)까지 경계에 들어가므로 선에서 1.5pt 떨어진 상자도 걸립니다.
    expect(annotationsInRect([line], { left: 40, bottom: 401.5, right: 60, top: 410 }).map((a) => a.id)).toEqual(['line']);
    expect(annotationsInRect([line], { left: 40, bottom: 402.5, right: 60, top: 410 })).toEqual([]);
  });
});
