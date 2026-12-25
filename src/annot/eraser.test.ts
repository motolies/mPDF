import { describe, expect, it } from 'vitest';

import type { AnnotStyle, Annotation } from '../ipc';
import { eraseAlong, eraseOps, erasePreview, NO_ERASE_MARKS, sampleSegment, type EraseMark } from './eraser';
import { buildBox, buildFreeText, buildInk, buildLine, buildMarkup, type DraftContext } from './geometry';

const STYLE: AnnotStyle = { color: '#000000', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 12 };

/** 테스트용 맥락입니다. */
function ctx(id: string, style: Partial<AnnotStyle> = {}): DraftContext {
  return { id, page: 0, style: { ...STYLE, ...style }, now: '' };
}

/** 획 세 개(가로선 y=0, y=50, y=100)인 펜 주석입니다. */
function threeStrokes(id = 'ink'): Annotation {
  return buildInk(ctx(id), [
    [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ],
    [
      { x: 0, y: 50 },
      { x: 100, y: 50 },
    ],
    [
      { x: 0, y: 100 },
      { x: 100, y: 100 },
    ],
  ]);
}

describe('sampleSegment', () => {
  it('양 끝을 포함해 간격 이하로 나누고, 길이 0 이면 점 하나입니다', () => {
    const points = sampleSegment({ x: 0, y: 0 }, { x: 10, y: 0 }, 4);
    expect(points[0]).toEqual({ x: 0, y: 0 });
    expect(points.at(-1)).toEqual({ x: 10, y: 0 });
    for (let i = 1; i < points.length; i += 1) expect(points[i]!.x - points[i - 1]!.x).toBeLessThanOrEqual(4);
    expect(sampleSegment({ x: 3, y: 3 }, { x: 3, y: 3 }, 4)).toEqual([{ x: 3, y: 3 }]);
  });
});

describe('eraseAlong', () => {
  it('펜은 닿은 획만 표시하고, 모든 획이 닿으면 주석 전체로 바꿉니다', () => {
    const ink = threeStrokes();
    // 가운데 획(y=50)만 세로로 짧게 긋습니다. 선 굵기 절반(1) + 반지름(3) 안쪽입니다.
    const middle = eraseAlong([ink], NO_ERASE_MARKS, { x: 50, y: 47 }, { x: 50, y: 53 }, 3);
    expect(middle.get('ink')).toEqual(new Set([1]));
    // 이어서 위아래 획을 지나가면 모든 획이 닿아 'all' 이 됩니다.
    const all = eraseAlong([ink], middle, { x: 20, y: -5 }, { x: 20, y: 105 }, 3);
    expect(all.get('ink')).toBe('all');
  });

  it('자유 형광펜도 닿은 획만 지웁니다', () => {
    const marker: Annotation = { ...threeStrokes('marker'), kind: 'marker' };
    const marks = eraseAlong([marker], NO_ERASE_MARKS, { x: 50, y: 47 }, { x: 50, y: 53 }, 3);
    expect(marks.get('marker')).toEqual(new Set([1]));
    expect(eraseOps([marker], marks)).toMatchObject([{ type: 'update', annotation: { kind: 'marker', points: [marker.points[0], marker.points[2]] } }]);
  });

  it('새로 닿은 것이 없으면 같은 표를 돌려줍니다(다시 그리지 않게)', () => {
    const ink = threeStrokes();
    const first = eraseAlong([ink], NO_ERASE_MARKS, { x: 50, y: 49 }, { x: 50, y: 51 }, 3);
    expect(eraseAlong([ink], first, { x: 60, y: 49 }, { x: 60, y: 51 }, 3)).toBe(first);
    expect(eraseAlong([ink], first, { x: 50, y: 25 }, { x: 50, y: 26 }, 3)).toBe(first);
  });

  it('표본 사이가 벌어진 빠른 끌기도 그 사이의 획을 잡습니다', () => {
    const line = buildLine('line', ctx('l'), { x: 50, y: 0 }, { x: 50, y: 100 });
    // 두 표본은 선에서 멀리 떨어져 있지만 그 사이 구간이 선을 가로지릅니다.
    expect(eraseAlong([line], NO_ERASE_MARKS, { x: 0, y: 50 }, { x: 100, y: 50 }, 2).get('l')).toBe('all');
  });

  it('채움 없는 도형은 테두리에 닿아야 지우고, 채운 도형·텍스트 상자는 안쪽도 지웁니다', () => {
    const empty = buildBox('square', ctx('s'), { x: 0, y: 0 }, { x: 100, y: 100 });
    const filled = buildBox('circle', ctx('c', { fillColor: '#ff0000' }), { x: 200, y: 0 }, { x: 300, y: 100 });
    const text = buildFreeText(ctx('t'), { left: 400, bottom: 0, right: 500, top: 50 }, '글', ['글']);
    const all = [empty, filled, text];
    expect(eraseAlong(all, NO_ERASE_MARKS, { x: 50, y: 50 }, { x: 50, y: 50 }, 3).size).toBe(0);
    expect(eraseAlong(all, NO_ERASE_MARKS, { x: 2, y: 50 }, { x: 2, y: 50 }, 3).get('s')).toBe('all');
    expect(eraseAlong(all, NO_ERASE_MARKS, { x: 250, y: 50 }, { x: 250, y: 50 }, 3).get('c')).toBe('all');
    expect(eraseAlong(all, NO_ERASE_MARKS, { x: 450, y: 25 }, { x: 450, y: 25 }, 3).get('t')).toBe('all');
  });

  it('남의 주석은 지우지 않습니다', () => {
    const foreign: Annotation = { ...buildBox('square', ctx('f', { fillColor: '#000000' }), { x: 0, y: 0 }, { x: 100, y: 100 }), foreign: true };
    expect(eraseAlong([foreign], NO_ERASE_MARKS, { x: 50, y: 50 }, { x: 50, y: 50 }, 3)).toBe(NO_ERASE_MARKS);
  });

  it('텍스트 형광펜은 쿼드 안에 닿아야 지웁니다', () => {
    const markup = buildMarkup('highlight', ctx('h'), [
      { left: 0, bottom: 0, right: 100, top: 10 },
      { left: 0, bottom: 40, right: 30, top: 50 },
    ]);
    expect(eraseAlong([markup], NO_ERASE_MARKS, { x: 80, y: 45 }, { x: 80, y: 45 }, 2).size).toBe(0);
    expect(eraseAlong([markup], NO_ERASE_MARKS, { x: 80, y: 5 }, { x: 80, y: 5 }, 2).get('h')).toBe('all');
  });
});

