// 여백 잘라 보기의 내용 상자 판정입니다. 쪽 그림(썸네일 RGBA)만 보고 계산하는 순수 함수입니다(DOM 없음).
//
// 대상은 주로 스캔한 책입니다. 판정 순서
// 1. 밝기 분포에서 가장 흔한 밝기를 종이색으로 봅니다(흰 종이가 아니어도 됨).
// 2. 가장자리부터 '한 줄의 과반이 종이보다 어두운' 줄이 이어지면 스캔 그림자·검은 테두리로 보고 뺍니다.
// 3. 종이보다 충분히 어두운 픽셀을 잉크로 보고, 이웃 없는 외톨이 픽셀을 지운 뒤 줄·칸별 잉크 수를 셉니다.
// 4. 잉크가 이어진 묶음 가운데 너무 작은 묶음(잡티)을 빼고 가장 바깥 묶음까지를 내용으로 봅니다.
// 5. 쪽의 일부만큼 여유를 두고, 한 변에서 최대 25% 까지만 자릅니다.
//
// 판정 결과는 세 가지입니다(`detectPage`): 내용 상자 / 빈 쪽(내용이 거의 없음, 너무 작은 그림) /
// 종이가 아닌 쪽(1번에서 종이색을 찾지 못한 어두운 표지·사진 쪽). 종이가 아닌 쪽은 가장자리까지 그림이라 자르지 않습니다.
import type { Bitmap, PageInsets } from '../ipc';

// ── 판정 기준(실제 스캔 책을 보며 조정하는 값) ──

/** 이보다 작은 그림은 판정하지 않습니다(픽셀). */
const MIN_SIDE = 16;
/** 종이색으로 볼 수 있는 가장 어두운 밝기(0~255)입니다. 종이가 이보다 어두우면(표지·사진 쪽) 판정하지 않습니다. */
const PAPER_MIN_LUMA = 110;
/** 종이색을 찾을 때 밝기 분포를 앞뒤로 이만큼(밝기 단계) 묶어 봅니다. 스캔 종이의 얼룩 때문에 한 값에 몰리지 않습니다. */
const PAPER_SMOOTHING = 2;
/** 종이색 근처(그림자 문턱 안쪽) 픽셀이 쪽의 이 비율보다 적으면 종이가 아닌 그림으로 보고 판정하지 않습니다. */
const PAPER_MIN_SHARE = 0.3;
/** 종이보다 이만큼 이상 어두워야 잉크입니다(밝기 단계). 뒷면 비침·종이 얼룩은 이보다 옅습니다. */
const INK_MIN_DELTA = 48;
/** 잉크 문턱을 종이 밝기에 비례해서도 잡습니다(흰 종이 255 → 56). 둘 중 큰 값을 씁니다. */
const INK_RELATIVE_DELTA = 0.22;
/** 종이보다 이만큼 이상 어두우면 그림자·테두리 후보입니다. 잉크 문턱보다 얕아야 그림자가 옅어지는 구간을 놓치지 않습니다. */
const SHADOW_DELTA = 24;
/** 한 줄에서 그림자 후보 픽셀이 이 비율 이상이면 '어두운 줄'입니다. 글자 줄은 대부분 종이라 넘지 않습니다. */
const DARK_LINE_FRACTION = 0.5;
/** 어두운 띠 바깥에 있는 얇은 밝은 띠(스캐너 바탕)를 쪽의 이 비율까지 건너뜁니다. */
const EDGE_SKIP_FRACTION = 0.02;
/** 가장자리 어두운 띠의 최대 두께(쪽의 비율)입니다. 더 두꺼우면 테두리가 아니라 내용(사진 등)으로 봅니다. */
const EDGE_BAND_FRACTION = 0.12;
/** 한 줄(칸)에 잉크가 이 수보다 적으면 그 줄은 비어 있는 것으로 봅니다(픽셀). */
const LINE_MIN_PIXELS = 2;
/** 위 값을 줄 길이에 비례해서도 잡습니다. 둘 중 큰 값을 씁니다. */
const LINE_MIN_FRACTION = 0.005;
/** 잉크 줄 사이가 이 비율(쪽 길이 기준) 이하로 떨어져 있으면 한 묶음으로 봅니다. */
const RUN_GAP_FRACTION = 0.01;
/** 묶음의 잉크 합계가 이보다 적으면 잡티로 보고 버립니다(픽셀). 쪽 번호 두 자리는 512px 썸네일에서 10px 남짓입니다. */
const RUN_MIN_MASS = 5;
/** 내용 상자 안 잉크가 쪽 넓이의 이 비율보다 적으면 빈 쪽(쪽 번호만 있는 쪽 포함)으로 보고 판정하지 않습니다. */
const BLANK_MASS_FRACTION = 0.0005;
/** 내용 바깥에 남겨 둘 여유(쪽의 비율)입니다. */
const PADDING = 0.015;
/** 한 변에서 잘라 낼 수 있는 최대 비율입니다. */
const MAX_INSET = 0.25;

