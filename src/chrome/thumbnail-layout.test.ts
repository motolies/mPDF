import { describe, expect, it } from 'vitest';

import {
  computeThumbnailLayout,
  scrollTopToReveal,
  thumbnailRequestSize,
  visibleThumbnailRange,
  type ThumbnailMetrics,
} from './thumbnail-layout';

const A4 = { width: 595, height: 842 };
const metrics: ThumbnailMetrics = { thumbWidth: 100, labelHeight: 20, gap: 10, padding: 12 };
// A4 썸네일: 그림 높이 round(100 × 842/595) = 142, 칸 높이 162, 칸 간격 포함 172
const STRIDE = 172;

describe('computeThumbnailLayout', () => {
  it('쪽 비율대로 칸 높이를 정하고 위치를 누적합니다', () => {
    const layout = computeThumbnailLayout(
      [A4, { width: 842, height: 595 }, A4],
      metrics,
    );
    expect([...layout.imageHeights]).toEqual([142, 71, 142]);
    expect([...layout.tops]).toEqual([12, 12 + 162 + 10, 12 + 162 + 10 + 91 + 10]);
    expect(layout.totalHeight).toBe(12 + 162 + 10 + 91 + 10 + 162 + 12);
  });

  it('크기가 0 인 쪽은 A4 비율로 대신합니다', () => {
    const layout = computeThumbnailLayout([{ width: 0, height: 0 }], metrics);
    expect(layout.imageHeights[0]).toBe(142);
  });
});

describe('visibleThumbnailRange (1000쪽 가상화)', () => {
  const layout = computeThumbnailLayout(
    Array.from({ length: 1000 }, () => A4),
    metrics,
  );

  it('맨 위에서는 화면에 걸친 칸과 여유 칸만 고릅니다', () => {
    // 칸 윗변: 12, 184, 356, 528 … → 높이 500 화면에는 0~2번이 걸칩니다.
    expect(visibleThumbnailRange(layout, 0, 500, 2)).toEqual({ start: 0, end: 5 });
  });

  it('깊이 스크롤해도 보이는 범위만 고르고 개수가 화면 크기에 비례합니다', () => {
    const scrollTop = 12 + STRIDE * 500 + 5; // 500번 칸 윗변을 조금 지난 위치
    const range = visibleThumbnailRange(layout, scrollTop, 800, 3);
    expect(range.start).toBe(497);
    expect(range.end - range.start).toBeLessThanOrEqual(Math.ceil(800 / STRIDE) + 1 + 6);
    expect(range.end).toBeLessThanOrEqual(1000);
  });

  it('맨 끝에서는 범위가 쪽 수를 넘지 않습니다', () => {
    const range = visibleThumbnailRange(layout, layout.totalHeight - 300, 300, 3);
    expect(range.end).toBe(1000);
    expect(range.start).toBeGreaterThan(990);
  });

  it('빈 문서나 높이 0 화면(숨김)에서는 아무것도 그리지 않습니다', () => {
    expect(visibleThumbnailRange(computeThumbnailLayout([], metrics), 0, 500)).toEqual({ start: 0, end: 0 });
    expect(visibleThumbnailRange(layout, 0, 0)).toEqual({ start: 0, end: 0 });
  });
});

describe('scrollTopToReveal', () => {
  const layout = computeThumbnailLayout(
    Array.from({ length: 100 }, () => A4),
    metrics,
  );

  it('이미 다 보이면 스크롤하지 않습니다', () => {
    expect(scrollTopToReveal(layout, 1, 0, 600)).toBeNull();
  });

  it('위쪽에 있으면 윗변을, 아래쪽에 있으면 아랫변을 화면 가장자리에 맞춥니다', () => {
    const top10 = 12 + STRIDE * 10;
    expect(scrollTopToReveal(layout, 10, top10 + 50, 600)).toBe(top10 - metrics.gap);
    expect(scrollTopToReveal(layout, 10, 0, 600)).toBe(top10 + 162 + metrics.gap - 600);
  });

  it('없는 칸이면 스크롤하지 않습니다', () => {
    expect(scrollTopToReveal(layout, 500, 0, 600)).toBeNull();
  });
});

describe('thumbnailRequestSize', () => {
  it('필요한 장치 픽셀을 몇 단계로 올려 묶고 화소 비율은 2배까지만 반영합니다', () => {
    expect(thumbnailRequestSize(100, 1)).toBe(128);
    expect(thumbnailRequestSize(142, 2)).toBe(384);
    expect(thumbnailRequestSize(142, 3)).toBe(384);
    expect(thumbnailRequestSize(400, 2)).toBe(512);
  });
});