describe('erasePreview', () => {
  it('지울 획만 흐린 쪽으로 나누고, 전체를 지우면 남는 모습이 없습니다', () => {
    const ink = threeStrokes();
    const preview = erasePreview(ink, new Map([['ink', new Set([0, 2])]]));
    expect(preview.kept?.points).toEqual([ink.points[1]]);
    expect(preview.erased?.points).toEqual([ink.points[0], ink.points[2]]);
    expect(erasePreview(ink, new Map([['ink', 'all']]))).toEqual({ kept: null, erased: ink });
    expect(erasePreview(ink, NO_ERASE_MARKS)).toEqual({ kept: ink, erased: null });
  });
});

describe('eraseOps', () => {
  it('펜 일부 획은 남은 획과 그 경계로 update, 전부·다른 종류는 delete 입니다', () => {
    const ink = threeStrokes();
    const box = buildBox('square', ctx('s'), { x: 0, y: 0 }, { x: 10, y: 10 });
    const untouched = buildBox('square', ctx('u'), { x: 0, y: 0 }, { x: 10, y: 10 });
    const ops = eraseOps(
      [ink, box, untouched],
      new Map<string, EraseMark>([
        ['ink', new Set([0])],
        ['s', 'all'],
      ]),
    );
    expect(ops).toEqual([
      {
        type: 'update',
        annotation: { ...ink, points: [ink.points[1], ink.points[2]], rect: { left: 0, bottom: 50, right: 100, top: 100 } },
      },
      { type: 'delete', id: 's', page: 0 },
    ]);
  });

  it('펜의 모든 획을 표시했으면 delete 이고, 목록에 없는 id 는 건너뜁니다', () => {
    const ink = threeStrokes();
    const marks = new Map<string, EraseMark>([
      ['ink', new Set([0, 1, 2])],
      ['gone', 'all'],
    ]);
    expect(eraseOps([ink], marks)).toEqual([{ type: 'delete', id: 'ink', page: 0 }]);
    expect(eraseOps([ink], NO_ERASE_MARKS)).toEqual([]);
  });
});