/** 픽셀 범위 [start, end) 입니다. */
interface Span {
  start: number;
  end: number;
}

/**
 * 쪽 하나의 판정 결과입니다.
 * - `content`: 내용 상자(네 변의 비율, 여유 포함, 한 변 최대 25%)
 * - `blank`: 빈 쪽(내용이 거의 없음, 쪽 번호만 있음, 너무 작거나 길이가 맞지 않는 그림). 공통 상자를 따릅니다.
 * - `opaque`: 종이가 아닌 쪽(종이색을 찾지 못한 어두운 표지·사진 쪽). 자르지 않는 쪽(예외)입니다.
 */
export type PageDetection = { kind: 'content'; insets: PageInsets } | { kind: 'blank' } | { kind: 'opaque' };

const BLANK: PageDetection = Object.freeze({ kind: 'blank' });
const OPAQUE: PageDetection = Object.freeze({ kind: 'opaque' });

/**
 * 쪽 그림을 판정합니다. 종이색을 찾으면 내용 상자 또는 빈 쪽이고, 찾지 못하면 종이가 아닌 쪽입니다.
 * 내용 상자 값에는 여유가 들어 있고 한 변에서 최대 25% 입니다.
 */
export function detectPage(bitmap: Bitmap): PageDetection {
  const { width, height, rgba } = bitmap;
  if (width < MIN_SIDE || height < MIN_SIDE || rgba.length < width * height * 4) return BLANK;

  const luma = toLuma(rgba, width * height);
  const paper = estimatePaper(luma);
  if (paper === null) return OPAQUE;
  const shadowLimit = paper - SHADOW_DELTA;
  const inkLimit = paper - Math.max(INK_MIN_DELTA, paper * INK_RELATIVE_DELTA);

  const frame = findFrame(luma, width, height, shadowLimit);
  const ink = countInk(luma, width, height, inkLimit, frame);
  const area = width * height;
  const rows = contentSpan(ink.rows, frame.top, frame.bottom, frame.right - frame.left);
  const cols = contentSpan(ink.cols, frame.left, frame.right, frame.bottom - frame.top);
  if (!rows || !cols) return BLANK;
  if (massInside(ink.mask, width, cols, rows) < area * BLANK_MASS_FRACTION) return BLANK;

  return {
    kind: 'content',
    insets: {
      left: toInset(cols.start / width),
      top: toInset(rows.start / height),
      right: toInset(1 - cols.end / width),
      bottom: toInset(1 - rows.end / height),
    },
  };
}

/**
 * 쪽 그림에서 여백을 뺀 내용 상자를 네 변의 비율(0~1)로 돌려줍니다(`detectPage` 의 내용 상자).
 * 빈 쪽과 종이가 아닌 쪽은 내용 상자가 없어 null 입니다.
 */
export function detectContentInsets(bitmap: Bitmap): PageInsets | null {
  const detection = detectPage(bitmap);
  return detection.kind === 'content' ? detection.insets : null;
}

