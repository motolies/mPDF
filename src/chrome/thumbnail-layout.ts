// 썸네일 목록 가상화를 위한 배치 계산입니다. 1000쪽 문서에서도 보이는 범위만 그리도록 합니다.
import type { PageSize } from '../ipc';

/** 썸네일 한 칸의 치수 설정입니다. */
export interface ThumbnailMetrics {
  /** 썸네일 그림의 너비(CSS 픽셀)입니다. */
  thumbWidth: number;
  /** 그림 아래 쪽 번호 줄의 높이입니다. */
  labelHeight: number;
  /** 칸 사이 간격입니다. */
  gap: number;
  /** 목록 위·아래 여백입니다. */
  padding: number;
}

/** 모든 칸의 위치를 미리 계산한 배치입니다. */
export interface ThumbnailLayout {
  /** 칸 윗변의 위치입니다. */
  tops: Float64Array;
  /** 썸네일 그림의 높이입니다(번호 줄 제외). */
  imageHeights: Float64Array;
  /** 칸 전체 높이입니다(그림 + 번호 줄). */
  itemHeight(index: number): number;
  totalHeight: number;
  metrics: ThumbnailMetrics;
}

/** 보이는 칸 범위입니다. `end` 는 포함하지 않습니다. */
export interface VisibleRange {
  start: number;
  end: number;
}

/** 쪽 크기 목록으로 썸네일 배치를 계산합니다. 크기가 비정상(0 이하)이면 A4 비율로 대신합니다. */
export function computeThumbnailLayout(pageSizes: readonly PageSize[], metrics: ThumbnailMetrics): ThumbnailLayout {
  const count = pageSizes.length;
  const tops = new Float64Array(count);
  const imageHeights = new Float64Array(count);
  let y = metrics.padding;
  for (let index = 0; index < count; index += 1) {
    const size = pageSizes[index];
    const ratio = size && size.width > 0 && size.height > 0 ? size.height / size.width : 842 / 595;
    tops[index] = y;
    imageHeights[index] = Math.round(metrics.thumbWidth * ratio);
    y += (imageHeights[index] ?? 0) + metrics.labelHeight + metrics.gap;
  }
  const totalHeight = count > 0 ? y - metrics.gap + metrics.padding : 0;
  return {
    tops,
    imageHeights,
    itemHeight: (index) => (imageHeights[index] ?? 0) + metrics.labelHeight,
    totalHeight,
    metrics,
  };
}

/** `y` 위치를 포함하거나 그 뒤에 처음 오는 칸의 번호를 이분 탐색으로 찾습니다. */
function indexAt(layout: ThumbnailLayout, y: number): number {
  let low = 0;
  let high = layout.tops.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((layout.tops[mid] ?? 0) <= y) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * 스크롤 위치와 화면 높이로 그릴 칸 범위를 계산합니다.
 * 위·아래로 `overscan` 칸을 더 그려 빠르게 스크롤할 때 빈칸이 보이지 않게 합니다.
 */
export function visibleThumbnailRange(
  layout: ThumbnailLayout,
  scrollTop: number,
  viewportHeight: number,
  overscan = 2,
): VisibleRange {
  const count = layout.tops.length;
  if (count === 0 || viewportHeight <= 0) return { start: 0, end: 0 };
  const first = indexAt(layout, Math.max(0, scrollTop));
  const last = indexAt(layout, scrollTop + viewportHeight);
  return {
    start: Math.max(0, first - overscan),
    end: Math.min(count, last + 1 + overscan),
  };
}

/**
 * 칸이 화면 안에 다 보이도록 하는 스크롤 위치를 돌려줍니다.
 * 이미 다 보이면 null(스크롤하지 않음)이고, 아니면 가까운 쪽 가장자리에 맞춥니다.
 */
export function scrollTopToReveal(
  layout: ThumbnailLayout,
  index: number,
  scrollTop: number,
  viewportHeight: number,
): number | null {
  const top = layout.tops[index];
  if (top === undefined || viewportHeight <= 0) return null;
  const margin = layout.metrics.gap;
  const bottom = top + layout.itemHeight(index);
  if (top - margin >= scrollTop && bottom + margin <= scrollTop + viewportHeight) return null;
  if (top - margin < scrollTop || bottom - top + margin * 2 > viewportHeight) return Math.max(0, top - margin);
  return Math.max(0, bottom + margin - viewportHeight);
}

/** 백엔드 썸네일 캐시를 잘 쓰도록 요청 크기(긴 변, 장치 픽셀)를 몇 단계로 묶습니다. */
const SIZE_BUCKETS = [128, 192, 256, 384, 512] as const;

/** 화면에 그릴 긴 변(CSS 픽셀)과 화소 비율로 요청할 썸네일 크기를 고릅니다. */
export function thumbnailRequestSize(longSideCss: number, devicePixelRatio: number): number {
  const needed = longSideCss * Math.min(2, Math.max(1, devicePixelRatio));
  return SIZE_BUCKETS.find((size) => size >= needed) ?? 512;
}
