// 여백 잘라 보기의 공통 상자 계획입니다(순수 함수).
//
// 쪽마다 따로 자르면 쪽마다 글자 크기가 흔들리므로 홀·짝 쪽별로 하나의 공통 상자를 씁니다.
// 내용이 잘리지 않는 것이 우선이라 기본은 표본 상자의 합집합(각 변의 가장 작은 여백)이고,
// 소수(20% 이내)의 표본만 유난히 튀면 그 쪽들은 빼고 자르지 않는 쪽(예외)으로 돌립니다.
// (그림·표가 여백까지 나간 쪽이 다섯 쪽에 한 쪽 꼴이어도 나머지 쪽은 잘라 보게 하려는 값입니다.)
// 종이가 아닌 쪽(어두운 표지·사진 쪽)은 표본에 넣지 않고 예외로, 빈 쪽·판정하지 못한 쪽은 공통 상자를 따릅니다.
//
// 크기 통일(`unifyCropBoxes`): 홀·짝 상자를 따로 잡으면 잘린 뒤 크기가 미묘하게 달라 두 쪽 보기가 어색하므로,
// 가로·세로 각각 보이는 부분이 큰 쪽(잘라 낼 합이 작은 쪽)에 맞춰 작은 쪽 상자를 넓힙니다.
// - 계산은 1e-4 단위 정수로 해서 두 상자의 (왼+오른)·(위+아래) 합이 정확히 같습니다. 결과도 소수 넷째 자리 값입니다.
// - 넓힐 양은 두 변에서 반씩 뺍니다. 홀수 단위면 남는 1 단위는 왼쪽(위)에서 뺍니다.
//   한 변이 0 에 닿으면 남은 만큼을 반대 변에서 뺍니다. 넓히기만 하므로 내용이 잘리지 않습니다.
// - 책에 저장하는 `oddPages`·`evenPages` 는 판정 원본이고, 통일은 읽어 쓸 때(`boxForPage`·`expandCropInsets`·
//   `cropsNothing`·예외 판정) 계산합니다.
//
// 판정 기준 번호(`CROP_VERSION`): 결과에 번호를 넣고, 번호가 없거나 다른 결과(`usableCrop` 이 null)는 쓰지 않고
// 표본부터 다시 잽니다. 예외는 판정 당시의 기준으로 정한 값이라 기준이 바뀌면 다시 재야 맞기 때문입니다.
// - 통일한 두 상자 가운데 하나라도 자를 것이 거의 없으면 두 홀짝 모두 자르지 않습니다(한쪽만 자르면 크기가 다시 달라짐).
import type { CropBoxes, PageInsets, PageSize } from '../ipc';
import type { PageDetection } from './crop-detect';

// ── 계획 기준(실제 스캔 책을 보며 조정하는 값) ──

/**
 * 판정 기준 번호입니다. 계산 결과(`CropBoxes.version`)에 넣고, 번호가 다른 결과는 쓰지 않고 다시 잽니다.
 * 판정·계획 기준을 바꾸면 올립니다. 2 = 크기 통일 기준 예외 판정 + 종이가 아닌 쪽 예외.
 */
export const CROP_VERSION = 2;

/** 표본으로 먼저 검사할 최대 쪽 수입니다(홀·짝 쪽 반씩). */
export const MAX_SAMPLES = 60;
/** 문서에서 가장 흔한 쪽 크기와 폭이나 높이가 이 비율보다 더 다르면 자르지 않습니다. */
const SIZE_TOLERANCE = 0.02;
/** 공통 상자를 넓히는 튀는 표본이 표본의 이 비율 이하일 때만 그 표본을 빼고 상자를 만듭니다. */
const OUTLIER_SHARE = 0.2;
/** 한 변의 값이 표본 하위 20% 지점의 값보다 이만큼 더 작으면(내용이 더 바깥으로 나가면) 튀는 표본입니다. */
const OUTLIER_MARGIN = 0.02;
/** 내용이 공통 상자를 이 비율보다 더 벗어나면 그 쪽은 자르지 않습니다. */
const EXCEPTION_MARGIN = 0.015;
/** 네 변이 모두 이 값보다 작으면 자를 것이 없는 것으로 봅니다. */
const NEAR_ZERO = 0.005;

const SIDES = ['left', 'top', 'right', 'bottom'] as const;

/** 자르지 않는 상자입니다. */
export const NO_CROP: Readonly<PageInsets> = Object.freeze({ left: 0, top: 0, right: 0, bottom: 0 });

/** 판정한 쪽 하나입니다. */
interface Sample {
  page: number;
  insets: PageInsets;
}

