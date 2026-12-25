import { describe, expect, it } from 'vitest';

import type { CropBoxes, PageInsets, PageSize } from '../ipc';
import type { PageDetection } from './crop-detect';
import {
  boxForPage,
  CROP_VERSION,
  cropsNothing,
  exceedsBox,
  expandCropInsets,
  isNearlyNoCrop,
  MAX_SAMPLES,
  pickSamplePages,
  planCropBoxes,
  sizeExceptions,
  unifyCropBoxes,
  usableCrop,
} from './crop-plan';
import { seededRandom } from './testing/crop-pages';

const A4: PageSize = { width: 595, height: 842 };
const LETTER: PageSize = { width: 612, height: 792 };

/** 실제 책(958쪽)에 저장된 판정 원본입니다(brief.md). */
const BOOK_ODD: PageInsets = { left: 0.0084, top: 0.028, right: 0.0501, bottom: 0.0104 };
const BOOK_EVEN: PageInsets = { left: 0.0449, top: 0.0358, right: 0.0241, bottom: 0.0084 };
/** 위 짝수 쪽 상자를 홀수 쪽 크기로 넓힌 값입니다(폭 합 0.0690 → 0.0585, 높이 합 0.0442 → 0.0384). */
const BOOK_EVEN_UNIFIED: PageInsets = { left: 0.0396, top: 0.0329, right: 0.0189, bottom: 0.0055 };

/** 네 변 값으로 상자를 만듭니다. */
function insets(left: number, top: number, right: number, bottom: number): PageInsets {
  return { left, top, right, bottom };
}

/** 내용 상자 판정 결과입니다. */
function content(left: number, top: number, right: number, bottom: number): PageDetection {
  return { kind: 'content', insets: insets(left, top, right, bottom) };
}

const BLANK: PageDetection = { kind: 'blank' };
const OPAQUE: PageDetection = { kind: 'opaque' };

/** 같은 크기의 쪽 목록입니다. */
function sizes(count: number, size = A4): PageSize[] {
  return Array.from({ length: count }, () => size);
}

/** 비율을 1e-4 단위 정수로 바꿉니다(합이 정확히 같은지 볼 때). */
function units(value: number): number {
  return Math.round(value * 10000);
}

/** 상자의 (왼+오른)·(위+아래) 합(1e-4 단위)입니다. */
function sums(box: PageInsets): [number, number] {
  return [units(box.left) + units(box.right), units(box.top) + units(box.bottom)];
}

/** 지금 판정 기준 번호의 끝난 계산 결과 하나를 만듭니다. */
function cropOf(oddPages: PageInsets, evenPages: PageInsets, pageCount = 6, exceptions: number[] = []): CropBoxes {
  return { pageCount, oddPages, evenPages, exceptions, complete: true, version: CROP_VERSION };
}

describe('pickSamplePages', () => {
  it('쪽 수가 최대 이하면 모든 쪽을 고릅니다', () => {
    expect(pickSamplePages(0)).toEqual([]);
    expect(pickSamplePages(5)).toEqual([0, 1, 2, 3, 4]);
    expect(pickSamplePages(MAX_SAMPLES)).toHaveLength(MAX_SAMPLES);
  });

  it('많으면 홀·짝 쪽을 반씩, 문서 전체에 고르게 고릅니다', () => {
    for (const pageCount of [61, 120, 121, 1000]) {
      const pages = pickSamplePages(pageCount);
      expect(pages).toHaveLength(MAX_SAMPLES);
      expect(new Set(pages).size).toBe(MAX_SAMPLES);
      expect(pages).toEqual([...pages].sort((a, b) => a - b));
      expect(pages.every((page) => page >= 0 && page < pageCount)).toBe(true);
      expect(pages.filter((page) => page % 2 === 0)).toHaveLength(MAX_SAMPLES / 2);
      // 앞쪽 10% 와 뒤쪽 10% 에도 표본이 있습니다.
      expect(pages[0]!).toBeLessThan(pageCount * 0.1);
      expect(pages.at(-1)!).toBeGreaterThan(pageCount * 0.9);
    }
  });
});

