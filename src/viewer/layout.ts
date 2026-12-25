// 연속 스크롤 배치 계산입니다(DOM 없음).
// 모든 쪽의 위치를 `pageSizes` 로 미리 계산해 두고, 보이는 범위·현재 쪽·확대 기준점을 이진 탐색으로 구합니다.
// 쪽 상자의 위치·크기는 장치 픽셀 격자에 맞춰 두어 타일이 흐려지지 않게 합니다.
//
// 보기 회전·여백 잘라 보기: 배치는 `buildViewGeometry` 가 만든 크기(회전 반영)와 잘라 낼 비율(회전 반영)로 계산합니다.
// 쪽 상자(`tops`·`lefts`·`widths`·`heights`)는 잘린 뒤 보이는 부분이고, 쪽 전체(타일 격자·좌표 변환의 기준)는
// 그 상자에서 `clipLefts`·`clipTops` 만큼 왼쪽·위로 물러난 자리의 `deviceWidths × deviceHeights` 입니다(`sheetBox`).
// 두 쪽 보기면 펼침의 한 쪽만 자르지 않게, 짝 가운데 한 쪽이라도 자르지 않는 쪽이면 두 쪽 다 자르지 않습니다.
import type { PageInsets, PageSize, ViewRotation, ZoomMode } from '../ipc';
import { MAX_CROP_INSET, PAGE_GAP, PAGE_PADDING, SPREAD_GAP } from './constants';
import type { PageLayoutMode } from './contract';
import { pageDeviceSize } from './tiles';

/** 한 배율·한 화면 폭에 대한 전체 배치입니다. 길이·위치는 CSS 픽셀입니다. */
export interface DocLayout {
  readonly zoom: number;
  readonly dpr: number;
  readonly count: number;
  /** 쪽 상자(여백 잘라 보기면 잘린 뒤 보이는 부분)의 위치·크기입니다. */
  readonly tops: Float64Array;
  readonly lefts: Float64Array;
  readonly widths: Float64Array;
  readonly heights: Float64Array;
  /** 쪽 전체(잘리기 전)의 장치 픽셀 크기입니다. 타일 격자의 기준입니다. 자르지 않으면 쪽 상자 크기와 같습니다. */
  readonly deviceWidths: Int32Array;
  readonly deviceHeights: Int32Array;
  /** 쪽 상자 왼쪽·위 끝이 쪽 전체의 왼쪽·위 끝에서 떨어진 거리(잘라 낸 왼쪽·위 여백)입니다. 자르지 않으면 0 입니다. */
  readonly clipLefts: Float64Array;
  readonly clipTops: Float64Array;
  /** 장치 픽셀에 맞춘 쪽 간격·여백입니다. */
  readonly gap: number;
  readonly padding: number;
  readonly contentWidth: number;
  readonly contentHeight: number;
}