/**
 * 표본으로 검사할 쪽 번호를 오름차순으로 고릅니다. 쪽 수가 최대보다 적으면 전부입니다.
 * 홀·짝 쪽을 반씩, 각각 문서 전체에 고르게 고릅니다(간격이 짝수일 때 한쪽만 뽑히지 않게).
 */
export function pickSamplePages(pageCount: number, maxSamples = MAX_SAMPLES): number[] {
  if (pageCount <= maxSamples) return Array.from({ length: Math.max(0, pageCount) }, (_, page) => page);
  const pages: number[] = [];
  const perParity = Math.floor(maxSamples / 2);
  for (const parity of [0, 1]) {
    const count = Math.ceil((pageCount - parity) / 2);
    const take = Math.min(count, perParity);
    // 같은 홀짝의 쪽들을 take 칸으로 나눠 각 칸의 가운데 쪽을 고릅니다.
    for (let i = 0; i < take; i += 1) pages.push(parity + 2 * Math.floor(((i + 0.5) * count) / take));
  }
  return pages.sort((a, b) => a - b);
}

/** 문서에서 가장 흔한 쪽 크기와 2% 넘게 다른 쪽 번호를 오름차순으로 돌려줍니다. */
export function sizeExceptions(pageSizes: readonly PageSize[]): number[] {
  const groups = new Map<string, { size: PageSize; count: number }>();
  let dominant: { size: PageSize; count: number } | null = null;
  for (const size of pageSizes) {
    const key = `${Math.round(size.width)}x${Math.round(size.height)}`;
    const group = groups.get(key) ?? { size, count: 0 };
    group.count += 1;
    groups.set(key, group);
    if (!dominant || group.count > dominant.count) dominant = group;
  }
  if (!dominant) return [];
  const { width, height } = dominant.size;
  const result: number[] = [];
  pageSizes.forEach((size, page) => {
    if (Math.abs(size.width - width) > width * SIZE_TOLERANCE || Math.abs(size.height - height) > height * SIZE_TOLERANCE) {
      result.push(page);
    }
  });
  return result;
}

/**
 * 표본 판정 결과로 홀·짝 쪽별 공통 상자와 예외를 만듭니다(`complete: false`, `version: CROP_VERSION`).
 * - 내용 상자(`content`)만 공통 상자의 표본입니다. 예외 판정은 통일한 상자(`unifyCropBoxes`) 기준입니다.
 * - 종이가 아닌 쪽(`opaque`)은 표본에 넣지 않고 예외입니다.
 * - 빈 쪽(`blank`)과 null(썸네일 요청 실패)은 상자에도 예외에도 넣지 않습니다(공통 상자를 따름).
 * 한쪽 홀짝에 내용 상자가 없으면 다른 쪽 상자를 함께 쓰고, 둘 다 없으면 자르지 않습니다.
 */
export function planCropBoxes(
  pageSizes: readonly PageSize[],
  detections: ReadonlyMap<number, PageDetection | null>,
): CropBoxes {
  const bySize = sizeExceptions(pageSizes);
  const skipped = new Set(bySize);
  const exceptions = new Set(bySize);
  const groups: [Sample[], Sample[]] = [[], []];
  for (const [page, detection] of detections) {
    if (!detection || skipped.has(page) || page < 0 || page >= pageSizes.length) continue;
    if (detection.kind === 'opaque') exceptions.add(page);
    else if (detection.kind === 'content') groups[page % 2]!.push({ page, insets: detection.insets });
  }
  const odd = mergeSamples(groups[0]);
  const even = mergeSamples(groups[1]);
  const oddPages = odd ?? even ?? { ...NO_CROP };
  const evenPages = even ?? odd ?? { ...NO_CROP };
  const unified = unifyCropBoxes(oddPages, evenPages);
  for (const sample of [...groups[0], ...groups[1]]) {
    if (exceedsBox(sample.insets, sample.page % 2 === 0 ? unified.odd : unified.even)) exceptions.add(sample.page);
  }
  return {
    pageCount: pageSizes.length,
    oddPages,
    evenPages,
    exceptions: [...exceptions].sort((a, b) => a - b),
    complete: false,
    version: CROP_VERSION,
  };
}

/**
 * 저장해 둔 계산 결과를 지금 문서에 쓸 수 있으면 그 객체를, 아니면 null 을 돌려줍니다.
 * 쪽 수가 `pageCount` 와 같고 판정 기준 번호가 `CROP_VERSION` 이어야 합니다(번호가 없거나 다르면 옛 결과).
 */