describe('sizeExceptions', () => {
  it('가장 흔한 쪽 크기와 2% 넘게 다른 쪽을 고릅니다', () => {
    const pages = [...sizes(10), LETTER, { width: 600, height: 842 }, { width: 842, height: 595 }];
    // 600pt 는 595 와 0.8% 차이라 같은 크기로 봅니다.
    expect(sizeExceptions(pages)).toEqual([10, 12]);
  });

  it('쪽이 없으면 빈 배열입니다', () => {
    expect(sizeExceptions([])).toEqual([]);
  });
});

describe('unifyCropBoxes', () => {
  it('실제 책의 값: 홀수 쪽은 그대로, 짝수 쪽을 넓혀 두 상자의 폭·높이 합이 정확히 같습니다', () => {
    const { odd, even } = unifyCropBoxes(BOOK_ODD, BOOK_EVEN);
    expect(odd).toBe(BOOK_ODD);
    expect(even).toEqual(BOOK_EVEN_UNIFIED);
    expect(sums(odd)).toEqual([585, 384]);
    expect(sums(even)).toEqual([585, 384]);
    // 폭은 105 단위를 넓히므로 남는 1 단위를 왼쪽에서 뺍니다(53 + 52). 높이는 29 + 29 입니다.
    expect(units(BOOK_EVEN.left) - units(even.left)).toBe(53);
    expect(units(BOOK_EVEN.right) - units(even.right)).toBe(52);
    expect(units(BOOK_EVEN.top) - units(even.top)).toBe(29);
    expect(units(BOOK_EVEN.bottom) - units(even.bottom)).toBe(29);
    // 인자 순서를 바꿔도 같은 상자를 넓힙니다.
    const swapped = unifyCropBoxes(BOOK_EVEN, BOOK_ODD);
    expect(swapped.odd).toEqual(BOOK_EVEN_UNIFIED);
    expect(swapped.even).toBe(BOOK_ODD);
  });

  it('이미 합이 같으면 두 상자를 그대로 돌려줍니다', () => {
    const odd = insets(0.1, 0.07, 0.05, 0.1);
    const even = insets(0.05, 0.08, 0.1, 0.09);
    const result = unifyCropBoxes(odd, even);
    expect(result.odd).toBe(odd);
    expect(result.even).toBe(even);
  });

  it('한 변이 0 에 닿으면 남은 만큼을 반대 변에서 뺍니다', () => {
    const narrow = insets(0.01, 0.1, 0.01, 0.1); // 폭 합 0.02
    expect(unifyCropBoxes(narrow, insets(0.002, 0.1, 0.06, 0.1)).even).toEqual(insets(0, 0.1, 0.02, 0.1));
    expect(unifyCropBoxes(narrow, insets(0.06, 0.1, 0.002, 0.1)).even).toEqual(insets(0.02, 0.1, 0, 0.1));
    // 목표 합이 0 이면 그 축의 두 변이 모두 0 이 됩니다.
    expect(unifyCropBoxes(insets(0, 0.03, 0, 0.01), insets(0.04, 0.03, 0.02, 0.01)).even).toEqual(
      insets(0, 0.03, 0, 0.01),
    );
  });

  it('가로·세로를 따로 보아 각 축에서 보이는 부분이 큰 쪽에 맞춥니다', () => {
    // 홀수 쪽은 가로로 더 잘리고(폭 합 0.2), 짝수 쪽은 세로로 더 잘립니다(높이 합 0.1).
    const { odd, even } = unifyCropBoxes(insets(0.1, 0.02, 0.1, 0.02), insets(0.05, 0.05, 0.05, 0.05));
    expect(odd).toEqual(insets(0.05, 0.02, 0.05, 0.02));
    expect(even).toEqual(insets(0.05, 0.02, 0.05, 0.02));
  });

  it('넓히기만 하고, 합이 같고, 결과는 소수 넷째 자리 값입니다(무작위 상자)', () => {
    const random = seededRandom(42);
    const value = () => Math.round(random() * 0.25 * 10000) / 10000;
    for (let i = 0; i < 500; i += 1) {
      const a = insets(value(), value(), value(), value());
      const b = insets(value(), value(), value(), value());
      const { odd, even } = unifyCropBoxes(a, b);
      expect(sums(odd)).toEqual(sums(even));
      const [widthA, heightA] = sums(a);
      const [widthB, heightB] = sums(b);
      expect(sums(odd)).toEqual([Math.min(widthA, widthB), Math.min(heightA, heightB)]);
      for (const side of ['left', 'top', 'right', 'bottom'] as const) {
        expect(odd[side]).toBeLessThanOrEqual(a[side]);
        expect(even[side]).toBeLessThanOrEqual(b[side]);
        expect(odd[side]).toBeGreaterThanOrEqual(0);
        expect(even[side]).toBeGreaterThanOrEqual(0);
        expect(Math.round(odd[side] * 10000) / 10000).toBe(odd[side]);
        expect(Math.round(even[side] * 10000) / 10000).toBe(even[side]);
      }
    }
  });

  it('수가 아니거나 음수인 값은 0 으로 봅니다', () => {
    const { odd, even } = unifyCropBoxes(insets(Number.NaN, 0.1, -0.2, 0.1), insets(0.03, 0.1, 0.02, 0.1));
    expect(odd).toEqual(insets(0, 0.1, 0, 0.1));
    expect(even).toEqual(insets(0, 0.1, 0, 0.1));
  });
});