/** 쪽 상자 하나입니다(CSS 픽셀, 내용 영역 좌상단 기준). */
export interface PageBox {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** 점에서 쪽 상자까지의 거리입니다. 점이 상자 안이면 0 입니다. */
export function distanceToBox(x: number, y: number, box: PageBox): number {
  const dx = Math.max(box.left - x, 0, x - (box.left + box.width));
  const dy = Math.max(box.top - y, 0, y - (box.top + box.height));
  return Math.hypot(dx, dy);
}

/** 확대·창 크기 변경 전후로 같은 내용 지점을 가리키기 위한 기준점입니다. */
export interface LayoutAnchor {
  page: number;
  /** 쪽 상자 안에서의 비율(0~1)입니다. */
  fx: number;
  fy: number;
  /** 쪽 상자 밖(간격·여백)에 있을 때 상자 가장자리에서 떨어진 CSS 픽셀입니다. */
  dx: number;
  dy: number;
}

/** 배치 계산 옵션입니다. 기본값은 `constants.ts` 의 간격·여백입니다. */
export interface LayoutOptions {
  gap?: number;
  padding?: number;
  /**
   * 쪽별 잘라 낼 비율(보기 회전을 이미 반영해 `sanitizeInsets` 로 정리한 값)입니다. null·생략이면 자르지 않습니다.
   * `buildViewGeometry` 가 만든 `insets` 를 그대로 넘깁니다.
   */
  insets?: ReadonlyArray<PageInsets | null> | null;
}

// ───────────── 보기 회전·여백 잘라 보기 ─────────────

/** 배치 입력입니다. 쪽 크기와 잘라 낼 비율에 보기 회전을 반영해 둔 값입니다. */
export interface ViewGeometry {
  /** 보기 회전을 적용한 쪽 전체 크기(pt)입니다. 회전이 0·180 이면 원래 배열 그대로입니다. */
  readonly sizes: readonly PageSize[];
  /** 보기 회전에 맞춰 돌리고 정리한 쪽별 잘라 낼 비율입니다. 자르는 쪽이 하나도 없으면 null 입니다. */
  readonly insets: ReadonlyArray<PageInsets | null> | null;
  /** 잘린 뒤 보이는 크기(pt)입니다. 맞춤 배율의 기준입니다. 자르지 않으면 `sizes` 와 같은 배열입니다. */
  readonly fitSizes: readonly PageSize[];
}

/** 보기 회전을 적용한 쪽 크기입니다. 90·270 이면 폭과 높이를 바꿉니다. */
export function rotateSize(size: PageSize, rotation: ViewRotation): PageSize {
  return rotation === 90 || rotation === 270 ? { width: size.height, height: size.width } : size;
}

/**
 * 잘라 낼 네 변을 보기 회전(시계 방향)에 맞춰 돌립니다. 값은 각 변 길이에 대한 비율이라 크기는 그대로입니다.
 * 시계 방향 90° 면 원래 왼쪽 변이 위, 위가 오른쪽, 오른쪽이 아래, 아래가 왼쪽으로 갑니다.
 */
export function rotateInsets(insets: PageInsets, rotation: ViewRotation): PageInsets {
  switch (rotation) {
    case 90:
      return { left: insets.bottom, top: insets.left, right: insets.top, bottom: insets.right };
    case 180:
      return { left: insets.right, top: insets.bottom, right: insets.left, bottom: insets.top };
    case 270:
      return { left: insets.top, top: insets.right, right: insets.bottom, bottom: insets.left };
    default:
      return insets;
  }
}

/** 비율 하나를 0 ~ `MAX_CROP_INSET` 로 자릅니다. 수가 아니면 0 입니다. */
function insetValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(value, 0), MAX_CROP_INSET) : 0;
}

/**
 * 잘라 낼 비율을 안전한 범위(한 변 0 ~ `MAX_CROP_INSET`)로 정리합니다. 자를 것이 없으면(모두 0, null) null 입니다.
 * 한 변 상한이 절반보다 작으므로 잘린 뒤에도 쪽이 늘 남습니다.
 */
export function sanitizeInsets(insets: PageInsets | null | undefined): PageInsets | null {
  if (!insets) return null;
  const clean = {
    left: insetValue(insets.left),
    top: insetValue(insets.top),
    right: insetValue(insets.right),
    bottom: insetValue(insets.bottom),
  };
  return clean.left || clean.top || clean.right || clean.bottom ? clean : null;
}

/** 보이는 비율을 맞추는 자릿수(소수 여섯째 자리)입니다. */
const VISIBLE_FRACTION_SCALE = 1e6;

/** 보이는 비율(1 − 양쪽 값)을 소수 여섯째 자리로 맞춥니다. 합이 같은 두 상자가 부동소수 오차로 다른 값이 되지 않게 합니다. */
function visibleFraction(start: number, end: number): number {
  return Math.round((1 - start - end) * VISIBLE_FRACTION_SCALE) / VISIBLE_FRACTION_SCALE;
}

/**
 * 잘린 뒤 보이는 쪽 크기(pt)입니다. `insets` 는 정리된 값이어야 합니다.
 * 보이는 비율을 소수 여섯째 자리로 맞추므로, 양쪽 값의 합이 같은 상자(홀·짝 통일 상자)는 크기가 정확히 같습니다.
 */
export function croppedSize(size: PageSize, insets: PageInsets | null): PageSize {
  if (!insets) return size;
  return {
    width: size.width * visibleFraction(insets.left, insets.right),
    height: size.height * visibleFraction(insets.top, insets.bottom),
  };
}

/** 두 쪽 펼쳐 보기의 짝 정보입니다(`buildViewGeometry` 의 짝 맞춤). */
export interface SpreadPairing {
  /** 첫 쪽(표지)만 혼자 두는지 여부입니다(`spreadPagesAt` 과 같은 뜻). */
  coverAlone: boolean;
}

