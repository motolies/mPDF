import { describe, expect, it } from 'vitest';

import type { PageInfo, PdfRect } from '../ipc';
import { pdfToView } from '../lib/coords';
import { applyMatrix, createOverlayGeometry, matrixToSvg } from './view-transform';

/** 회전·CropBox 가 있는 쪽 정보를 만듭니다. */
function info(rotation: PageInfo['rotation'], cropBox: PdfRect): PageInfo {
  const w = cropBox.right - cropBox.left;
  const h = cropBox.top - cropBox.bottom;
  const swapped = rotation === 90 || rotation === 270;
  return {
    index: 0,
    size: swapped ? { width: h, height: w } : { width: w, height: h },
    rotation,
    mediaBox: { left: 0, bottom: 0, right: 700, top: 900 },
    cropBox,
    hasText: false,
  };
}

const CROP = { left: 50, bottom: 30, right: 662, top: 822 };

describe('오버레이 좌표 도구', () => {
  for (const rotation of [0, 90, 180, 270] as const) {
    it(`회전 ${rotation}° 에서 SVG 행렬이 coords 변환과 같고 포인터 왕복이 맞습니다`, () => {
      const scale = 1.75;
      const geometry = createOverlayGeometry(info(rotation, CROP), scale);
      for (const point of [
        { x: 50, y: 30 },
        { x: 662, y: 822 },
        { x: 123.4, y: 567.8 },
      ]) {
        const viaMatrix = applyMatrix(geometry.matrix, point);
        const viaCoords = pdfToView({ rotation, cropBox: CROP }, scale, point);
        expect(viaMatrix.x).toBeCloseTo(viaCoords.x, 9);
        expect(viaMatrix.y).toBeCloseTo(viaCoords.y, 9);
        const back = geometry.viewToPdf(geometry.pdfToView(point));
        expect(back.x).toBeCloseTo(point.x, 9);
        expect(back.y).toBeCloseTo(point.y, 9);
      }
      expect(geometry.ptPerPx).toBeCloseTo(1 / scale, 12);
    });
  }

  it('쪽 밖의 포인터 위치는 쪽 가장자리로 자릅니다', () => {
    const geometry = createOverlayGeometry(info(90, CROP), 1);
    const corner = geometry.viewToPdf({ x: -100, y: -100 });
    // 90° 에서 화면 좌상단 = 원래 좌하단
    expect(corner.x).toBeCloseTo(CROP.left, 9);
    expect(corner.y).toBeCloseTo(CROP.bottom, 9);
  });

  it('행렬 문자열은 아주 작은 값을 0 으로 씁니다', () => {
    expect(matrixToSvg({ a: 1, b: 1e-15, c: 0, d: -1, e: 0.1234567, f: 842 })).toBe('matrix(1 0 0 -1 0.123457 842)');
  });
});