describe('planCropBoxes', () => {
  it('홀·짝 쪽별로 각 변의 가장 작은 여백(합집합)을 씁니다', () => {
    const detections = new Map<number, PageDetection | null>([
      [0, content(0.1, 0.08, 0.06, 0.1)],
      [2, content(0.11, 0.07, 0.05, 0.12)],
      [1, content(0.06, 0.08, 0.1, 0.1)],
      [3, content(0.05, 0.09, 0.12, 0.09)],
      [4, null],
      [5, BLANK],
    ]);
    const crop = planCropBoxes(sizes(6), detections);
    expect(crop).toEqual<CropBoxes>({
      pageCount: 6,
      oddPages: insets(0.1, 0.07, 0.05, 0.1),
      evenPages: insets(0.05, 0.08, 0.1, 0.09),
      exceptions: [],
      complete: false,
      version: CROP_VERSION,
    });
  });

  it('결과에 지금 판정 기준 번호를 넣습니다', () => {
    expect(CROP_VERSION).toBe(2);
    expect(planCropBoxes(sizes(2), new Map([[0, content(0.1, 0.1, 0.1, 0.1)]])).version).toBe(CROP_VERSION);
    expect(planCropBoxes(sizes(0), new Map()).version).toBe(CROP_VERSION);
  });

  it('튀는 표본이 20% 이내면 빼고 상자를 만든 뒤 그 쪽을 예외로 돌립니다', () => {
    const detections = new Map<number, PageDetection | null>();
    for (let page = 0; page < 40; page += 2) detections.set(page, content(0.1, 0.1, 0.1, 0.1));
    detections.set(6, content(0.01, 0.1, 0.1, 0.1)); // 그림이 여백까지 나간 쪽
    detections.set(14, content(0.1, 0.1, 0.1, 0.02));
    const crop = planCropBoxes(sizes(40), detections);
    expect(crop.oddPages).toEqual(insets(0.1, 0.1, 0.1, 0.1));
    expect(crop.exceptions).toEqual([6, 14]);
  });

  it('튀는 표본이 20% 를 넘으면 모두 합쳐 내용이 잘리지 않게 합니다', () => {
    const detections = new Map<number, PageDetection | null>();
    for (let page = 0; page < 20; page += 2) detections.set(page, content(0.1, 0.1, 0.1, 0.1));
    detections.set(4, content(0.02, 0.1, 0.1, 0.1));
    detections.set(8, content(0.03, 0.1, 0.1, 0.1));
    detections.set(12, content(0.04, 0.1, 0.1, 0.1));
    const crop = planCropBoxes(sizes(20), detections);
    expect(crop.oddPages.left).toBe(0.02);
    expect(crop.exceptions).toEqual([]);
  });

  it('크기가 다른 쪽은 상자에 넣지 않고 예외입니다', () => {
    const pageSizes = [...sizes(9), LETTER];
    const detections = new Map<number, PageDetection | null>([
      [0, content(0.1, 0.1, 0.1, 0.1)],
      [1, content(0.1, 0.1, 0.1, 0.1)],
      [9, content(0, 0, 0, 0)],
    ]);
    const crop = planCropBoxes(pageSizes, detections);
    expect(crop.evenPages).toEqual(insets(0.1, 0.1, 0.1, 0.1));
    expect(crop.exceptions).toEqual([9]);
  });

  it('한쪽 홀짝에 내용 상자가 없으면 다른 쪽 상자를 함께 쓰고, 둘 다 없으면 자르지 않습니다', () => {
    const one = planCropBoxes(sizes(1), new Map([[0, content(0.1, 0.2, 0.1, 0.2)]]));
    expect(one.evenPages).toEqual(one.oddPages);
    const none = planCropBoxes(sizes(4), new Map<number, PageDetection | null>([[0, null], [1, BLANK]]));
    expect(none.oddPages).toEqual(insets(0, 0, 0, 0));
    expect(none.evenPages).toEqual(insets(0, 0, 0, 0));
    expect(none.exceptions).toEqual([]);
  });

  it('종이가 아닌 쪽(어두운 표지·사진)은 표본에 넣지 않고 예외로 돌립니다', () => {
    const detections = new Map<number, PageDetection | null>([
      [0, OPAQUE], // 어두운 표지
      [2, content(0.1, 0.1, 0.1, 0.1)],
      [4, content(0.1, 0.1, 0.1, 0.1)],
      [1, content(0.1, 0.1, 0.1, 0.1)],
      [3, OPAQUE], // 사진 쪽
      [5, content(0.1, 0.1, 0.1, 0.1)],
    ]);
    const crop = planCropBoxes(sizes(6), detections);
    // 종이가 아닌 쪽은 상자를 넓히지 않습니다(표본이었다면 상자가 0 까지 넓어졌을 것).
    expect(crop.oddPages).toEqual(insets(0.1, 0.1, 0.1, 0.1));
    expect(crop.evenPages).toEqual(insets(0.1, 0.1, 0.1, 0.1));
    expect(crop.exceptions).toEqual([0, 3]);
  });

  it('빈 쪽은 공통 상자를 따릅니다(예외 아님)', () => {
    const detections = new Map<number, PageDetection | null>([
      [0, BLANK],
      [1, content(0.1, 0.1, 0.1, 0.1)],
      [2, content(0.1, 0.1, 0.1, 0.1)],
      [3, BLANK],
    ]);
    const crop = planCropBoxes(sizes(4), detections);
    expect(crop.exceptions).toEqual([]);
    expect(expandCropInsets({ ...crop, complete: true }, 4).every((box) => box !== null)).toBe(true);
  });

  it('종이가 아닌 쪽만 있으면 자르지 않고, 크기 예외와 겹쳐도 예외는 한 번입니다', () => {
    const pageSizes = [LETTER, ...sizes(3)];
    const crop = planCropBoxes(pageSizes, new Map<number, PageDetection | null>([[0, OPAQUE], [1, OPAQUE], [7, OPAQUE]]));
    expect(crop.oddPages).toEqual(insets(0, 0, 0, 0));
    expect(crop.exceptions).toEqual([0, 1]);
    expect(cropsNothing(crop)).toBe(true);
  });

  it('예외 판정은 통일한 상자 기준입니다(원래 상자로는 벗어나도 넓힌 상자 안이면 자름)', () => {
    const detections = new Map<number, PageDetection | null>();
    // 홀수 쪽 표본은 좌우 0.1, 짝수 쪽은 좌우 0.05 → 홀수 쪽 상자가 좌우 0.05 로 넓어집니다.
    for (const page of [0, 2, 4, 6]) detections.set(page, content(0.1, 0.1, 0.1, 0.1));
    for (const page of [1, 3, 5, 7, 9]) detections.set(page, content(0.05, 0.1, 0.05, 0.1));
    // 왼쪽이 0.07 인 홀수 쪽: 원래 상자(0.1)로는 1.5% 넘게 벗어나지만 넓힌 상자(0.05) 안입니다.
    detections.set(8, content(0.07, 0.1, 0.1, 0.1));
    const crop = planCropBoxes(sizes(10), detections);
    expect(crop.oddPages).toEqual(insets(0.1, 0.1, 0.1, 0.1));
    expect(exceedsBox(insets(0.07, 0.1, 0.1, 0.1), crop.oddPages)).toBe(true);
    expect(boxForPage(crop, 8)).toEqual(insets(0.05, 0.1, 0.05, 0.1));
    expect(crop.exceptions).toEqual([]);
  });
});