/**
 * 탭의 쪽 크기·보기 회전·여백 잘라 보기 값으로 배치 입력을 만듭니다. 값이 바뀔 때만 부릅니다(쪽 수만큼 배열을 만듦).
 * 회전이 0 이고 자르지 않으면 원래 배열을 그대로 돌려주므로 배치가 지금과 똑같습니다.
 * `spread` 를 주면(두 쪽 보기) 펼침의 두 쪽 가운데 한 쪽이라도 자르지 않는 쪽이면 두 쪽 다 자르지 않습니다.
 * 혼자인 쪽(표지·끝에 남은 쪽)은 그대로입니다. 맞춘 뒤 자를 쪽이 없으면 자르지 않을 때와 같은 값입니다.
 */
export function buildViewGeometry(
  pageSizes: readonly PageSize[],
  rotation: ViewRotation,
  cropInsets: ReadonlyArray<PageInsets | null> | null | undefined,
  spread: SpreadPairing | null = null,
): ViewGeometry {
  const sizes = rotation === 90 || rotation === 270 ? pageSizes.map((size) => rotateSize(size, rotation)) : pageSizes;
  if (!cropInsets || cropInsets.length === 0) return { sizes, insets: null, fitSizes: sizes };
  const count = sizes.length;
  const insets: Array<PageInsets | null> = new Array<PageInsets | null>(count).fill(null);
  let cropped = false;
  for (let page = 0; page < Math.min(count, cropInsets.length); page += 1) {
    const clean = sanitizeInsets(cropInsets[page]);
    if (!clean) continue;
    insets[page] = rotateInsets(clean, rotation);
    cropped = true;
  }
  if (cropped && spread) cropped = pairSpreadInsets(insets, spread.coverAlone);
  if (!cropped) return { sizes, insets: null, fitSizes: sizes };
  return { sizes, insets, fitSizes: sizes.map((size, page) => croppedSize(size, insets[page]!)) };
}

/**
 * 두 쪽 보기의 짝을 맞춥니다(배열을 고침). 짝을 지은 펼침에서 한 쪽이 null 이면 다른 쪽도 null 로 둡니다.
 * 혼자인 쪽은 건드리지 않습니다. 맞춘 뒤 자르는 쪽이 하나라도 남았는지 돌려줍니다.
 */
function pairSpreadInsets(insets: Array<PageInsets | null>, coverAlone: boolean): boolean {
  const count = insets.length;
  let cropped = false;
  for (let index = 0, total = spreadCount(count, coverAlone); index < total; index += 1) {
    const pages = spreadPagesAt(index, count, coverAlone);
    if (pages.length === 2 && (insets[pages[0]!] === null || insets[pages[1]!] === null)) {
      insets[pages[0]!] = null;
      insets[pages[1]!] = null;
    }
    if (pages.some((page) => insets[page] !== null)) cropped = true;
  }
  return cropped;
}

/** 쪽마다 쪽 전체·보이는 부분의 장치 픽셀 크기와 잘라 낸 왼쪽·위 거리입니다. */
interface PageMeasure {
  readonly deviceWidths: Int32Array;
  readonly deviceHeights: Int32Array;
  readonly boxWidths: Int32Array;
  readonly boxHeights: Int32Array;
  readonly clipLefts: Int32Array;
  readonly clipTops: Int32Array;
}

/**
 * 쪽 크기를 `scale` 배로 잽니다. 보이는 부분의 크기는 잘린 크기(pt)를 그대로 잰 값이라 맞춤 배율 계산과 정확히 같고,
 * 잘라 낸 왼쪽·위 거리는 쪽 전체에 대한 비율을 반올림한 값입니다(쪽 전체 밖으로 나가지 않게 자름).
 * 자르지 않으면 보이는 크기 배열은 쪽 전체 배열과 같은 객체입니다.
 */
