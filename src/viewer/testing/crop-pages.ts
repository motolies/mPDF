// 여백 판정 시험에 쓰는 합성 쪽 그림입니다(밝기만 다루는 회색조 RGBA).
import type { Bitmap } from '../../ipc';

/** 그린 잉크의 바깥 경계(픽셀, 끝은 포함하지 않음)입니다. */
export interface InkBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 시드로 같은 값을 되풀이하는 간단한 난수기입니다(0 이상 1 미만). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

/** 종이색으로 채운 쪽 그림을 만듭니다. `noise` 를 주면 밝기를 ±noise 만큼 흔듭니다(스캔 종이 결). */
export function blankPage(width: number, height: number, paper = 255, noise = 0, seed = 7): Bitmap {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const random = seededRandom(seed);
  for (let i = 0; i < width * height; i += 1) {
    const value = noise > 0 ? paper + Math.round((random() * 2 - 1) * noise) : paper;
    rgba[i * 4] = value;
    rgba[i * 4 + 1] = value;
    rgba[i * 4 + 2] = value;
    rgba[i * 4 + 3] = 255;
  }
  return { width, height, rgba };
}

/**
 * 쪽 전체를 채운 사진을 흉내 낸 그림을 만듭니다. 밝기가 왼쪽(검정)에서 오른쪽(흰색)으로 고르게 바뀌어
 * 흰 부분이 있어도 한 밝기 근처에 몰리지 않습니다(종이색을 찾지 못함).
 */
export function photoPage(width: number, height: number): Bitmap {
  const page = blankPage(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) setLuma(page, x, y, Math.round((255 * x) / (width - 1)));
  }
  return page;
}

/** 한 픽셀의 밝기를 정합니다. 그림 밖이면 무시합니다. */
export function setLuma(bitmap: Bitmap, x: number, y: number, luma: number): void {
  if (x < 0 || y < 0 || x >= bitmap.width || y >= bitmap.height) return;
  const offset = (y * bitmap.width + x) * 4;
  bitmap.rgba[offset] = luma;
  bitmap.rgba[offset + 1] = luma;
  bitmap.rgba[offset + 2] = luma;
}

/** 사각형을 한 밝기로 칠합니다. */
export function fillRect(bitmap: Bitmap, x: number, y: number, width: number, height: number, luma: number): void {
  for (let row = y; row < y + height; row += 1) {
    for (let col = x; col < x + width; col += 1) setLuma(bitmap, col, row, luma);
  }
}

/**
 * 글자 덩어리를 흉내 내어 그립니다. 줄마다 획 높이만큼 잉크를 칠하고 낱말 사이를 띄웁니다.
 * 줄의 양 끝은 항상 잉크라 경계가 정확합니다. 실제로 그린 잉크의 경계를 돌려줍니다.
 */
export function drawText(
  bitmap: Bitmap,
  box: { x: number; y: number; width: number; height: number },
  ink = 40,
  lineHeight = 7,
  stroke = 3,
): InkBounds {
  let bottom = box.y;
  for (let lineTop = box.y; lineTop + stroke <= box.y + box.height; lineTop += lineHeight) {
    for (let row = lineTop; row < lineTop + stroke; row += 1) {
      for (let col = box.x; col < box.x + box.width; col += 1) {
        const offset = col - box.x;
        const wordGap = offset % 9 === 8 && col !== box.x + box.width - 1;
        if (!wordGap) setLuma(bitmap, col, row, ink);
      }
    }
    bottom = lineTop + stroke;
  }
  return { left: box.x, top: box.y, right: box.x + box.width, bottom };
}

/** 두 자리 쪽 번호를 흉내 낸 작은 잉크 두 덩이를 그립니다. 경계를 돌려줍니다. */
export function drawPageNumber(bitmap: Bitmap, x: number, y: number, ink = 40): InkBounds {
  fillRect(bitmap, x, y, 3, 6, ink);
  fillRect(bitmap, x + 5, y, 3, 6, ink);
  return { left: x, top: y, right: x + 8, bottom: y + 6 };
}

/** 여러 경계를 하나로 합칩니다. */
export function unionBounds(...bounds: InkBounds[]): InkBounds {
  return {
    left: Math.min(...bounds.map((b) => b.left)),
    top: Math.min(...bounds.map((b) => b.top)),
    right: Math.max(...bounds.map((b) => b.right)),
    bottom: Math.max(...bounds.map((b) => b.bottom)),
  };
}

/** 쪽 그림 크기와 잉크 경계로 판정 결과가 가져야 할 값(여유 1.5% 를 뺀 비율, 0~0.25)을 계산합니다. */
export function expectedInsets(width: number, height: number, bounds: InkBounds, padding = 0.015) {
  const clamp = (value: number) => Math.min(0.25, Math.max(0, value - padding));
  return {
    left: clamp(bounds.left / width),
    top: clamp(bounds.top / height),
    right: clamp(1 - bounds.right / width),
    bottom: clamp(1 - bounds.bottom / height),
  };
}
