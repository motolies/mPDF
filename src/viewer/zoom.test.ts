import { describe, expect, it } from 'vitest';

import { MAX_ZOOM, MIN_ZOOM } from './constants';
import { clampZoom, snapToFit, stepZoom, zoomFromWheel } from './zoom';

describe('clampZoom', () => {
  it('범위를 벗어나거나 숫자가 아니면 바로잡습니다', () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(100)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(-2)).toBe(1);
    expect(clampZoom(1.37)).toBe(1.37);
  });
});

describe('stepZoom', () => {
  it('단계 위의 값이면 바로 다음·이전 단계로 갑니다', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(8, 1)).toBe(8);
    expect(stepZoom(0.1, -1)).toBe(0.1);
  });

  it('단계 사이 값(맞춤 배율 등)이면 가까운 다음 단계로 갑니다', () => {
    expect(stepZoom(1.37, 1)).toBe(1.5);
    expect(stepZoom(1.37, -1)).toBe(1.25);
    // 오차로 1.0999999 가 된 값에서 확대하면 1.1 에 머물지 않습니다.
    expect(stepZoom(1.0999999, 1)).toBe(1.25);
  });
});

describe('zoomFromWheel', () => {
  it('마우스 휠 한 칸은 한 단계씩 확대·축소합니다', () => {
    expect(zoomFromWheel(1, -100, 0, 800)).toBe(1.1);
    expect(zoomFromWheel(1, 100, 0, 800)).toBe(0.9);
    // 줄 단위(deltaMode 1) 3줄 = 48px
    expect(zoomFromWheel(1, -3, 1, 800)).toBe(1.1);
  });

  it('트랙패드 핀치(작은 값)는 연속으로 확대하고 반대 방향이면 되돌아옵니다', () => {
    const zoomedIn = zoomFromWheel(1, -5, 0, 800);
    expect(zoomedIn).toBeGreaterThan(1);
    expect(zoomedIn).toBeLessThan(1.1);
    expect(zoomFromWheel(zoomedIn, 5, 0, 800)).toBeCloseTo(1, 9);
  });

  it('범위를 넘지 않고 0 이면 그대로입니다', () => {
    expect(zoomFromWheel(MAX_ZOOM, -10, 0, 800)).toBe(MAX_ZOOM);
    expect(zoomFromWheel(MIN_ZOOM, 10, 0, 800)).toBe(MIN_ZOOM);
    expect(zoomFromWheel(1.5, 0, 0, 800)).toBe(1.5);
  });
});

describe('snapToFit (맞춤으로 붙기)', () => {
  const fits = { 'fit-page': 1.12, 'fit-width': 1.96 };

  it('맞춤 값의 ±4% 안이면 그 맞춤 모드와 정확한 배율로 붙습니다', () => {
    expect(snapToFit(1.15, fits)).toEqual({ zoom: 1.12, mode: 'fit-page' });
    expect(snapToFit(1.12 * 0.961, fits)).toEqual({ zoom: 1.12, mode: 'fit-page' });
    expect(snapToFit(1.9, fits)).toEqual({ zoom: 1.96, mode: 'fit-width' });
  });

  it('±4% 밖이면 붙이지 않습니다', () => {
    expect(snapToFit(1.12 * 1.05, fits)).toBeNull();
    expect(snapToFit(1.5, fits)).toBeNull();
  });

  it('둘 다 가까우면 더 가까운 쪽으로 붙고, 잘못된 맞춤 값은 건너뜁니다', () => {
    expect(snapToFit(1.01, { 'fit-page': 1, 'fit-width': 1.03 })).toEqual({ zoom: 1, mode: 'fit-page' });
    expect(snapToFit(1.025, { 'fit-page': 1, 'fit-width': 1.03 })).toEqual({ zoom: 1.03, mode: 'fit-width' });
    expect(snapToFit(1, { 'fit-page': Number.NaN, 'fit-width': 0 })).toBeNull();
  });
});