function measurePages(
  sizes: readonly PageSize[],
  scale: number,
  insets: ReadonlyArray<PageInsets | null> | null | undefined,
): PageMeasure {
  const count = sizes.length;
  const deviceWidths = new Int32Array(count);
  const deviceHeights = new Int32Array(count);
  const clipLefts = new Int32Array(count);
  const clipTops = new Int32Array(count);
  for (let i = 0; i < count; i += 1) {
    const device = pageDeviceSize(sizes[i]!, scale);
    deviceWidths[i] = device.width;
    deviceHeights[i] = device.height;
  }
  if (!insets) {
    return { deviceWidths, deviceHeights, boxWidths: deviceWidths, boxHeights: deviceHeights, clipLefts, clipTops };
  }
  const boxWidths = deviceWidths.slice();
  const boxHeights = deviceHeights.slice();
  for (let i = 0; i < count; i += 1) {
    const inset = insets[i];
    if (!inset) continue;
    const full = { width: deviceWidths[i]!, height: deviceHeights[i]! };
    const visible = pageDeviceSize(croppedSize(sizes[i]!, inset), scale);
    boxWidths[i] = Math.min(full.width, visible.width);
    boxHeights[i] = Math.min(full.height, visible.height);
    clipLefts[i] = Math.min(Math.round(full.width * inset.left), full.width - boxWidths[i]!);
    clipTops[i] = Math.min(Math.round(full.height * inset.top), full.height - boxHeights[i]!);
  }
  return { deviceWidths, deviceHeights, boxWidths, boxHeights, clipLefts, clipTops };
}

/** 장치 픽셀 정수 배열을 CSS 픽셀 배열로 바꿉니다. */
function toCss(values: Int32Array, dpr: number): Float64Array {
  const result = new Float64Array(values.length);
  for (let i = 0; i < values.length; i += 1) result[i] = values[i]! / dpr;
  return result;
}

/**
 * 전체 배치를 계산합니다.
 * 장치 픽셀 정수로 쌓아 올린 뒤 `dpr` 로 나누므로 모든 쪽의 위·왼쪽 위치가 장치 픽셀 경계에 놓입니다.
 * 내용 폭은 화면 폭과 가장 넓은 쪽 + 양쪽 여백 중 큰 값이며, 쪽은 가로 가운데에 둡니다.
 * 여백 잘라 보기면 잘린 뒤 보이는 부분을 쌓고 가운데에 둡니다.
 */
export function computeLayout(
  sizes: readonly PageSize[],
  zoom: number,
  dpr: number,
  viewportWidth: number,
  options: LayoutOptions = {},
): DocLayout {
  const count = sizes.length;
  const scale = zoom * dpr;
  const gapDev = Math.round((options.gap ?? PAGE_GAP) * dpr);
  const padDev = Math.round((options.padding ?? PAGE_PADDING) * dpr);
  const measure = measurePages(sizes, scale, options.insets);
  const { boxWidths, boxHeights } = measure;

  const tops = new Float64Array(count);
  const lefts = new Float64Array(count);
  const widths = new Float64Array(count);
  const heights = new Float64Array(count);

  let maxWidthDev = 0;
  let y = padDev;
  for (let i = 0; i < count; i += 1) {
    tops[i] = y / dpr;
    widths[i] = boxWidths[i]! / dpr;
    heights[i] = boxHeights[i]! / dpr;
    maxWidthDev = Math.max(maxWidthDev, boxWidths[i]!);
    y += boxHeights[i]! + (i < count - 1 ? gapDev : 0);
  }
  const contentHeightDev = count > 0 ? y + padDev : 0;

  const viewportDev = Math.max(0, Math.floor(viewportWidth * dpr));
  const contentWidthDev = Math.max(viewportDev, maxWidthDev + 2 * padDev);
  for (let i = 0; i < count; i += 1) {
    lefts[i] = Math.floor((contentWidthDev - boxWidths[i]!) / 2) / dpr;
  }

  return {
    zoom,
    dpr,
    count,
    tops,
    lefts,
    widths,
    heights,
    deviceWidths: measure.deviceWidths,
    deviceHeights: measure.deviceHeights,
    clipLefts: toCss(measure.clipLefts, dpr),
    clipTops: toCss(measure.clipTops, dpr),
    gap: gapDev / dpr,
    padding: padDev / dpr,
    contentWidth: contentWidthDev / dpr,
    contentHeight: contentHeightDev / dpr,
  };
}

/**
 * 한 쪽씩 보기 배치를 계산합니다. 내용 영역은 지금 쪽(`current`) 하나에 맞춥니다:
 * 폭·높이 = max(화면, 쪽 + 양쪽 여백). 쪽이 화면보다 작으면 가로·세로 가운데, 크면 여백 위치에 둡니다.
 * 다른 쪽도 같은 내용 영역 기준으로 가운데 정렬한 자리를 계산해 두고, 화면에서는 가로로 밀어(슬롯) 숨깁니다.
 * 모든 위치·크기는 연속 배치와 마찬가지로 장치 픽셀 경계에 놓입니다.
 */
