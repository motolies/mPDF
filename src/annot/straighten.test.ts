import { describe, expect, it } from 'vitest';

import {
  AXIS_SNAP_DEG,
  canStraighten,
  finishStraight,
  HOLD_MIN_LENGTH_PX,
  HOLD_RADIUS_PX,
  leavesHold,
  snapToAxis,
  straightEnd,
} from './straighten';

const PAGE = { left: 0, bottom: 0, right: 595, top: 842 };
const START = { x: 100, y: 100 };

/** 시작점에서 `degrees` 방향으로 `length` 만큼 떨어진 점입니다. */
function toward(degrees: number, length = 100) {
  const angle = (degrees * Math.PI) / 180;
  return { x: START.x + length * Math.cos(angle), y: START.y + length * Math.sin(angle) };
}

describe('멈춤 판정', () => {
  it('기준 위치에서 4px 이내의 흔들림은 머문 것으로 봅니다', () => {
    expect(leavesHold({ x: 10, y: 10 }, { x: 10 + HOLD_RADIUS_PX, y: 10 })).toBe(false);
    expect(leavesHold({ x: 10, y: 10 }, { x: 13, y: 13 })).toBe(true);
  });

  it('시작점에서 20px 미만이면 직선으로 바꾸지 않습니다', () => {
    expect(canStraighten({ x: 0, y: 0 }, { x: HOLD_MIN_LENGTH_PX - 0.1, y: 0 })).toBe(false);
    expect(canStraighten({ x: 0, y: 0 }, { x: 0, y: HOLD_MIN_LENGTH_PX })).toBe(true);
  });
});

describe('snapToAxis', () => {
  it('네 방향 모두 5도 이내면 정확히 수평·수직으로 맞춥니다', () => {
    const inside = AXIS_SNAP_DEG - 0.1;
    for (const axis of [0, 180]) {
      for (const sign of [-1, 1]) {
        const point = toward(axis + sign * inside);
        expect(snapToAxis(START, point)).toEqual({ x: point.x, y: START.y });
      }
    }
    for (const axis of [90, 270]) {
      for (const sign of [-1, 1]) {
        const point = toward(axis + sign * inside);
        expect(snapToAxis(START, point)).toEqual({ x: START.x, y: point.y });
      }
    }
  });

  it('5도를 넘으면 그대로 둡니다', () => {
    for (const degrees of [AXIS_SNAP_DEG + 0.1, 45, 90 - AXIS_SNAP_DEG - 0.1]) {
      expect(snapToAxis(START, toward(degrees))).toEqual(toward(degrees));
    }
  });
});

describe('straightEnd', () => {
  const wobble = { x: 130, y: 160 };

  it('Shift 도 멈춤도 아니면 자유 획입니다', () => {
    expect(straightEnd({ points: [START, wobble, toward(30)], shift: false, held: false }, PAGE)).toBeNull();
    expect(straightEnd({ points: [], shift: true, held: true }, PAGE)).toBeNull();
  });

  it('Shift 는 지금 위치를 45도 단위로 맞추고 쪽 안에 머뭅니다', () => {
    const end = straightEnd({ points: [START, wobble, toward(40)], shift: true, held: false }, PAGE)!;
    expect(end.x - START.x).toBeCloseTo(end.y - START.y, 9);
    const edge = { x: 590, y: 100 };
    const clipped = straightEnd({ points: [edge, { x: 595, y: 200 }], shift: true, held: false }, PAGE)!;
    expect(clipped.x).toBeLessThanOrEqual(595);
  });

  it('멈춤 직선은 끝점이 포인터를 따라가고, 축에 가까울 때만 맞춥니다', () => {
    expect(straightEnd({ points: [START, wobble, toward(30)], shift: false, held: true }, PAGE)).toEqual(toward(30));
    expect(straightEnd({ points: [START, wobble, toward(3)], shift: false, held: true }, PAGE)!.y).toBe(START.y);
  });

  it('멈춤 직선 중에 Shift 를 누르면 45도 단위가 먼저입니다', () => {
    const end = straightEnd({ points: [START, toward(30)], shift: true, held: true }, PAGE)!;
    expect(end.x - START.x).toBeCloseTo(end.y - START.y, 9);
  });
});

describe('finishStraight', () => {
  it('두 점을 0.01pt 로 반올림해 저장합니다', () => {
    expect(finishStraight({ x: 1.234, y: 2 }, { x: 50.005001, y: 2.119 }, 4)).toEqual([
      { x: 1.23, y: 2 },
      { x: 50.01, y: 2.12 },
    ]);
  });

  it('최소 길이보다 짧으면 만들지 않습니다', () => {
    expect(finishStraight(START, toward(0, 3.9), 4)).toEqual([]);
    expect(finishStraight(START, START, 4)).toEqual([]);
  });
});