describe('exceedsBox / boxForPage / isNearlyNoCrop', () => {
  it('공통 상자를 1.5% 넘게 벗어날 때만 벗어난 것으로 봅니다', () => {
    const box = insets(0.1, 0.1, 0.1, 0.1);
    expect(exceedsBox(insets(0.09, 0.1, 0.1, 0.1), box)).toBe(false);
    expect(exceedsBox(insets(0.08, 0.1, 0.1, 0.1), box)).toBe(true);
    expect(exceedsBox(insets(0.2, 0.2, 0.2, 0.2), box)).toBe(false);
  });

  it('쪽 번호 0·2·4… 는 홀수 쪽 상자이고, 합이 같으면 저장한 상자 그대로입니다', () => {
    const crop = cropOf(insets(0.1, 0, 0, 0), insets(0, 0, 0.1, 0), 4);
    expect(boxForPage(crop, 0)).toBe(crop.oddPages);
    expect(boxForPage(crop, 3)).toBe(crop.evenPages);
  });

  it('홀·짝 크기를 통일한 상자를 돌려주고, 같은 결과 객체면 다시 계산하지 않습니다', () => {
    const crop = cropOf(BOOK_ODD, BOOK_EVEN, 958);
    expect(boxForPage(crop, 0)).toBe(BOOK_ODD);
    expect(boxForPage(crop, 1)).toEqual(BOOK_EVEN_UNIFIED);
    expect(boxForPage(crop, 957)).toBe(boxForPage(crop, 1));
    // 저장한 판정 원본은 바뀌지 않습니다.
    expect(crop.evenPages).toBe(BOOK_EVEN);
    // 같은 객체의 상자를 바꿔 끼우면 새 상자로 다시 계산합니다.
    crop.evenPages = BOOK_ODD;
    expect(boxForPage(crop, 1)).toBe(BOOK_ODD);
  });

  it('네 변이 모두 0 에 가까우면 자를 것이 없습니다', () => {
    expect(isNearlyNoCrop(insets(0.004, 0, 0.001, 0))).toBe(true);
    expect(isNearlyNoCrop(insets(0, 0, 0, 0.01))).toBe(false);
  });
});