export function computeSingleLayout(
  sizes: readonly PageSize[],
  zoom: number,
  dpr: number,
  viewportWidth: number,
  viewportHeight: number,
  current: number,
  options: LayoutOptions = {},
): DocLayout {
  const count = sizes.length;
  const scale = zoom * dpr;
  const gapDev = Math.round((options.gap ?? PAGE_GAP) * dpr);
  const padDev = Math.round((options.padding ?? PAGE_PADDING) * dpr);
  const measure = measurePages(sizes, scale, options.insets);
  const { boxWidths, boxHeights } = measure;
  const index = count > 0 ? Math.min(Math.max(current, 0), count - 1) : -1;
  const viewWDev = Math.max(0, Math.floor(viewportWidth * dpr));
  const viewHDev = Math.max(0, Math.floor(viewportHeight * dpr));
  const contentWidthDev = index < 0 ? viewWDev : Math.max(viewWDev, boxWidths[index]! + 2 * padDev);
  const contentHeightDev = index < 0 ? viewHDev : Math.max(viewHDev, boxHeights[index]! + 2 * padDev);

  const tops = new Float64Array(count);
  const lefts = new Float64Array(count);
  const widths = new Float64Array(count);
  const heights = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    widths[i] = boxWidths[i]! / dpr;
    heights[i] = boxHeights[i]! / dpr;
    lefts[i] = Math.floor((contentWidthDev - boxWidths[i]!) / 2) / dpr;
    tops[i] = Math.floor((contentHeightDev - boxHeights[i]!) / 2) / dpr;
  }
  return {
    zoom,
    dpr,
    count,
    tops,
    lefts,
    widths,
    heights,
    deviceWidths: measure.deviceWidths,
    deviceHeights: measure.deviceHeights,
    clipLefts: toCss(measure.clipLefts, dpr),
    clipTops: toCss(measure.clipTops, dpr),
    gap: gapDev / dpr,
    padding: padDev / dpr,
    contentWidth: contentWidthDev / dpr,
    contentHeight: contentHeightDev / dpr,
  };
}

// ───────────── 두 쪽 펼쳐 보기 ─────────────

/**
 * 쪽이 속한 펼침 번호입니다. `coverAlone` 이면 첫 쪽만 혼자([0], [1,2], [3,4], …),
 * 아니면 처음부터 둘씩([0,1], [2,3], …) 짝을 짓습니다.
 */
export function spreadIndexOf(page: number, coverAlone: boolean): number {
  if (page <= 0) return 0;
  return coverAlone ? Math.floor((page + 1) / 2) : Math.floor(page / 2);
}

/** 펼침 번호의 쪽 목록입니다. 문서 끝에서 남는 쪽은 혼자입니다. 범위 밖이면 빈 배열입니다. */
export function spreadPagesAt(index: number, count: number, coverAlone: boolean): number[] {
  if (index < 0 || count <= 0) return [];
  const first = coverAlone ? (index === 0 ? 0 : 2 * index - 1) : 2 * index;
  if (first >= count) return [];
  const pairable = !(coverAlone && index === 0);
  return pairable && first + 1 < count ? [first, first + 1] : [first];
}

/** 펼침 수입니다. */
export function spreadCount(count: number, coverAlone: boolean): number {
  return count <= 0 ? 0 : spreadIndexOf(count - 1, coverAlone) + 1;
}

/**
 * 넘김 단위(한 쪽씩이면 쪽, 두 쪽이면 펼침) 번호입니다. 연속 배치에서는 쪽 번호와 같습니다.
 * 화면이 이웃 단위를 가로로 밀어 둘 거리를 계산할 때도 씁니다.
 */
export function unitIndexOf(page: number, mode: PageLayoutMode, coverAlone: boolean): number {
  return mode === 'spread' ? spreadIndexOf(page, coverAlone) : page;
}

/** 넘김 단위의 쪽 목록입니다. */
export function unitPages(index: number, mode: PageLayoutMode, count: number, coverAlone: boolean): number[] {
  if (mode === 'spread') return spreadPagesAt(index, count, coverAlone);
  return index >= 0 && index < count ? [index] : [];
}

/** 넘김 단위 수입니다. */
export function unitCount(mode: PageLayoutMode, count: number, coverAlone: boolean): number {
  return mode === 'spread' ? spreadCount(count, coverAlone) : Math.max(0, count);
}

