import { describe, expect, it } from 'vitest';

import type { PageInsets, PageSize } from '../ipc';
import { MAX_CROP_INSET } from './constants';
import { unifyCropBoxes } from './crop-plan';
import {
  anchorAt,
  anchorAtPage,
  buildViewGeometry,
  computeLayout,
  computeSingleLayout,
  computeSpreadLayout,
  croppedSize,
  distanceToBox,
  findPageAt,
  fitZoom,
  pageBox,
  pageRange,
  referencePageSize,
  resolveAnchor,
  rotateInsets,
  rotateSize,
  sanitizeInsets,
  sheetBox,
  spreadCount,
  spreadIndexOf,
  spreadPagesAt,
  spreadReferenceSize,
  unitCount,
  unitIndexOf,
  unitPages,
  unitRange,
  unitStartPage,
} from './layout';

const A4: PageSize = { width: 595, height: 842 };
const LANDSCAPE: PageSize = { width: 842, height: 595 };
const OPTIONS = { gap: 10, padding: 20 };

/** 1000쪽짜리, 크기가 제각각인 문서를 만듭니다(7쪽마다 가로, 0쪽은 큰 표지). */
function mixedSizes(count = 1000): PageSize[] {
  return Array.from({ length: count }, (_, i) => {
    if (i === 0) return { width: 900, height: 1200 };
    return i % 7 === 0 ? LANDSCAPE : A4;
  });
}