export function usableCrop(crop: CropBoxes | null | undefined, pageCount: number): CropBoxes | null {
  return crop && crop.pageCount === pageCount && crop.version === CROP_VERSION ? crop : null;
}

/**
 * 같은 홀짝 표본의 상자를 합칩니다(각 변의 최솟값). 튀는 표본이 20% 이내면 그 표본을 빼고 합칩니다.
 * 표본이 없으면 null 입니다.
 */
function mergeSamples(samples: readonly Sample[]): PageInsets | null {
  if (samples.length === 0) return null;
  const budget = Math.floor(samples.length * OUTLIER_SHARE);
  const outliers = new Set<number>();
  for (const side of SIDES) {
    const values = samples.map((sample) => sample.insets[side]).sort((a, b) => a - b);
    const reference = values[budget]!;
    for (const sample of samples) {
      if (sample.insets[side] < reference - OUTLIER_MARGIN) outliers.add(sample.page);
    }
  }
  const kept = outliers.size <= budget ? samples.filter((sample) => !outliers.has(sample.page)) : samples;
  const box = { left: 1, top: 1, right: 1, bottom: 1 };
  for (const sample of kept) {
    for (const side of SIDES) box[side] = Math.min(box[side], sample.insets[side]);
  }
  return box;
}

/** 한 쪽의 내용이 공통 상자를 1.5% 넘게 벗어나는지(그대로 자르면 내용이 잘리는지) 봅니다. */
export function exceedsBox(insets: PageInsets, box: PageInsets): boolean {
  return SIDES.some((side) => insets[side] < box[side] - EXCEPTION_MARGIN);
}

// ───────────── 홀·짝 상자 크기 통일 ─────────────

/** 저장값의 단위(소수 넷째 자리)입니다. 통일 계산은 이 단위의 정수로 합니다. */
const UNITS_PER_ONE = 10000;

/** 비율을 1e-4 단위 정수로 바꿉니다. 수가 아니거나 0 이하면 0 입니다. */
function toUnits(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value * UNITS_PER_ONE) : 0;
}

/**
 * 한 축의 두 변(왼·오른 또는 위·아래, 1e-4 단위)에서 합계 `amount` 를 빼 상자를 넓힙니다.
 * 반씩 빼고, 홀수 단위면 남는 1 단위는 앞 변(왼쪽·위)에서 뺍니다. 한 변이 0 에 닿으면 남은 만큼을 반대 변에서 뺍니다.
 * `amount` 는 두 변의 합 이하입니다(목표 합이 0 이상이므로).
 */
function widenAxis(first: number, second: number, amount: number): [number, number] {
  let fromFirst = Math.ceil(amount / 2);
  let fromSecond = amount - fromFirst;
  if (fromFirst > first) {
    fromSecond += fromFirst - first;
    fromFirst = first;
  }
  if (fromSecond > second) {
    fromFirst += fromSecond - second;
    fromSecond = second;
  }
  return [first - fromFirst, second - fromSecond];
}

/** 1e-4 단위 네 변을 비율로 되돌립니다. 값이 원래 상자와 모두 같으면 원래 객체를 그대로 돌려줍니다. */
function fromUnits(units: PageInsets, original: PageInsets): PageInsets {
  const box = {
    left: units.left / UNITS_PER_ONE,
    top: units.top / UNITS_PER_ONE,
    right: units.right / UNITS_PER_ONE,
    bottom: units.bottom / UNITS_PER_ONE,
  };
  return SIDES.every((side) => box[side] === original[side]) ? original : box;
}

/**
 * 홀·짝 상자의 잘린 뒤 크기를 맞춥니다(순수 함수). 가로·세로를 따로 보아, 보이는 부분(1 − 양쪽 값의 합)이 큰 쪽이
 * 목표 크기이고 작은 쪽 상자를 양옆(위아래)으로 똑같이 넓혀 맞춥니다. 넓히기만 하므로 내용이 잘리지 않습니다.
 * 1e-4 단위 정수로 계산해 두 상자의 (왼+오른)·(위+아래) 합이 정확히 같고, 결과도 소수 넷째 자리 값입니다.
 * 바꿀 것이 없는 상자는 같은 객체를 돌려줍니다.
 */
