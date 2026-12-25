// 긋는 중인 획(펜·자유 형광펜)을 직선으로 펴는 판정입니다(DOM 없음).
// - Shift 를 누른 동안: 시작점에서 45도 단위 직선입니다. 떼면 자유 획으로 돌아갑니다.
// - 긋다가 멈추면: 시작점에서 포인터까지의 직선이 되고 놓을 때까지 유지합니다. 수평·수직에 가까우면 정확히 맞춥니다.
// 멈춤 판정은 손의 움직임이 기준이라 화면 픽셀로, 직선의 좌표는 PDF pt 로 계산합니다.
import type { PdfPoint, PdfRect } from '../ipc';
import type { ViewPoint } from '../lib/coords';
import { constrain45, distance } from './geometry';
import { roundPoint } from './ink';

/** 이 시간(ms) 동안 머물면 멈춘 것으로 봅니다. */
export const HOLD_DELAY_MS = 500;
/** 이 거리(CSS 픽셀) 안의 흔들림은 머문 것으로 봅니다. */
export const HOLD_RADIUS_PX = 4;
/** 시작점에서 이 거리(CSS 픽셀)보다 가까우면 멈춰도 직선으로 바꾸지 않습니다. */
export const HOLD_MIN_LENGTH_PX = 20;
/** 멈춤 직선이 수평·수직에서 이 각도(도) 이내면 정확히 맞춥니다. */
export const AXIS_SNAP_DEG = 5;

/** 직선 판정에 쓰는 획의 상태입니다. `points` 는 시작점부터 지금 위치까지의 자취입니다. */
export interface StraightenState {
  points: readonly PdfPoint[];
  /** Shift 를 누르고 있는지 여부입니다. */
  shift: boolean;
  /** 긋다가 멈춰 직선이 됐는지 여부입니다. */
  held: boolean;
}

/** 포인터가 멈춤 기준 위치에서 벗어났는지 확인합니다. */
export function leavesHold(anchor: ViewPoint, current: ViewPoint): boolean {
  return Math.hypot(current.x - anchor.x, current.y - anchor.y) > HOLD_RADIUS_PX;
}

/** 멈췄을 때 직선으로 바꿀 만큼 시작점에서 떨어졌는지 확인합니다. */
export function canStraighten(start: ViewPoint, current: ViewPoint): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) >= HOLD_MIN_LENGTH_PX;
}

/** 시작점에서 `point` 로 가는 선이 수평·수직에 가까우면 그 축에 정확히 맞춘 끝점을 돌려줍니다. 쪽 회전은 90도 단위라 화면에서도 같습니다. */
export function snapToAxis(start: PdfPoint, point: PdfPoint): PdfPoint {
  const dx = Math.abs(point.x - start.x);
  const dy = Math.abs(point.y - start.y);
  const slope = Math.tan((AXIS_SNAP_DEG * Math.PI) / 180);
  if (dy <= dx * slope) return { x: point.x, y: start.y };
  if (dx <= dy * slope) return { x: start.x, y: point.y };
  return { ...point };
}

/** 획이 지금 직선이면 그 끝점(시작점은 `points[0]`), 자유 획이면 null 입니다. Shift 가 멈춤 직선보다 먼저입니다. */
export function straightEnd(stroke: StraightenState, bounds: PdfRect): PdfPoint | null {
  const start = stroke.points[0];
  const current = stroke.points[stroke.points.length - 1];
  if (!start || !current) return null;
  if (stroke.shift) return constrain45(start, current, bounds);
  return stroke.held ? snapToAxis(start, current) : null;
}

/** 직선을 저장할 두 점(0.01pt 반올림)으로 만듭니다. `minLength`(pt)보다 짧으면 빈 배열을 돌려줘 주석을 만들지 않게 합니다. */
export function finishStraight(start: PdfPoint, end: PdfPoint, minLength: number): PdfPoint[] {
  return distance(start, end) < minLength ? [] : [roundPoint(start), roundPoint(end)];
}