/**
 * 한 쪽씩·두 쪽 보기에서 DOM 에 올릴 쪽 범위입니다. 지금 쪽이 든 단위 ± `neighbors` 단위의 쪽 전체이며
 * 문서 끝에서 잘립니다(두 쪽 보기면 이웃 펼침 두 쪽씩). 빈 문서면 null 입니다.
 */
export function unitRange(
  current: number,
  mode: PageLayoutMode,
  count: number,
  coverAlone: boolean,
  neighbors: number,
): { first: number; last: number } | null {
  const total = unitCount(mode, count, coverAlone);
  if (total === 0) return null;
  const unit = unitIndexOf(Math.min(Math.max(current, 0), count - 1), mode, coverAlone);
  const firstPages = unitPages(Math.max(0, unit - neighbors), mode, count, coverAlone);
  const lastPages = unitPages(Math.min(total - 1, unit + neighbors), mode, count, coverAlone);
  return { first: firstPages[0]!, last: lastPages[lastPages.length - 1]! };
}

/**
 * 쪽을 문서 범위로 자른 뒤 그 쪽이 든 단위의 첫 쪽(두 쪽 보기는 펼침 왼쪽)을 돌려줍니다.
 * 쪽 편집으로 쪽 수가 줄어 지금 쪽이 범위를 벗어나면 마지막 쪽(이 든 펼침)으로 옮길 때 씁니다. 빈 문서면 0 입니다.
 */
export function unitStartPage(page: number, mode: PageLayoutMode, count: number, coverAlone: boolean): number {
  if (count <= 0) return 0;
  const clamped = Math.min(Math.max(Number.isFinite(page) ? Math.trunc(page) : 0, 0), count - 1);
  return unitPages(unitIndexOf(clamped, mode, coverAlone), mode, count, coverAlone)[0] ?? clamped;
}

/**
 * 맞춤 배율의 기준 크기(pt)입니다. 짝을 지은 펼침은 두 쪽 폭의 합 × 큰 쪽 높이,
 * 혼자인 쪽(표지·마지막 쪽)은 빈 짝이 있는 펼침으로 다루므로 폭을 두 배로 잡습니다(표지만 갑자기 커지지 않게).
 */
export function spreadReferenceSize(pages: readonly number[], sizes: readonly PageSize[]): PageSize | null {
  const list = pages.map((page) => sizes[page]).filter((size): size is PageSize => size !== undefined);
  const first = list[0];
  if (!first) return null;
  if (list.length === 1) return { width: first.width * 2, height: first.height };
  return { width: list.reduce((sum, size) => sum + size.width, 0), height: Math.max(...list.map((size) => size.height)) };
}

/**
 * 두 쪽 펼쳐 보기 배치를 계산합니다. 내용 영역은 지금 펼침(`current` 가 든 펼침)에 맞춥니다:
 * 폭 = max(화면, 두 쪽 폭 + 간격 + 여백×2), 높이 = max(화면, 큰 쪽 높이 + 여백×2).
 * 펼침은 가로 가운데, 각 쪽은 세로 가운데입니다(크기가 다른 두 쪽). 다른 펼침도 같은 영역 기준으로 자리를 잡아 두고
 * 화면에서는 가로로 밀어 숨깁니다. 위치·크기는 장치 픽셀 경계에 놓입니다.
 * 혼자인 쪽은 같은 크기의 빈 짝이 옆에 있는 펼침으로 다룹니다: 표지(`coverAlone` 의 첫 펼침)는 오른쪽 칸,
 * 끝에 남는 쪽은 왼쪽 칸입니다. 그래서 크기가 같은 쪽이면 다른 펼침의 그 칸과 위치·배율이 같습니다.
 */
