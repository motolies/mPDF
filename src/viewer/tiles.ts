// 쪽을 장치 픽셀 격자의 타일로 나누는 계산입니다(DOM 없음).
// 좌표는 "쪽 전체를 scale 배로 그린 그림의 좌상단 기준 장치 픽셀"이며 모두 정수입니다.
import type { PageSize } from '../ipc';

/** 장치 픽셀 사각형입니다. 모든 값이 정수입니다. */
export interface DeviceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 타일 격자 안의 위치입니다. */
export interface TileCoord {
  col: number;
  row: number;
}

/** 장치 픽셀 영역(실수 허용)입니다. 오른쪽·아래 경계는 포함하지 않습니다. */
export interface DeviceRegion {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

// 595 × 2 가 1189.9999… 로 계산돼 1px 줄어드는 일을 막는 여유입니다.
const ROUNDING_EPSILON = 1e-7;

/**
 * 쪽을 `scale` 배로 그렸을 때의 장치 픽셀 크기입니다.
 * 내림하므로 쪽 상자가 이론 크기보다 커지지 않고(폭 맞춤에서 가로 스크롤이 생기지 않음), 최소 1픽셀입니다.
 */
export function pageDeviceSize(size: PageSize, scale: number): { width: number; height: number } {
  return {
    width: Math.max(1, Math.floor(size.width * scale + ROUNDING_EPSILON)),
    height: Math.max(1, Math.floor(size.height * scale + ROUNDING_EPSILON)),
  };
}

/** 미리보기 배율입니다. 쪽의 긴 변이 `longEdge` 장치 픽셀이 되게 합니다. */
export function previewScale(size: PageSize, longEdge: number): number {
  const longest = Math.max(size.width, size.height, 1e-6);
  return longEdge / longest;
}

/** 쪽 그림(`width × height` 장치 픽셀)을 덮는 타일 격자의 열·행 수입니다. */
export function tileGrid(width: number, height: number, tileSize: number): { cols: number; rows: number } {
  return { cols: Math.max(1, Math.ceil(width / tileSize)), rows: Math.max(1, Math.ceil(height / tileSize)) };
}

/**
 * 한 타일의 장치 픽셀 사각형입니다.
 * 모든 타일은 `tileSize` 격자에 맞춰 시작하고, 오른쪽·아래 가장자리 타일만 남은 만큼(자투리)으로 줄어듭니다.
 */
export function tileRect(coord: TileCoord, width: number, height: number, tileSize: number): DeviceRect {
  const x = coord.col * tileSize;
  const y = coord.row * tileSize;
  return { x, y, width: Math.min(tileSize, width - x), height: Math.min(tileSize, height - y) };
}

/** 장치 픽셀 영역과 겹치는 타일 좌표를 행 우선으로 돌려줍니다. 쪽 밖이거나 비어 있으면 빈 배열입니다. */
export function tilesInRegion(
  width: number,
  height: number,
  tileSize: number,
  region: DeviceRegion,
): TileCoord[] {
  const left = Math.max(0, region.left);
  const top = Math.max(0, region.top);
  const right = Math.min(width, region.right);
  const bottom = Math.min(height, region.bottom);
  if (right <= left || bottom <= top) return [];

  const { cols, rows } = tileGrid(width, height, tileSize);
  const col0 = Math.min(cols - 1, Math.floor(left / tileSize));
  const row0 = Math.min(rows - 1, Math.floor(top / tileSize));
  const col1 = Math.min(cols - 1, Math.ceil(right / tileSize) - 1);
  const row1 = Math.min(rows - 1, Math.ceil(bottom / tileSize) - 1);
  const result: TileCoord[] = [];
  for (let row = row0; row <= row1; row += 1) {
    for (let col = col0; col <= col1; col += 1) result.push({ col, row });
  }
  return result;
}

/** 배율을 캐시 키에 쓸 문자열로 바꿉니다. 부동소수 오차로 같은 배율이 다른 키가 되지 않게 자릿수를 줄입니다. */
export function scaleKey(scale: number): string {
  return scale.toFixed(5);
}
