import { describe, expect, it } from 'vitest';

import { pageDeviceSize, previewScale, scaleKey, tileGrid, tileRect, tilesInRegion } from './tiles';

/** 격자의 모든 타일 사각형을 돌려줍니다. */
function allTiles(width: number, height: number, tileSize: number) {
  const { cols, rows } = tileGrid(width, height, tileSize);
  const rects = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) rects.push(tileRect({ col, row }, width, height, tileSize));
  }
  return rects;
}

describe('pageDeviceSize', () => {
  it('정수 장치 픽셀로 내림하고 부동소수 오차로 1px 줄지 않습니다', () => {
    expect(pageDeviceSize({ width: 595, height: 842 }, 2)).toEqual({ width: 1190, height: 1684 });
    expect(pageDeviceSize({ width: 595, height: 842 }, 1.7)).toEqual({ width: 1011, height: 1431 });
    // 0.1 × 3 같은 경우 0.30000000000000004 / 2.9999999999999996 이 생깁니다.
    expect(pageDeviceSize({ width: 30, height: 10 }, 0.1)).toEqual({ width: 3, height: 1 });
    expect(pageDeviceSize({ width: 0.2, height: 0.2 }, 1)).toEqual({ width: 1, height: 1 });
  });
});

describe('previewScale', () => {
  it('긴 변이 지정한 장치 픽셀이 되게 합니다', () => {
    expect(previewScale({ width: 595, height: 842 }, 512) * 842).toBeCloseTo(512, 9);
    expect(previewScale({ width: 1000, height: 500 }, 512) * 1000).toBeCloseTo(512, 9);
  });
});

describe('tileRect / tileGrid', () => {
  it('타일이 겹치지 않고 빈틈 없이 쪽 전체를 덮습니다(경계 일치)', () => {
    for (const [width, height, tileSize] of [
      [2335, 3305, 1024],
      [1024, 1024, 1024],
      [1025, 1, 1024],
      [100, 70, 512],
      [9520, 13472, 1024],
    ] as const) {
      const rects = allTiles(width, height, tileSize);
      let area = 0;
      for (const rect of rects) {
        expect(Number.isInteger(rect.x) && Number.isInteger(rect.y)).toBe(true);
        expect(rect.x % tileSize).toBe(0);
        expect(rect.y % tileSize).toBe(0);
        expect(rect.width).toBeGreaterThan(0);
        expect(rect.height).toBeGreaterThan(0);
        expect(rect.x + rect.width).toBeLessThanOrEqual(width);
        expect(rect.y + rect.height).toBeLessThanOrEqual(height);
        area += rect.width * rect.height;
      }
      expect(area).toBe(width * height);
      // 이웃 타일의 경계가 정확히 맞닿습니다.
      const { cols } = tileGrid(width, height, tileSize);
      for (let i = 0; i < rects.length; i += 1) {
        const rect = rects[i]!;
        const right = rects[i + 1];
        if ((i + 1) % cols !== 0 && right) expect(right.x).toBe(rect.x + rect.width);
        const below = rects[i + cols];
        if (below) expect(below.y).toBe(rect.y + rect.height);
      }
    }
  });

  it('오른쪽·아래 가장자리에는 자투리 타일이 생깁니다', () => {
    const { cols, rows } = tileGrid(2335, 3305, 1024);
    expect({ cols, rows }).toEqual({ cols: 3, rows: 4 });
    expect(tileRect({ col: 2, row: 3 }, 2335, 3305, 1024)).toEqual({ x: 2048, y: 3072, width: 287, height: 233 });
    expect(tileRect({ col: 0, row: 0 }, 2335, 3305, 1024)).toEqual({ x: 0, y: 0, width: 1024, height: 1024 });
  });

  it('타일보다 작은 쪽은 한 장으로 끝납니다', () => {
    expect(tileGrid(300, 400, 1024)).toEqual({ cols: 1, rows: 1 });
    expect(tileRect({ col: 0, row: 0 }, 300, 400, 1024)).toEqual({ x: 0, y: 0, width: 300, height: 400 });
  });
});

describe('tilesInRegion', () => {
  it('영역과 겹치는 타일만 고르고 경계에 딱 닿는 타일은 빼냅니다', () => {
    // x 1024 에서 끝나는 영역은 1열(1024~)과 겹치지 않습니다.
    expect(tilesInRegion(2335, 3305, 1024, { left: 0, top: 0, right: 1024, bottom: 1024 })).toEqual([
      { col: 0, row: 0 },
    ]);
    expect(tilesInRegion(2335, 3305, 1024, { left: 1000, top: 1000, right: 1030, bottom: 1030 })).toEqual([
      { col: 0, row: 0 },
      { col: 1, row: 0 },
      { col: 0, row: 1 },
      { col: 1, row: 1 },
    ]);
  });

  it('쪽 밖으로 나간 영역은 쪽 안으로 잘라 냅니다', () => {
    expect(tilesInRegion(2335, 3305, 1024, { left: -500, top: 3000, right: 99999, bottom: 99999 })).toEqual([
      { col: 0, row: 2 },
      { col: 1, row: 2 },
      { col: 2, row: 2 },
      { col: 0, row: 3 },
      { col: 1, row: 3 },
      { col: 2, row: 3 },
    ]);
    expect(tilesInRegion(2335, 3305, 1024, { left: 0, top: 4000, right: 100, bottom: 5000 })).toEqual([]);
    expect(tilesInRegion(2335, 3305, 1024, { left: 10, top: 10, right: 10, bottom: 50 })).toEqual([]);
  });
});

describe('scaleKey', () => {
  it('부동소수 오차가 있는 같은 배율을 같은 키로 만듭니다', () => {
    expect(scaleKey(0.1 * 3)).toBe(scaleKey(0.3));
    expect(scaleKey(2)).not.toBe(scaleKey(2.01));
  });
});