describe('cropsNothing', () => {
  it('실제 책의 값은 자를 것이 있습니다', () => {
    expect(cropsNothing(cropOf(BOOK_ODD, BOOK_EVEN))).toBe(false);
  });

  it('두 상자가 모두 0 에 가까우면 자를 것이 없습니다', () => {
    expect(cropsNothing(cropOf(insets(0, 0, 0, 0), insets(0.004, 0.001, 0, 0.002)))).toBe(true);
  });

  it('통일하면 한쪽 상자가 0 에 가까워지는 경우도 자를 것이 없습니다', () => {
    // 원래 상자로 보면 홀수 쪽은 자를 것이 있지만, 짝수 쪽 크기에 맞추면 네 변이 모두 0 에 가까워집니다.
    const crop = cropOf(insets(0.1, 0.1, 0.1, 0.1), insets(0.003, 0.002, 0.001, 0.004));
    expect(isNearlyNoCrop(crop.oddPages)).toBe(false);
    expect(cropsNothing(crop)).toBe(true);
    expect(expandCropInsets(crop, 6)).toEqual([null, null, null, null, null, null]);
  });

  it('통일한 두 상자 가운데 하나만 0 에 가까워도 둘 다 자르지 않습니다(한쪽만 자르면 크기가 다시 달라짐)', () => {
    const crop = cropOf(insets(0.009, 0, 0, 0), insets(0.004, 0, 0.004, 0));
    expect(boxForPage(crop, 0)).toEqual(insets(0.008, 0, 0, 0));
    expect(isNearlyNoCrop(boxForPage(crop, 0))).toBe(false);
    expect(isNearlyNoCrop(boxForPage(crop, 1))).toBe(true);
    expect(cropsNothing(crop)).toBe(true);
    expect(expandCropInsets(crop, 6).every((box) => box === null)).toBe(true);
  });
});