/** RGBA 를 밝기(0~255)로 바꿉니다. 투명한 픽셀은 흰 바탕에 얹은 값으로 봅니다. */
function toLuma(rgba: Uint8ClampedArray, pixels: number): Uint8Array {
  const luma = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i += 1) {
    const offset = i * 4;
    const value = ((rgba[offset]! * 77 + rgba[offset + 1]! * 150 + rgba[offset + 2]! * 29) >> 8) & 0xff;
    const alpha = rgba[offset + 3]!;
    luma[i] = alpha === 255 ? value : Math.round((value * alpha + 255 * (255 - alpha)) / 255);
  }
  return luma;
}

/** 밝기 분포에서 가장 흔한 밝은 값을 종이색으로 고릅니다. 종이로 볼 만큼 밝은 값이 없으면 null 입니다. */
function estimatePaper(luma: Uint8Array): number | null {
  const histogram = new Uint32Array(256);
  for (const value of luma) histogram[value]! += 1;
  let best = -1;
  let bestCount = 0;
  for (let value = PAPER_MIN_LUMA; value <= 255; value += 1) {
    let count = 0;
    for (let near = value - PAPER_SMOOTHING; near <= value + PAPER_SMOOTHING; near += 1) {
      if (near >= 0 && near <= 255) count += histogram[near]!;
    }
    // 같은 값이면 밝은 쪽을 고릅니다(흰 종이의 255 가 묶음 경계에서 손해 보지 않게).
    if (count >= bestCount) {
      best = value;
      bestCount = count;
    }
  }
  if (best < 0 || bestCount === 0) return null;
  // 종이색 근처의 픽셀이 충분하지 않으면 종이가 아니라 그림(표지·사진)으로 봅니다.
  let near = 0;
  for (let value = Math.max(0, best - SHADOW_DELTA); value <= Math.min(255, best + SHADOW_DELTA); value += 1) {
    near += histogram[value]!;
  }
  return near >= luma.length * PAPER_MIN_SHARE ? best : null;
}

/** 가장자리의 어두운 띠(스캔 그림자·검은 테두리)를 뺀 안쪽 사각형입니다. 끝은 포함하지 않습니다. */
interface Frame {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * 네 변에서 가장자리 어두운 띠의 두께를 재어 안쪽 사각형을 구합니다.
 * 좌우 띠를 먼저 구하고, 위아래 띠는 그 안쪽 폭에서만 셉니다(두꺼운 제본 그림자가 가로줄을 어둡게 보이게 하지 않도록).
 */
function findFrame(luma: Uint8Array, width: number, height: number, shadowLimit: number): Frame {
  const darkCols = new Uint32Array(width);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (luma[row + x]! < shadowLimit) darkCols[x]! += 1;
    }
  }
  const colDark = (x: number) => darkCols[x]! >= height * DARK_LINE_FRACTION;
  const left = bandDepth(colDark, width);
  const right = Math.max(left + 1, width - bandDepth((i) => colDark(width - 1 - i), width));

  const darkRows = new Uint32Array(height);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = left; x < right; x += 1) {
      if (luma[row + x]! < shadowLimit) darkRows[y]! += 1;
    }
  }
  const rowDark = (y: number) => darkRows[y]! >= (right - left) * DARK_LINE_FRACTION;
  const top = bandDepth(rowDark, height);
  const bottom = Math.max(top + 1, height - bandDepth((i) => rowDark(height - 1 - i), height));
  return { left, right, top, bottom };
}

/**
 * 가장자리(0번 줄)부터 이어진 어두운 띠의 두께를 셉니다. 띠 바깥의 얇은 밝은 띠는 함께 뺍니다.
 * 가장자리와 떨어진 어두운 줄(글자 줄)은 띠로 보지 않습니다. 띠가 너무 두꺼우면 내용으로 보고 0 입니다.
 */