export function computeSpreadLayout(
  sizes: readonly PageSize[],
  zoom: number,
  dpr: number,
  viewportWidth: number,
  viewportHeight: number,
  current: number,
  coverAlone: boolean,
  options: LayoutOptions = {},
): DocLayout {
  const count = sizes.length;
  const scale = zoom * dpr;
  const gapDev = Math.round((options.gap ?? PAGE_GAP) * dpr);
  const padDev = Math.round((options.padding ?? PAGE_PADDING) * dpr);
  const innerDev = Math.round(SPREAD_GAP * dpr);
  const measure = measurePages(sizes, scale, options.insets);
  const { boxWidths, boxHeights } = measure;
  // 혼자인 쪽은 빈 짝(같은 폭)까지 친 폭입니다.
  const spreadWidth = (pages: readonly number[]) =>
    pages.length === 1
      ? 2 * boxWidths[pages[0]!]! + innerDev
      : pages.reduce((sum, page) => sum + boxWidths[page]!, 0) + innerDev * Math.max(0, pages.length - 1);
  const spreadHeight = (pages: readonly number[]) => Math.max(0, ...pages.map((page) => boxHeights[page]!));

  const currentPages = count > 0 ? spreadPagesAt(spreadIndexOf(Math.min(Math.max(current, 0), count - 1), coverAlone), count, coverAlone) : [];
  const viewWDev = Math.max(0, Math.floor(viewportWidth * dpr));
  const viewHDev = Math.max(0, Math.floor(viewportHeight * dpr));
  const contentWidthDev = Math.max(viewWDev, currentPages.length ? spreadWidth(currentPages) + 2 * padDev : 0);
  const contentHeightDev = Math.max(viewHDev, currentPages.length ? spreadHeight(currentPages) + 2 * padDev : 0);

  const tops = new Float64Array(count);
  const lefts = new Float64Array(count);
  const widths = new Float64Array(count);
  const heights = new Float64Array(count);
  const total = spreadCount(count, coverAlone);
  for (let index = 0; index < total; index += 1) {
    const pages = spreadPagesAt(index, count, coverAlone);
    let x = Math.floor((contentWidthDev - spreadWidth(pages)) / 2);
    // 혼자인 표지는 빈 왼쪽 칸을 건너 오른쪽 칸에 둡니다.
    if (pages.length === 1 && coverAlone && index === 0) x += boxWidths[pages[0]!]! + innerDev;
    for (const page of pages) {
      widths[page] = boxWidths[page]! / dpr;
      heights[page] = boxHeights[page]! / dpr;
      lefts[page] = x / dpr;
      tops[page] = Math.floor((contentHeightDev - boxHeights[page]!) / 2) / dpr;
      x += boxWidths[page]! + innerDev;
    }
  }
  return {
    zoom,
    dpr,
    count,
    tops,
    lefts,
    widths,
    heights,
    deviceWidths: measure.deviceWidths,
    deviceHeights: measure.deviceHeights,
    clipLefts: toCss(measure.clipLefts, dpr),
    clipTops: toCss(measure.clipTops, dpr),
    gap: gapDev / dpr,
    padding: padDev / dpr,
    contentWidth: contentWidthDev / dpr,
    contentHeight: contentHeightDev / dpr,
  };
}

/** 쪽 상자(여백 잘라 보기면 잘린 뒤 보이는 부분)를 돌려줍니다. */
export function pageBox(layout: DocLayout, page: number): PageBox {
  return {
    top: layout.tops[page]!,
    left: layout.lefts[page]!,
    width: layout.widths[page]!,
    height: layout.heights[page]!,
  };
}

/**
 * 쪽 전체(잘리기 전, 보기 회전 적용 후)의 상자를 돌려줍니다. 타일 격자·좌표 변환·기준점은 이 상자를 기준으로 합니다.
 * 자르지 않으면 `pageBox` 와 같습니다.
 */
export function sheetBox(layout: DocLayout, page: number): PageBox {
  return {
    top: layout.tops[page]! - layout.clipTops[page]!,
    left: layout.lefts[page]! - layout.clipLefts[page]!,
    width: layout.deviceWidths[page]! / layout.dpr,
    height: layout.deviceHeights[page]! / layout.dpr,
  };
}

/**
 * 세로 위치 `y` 가 속한 쪽입니다.
 * 각 쪽은 위·아래 간격의 절반씩을 자기 몫으로 가지며, 문서 앞뒤 바깥은 첫·마지막 쪽으로 붙입니다.
 */
export function findPageAt(layout: DocLayout, y: number): number {
  const { count, tops, gap } = layout;
  if (count === 0) return -1;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid]! - gap / 2 <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** 세로 구간 `[y0, y1)` 과 겹치는 쪽 범위입니다. 겹치는 쪽이 없으면 null 입니다. */
export function pageRange(layout: DocLayout, y0: number, y1: number): { first: number; last: number } | null {
  const { count, tops, heights } = layout;
  if (count === 0 || y1 <= y0) return null;

  // 아래 끝이 y0 보다 아래인 첫 쪽
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid]! + heights[mid]! > y0) hi = mid;
    else lo = mid + 1;
  }
  const first = lo;

  // 위 끝이 y1 보다 위인 마지막 쪽
  lo = -1;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid]! < y1) lo = mid;
    else hi = mid - 1;
  }
  const last = lo;
  return first <= last ? { first, last } : null;
}