describe('expandCropInsets', () => {
  const crop: CropBoxes = {
    pageCount: 6,
    oddPages: BOOK_ODD,
    evenPages: BOOK_EVEN,
    exceptions: [3],
    complete: true,
    version: CROP_VERSION,
  };

  it('쪽마다 통일한 홀짝 상자를 넣고 예외 쪽은 null 입니다', () => {
    const expanded = expandCropInsets(crop, 6);
    expect(expanded).toEqual([BOOK_ODD, BOOK_EVEN_UNIFIED, BOOK_ODD, null, BOOK_ODD, BOOK_EVEN_UNIFIED]);
    expect(expanded[0]).toBe(expanded[2]);
    expect(expanded[1]).toBe(expanded[5]);
    expect(expanded[1]).toBe(boxForPage(crop, 1));
  });

  it('통일한 상자에 자를 것이 없으면 모두 null 입니다', () => {
    const expanded = expandCropInsets({ ...crop, evenPages: insets(0, 0.001, 0, 0) }, 6);
    expect(expanded).toEqual([null, null, null, null, null, null]);
  });

  it('쪽 수가 다르면(낡은 값) 모두 null 입니다', () => {
    expect(expandCropInsets(crop, 7)).toEqual([null, null, null, null, null, null, null]);
  });

  it('판정 기준 번호가 없거나 다른 옛 결과는 모두 null 입니다', () => {
    const { version: _omitted, ...legacy } = crop;
    expect(expandCropInsets(legacy, 6)).toEqual([null, null, null, null, null, null]);
    expect(expandCropInsets({ ...crop, version: CROP_VERSION - 1 }, 6)).toEqual([null, null, null, null, null, null]);
    expect(expandCropInsets({ ...crop, version: CROP_VERSION + 1 }, 6)).toEqual([null, null, null, null, null, null]);
  });
});

describe('usableCrop', () => {
  const crop = cropOf(BOOK_ODD, BOOK_EVEN, 6);

  it('쪽 수와 판정 기준 번호가 맞으면 같은 객체를 돌려줍니다(끝난 결과·하다 만 결과 모두)', () => {
    expect(usableCrop(crop, 6)).toBe(crop);
    const partial = { ...crop, complete: false };
    expect(usableCrop(partial, 6)).toBe(partial);
  });

  it('값이 없거나, 쪽 수가 다르거나, 번호가 없거나 다르면 null 입니다', () => {
    expect(usableCrop(null, 6)).toBeNull();
    expect(usableCrop(undefined, 6)).toBeNull();
    expect(usableCrop(crop, 7)).toBeNull();
    const { version: _omitted, ...legacy } = crop;
    expect(usableCrop(legacy, 6)).toBeNull();
    expect(usableCrop({ ...crop, version: 1 }, 6)).toBeNull();
  });
});