function bandDepth(isDark: (index: number) => boolean, size: number): number {
  const skip = Math.floor(size * EDGE_SKIP_FRACTION);
  const limit = Math.floor(size * EDGE_BAND_FRACTION);
  let index = 0;
  while (index < skip && !isDark(index)) index += 1;
  if (index >= size || !isDark(index)) return 0;
  while (index < size && isDark(index)) index += 1;
  return index <= limit ? index : 0;
}

/** 줄·칸별 잉크 수와 잉크 표시입니다. */
interface InkCounts {
  rows: Uint32Array;
  cols: Uint32Array;
  /** 센 잉크 픽셀이면 1 입니다(외톨이 픽셀과 안쪽 사각형 밖은 0). */
  mask: Uint8Array;
}

/** 안쪽 사각형에서 잉크 픽셀을 셉니다. 8방향 이웃에 잉크가 하나도 없는 외톨이 픽셀은 잡티로 보고 뺍니다. */
function countInk(luma: Uint8Array, width: number, height: number, inkLimit: number, frame: Frame): InkCounts {
  const rows = new Uint32Array(height);
  const cols = new Uint32Array(width);
  const mask = new Uint8Array(width * height);
  const isInk = (x: number, y: number) =>
    x >= frame.left && x < frame.right && y >= frame.top && y < frame.bottom && luma[y * width + x]! < inkLimit;
  for (let y = frame.top; y < frame.bottom; y += 1) {
    for (let x = frame.left; x < frame.right; x += 1) {
      if (!isInk(x, y) || !hasInkNeighbour(isInk, x, y)) continue;
      rows[y]! += 1;
      cols[x]! += 1;
      mask[y * width + x] = 1;
    }
  }
  return { rows, cols, mask };
}

/** 8방향 이웃 가운데 잉크가 있는지 봅니다. */
function hasInkNeighbour(isInk: (x: number, y: number) => boolean, x: number, y: number): boolean {
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if ((dx !== 0 || dy !== 0) && isInk(x + dx, y + dy)) return true;
    }
  }
  return false;
}

/**
 * 한 방향의 잉크 분포에서 내용 범위를 구합니다. 가까운 잉크 줄을 묶음으로 모으고,
 * 잉크 합계가 작은 묶음(잡티)을 뺀 나머지 묶음의 처음부터 끝까지입니다. 내용이 없으면 null 입니다.
 */
function contentSpan(profile: Uint32Array, start: number, end: number, lineLength: number): Span | null {
  const minLine = Math.max(LINE_MIN_PIXELS, Math.ceil(lineLength * LINE_MIN_FRACTION));
  const maxGap = Math.max(1, Math.round(profile.length * RUN_GAP_FRACTION));
  let first = -1;
  let last = -1;
  let runStart = -1;
  let runEnd = -1;
  let runMass = 0;
  const closeRun = () => {
    if (runStart >= 0 && runMass >= RUN_MIN_MASS) {
      if (first < 0) first = runStart;
      last = runEnd;
    }
    runStart = -1;
    runMass = 0;
  };
  for (let index = start; index < end; index += 1) {
    const count = profile[index]!;
    if (count < minLine) continue;
    if (runStart >= 0 && index - runEnd > maxGap) closeRun();
    if (runStart < 0) runStart = index;
    runEnd = index + 1;
    runMass += count;
  }
  closeRun();
  return first < 0 ? null : { start: first, end: last };
}

/** 사각형 안의 잉크 픽셀 수를 셉니다. */
function massInside(mask: Uint8Array, width: number, cols: Span, rows: Span): number {
  let mass = 0;
  for (let y = rows.start; y < rows.end; y += 1) {
    const row = y * width;
    for (let x = cols.start; x < cols.end; x += 1) mass += mask[row + x]!;
  }
  return mass;
}

/** 내용까지의 비율에서 여유를 빼고 최대값으로 자른 뒤, 저장하기 좋게 소수 넷째 자리로 맞춥니다. */
function toInset(fraction: number): number {
  const value = Math.min(MAX_INSET, Math.max(0, fraction - PADDING));
  return Math.round(value * 10000) / 10000;
}
