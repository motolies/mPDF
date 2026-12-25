// 줄 높이가 정해진 목록의 가상화 계산입니다(주석 목록 패널).

/** 각 줄의 윗변 위치입니다. 마지막 칸은 전체 높이입니다(길이 = 줄 수 + 1). */
export function prefixOffsets(heights: readonly number[]): Float64Array {
  const offsets = new Float64Array(heights.length + 1);
  for (let index = 0; index < heights.length; index += 1) offsets[index + 1] = (offsets[index] ?? 0) + (heights[index] ?? 0);
  return offsets;
}

/** `y` 를 포함하는 줄 번호를 이분 탐색으로 찾습니다. */
function rowAt(offsets: Float64Array, y: number): number {
  let low = 0;
  let high = offsets.length - 2;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((offsets[mid] ?? 0) <= y) low = mid;
    else high = mid - 1;
  }
  return Math.max(0, low);
}

/** 스크롤 위치·화면 높이로 그릴 줄 범위를 계산합니다. `end` 는 포함하지 않습니다. */
export function visibleRows(
  offsets: Float64Array,
  scrollTop: number,
  viewportHeight: number,
  overscan = 4,
): { start: number; end: number } {
  const count = offsets.length - 1;
  if (count <= 0 || viewportHeight <= 0) return { start: 0, end: 0 };
  const first = rowAt(offsets, Math.max(0, scrollTop));
  const last = rowAt(offsets, scrollTop + viewportHeight);
  return { start: Math.max(0, first - overscan), end: Math.min(count, last + 1 + overscan) };
}

/** 줄이 화면에 다 보이도록 하는 스크롤 위치입니다. 이미 보이면 null 입니다. */
export function scrollToRow(offsets: Float64Array, index: number, scrollTop: number, viewportHeight: number): number | null {
  const top = offsets[index];
  const bottom = offsets[index + 1];
  if (top === undefined || bottom === undefined || viewportHeight <= 0) return null;
  if (top >= scrollTop && bottom <= scrollTop + viewportHeight) return null;
  return top < scrollTop ? top : Math.max(0, bottom - viewportHeight);
}