describe('computeLayout', () => {
  it('가변 크기 쪽을 간격·여백과 함께 세로로 이어 붙입니다', () => {
    const sizes: PageSize[] = [A4, LANDSCAPE, A4];
    const layout = computeLayout(sizes, 1, 1, 1000, OPTIONS);
    expect(Array.from(layout.tops)).toEqual([20, 20 + 842 + 10, 20 + 842 + 10 + 595 + 10]);
    expect(Array.from(layout.heights)).toEqual([842, 595, 842]);
    expect(layout.contentHeight).toBe(20 + 842 + 10 + 595 + 10 + 842 + 20);
    // 화면 폭 1000 이 가장 넓은 쪽 842 + 여백 40 보다 넓으므로 내용 폭은 화면 폭이고 쪽은 가운데입니다.
    expect(layout.contentWidth).toBe(1000);
    expect(layout.lefts[0]).toBe(Math.floor((1000 - 595) / 2));
    expect(layout.lefts[1]).toBe(Math.floor((1000 - 842) / 2));
  });

  it('쪽이 화면보다 넓으면 내용 폭이 늘어나 가로 스크롤이 생깁니다', () => {
    const layout = computeLayout([A4], 2, 1, 800, OPTIONS);
    expect(layout.contentWidth).toBe(1190 + 40);
    expect(layout.lefts[0]).toBe(20);
  });

  it('dpr 이 정수가 아니어도 모든 쪽 위치·크기가 장치 픽셀 경계에 놓입니다', () => {
    const dpr = 1.25;
    const layout = computeLayout(mixedSizes(50), 0.83, dpr, 1234.4, OPTIONS);
    for (let i = 0; i < layout.count; i += 1) {
      for (const value of [layout.tops[i]!, layout.lefts[i]!, layout.widths[i]!, layout.heights[i]!]) {
        const device = value * dpr;
        expect(Math.abs(device - Math.round(device))).toBeLessThan(1e-6);
      }
      expect(layout.widths[i]! * dpr).toBeCloseTo(layout.deviceWidths[i]!, 6);
    }
  });

  it('1000쪽 배치를 빠르게 계산합니다', () => {
    const sizes = mixedSizes();
    const started = performance.now();
    for (let i = 0; i < 100; i += 1) computeLayout(sizes, 1 + i / 100, 2, 1200);
    // 느린 CI 를 감안한 넉넉한 상한입니다. 실제로는 한 번에 0.1ms 안팎이라 핀치 확대 이벤트마다 계산해도 됩니다.
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('findPageAt / pageRange', () => {
  const layout = computeLayout(mixedSizes(), 0.5, 2, 1200, OPTIONS);

  it('쪽 안·간격·문서 앞뒤 바깥의 위치를 올바른 쪽에 붙입니다', () => {
    expect(findPageAt(layout, -100)).toBe(0);
    expect(findPageAt(layout, 0)).toBe(0);
    expect(findPageAt(layout, layout.tops[3]! + 1)).toBe(3);
    // 3쪽 아래 간격의 앞쪽 절반은 3쪽, 뒤쪽 절반은 4쪽 몫입니다.
    const bottom3 = layout.tops[3]! + layout.heights[3]!;
    expect(findPageAt(layout, bottom3 + layout.gap / 2 - 0.5)).toBe(3);
    expect(findPageAt(layout, bottom3 + layout.gap / 2 + 0.5)).toBe(4);
    expect(findPageAt(layout, layout.contentHeight + 500)).toBe(999);
  });

  it('보이는 범위를 정확히 산출합니다(가장자리에 닿기만 한 쪽은 제외)', () => {
    const top5 = layout.tops[5]!;
    const bottom5 = top5 + layout.heights[5]!;
    expect(pageRange(layout, top5, bottom5)).toEqual({ first: 5, last: 5 });
    // 간격 안까지만 넓히면 이웃 쪽은 들어오지 않고, 간격을 넘어서면 들어옵니다.
    expect(pageRange(layout, top5 - 1, bottom5 + 1)).toEqual({ first: 5, last: 5 });
    expect(pageRange(layout, top5 - layout.gap - 1, bottom5 + layout.gap + 1)).toEqual({ first: 4, last: 6 });
    // 간격 안에서 다음 쪽 위 끝까지만 닿는 구간
    expect(pageRange(layout, bottom5 + 1, layout.tops[6]!)).toBeNull();
    expect(pageRange(layout, -1000, 1)).toBeNull(); // 첫 쪽 위 여백만 닿음
    expect(pageRange(layout, -1000, layout.tops[0]! + 1)).toEqual({ first: 0, last: 0 });
    expect(pageRange(layout, layout.contentHeight - 1, layout.contentHeight + 1000)).toBeNull();
    expect(pageRange(layout, layout.tops[999]!, layout.contentHeight + 1000)).toEqual({ first: 999, last: 999 });
  });

  it('무작위 구간에서 이진 탐색 결과가 전수 조사와 같습니다', () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 200; n += 1) {
      const y0 = random() * layout.contentHeight;
      const y1 = y0 + random() * 3000;
      let first = -1;
      let last = -1;
      for (let i = 0; i < layout.count; i += 1) {
        const top = layout.tops[i]!;
        const bottom = top + layout.heights[i]!;
        if (bottom > y0 && top < y1) {
          if (first < 0) first = i;
          last = i;
        }
      }
      const range = pageRange(layout, y0, y1);
      expect(range).toEqual(first < 0 ? null : { first, last });
    }
  });

  it('빈 문서에서는 쪽이 없습니다', () => {
    const empty = computeLayout([], 1, 1, 800);
    expect(empty.contentHeight).toBe(0);
    expect(findPageAt(empty, 10)).toBe(-1);
    expect(pageRange(empty, 0, 100)).toBeNull();
  });
});

describe('anchorAt / resolveAnchor (포인터 기준 확대)', () => {
  it('확대 후에도 기준점이 같은 쪽 내용 지점을 가리킵니다', () => {
    const sizes = mixedSizes(30);
    const before = computeLayout(sizes, 1, 2, 1000, OPTIONS);
    const after = computeLayout(sizes, 2.5, 2, 1000, OPTIONS);
    const x = before.lefts[8]! + before.widths[8]! * 0.3;
    const y = before.tops[8]! + before.heights[8]! * 0.6;
    const anchor = anchorAt(before, x, y)!;
    expect(anchor.page).toBe(8);
    expect(anchor.fx).toBeCloseTo(0.3, 9);
    expect(anchor.fy).toBeCloseTo(0.6, 9);
    const resolved = resolveAnchor(after, anchor);
    expect(resolved.x).toBeCloseTo(after.lefts[8]! + after.widths[8]! * 0.3, 6);
    expect(resolved.y).toBeCloseTo(after.tops[8]! + after.heights[8]! * 0.6, 6);
  });

  it('간격·여백 위의 기준점은 고정 픽셀 거리를 유지합니다', () => {
    const sizes = mixedSizes(10);
    const before = computeLayout(sizes, 1, 1, 2000, OPTIONS);
    const after = computeLayout(sizes, 0.5, 1, 2000, OPTIONS);
    const y = before.tops[4]! + before.heights[4]! + 3; // 4쪽 아래 간격 3px 지점
    const anchor = anchorAt(before, before.lefts[4]! - 7, y)!;
    expect(anchor).toMatchObject({ page: 4, fx: 0, fy: 1, dx: -7, dy: 3 });
    const resolved = resolveAnchor(after, anchor);
    expect(resolved.y).toBeCloseTo(after.tops[4]! + after.heights[4]! + 3, 9);
    expect(resolved.x).toBeCloseTo(after.lefts[4]! - 7, 9);
  });
});

describe('fitZoom / referencePageSize', () => {
  it('폭 맞춤이면 기준 쪽 + 양쪽 여백이 화면 폭을 넘지 않아 가로 스크롤이 생기지 않습니다', () => {
    for (const dpr of [1, 1.25, 1.5, 2, 3]) {
      for (const viewport of [640, 999.5, 1234.4, 1920]) {
        const zoom = fitZoom('fit-width', A4, viewport, 800, dpr, OPTIONS);
        const layout = computeLayout([A4], zoom, dpr, viewport, OPTIONS);
        expect(layout.contentWidth).toBeLessThanOrEqual(viewport);
        // 남는 폭은 장치 픽셀 1~2개 이내입니다.
        expect(viewport - (layout.widths[0]! + 2 * layout.padding)).toBeLessThan(2 / dpr + 1e-9);
      }
    }
  });

  it('쪽 맞춤이면 쪽 하나가 화면 높이에 들어갑니다', () => {
    const zoom = fitZoom('fit-page', A4, 1600, 900, 2, OPTIONS);
    const layout = computeLayout([A4], zoom, 2, 1600, OPTIONS);
    expect(layout.heights[0]! + layout.gap).toBeLessThanOrEqual(900);
    expect(layout.widths[0]!).toBeLessThan(1600);
    // 좁고 긴 화면에서는 폭이 제한합니다.
    const narrow = fitZoom('fit-page', A4, 300, 2000, 1, OPTIONS);
    expect(narrow).toBeCloseTo((300 - 40) / 595, 9);
  });

  it('크기가 튀는 쪽이 있어도 가운데값을 기준으로 삼습니다', () => {
    expect(referencePageSize(mixedSizes())).toEqual(A4);
    expect(referencePageSize([])).toEqual(A4);
    expect(referencePageSize([A4, LANDSCAPE])).toEqual({ width: (595 + 842) / 2, height: (842 + 595) / 2 });
  });
});

describe('distanceToBox', () => {
  it('상자 안이면 0, 밖이면 가장 가까운 가장자리까지의 거리입니다', () => {
    const box = { top: 100, left: 50, width: 200, height: 300 };
    expect(distanceToBox(60, 150, box)).toBe(0);
    expect(distanceToBox(150, 90, box)).toBe(10);
    expect(distanceToBox(150, 420, box)).toBe(20);
    expect(distanceToBox(20, 60, box)).toBe(50); // 좌상단 모서리까지 (30, 40)
  });
});

describe('computeSingleLayout (한 쪽씩 보기)', () => {
  const sizes: PageSize[] = [A4, LANDSCAPE, { width: 2000, height: 3000 }];

  it('쪽이 화면보다 작으면 내용 영역은 화면 크기이고 쪽은 가로·세로 가운데입니다', () => {
    const layout = computeSingleLayout(sizes, 1, 1, 1200, 1000, 0, OPTIONS);
    expect(layout.contentWidth).toBe(1200);
    expect(layout.contentHeight).toBe(1000);
    expect(layout.lefts[0]).toBe(Math.floor((1200 - 595) / 2));
    expect(layout.tops[0]).toBe(Math.floor((1000 - 842) / 2));
  });

  it('쪽이 화면보다 크면(확대) 내용 영역이 쪽 + 여백으로 커지고 쪽은 여백 위치에서 시작합니다', () => {
    const layout = computeSingleLayout(sizes, 2, 1, 1200, 1000, 0, OPTIONS);
    expect(layout.contentWidth).toBe(1190 + 40);
    expect(layout.contentHeight).toBe(1684 + 40);
    expect(layout.lefts[0]).toBe(20);
    expect(layout.tops[0]).toBe(20);
  });

  it('내용 영역은 지금 쪽 하나에 맞추고, 다른 쪽은 같은 영역 기준으로 가운데에 둡니다', () => {
    const onLandscape = computeSingleLayout(sizes, 1, 1, 600, 500, 1, OPTIONS);
    expect(onLandscape.contentWidth).toBe(842 + 40);
    expect(onLandscape.contentHeight).toBe(595 + 40);
    expect(onLandscape.lefts[1]).toBe(20);
    // 더 큰 이웃 쪽은 가운데 정렬이라 음수 위치가 될 수 있습니다(화면 밖으로 밀려 있으므로 무방).
    expect(onLandscape.lefts[2]).toBeLessThan(0);
  });

  it('dpr 이 정수가 아니어도 장치 픽셀 경계에 놓입니다', () => {
    const dpr = 1.25;
    const layout = computeSingleLayout(sizes, 0.77, dpr, 1001.3, 777.7, 0, OPTIONS);
    for (const value of [layout.tops[0]!, layout.lefts[0]!, layout.widths[0]!, layout.heights[0]!, layout.contentWidth]) {
      expect(Math.abs(value * dpr - Math.round(value * dpr))).toBeLessThan(1e-6);
    }
  });

  it('범위는 지금 쪽 ± 이웃이고 문서 끝에서 잘립니다', () => {
    expect(unitRange(5, 'single', 10, true, 1)).toEqual({ first: 4, last: 6 });
    expect(unitRange(0, 'single', 10, true, 1)).toEqual({ first: 0, last: 1 });
    expect(unitRange(9, 'single', 10, true, 1)).toEqual({ first: 8, last: 9 });
    expect(unitRange(3, 'single', 0, true, 1)).toBeNull();
  });

  it('지금 쪽 기준 기준점으로 확대 뒤에도 같은 내용 지점을 가리킵니다', () => {
    const before = computeSingleLayout(sizes, 1, 2, 1200, 1000, 0, OPTIONS);
    const after = computeSingleLayout(sizes, 3, 2, 1200, 1000, 0, OPTIONS);
    const x = before.lefts[0]! + before.widths[0]! * 0.25;
    const y = before.tops[0]! + before.heights[0]! * 0.75;
    const anchor = anchorAtPage(before, 0, x, y)!;
    expect(anchor).toMatchObject({ page: 0, dx: 0, dy: 0 });
    const resolved = resolveAnchor(after, anchor);
    expect(resolved.x).toBeCloseTo(after.lefts[0]! + after.widths[0]! * 0.25, 6);
    expect(resolved.y).toBeCloseTo(after.tops[0]! + after.heights[0]! * 0.75, 6);
    expect(anchorAtPage(before, 9, 0, 0)).toBeNull();
  });
});

describe('두 쪽 펼쳐 보기 짝짓기', () => {
  it('첫 쪽 혼자: [0], [1,2], [3,4], … 이고 남는 마지막 쪽은 혼자입니다', () => {
    expect([0, 1, 2, 3, 4, 5].map((page) => spreadIndexOf(page, true))).toEqual([0, 1, 1, 2, 2, 3]);
    expect(spreadPagesAt(0, 6, true)).toEqual([0]);
    expect(spreadPagesAt(1, 6, true)).toEqual([1, 2]);
    expect(spreadPagesAt(2, 6, true)).toEqual([3, 4]);
    expect(spreadPagesAt(3, 6, true)).toEqual([5]);
    expect(spreadPagesAt(4, 6, true)).toEqual([]);
    expect(spreadCount(6, true)).toBe(4);
    // 홀수 쪽 수면 마지막 펼침이 꽉 찹니다.
    expect(spreadCount(5, true)).toBe(3);
    expect(spreadPagesAt(2, 5, true)).toEqual([3, 4]);
  });

  it('첫 쪽 혼자가 아니면 처음부터 둘씩 묶고, 홀수 쪽 수면 마지막 쪽이 혼자입니다', () => {
    expect([0, 1, 2, 3, 4].map((page) => spreadIndexOf(page, false))).toEqual([0, 0, 1, 1, 2]);
    expect(spreadPagesAt(0, 5, false)).toEqual([0, 1]);
    expect(spreadPagesAt(2, 5, false)).toEqual([4]);
    expect(spreadCount(5, false)).toBe(3);
    expect(spreadCount(4, false)).toBe(2);
  });

  it('한 쪽 문서·빈 문서도 안전합니다', () => {
    expect(spreadPagesAt(0, 1, true)).toEqual([0]);
    expect(spreadPagesAt(0, 1, false)).toEqual([0]);
    expect(spreadCount(1, false)).toBe(1);
    expect(spreadCount(0, true)).toBe(0);
    expect(spreadPagesAt(0, 0, true)).toEqual([]);
  });

  it('넘김 단위는 한 쪽씩이면 쪽, 두 쪽이면 펼침입니다', () => {
    expect(unitIndexOf(7, 'single', true)).toBe(7);
    expect(unitIndexOf(7, 'spread', true)).toBe(4);
    expect(unitPages(4, 'spread', 10, true)).toEqual([7, 8]);
    expect(unitPages(4, 'single', 10, true)).toEqual([4]);
    expect(unitPages(10, 'single', 10, true)).toEqual([]);
    expect(unitCount('spread', 10, true)).toBe(6);
    expect(unitCount('single', 10, true)).toBe(10);
  });

  it('지금 쪽은 펼침의 왼쪽으로 맞추고, 쪽 수가 줄면 마지막 쪽(이 든 펼침)으로 옮깁니다', () => {
    expect(unitStartPage(8, 'spread', 10, true)).toBe(7);
    expect(unitStartPage(7, 'spread', 10, true)).toBe(7);
    expect(unitStartPage(8, 'spread', 10, false)).toBe(8);
    expect(unitStartPage(9, 'spread', 10, false)).toBe(8);
    // 40쪽 → 30쪽으로 줄었는데 37쪽을 보고 있었으면: 마지막 쪽 29 는 첫 쪽 혼자 배치에서 혼자인 펼침입니다.
    expect(unitStartPage(37, 'spread', 30, true)).toBe(29);
    expect(unitStartPage(37, 'spread', 30, false)).toBe(28);
    expect(unitStartPage(37, 'single', 30, true)).toBe(29);
    expect(unitStartPage(-3, 'spread', 30, true)).toBe(0);
    expect(unitStartPage(Number.NaN, 'single', 30, true)).toBe(0);
    expect(unitStartPage(5, 'spread', 0, true)).toBe(0);
  });

  it('DOM 범위는 지금 펼침 ± 이웃 펼침의 쪽 전체입니다', () => {
    expect(unitRange(4, 'spread', 10, true, 1)).toEqual({ first: 1, last: 6 });
    expect(unitRange(0, 'spread', 10, true, 1)).toEqual({ first: 0, last: 2 });
    expect(unitRange(9, 'spread', 10, true, 1)).toEqual({ first: 7, last: 9 });
    expect(unitRange(9, 'spread', 10, false, 1)).toEqual({ first: 6, last: 9 });
  });

  it('맞춤 기준은 두 쪽 폭의 합 × 큰 쪽 높이이고, 혼자인 쪽은 같은 배율이 되도록 두 배 폭입니다', () => {
    const sizes: PageSize[] = [A4, A4, LANDSCAPE];
    expect(spreadReferenceSize([1, 2], sizes)).toEqual({ width: 595 + 842, height: 842 });
    expect(spreadReferenceSize([0], sizes)).toEqual({ width: 595 * 2, height: 842 });
    expect(spreadReferenceSize([], sizes)).toBeNull();
  });
});

describe('computeSpreadLayout (두 쪽 펼쳐 보기)', () => {
  const sizes: PageSize[] = [A4, A4, LANDSCAPE, A4, A4];

  it('펼침의 두 쪽을 나란히(간격 4px) 가로 가운데에 두고, 크기가 다른 쪽은 세로 가운데로 맞춥니다', () => {
    const layout = computeSpreadLayout(sizes, 1, 1, 2000, 1000, 1, true, OPTIONS);
    expect(layout.contentWidth).toBe(2000);
    expect(layout.contentHeight).toBe(1000);
    const spreadWidth = 595 + 4 + 842;
    expect(layout.lefts[1]).toBe(Math.floor((2000 - spreadWidth) / 2));
    expect(layout.lefts[2]).toBe(layout.lefts[1]! + 595 + 4);
    expect(layout.tops[1]).toBe(Math.floor((1000 - 842) / 2));
    expect(layout.tops[2]).toBe(Math.floor((1000 - 595) / 2));
  });

  it('혼자인 표지는 빈 짝이 왼쪽에 있는 펼침처럼 오른쪽 칸에 둡니다(다른 펼침의 오른쪽 쪽과 같은 자리)', () => {
    const same: PageSize[] = [A4, A4, A4, A4, A4, A4];
    const layout = computeSpreadLayout(same, 1, 1, 2000, 1000, 0, true, OPTIONS);
    const start = Math.floor((2000 - (2 * 595 + 4)) / 2);
    expect(layout.lefts[0]).toBe(start + 595 + 4);
    // [1,2] 펼침의 오른쪽 쪽과 위치·크기가 같습니다.
    expect(layout.lefts[0]).toBe(layout.lefts[2]);
    expect(layout.tops[0]).toBe(layout.tops[2]);
    expect(layout.widths[0]).toBe(layout.widths[2]);
  });

  it('끝에 혼자 남는 쪽은 왼쪽 칸에 둡니다(첫 쪽 혼자이든 아니든)', () => {
    // 첫 쪽 혼자 6쪽: [0], [1,2], [3,4], [5]
    const six = computeSpreadLayout([A4, A4, A4, A4, A4, A4], 1, 1, 2000, 1000, 5, true, OPTIONS);
    expect(six.lefts[5]).toBe(six.lefts[3]);
    expect(six.lefts[5]).toBe(Math.floor((2000 - (2 * 595 + 4)) / 2));
    // 첫 쪽 혼자가 아닌 5쪽: [0,1], [2,3], [4]
    const five = computeSpreadLayout([A4, A4, A4, A4, A4], 1, 1, 2000, 1000, 4, false, OPTIONS);
    expect(five.lefts[4]).toBe(five.lefts[0]);
    expect(five.lefts[4]).toBe(five.lefts[2]);
  });

  it('확대해 혼자인 쪽이 화면보다 크면 내용 폭은 빈 짝까지 친 두 쪽 폭 + 간격 + 여백입니다', () => {
    const cover = computeSpreadLayout(sizes, 2, 1, 1200, 900, 0, true, OPTIONS);
    expect(cover.contentWidth).toBe(2 * 1190 + 4 + 40);
    expect(cover.lefts[0]).toBe(20 + 1190 + 4);
    const last = computeSpreadLayout(sizes, 2, 1, 1200, 900, 4, false, OPTIONS);
    expect(last.contentWidth).toBe(2 * 1190 + 4 + 40);
    expect(last.lefts[4]).toBe(20);
  });

  it('확대해 펼침이 화면보다 크면 내용 영역이 펼침 + 여백이 되고 지금 펼침 기준으로 정해집니다', () => {
    const layout = computeSpreadLayout(sizes, 2, 1, 1200, 900, 3, true, OPTIONS);
    expect(layout.contentWidth).toBe(2 * 595 * 2 + 4 + 40);
    expect(layout.contentHeight).toBe(1684 + 40);
    expect(layout.lefts[3]).toBe(20);
    expect(layout.lefts[4]).toBe(20 + 1190 + 4);
    expect(layout.tops[3]).toBe(20);
  });

  it('dpr 이 정수가 아니어도 장치 픽셀 경계에 놓입니다', () => {
    const dpr = 1.25;
    const layout = computeSpreadLayout(sizes, 0.77, dpr, 1601.3, 777.7, 1, true, OPTIONS);
    for (const page of [1, 2]) {
      for (const value of [layout.tops[page]!, layout.lefts[page]!, layout.widths[page]!, layout.heights[page]!]) {
        expect(Math.abs(value * dpr - Math.round(value * dpr))).toBeLessThan(1e-6);
      }
    }
  });

  it('쪽 맞춤 배율이면 펼침 + 여백이 화면에 꼭 들어갑니다(가로·세로 스크롤 없음)', () => {
    for (const dpr of [1, 1.25, 1.5, 2]) {
      for (const [width, height] of [
        [1280, 800],
        [1001.5, 777.3],
        [700, 1200],
      ] as const) {
        // 짝을 지은 펼침 [1,2] 와 혼자인 표지 [0] 모두입니다.
        for (const [current, pages] of [
          [1, [1, 2]],
          [0, [0]],
        ] as const) {
          const reference = spreadReferenceSize(pages, sizes)!;
          const innerGap = Math.round(4 * dpr) / dpr;
          const zoom = fitZoom('fit-page', reference, width - innerGap, height, dpr, { gap: 2 * 16 });
          const layout = computeSpreadLayout(sizes, zoom, dpr, width, height, current, true);
          expect(layout.contentWidth).toBeLessThanOrEqual(Math.floor(width * dpr) / dpr + 1e-9);
          expect(layout.contentHeight).toBeLessThanOrEqual(Math.floor(height * dpr) / dpr + 1e-9);
        }
      }
    }
  });

  it('빈 문서는 화면 크기 영역만 돌려줍니다', () => {
    const layout = computeSpreadLayout([], 1, 1, 800, 600, 0, true);
    expect(layout.count).toBe(0);
    expect(layout.contentWidth).toBe(800);
    expect(layout.contentHeight).toBe(600);
  });
});

describe('보기 회전·여백 잘라 보기 입력', () => {
  const insets = { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 };

  it('보기 회전 90·270 은 쪽의 폭·높이를 바꾸고 0·180 은 그대로 둡니다', () => {
    expect(rotateSize(A4, 90)).toEqual({ width: 842, height: 595 });
    expect(rotateSize(A4, 270)).toEqual({ width: 842, height: 595 });
    expect(rotateSize(A4, 180)).toBe(A4);
    expect(rotateSize(A4, 0)).toBe(A4);
  });

  it('잘라 낼 네 변을 시계 방향으로 돌립니다(90° 면 왼쪽 변이 위로)', () => {
    expect(rotateInsets(insets, 0)).toBe(insets);
    expect(rotateInsets(insets, 90)).toEqual({ left: 0.4, top: 0.1, right: 0.2, bottom: 0.3 });
    expect(rotateInsets(insets, 180)).toEqual({ left: 0.3, top: 0.4, right: 0.1, bottom: 0.2 });
    expect(rotateInsets(insets, 270)).toEqual({ left: 0.2, top: 0.3, right: 0.4, bottom: 0.1 });
    let turned = insets;
    for (let i = 0; i < 4; i += 1) turned = rotateInsets(turned, 90);
    expect(turned).toEqual(insets);
    expect(rotateInsets(rotateInsets(insets, 90), 270)).toEqual(insets);
  });

  it('잘라 낼 값을 안전한 범위로 정리하고, 자를 것이 없으면 null 입니다', () => {
    expect(sanitizeInsets(null)).toBeNull();
    expect(sanitizeInsets(undefined)).toBeNull();
    expect(sanitizeInsets({ left: 0, top: 0, right: 0, bottom: 0 })).toBeNull();
    expect(sanitizeInsets({ left: -1, top: Number.NaN, right: 0.9, bottom: 0.05 })).toEqual({
      left: 0,
      top: 0,
      right: MAX_CROP_INSET,
      bottom: 0.05,
    });
  });

  it('회전 0 이고 자르지 않으면 원래 배열을 그대로 씁니다', () => {
    const sizes = [A4, LANDSCAPE];
    for (const crop of [null, undefined, [], [null, null]]) {
      const geometry = buildViewGeometry(sizes, 0, crop);
      expect(geometry.sizes).toBe(sizes);
      expect(geometry.fitSizes).toBe(sizes);
      expect(geometry.insets).toBeNull();
    }
    expect(buildViewGeometry(sizes, 180, null).sizes).toBe(sizes);
  });

  it('회전과 잘라 보기를 함께 반영하고, 배열에 없는 쪽은 자르지 않습니다', () => {
    const sizes: PageSize[] = [
      { width: 600, height: 800 },
      { width: 600, height: 800 },
      { width: 600, height: 800 },
    ];
    const crop = { left: 0.125, top: 0.25, right: 0.125, bottom: 0 };
    const geometry = buildViewGeometry(sizes, 90, [crop, null]);
    expect(geometry.sizes[0]).toEqual({ width: 800, height: 600 });
    expect(geometry.insets).toEqual([{ left: 0, top: 0.125, right: 0.25, bottom: 0.125 }, null, null]);
    // 회전 전에 자른 크기(450 × 600)를 돌린 것과 같습니다.
    expect(geometry.fitSizes[0]).toEqual({ width: 600, height: 450 });
    expect(geometry.fitSizes[1]).toEqual({ width: 800, height: 600 });
    expect(geometry.fitSizes[2]).toEqual({ width: 800, height: 600 });
  });
});

describe('보기 회전·여백 잘라 보기 배치', () => {
  const PAGE: PageSize = { width: 600, height: 800 };
  const CROP = { left: 0.125, top: 0.25, right: 0.125, bottom: 0 };

  it('보기 회전 90° 면 폭·높이를 바꾼 쪽으로 배치합니다', () => {
    const geometry = buildViewGeometry([A4, LANDSCAPE], 90, null);
    const layout = computeLayout(geometry.sizes, 1, 1, 2000, OPTIONS);
    expect([layout.widths[0], layout.heights[0]]).toEqual([842, 595]);
    expect([layout.widths[1], layout.heights[1]]).toEqual([595, 842]);
    expect(layout.deviceWidths[0]).toBe(842);
  });

  it('연속 배치는 잘린 뒤 보이는 부분을 쌓고, 쪽 전체는 잘라 낸 거리만큼 물러난 자리입니다', () => {
    const geometry = buildViewGeometry([PAGE, PAGE, PAGE], 0, [CROP, null, CROP]);
    const layout = computeLayout(geometry.sizes, 1, 1, 1000, { ...OPTIONS, insets: geometry.insets });
    expect([layout.widths[0], layout.heights[0]]).toEqual([450, 600]);
    expect([layout.clipLefts[0], layout.clipTops[0]]).toEqual([75, 200]);
    expect([layout.deviceWidths[0], layout.deviceHeights[0]]).toEqual([600, 800]);
    expect([layout.widths[1], layout.clipLefts[1], layout.clipTops[1]]).toEqual([600, 0, 0]);
    expect(layout.tops[1]).toBe(20 + 600 + 10);
    expect(layout.tops[2]).toBe(20 + 600 + 10 + 800 + 10);
    expect(layout.lefts[0]).toBe(Math.floor((1000 - 450) / 2));
    expect(sheetBox(layout, 0)).toEqual({ top: 20 - 200, left: layout.lefts[0]! - 75, width: 600, height: 800 });
    expect(sheetBox(layout, 1)).toEqual(pageBox(layout, 1));
  });

  it('자르지 않으면(null·모두 null) 배치가 지금과 같습니다', () => {
    const sizes = mixedSizes(50);
    const base = computeLayout(sizes, 0.83, 1.25, 1234.4, OPTIONS);
    const geometry = buildViewGeometry(sizes, 0, [null, null]);
    expect(computeLayout(geometry.sizes, 0.83, 1.25, 1234.4, { ...OPTIONS, insets: geometry.insets })).toEqual(base);
    expect(sheetBox(base, 3)).toEqual(pageBox(base, 3));
    expect(computeSpreadLayout(sizes, 0.7, 2, 1500, 900, 3, true, { insets: null })).toEqual(
      computeSpreadLayout(sizes, 0.7, 2, 1500, 900, 3, true),
    );
  });

  it('폭 맞춤 배율은 잘린 크기 기준이고, 잘린 뒤에도 가로 스크롤이 생기지 않습니다', () => {
    const crop = { left: 0.1, top: 0.07, right: 0.13, bottom: 0.05 };
    const geometry = buildViewGeometry(mixedSizes(30), 0, Array.from({ length: 30 }, () => crop));
    for (const dpr of [1, 1.25, 1.5, 2]) {
      for (const viewport of [640, 999.5, 1280]) {
        const zoom = fitZoom('fit-width', referencePageSize(geometry.fitSizes), viewport, 700, dpr);
        const layout = computeLayout(geometry.sizes, zoom, dpr, viewport, { insets: geometry.insets });
        const median = 5;
        expect(layout.widths[median]! + 2 * layout.padding).toBeLessThanOrEqual(Math.floor(viewport * dpr) / dpr + 1e-9);
        for (let page = 0; page < 30; page += 1) {
          // 보이는 부분은 쪽 전체 안에 있고 장치 픽셀 경계에 놓입니다.
          expect(layout.clipLefts[page]! + layout.widths[page]!).toBeLessThanOrEqual(layout.deviceWidths[page]! / dpr + 1e-9);
          expect(layout.clipTops[page]! + layout.heights[page]!).toBeLessThanOrEqual(layout.deviceHeights[page]! / dpr + 1e-9);
          expect(Math.abs(layout.clipLefts[page]! * dpr - Math.round(layout.clipLefts[page]! * dpr))).toBeLessThan(1e-6);
        }
      }
    }
  });

  it('한 쪽씩·두 쪽 보기도 잘린 크기로 배치합니다(두 쪽은 보이는 부분끼리 4px 간격)', () => {
    const geometry = buildViewGeometry([PAGE, PAGE, PAGE], 0, [CROP, CROP, CROP]);
    const single = computeSingleLayout(geometry.sizes, 1, 1, 1000, 900, 1, { ...OPTIONS, insets: geometry.insets });
    expect(single.lefts[1]).toBe(Math.floor((1000 - 450) / 2));
    expect(single.tops[1]).toBe(Math.floor((900 - 600) / 2));
    const spread = computeSpreadLayout(geometry.sizes, 1, 1, 2000, 900, 1, true, { ...OPTIONS, insets: geometry.insets });
    expect(spread.lefts[1]).toBe(Math.floor((2000 - (450 + 4 + 450)) / 2));
    expect(spread.lefts[2]).toBe(spread.lefts[1]! + 450 + 4);
    // 혼자인 표지도 잘린 크기의 빈 짝을 둔 오른쪽 칸입니다.
    expect(spread.lefts[0]).toBe(spread.lefts[2]);
  });

  it('잘라 보기를 켜고 꺼도 기준점은 쪽 전체 기준이라 같은 내용 지점을 가리킵니다', () => {
    const sizes = [PAGE, PAGE, PAGE];
    const plain = computeLayout(sizes, 1, 1, 1000, OPTIONS);
    const geometry = buildViewGeometry(sizes, 0, [CROP, CROP, CROP]);
    const cropped = computeLayout(geometry.sizes, 1, 1, 1000, { ...OPTIONS, insets: geometry.insets });
    const x = plain.lefts[1]! + 0.3 * plain.widths[1]!;
    const y = plain.tops[1]! + 0.4 * plain.heights[1]!;
    const back = resolveAnchor(cropped, anchorAt(plain, x, y)!);
    const sheet = sheetBox(cropped, 1);
    expect(back.x).toBeCloseTo(sheet.left + 0.3 * sheet.width, 6);
    expect(back.y).toBeCloseTo(sheet.top + 0.4 * sheet.height, 6);
    // 거꾸로도 같습니다.
    const again = resolveAnchor(plain, anchorAt(cropped, back.x, back.y)!);
    expect(again.x).toBeCloseTo(x, 6);
    expect(again.y).toBeCloseTo(y, 6);
  });

  it('회전한 쪽의 잘라 보기는 돌린 네 변으로 잽니다', () => {
    const geometry = buildViewGeometry([PAGE], 90, [CROP]);
    const layout = computeLayout(geometry.sizes, 1, 1, 2000, { ...OPTIONS, insets: geometry.insets });
    // 쪽 전체 800 × 600, 돌린 비율 { left 0, top 0.125, right 0.25, bottom 0.125 }
    expect([layout.deviceWidths[0], layout.deviceHeights[0]]).toEqual([800, 600]);
    expect([layout.widths[0], layout.heights[0]]).toEqual([600, 450]);
    expect([layout.clipLefts[0], layout.clipTops[0]]).toEqual([0, 75]);
  });
});

describe('홀·짝 통일 상자의 픽셀 크기', () => {
  /** 실제 책의 쪽 크기(958쪽 모두 같음)와 판정 원본입니다(brief.md). */
  const BOOK_PAGE: PageSize = { width: 492.1, height: 655.9 };
  const BOOK_ODD: PageInsets = { left: 0.0084, top: 0.028, right: 0.0501, bottom: 0.0104 };
  const BOOK_EVEN: PageInsets = { left: 0.0449, top: 0.0358, right: 0.0241, bottom: 0.0084 };

  it('양쪽 값의 합이 같으면 부동소수 합이 달라도 보이는 크기(pt)가 정확히 같습니다', () => {
    // 0.0084 + 0.0501 과 0.0396 + 0.0189 는 부동소수로는 다른 값입니다.
    expect(0.0084 + 0.0501).not.toBe(0.0396 + 0.0189);
    const a = croppedSize(BOOK_PAGE, { left: 0.0084, top: 0.1, right: 0.0501, bottom: 0.2 });
    const b = croppedSize(BOOK_PAGE, { left: 0.0396, top: 0.2, right: 0.0189, bottom: 0.1 });
    expect(a).toEqual(b);
  });

  it('통일한 홀·짝 상자는 여러 배율·화소 비율에서 보이는 장치 픽셀 크기가 같습니다', () => {
    const { odd, even } = unifyCropBoxes(BOOK_ODD, BOOK_EVEN);
    const sizes = [BOOK_PAGE, BOOK_PAGE, BOOK_PAGE, BOOK_PAGE];
    const geometry = buildViewGeometry(sizes, 0, [odd, even, odd, even], { coverAlone: false });
    expect(geometry.fitSizes[0]).toEqual(geometry.fitSizes[1]);
    for (const dpr of [1, 1.25, 1.5, 2]) {
      for (let step = 0; step <= 250; step += 1) {
        const zoom = 0.5 + step * 0.01;
        for (const layout of [
          computeSpreadLayout(geometry.sizes, zoom, dpr, 1600, 1000, 0, false, { insets: geometry.insets }),
          computeLayout(geometry.sizes, zoom, dpr, 1600, { insets: geometry.insets }),
        ]) {
          const at = `zoom ${zoom.toFixed(2)}, dpr ${dpr}`;
          expect(layout.widths[1], at).toBe(layout.widths[0]);
          expect(layout.heights[1], at).toBe(layout.heights[0]);
          // 잘린 부분은 쪽마다 다르지만 쪽 전체 크기는 같습니다.
          expect(layout.deviceWidths[1], at).toBe(layout.deviceWidths[0]);
        }
      }
    }
  });

  it('통일하지 않은 원본 상자는 폭이 약 1% 다릅니다(통일이 필요한 이유)', () => {
    const geometry = buildViewGeometry([BOOK_PAGE, BOOK_PAGE], 0, [BOOK_ODD, BOOK_EVEN]);
    const layout = computeLayout(geometry.sizes, 2, 2, 1600, { insets: geometry.insets });
    expect(layout.widths[0]! - layout.widths[1]!).toBeGreaterThan(0.009 * 492.1 * 2);
  });
});

describe('두 쪽 펼쳐 보기의 잘라 보기 짝 맞춤', () => {
  const PAGE: PageSize = { width: 600, height: 800 };
  const C = { left: 0.1, top: 0.05, right: 0.1, bottom: 0.05 };
  const sizes = (count: number) => Array.from({ length: count }, () => PAGE);
  /** 쪽마다 잘라 내는지(true) 여부입니다. */
  const croppedPages = (insets: ReadonlyArray<PageInsets | null> | null) => insets?.map((inset) => inset !== null) ?? null;

  it('펼침의 한 쪽이 자르지 않는 쪽이면 두 쪽 다 자르지 않고, 혼자인 표지는 그대로입니다', () => {
    // 표지 따로: [0] [1,2] [3,4]
    const geometry = buildViewGeometry(sizes(5), 0, [C, C, null, C, C], { coverAlone: true });
    expect(croppedPages(geometry.insets)).toEqual([true, false, false, true, true]);
    expect(geometry.fitSizes[1]).toEqual(PAGE);
    expect(geometry.fitSizes[0]).toEqual({ width: 480, height: 720 });
  });

  it('표지 따로 두기에 따라 짝이 달라집니다', () => {
    const crop = [C, C, null, C, C, C];
    // 표지 따로: [0] [1,2] [3,4] [5]
    expect(croppedPages(buildViewGeometry(sizes(6), 0, crop, { coverAlone: true }).insets)).toEqual([
      true,
      false,
      false,
      true,
      true,
      true,
    ]);
    // 처음부터 둘씩: [0,1] [2,3] [4,5]
    expect(croppedPages(buildViewGeometry(sizes(6), 0, crop, { coverAlone: false }).insets)).toEqual([
      true,
      true,
      false,
      false,
      true,
      true,
    ]);
  });

  it('혼자인 쪽(표지·끝에 남은 쪽)이 자르지 않는 쪽이어도 이웃 펼침은 그대로입니다', () => {
    expect(croppedPages(buildViewGeometry(sizes(3), 0, [null, C, C], { coverAlone: true }).insets)).toEqual([
      false,
      true,
      true,
    ]);
    expect(croppedPages(buildViewGeometry(sizes(5), 0, [C, C, C, C, null], { coverAlone: false }).insets)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    // 배열이 짧아 끝 쪽 값이 없으면 그 쪽은 자르지 않는 쪽이고 짝도 자르지 않습니다.
    expect(croppedPages(buildViewGeometry(sizes(4), 0, [C, C, C], { coverAlone: false }).insets)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it('맞춘 뒤 자를 쪽이 없으면 자르지 않을 때와 같은 값입니다', () => {
    const pageSizes = sizes(2);
    const geometry = buildViewGeometry(pageSizes, 0, [C, null], { coverAlone: false });
    expect(geometry.insets).toBeNull();
    expect(geometry.sizes).toBe(pageSizes);
    expect(geometry.fitSizes).toBe(pageSizes);
  });

  it('짝 정보가 없으면(연속·한 쪽씩 보기) 짝을 맞추지 않습니다', () => {
    for (const spread of [undefined, null]) {
      const geometry = buildViewGeometry(sizes(5), 0, [C, C, null, C, C], spread);
      expect(croppedPages(geometry.insets)).toEqual([true, true, false, true, true]);
    }
  });

  it('보기 회전과 함께 써도 짝은 쪽 번호로 맞춥니다', () => {
    const geometry = buildViewGeometry(sizes(3), 90, [C, null, C], { coverAlone: false });
    expect(croppedPages(geometry.insets)).toEqual([false, false, true]);
    expect(geometry.insets![2]).toEqual({ left: 0.05, top: 0.1, right: 0.05, bottom: 0.1 });
  });
});