/**
 * 내용 좌표 `(x, y)` 를 쪽 기준 기준점으로 바꿉니다. 비율은 쪽 전체(`sheetBox`) 기준이라,
 * 여백 잘라 보기를 켜고 끄거나 잘라 낼 값이 바뀌어도 같은 내용 지점을 가리킵니다.
 */
export function anchorAt(layout: DocLayout, x: number, y: number): LayoutAnchor | null {
  const page = findPageAt(layout, y);
  if (page < 0) return null;
  const box = sheetBox(layout, page);
  const [fx, dx] = splitAxis(x, box.left, box.width);
  const [fy, dy] = splitAxis(y, box.top, box.height);
  return { page, fx, fy, dx, dy };
}

/** 정해진 쪽을 기준으로 내용 좌표 `(x, y)` 의 기준점을 만듭니다(한 쪽씩 보기에서 지금 쪽 기준). */
export function anchorAtPage(layout: DocLayout, page: number, x: number, y: number): LayoutAnchor | null {
  if (page < 0 || page >= layout.count) return null;
  const box = sheetBox(layout, page);
  const [fx, dx] = splitAxis(x, box.left, box.width);
  const [fy, dy] = splitAxis(y, box.top, box.height);
  return { page, fx, fy, dx, dy };
}

/** 기준점을 (다른 배율·다른 잘라 보기의) 배치에서 내용 좌표로 되돌립니다. */
export function resolveAnchor(layout: DocLayout, anchor: LayoutAnchor): { x: number; y: number } {
  const page = Math.min(Math.max(anchor.page, 0), layout.count - 1);
  const box = sheetBox(layout, page);
  return {
    x: box.left + anchor.fx * box.width + anchor.dx,
    y: box.top + anchor.fy * box.height + anchor.dy,
  };
}

/** 한 축의 위치를 상자 안 비율과 상자 밖 거리로 나눕니다. 간격은 배율과 무관한 고정 픽셀이기 때문입니다. */
function splitAxis(value: number, start: number, length: number): [number, number] {
  if (length <= 0) return [0, value - start];
  if (value < start) return [0, value - start];
  if (value > start + length) return [1, value - (start + length)];
  return [(value - start) / length, 0];
}

/**
 * 맞춤 배율의 기준 쪽 크기(가운데값)입니다.
 * 스캔 책은 표지·접지처럼 크기가 튀는 쪽이 있어 최댓값 대신 가운데값을 씁니다. 더 넓은 쪽은 가로 스크롤로 봅니다.
 */
export function referencePageSize(sizes: readonly PageSize[]): PageSize {
  if (sizes.length === 0) return { width: 595, height: 842 };
  const middle = (values: number[]) => {
    values.sort((a, b) => a - b);
    const mid = values.length >> 1;
    return values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
  };
  return {
    width: middle(sizes.map((size) => size.width)),
    height: middle(sizes.map((size) => size.height)),
  };
}

/**
 * 맞춤 모드의 배율을 계산합니다(범위 제한은 호출자가 합니다).
 * `computeLayout` 과 같은 장치 픽셀 여백을 써서, 폭 맞춤일 때 쪽 + 여백이 화면 폭을 넘지 않게 합니다.
 * 쪽 맞춤은 쪽 하나가 위·아래 간격 절반씩을 남기고 화면 높이에 들어가게 합니다.
 */
export function fitZoom(
  mode: Exclude<ZoomMode, 'custom'>,
  reference: PageSize,
  viewportWidth: number,
  viewportHeight: number,
  dpr: number,
  options: LayoutOptions = {},
): number {
  const padDev = Math.round((options.padding ?? PAGE_PADDING) * dpr);
  const gapDev = Math.round((options.gap ?? PAGE_GAP) * dpr);
  const availableWidthDev = Math.max(1, Math.floor(viewportWidth * dpr) - 2 * padDev);
  const widthZoom = availableWidthDev / (Math.max(reference.width, 1e-6) * dpr);
  if (mode === 'fit-width') return widthZoom;
  const availableHeightDev = Math.max(1, Math.floor(viewportHeight * dpr) - gapDev);
  const heightZoom = availableHeightDev / (Math.max(reference.height, 1e-6) * dpr);
  return Math.min(widthZoom, heightZoom);
}
