import { describe, expect, it } from 'vitest';

import type { PageInsets } from '../ipc';
import { detectContentInsets, detectPage } from './crop-detect';
import {
  blankPage,
  drawPageNumber,
  drawText,
  expectedInsets,
  fillRect,
  photoPage,
  setLuma,
  unionBounds,
  type InkBounds,
} from './testing/crop-pages';

// 긴 변 512px 썸네일(A4 세로 비율)입니다.
const W = 362;
const H = 512;
const TEXT = { x: 60, y: 70, width: 240, height: 360 };
/** 1px 남짓의 차이는 허용합니다(비율 단위). */
const TOLERANCE = 0.004;

/** 판정 결과가 잉크 경계에서 계산한 값과 맞는지 봅니다. */
function expectInsetsNear(actual: PageInsets | null, bounds: InkBounds, width = W, height = H): void {
  expect(actual).not.toBeNull();
  const expected = expectedInsets(width, height, bounds);
  for (const side of ['left', 'top', 'right', 'bottom'] as const) {
    expect(Math.abs(actual![side] - expected[side]), side).toBeLessThanOrEqual(TOLERANCE);
  }
}

describe('detectContentInsets', () => {
  it('흰 바탕 가운데 글자 덩어리의 경계에 여유를 더해 돌려줍니다', () => {
    const page = blankPage(W, H);
    const bounds = drawText(page, TEXT);
    expectInsetsNear(detectContentInsets(page), bounds);
  });

  it('회색 종이(잡음 있음)에서도 종이색을 추정해 같은 상자를 찾습니다', () => {
    const page = blankPage(W, H, 196, 10);
    const bounds = drawText(page, TEXT, 70);
    expectInsetsNear(detectContentInsets(page), bounds);
  });

  it('가장자리 검은 띠와 스캔 그림자는 내용으로 보지 않습니다', () => {
    const page = blankPage(W, H, 240, 4);
    const bounds = drawText(page, TEXT);
    fillRect(page, 0, 0, 18, H, 15); // 왼쪽 검은 테두리
    fillRect(page, 0, 0, W, 12, 20); // 위쪽 검은 테두리
    // 오른쪽(제본 쪽) 그림자: 가장자리에서 안쪽으로 밝아집니다.
    for (let i = 0; i < 26; i += 1) fillRect(page, W - 1 - i, 0, 1, H, 90 + i * 6);
    expectInsetsNear(detectContentInsets(page), bounds);
  });

  it('좌우 띠가 두꺼워도 가로줄의 어두운 비율은 안쪽 폭으로 셉니다', () => {
    const page = blankPage(W, H);
    drawText(page, TEXT);
    fillRect(page, 0, 0, 43, H, 20); // 왼쪽 그림자 12%
    fillRect(page, W - 43, 0, 43, H, 20); // 오른쪽 그림자 12%
    // 위쪽 가장자리에 붙은 잉크(안쪽 폭의 37%). 쪽 전체 폭으로 세면 24% + 28% 로 과반이지만 띠가 아닙니다.
    fillRect(page, 120, 0, 100, 6, 40);
    expect(detectContentInsets(page)?.top).toBe(0);
  });

  it('가장자리와 떨어진 어두운 글자 줄은 테두리로 보지 않습니다', () => {
    const page = blankPage(W, H);
    // 위 여백 5% 아래에서 시작하는 굵은 제목 줄(줄 전체가 거의 잉크)입니다.
    fillRect(page, 10, 26, W - 20, 10, 30);
    const bounds = unionBounds({ left: 10, top: 26, right: W - 10, bottom: 36 }, drawText(page, TEXT));
    expectInsetsNear(detectContentInsets(page), bounds);
  });

  it('너무 두꺼운 어두운 띠는 테두리가 아니라 내용(사진 등)으로 봅니다', () => {
    const page = blankPage(W, H);
    const text = drawText(page, TEXT);
    // 가장자리에 붙은 사진(폭 22%, 본문 높이)입니다. 칸의 70% 가 어두워 '어두운 줄'이지만 너무 두껍습니다.
    fillRect(page, 0, TEXT.y, 80, TEXT.height, 30);
    const result = detectContentInsets(page);
    expect(result?.left).toBe(0);
    expect(Math.abs(result!.top - expectedInsets(W, H, text).top)).toBeLessThanOrEqual(TOLERANCE);
  });

  it('여백의 잡티(외톨이 점, 두세 픽셀 얼룩)는 무시합니다', () => {
    const page = blankPage(W, H);
    const bounds = drawText(page, TEXT);
    setLuma(page, 10, 10, 0);
    setLuma(page, 340, 30, 0);
    setLuma(page, 20, 480, 0);
    fillRect(page, 15, 250, 2, 1, 0); // 가로 두 점
    fillRect(page, 330, 200, 1, 2, 0); // 세로 두 점
    fillRect(page, 200, 495, 2, 2, 0); // 2×2 얼룩
    expectInsetsNear(detectContentInsets(page), bounds);
  });

  it('빈 쪽은 판정할 수 없어 null 입니다', () => {
    expect(detectContentInsets(blankPage(W, H))).toBeNull();
    expect(detectContentInsets(blankPage(W, H, 200, 10))).toBeNull();
    const specks = blankPage(W, H);
    setLuma(specks, 100, 100, 0);
    fillRect(specks, 200, 300, 2, 2, 0);
    expect(detectContentInsets(specks)).toBeNull();
  });

  it('쪽 번호만 있는 쪽은 내용이 너무 적어 null 입니다', () => {
    const page = blankPage(W, H);
    drawPageNumber(page, 177, 470);
    expect(detectContentInsets(page)).toBeNull();
  });

  it('본문 아래 쪽 번호는 내용에 넣습니다', () => {
    const page = blankPage(W, H);
    const text = drawText(page, TEXT);
    const number = drawPageNumber(page, 177, 465);
    expectInsetsNear(detectContentInsets(page), unionBounds(text, number));
  });

  it('한쪽으로 치우친 내용은 반대쪽을 최대 25% 까지만 자릅니다', () => {
    const page = blankPage(W, H);
    const bounds = drawText(page, { x: 30, y: 60, width: 110, height: 300 });
    const result = detectContentInsets(page);
    expectInsetsNear(result, bounds);
    expect(result?.right).toBe(0.25);
    expect(result?.bottom).toBe(0.25);
  });

  it('종이가 어두운 쪽(표지·사진)은 판정하지 않습니다', () => {
    const page = blankPage(W, H, 60, 6);
    drawText(page, TEXT, 250);
    expect(detectContentInsets(page)).toBeNull();
  });

  it('너무 작거나 길이가 맞지 않는 그림은 판정하지 않습니다', () => {
    expect(detectContentInsets(blankPage(8, 12))).toBeNull();
    expect(detectContentInsets({ width: W, height: H, rgba: new Uint8ClampedArray(16) })).toBeNull();
  });

  it('투명한 픽셀은 흰 바탕으로 봅니다', () => {
    const page = blankPage(W, H, 0);
    for (let i = 3; i < page.rgba.length; i += 4) page.rgba[i] = 0;
    const bounds = drawText(page, TEXT);
    // drawText 는 밝기만 바꾸므로 잉크 픽셀을 불투명하게 합니다.
    for (let y = bounds.top; y < bounds.bottom; y += 1) {
      for (let x = bounds.left; x < bounds.right; x += 1) {
        const offset = (y * W + x) * 4;
        if (page.rgba[offset] === 40) page.rgba[offset + 3] = 255;
      }
    }
    expectInsetsNear(detectContentInsets(page), bounds);
  });

  it('긴 변 256px 썸네일에서도 같은 비율을 찾습니다', () => {
    const width = 181;
    const height = 256;
    const page = blankPage(width, height, 235, 5);
    const bounds = drawText(page, { x: 30, y: 35, width: 120, height: 180 }, 60, 4, 2);
    expectInsetsNear(detectContentInsets(page), bounds, width, height);
  });
});

