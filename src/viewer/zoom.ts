// 배율 계산 도우미입니다(DOM 없음).
import type { ZoomMode } from '../ipc';
import { MAX_ZOOM, MIN_ZOOM, ZOOM_SNAP_TOLERANCE, ZOOM_STEPS } from './constants';

// 단계 비교 시 부동소수 오차를 흡수하는 비율입니다.
const STEP_TOLERANCE = 1e-3;

/** WheelEvent.deltaMode 값입니다. */
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

/** 줄 단위 휠의 한 줄을 픽셀로 볼 때의 값입니다. */
const LINE_HEIGHT_PX = 16;

/**
 * 이 크기(픽셀) 이상인 Ctrl+휠 한 번은 마우스 휠 한 칸으로 보고 한 단계씩 확대합니다.
 * 트랙패드 핀치는 한 번에 몇 픽셀씩 들어오므로 연속 확대로 처리합니다.
 */
const WHEEL_STEP_THRESHOLD_PX = 40;

/** 핀치 연속 확대의 민감도입니다. deltaY 100px 이 e 배(약 2.7배)에 해당합니다. */
const PINCH_SENSITIVITY = 0.01;

/** 배율을 허용 범위로 자릅니다. 숫자가 아니면 100% 로 둡니다. */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** 현재 배율에서 한 단계 확대(+1)·축소(-1)한 배율입니다. 단계 사이 값이면 가장 가까운 다음 단계로 갑니다. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  if (direction > 0) {
    const next = ZOOM_STEPS.find((step) => step > zoom * (1 + STEP_TOLERANCE));
    return clampZoom(next ?? MAX_ZOOM);
  }
  let previous: number | undefined;
  for (const step of ZOOM_STEPS) {
    if (step < zoom * (1 - STEP_TOLERANCE)) previous = step;
  }
  return clampZoom(previous ?? MIN_ZOOM);
}

/**
 * Ctrl/Cmd+휠(트랙패드 핀치 포함)로 바뀔 새 배율입니다.
 * 큰 값 한 번(마우스 휠 한 칸)은 단계 확대, 작은 값 여러 번(핀치)은 지수 연속 확대로 처리합니다.
 */
export function zoomFromWheel(zoom: number, deltaY: number, deltaMode: number, pageHeightPx: number): number {
  let delta = deltaY;
  if (deltaMode === DOM_DELTA_LINE) delta *= LINE_HEIGHT_PX;
  else if (deltaMode === DOM_DELTA_PAGE) delta *= pageHeightPx;
  if (delta === 0 || !Number.isFinite(delta)) return zoom;
  if (Math.abs(delta) >= WHEEL_STEP_THRESHOLD_PX) return stepZoom(zoom, delta < 0 ? 1 : -1);
  return clampZoom(zoom * Math.exp(-delta * PINCH_SENSITIVITY));
}

/**
 * 맞춤으로 붙기: 확대가 멈췄을 때 배율이 쪽 맞춤·폭 맞춤 값의 ±`tolerance` 안이면 그 맞춤으로 바꿉니다.
 * 둘 다 가까우면 비율 차이가 더 작은 쪽을 고릅니다. 붙일 것이 없으면 null 입니다.
 */
export function snapToFit(
  zoom: number,
  fits: Readonly<Record<Exclude<ZoomMode, 'custom'>, number>>,
  tolerance: number = ZOOM_SNAP_TOLERANCE,
): { zoom: number; mode: Exclude<ZoomMode, 'custom'> } | null {
  let best: { zoom: number; mode: Exclude<ZoomMode, 'custom'>; diff: number } | null = null;
  for (const mode of ['fit-page', 'fit-width'] as const) {
    const target = fits[mode];
    if (!Number.isFinite(target) || target <= 0) continue;
    const diff = Math.abs(zoom - target) / target;
    if (diff <= tolerance && (!best || diff < best.diff)) best = { zoom: target, mode, diff };
  }
  return best ? { zoom: best.zoom, mode: best.mode } : null;
}