export function unifyCropBoxes(odd: PageInsets, even: PageInsets): { odd: PageInsets; even: PageInsets } {
  const a = { left: toUnits(odd.left), top: toUnits(odd.top), right: toUnits(odd.right), bottom: toUnits(odd.bottom) };
  const b = { left: toUnits(even.left), top: toUnits(even.top), right: toUnits(even.right), bottom: toUnits(even.bottom) };
  const widthA = a.left + a.right;
  const widthB = b.left + b.right;
  if (widthA > widthB) [a.left, a.right] = widenAxis(a.left, a.right, widthA - widthB);
  else if (widthB > widthA) [b.left, b.right] = widenAxis(b.left, b.right, widthB - widthA);
  const heightA = a.top + a.bottom;
  const heightB = b.top + b.bottom;
  if (heightA > heightB) [a.top, a.bottom] = widenAxis(a.top, a.bottom, heightA - heightB);
  else if (heightB > heightA) [b.top, b.bottom] = widenAxis(b.top, b.bottom, heightB - heightA);
  return { odd: fromUnits(a, odd), even: fromUnits(b, even) };
}

/** 계산 결과 하나에 대한 통일한 상자와 '자를 것 없음' 판정입니다. */
interface UnifiedCrop {
  /** 계산에 쓴 판정 원본입니다(같은 결과 객체의 상자가 바뀌었는지 보려고 둠). */
  readonly oddSource: PageInsets;
  readonly evenSource: PageInsets;
  readonly odd: PageInsets;
  readonly even: PageInsets;
  /** 통일한 두 상자 가운데 하나라도 자를 것이 거의 없으면 true 입니다(두 홀짝 모두 자르지 않음). */
  readonly none: boolean;
}

/** 결과 객체별로 통일한 상자를 기억합니다. 쪽마다 부르는 `boxForPage` 가 매번 다시 계산하지 않게 합니다. */
const unifiedCache = new WeakMap<CropBoxes, UnifiedCrop>();

/** 계산 결과의 통일한 상자를 돌려줍니다. 같은 결과 객체(같은 원본 상자)면 기억해 둔 값입니다. */
function unifiedCrop(crop: CropBoxes): UnifiedCrop {
  const cached = unifiedCache.get(crop);
  if (cached && cached.oddSource === crop.oddPages && cached.evenSource === crop.evenPages) return cached;
  const { odd, even } = unifyCropBoxes(crop.oddPages, crop.evenPages);
  const entry: UnifiedCrop = {
    oddSource: crop.oddPages,
    evenSource: crop.evenPages,
    odd,
    even,
    none: isNearlyNoCrop(odd) || isNearlyNoCrop(even),
  };
  unifiedCache.set(crop, entry);
  return entry;
}

/** 쪽 번호(0부터)에 쓰는 공통 상자입니다. 0·2·4… 는 홀수 쪽 상자이고, 홀·짝 크기를 통일한 값입니다. */
export function boxForPage(crop: CropBoxes, page: number): PageInsets {
  const unified = unifiedCrop(crop);
  return page % 2 === 0 ? unified.odd : unified.even;
}

/** 네 변이 모두 0 에 가까운지(자를 것이 없는지) 봅니다. */
export function isNearlyNoCrop(insets: PageInsets): boolean {
  return SIDES.every((side) => insets[side] < NEAR_ZERO);
}

/**
 * 계산 결과가 '잘라 낼 여백이 거의 없음'인지 봅니다. 화면의 상태 표시가 씁니다.
 * 통일한 홀·짝 상자 가운데 하나라도 0 에 가까우면 true 이고, 이때 `expandCropInsets` 는 모든 쪽이 null 입니다.
 */
export function cropsNothing(crop: CropBoxes): boolean {
  return unifiedCrop(crop).none;
}

/**
 * 계산 결과를 뷰어에 넘길 쪽별 배열(`ViewerOptions.cropInsets`)로 펼칩니다. 쪽마다 통일한 홀짝 상자이고 예외 쪽은 null 입니다.
 * 자를 것이 거의 없으면(`cropsNothing`) 모두 null 이고, 쓸 수 없는 결과(`usableCrop`: 쪽 수나 판정 기준 번호가 다름)도
 * 모두 null 입니다. 같은 홀짝 쪽은 같은 객체를 나눠 씁니다.
 */
export function expandCropInsets(crop: CropBoxes, pageCount: number): Array<PageInsets | null> {
  const result = new Array<PageInsets | null>(Math.max(0, pageCount)).fill(null);
  if (!usableCrop(crop, pageCount)) return result;
  const { odd, even, none } = unifiedCrop(crop);
  if (none) return result;
  for (let page = 0; page < pageCount; page += 1) result[page] = page % 2 === 0 ? odd : even;
  for (const page of crop.exceptions) {
    if (page >= 0 && page < pageCount) result[page] = null;
  }
  return result;
}