describe('detectPage', () => {
  it('내용이 있는 쪽은 내용 상자이고 detectContentInsets 와 같은 값입니다', () => {
    const page = blankPage(W, H);
    const bounds = drawText(page, TEXT);
    const detection = detectPage(page);
    expect(detection.kind).toBe('content');
    if (detection.kind !== 'content') return;
    expectInsetsNear(detection.insets, bounds);
    expect(detectContentInsets(page)).toEqual(detection.insets);
  });

  it('빈 쪽·쪽 번호만 있는 쪽·잡티만 있는 쪽·너무 작은 그림은 빈 쪽입니다', () => {
    const numberOnly = blankPage(W, H);
    drawPageNumber(numberOnly, 177, 470);
    const specks = blankPage(W, H);
    setLuma(specks, 100, 100, 0);
    fillRect(specks, 200, 300, 2, 2, 0);
    const pages = [
      blankPage(W, H),
      blankPage(W, H, 200, 10),
      numberOnly,
      specks,
      blankPage(8, 12),
      { width: W, height: H, rgba: new Uint8ClampedArray(16) },
    ];
    for (const page of pages) expect(detectPage(page)).toEqual({ kind: 'blank' });
  });

  it('종이색을 찾지 못한 쪽(어두운 표지, 쪽을 채운 사진)은 종이가 아닌 쪽입니다', () => {
    const cover = blankPage(W, H, 60, 6);
    drawText(cover, TEXT, 250); // 어두운 바탕의 밝은 제목 글자
    expect(detectPage(cover)).toEqual({ kind: 'opaque' });
    expect(detectPage(blankPage(W, H, 20))).toEqual({ kind: 'opaque' });
    // 흰 부분이 있어도 밝기가 고르게 퍼진 사진은 종이가 아닙니다.
    expect(detectPage(photoPage(W, H))).toEqual({ kind: 'opaque' });
    expect(detectContentInsets(photoPage(W, H))).toBeNull();
  });
});
