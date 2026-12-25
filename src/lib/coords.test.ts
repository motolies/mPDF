import { describe, expect, it } from 'vitest';

import type { PageInfo, PdfPoint, PdfRect } from '../ipc';
import {
  createPageTransform,
  displaySizePt,
  normalizeRotation,
  pdfRectToView,
  pdfToView,
  viewRectToPdf,
  viewToPdf,
  withViewRotation,
  type PageGeometry,
  type PageRotation,
} from './coords';

const ROTATIONS: PageRotation[] = [0, 90, 180, 270];

// MediaBox 0,0-700,850 안쪽으로 잘린 CropBox 입니다. 원점이 (0,0) 이 아니어야 오프셋 실수를 잡을 수 있습니다.
const CROP: PdfRect = { left: 50, bottom: 30, right: 662, top: 822 };
const CROP_W = CROP.right - CROP.left; // 612
const CROP_H = CROP.top - CROP.bottom; // 792

const CROPS: Array<[string, PdfRect]> = [
  ['원점 CropBox', { left: 0, bottom: 0, right: 595, top: 842 }],
  ['오프셋 CropBox', CROP],
  ['음수 오프셋 CropBox', { left: -100, bottom: -40, right: 400, top: 300 }],
];

/** 회전·CropBox 조합으로 변환 입력을 만듭니다. */
function geometry(rotation: PageRotation, cropBox: PdfRect = CROP): PageGeometry {
  return { rotation, cropBox };
}

/** 0~1 사이의 결정적 의사 난수열입니다(테스트 재현용). */
function* pseudoRandom(seed: number): Generator<number> {
  let state = seed;
  for (;;) {
    state = (state * 1664525 + 1013904223) % 4294967296;
    yield state / 4294967296;
  }
}

describe('normalizeRotation', () => {
  it('90 배수를 0·90·180·270 으로 맞춥니다', () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(450)).toBe(90);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(-180)).toBe(180);
    expect(normalizeRotation(720)).toBe(0);
  });
});

describe('displaySizePt', () => {
  it('90·270 회전이면 폭·높이가 바뀝니다', () => {
    expect(displaySizePt(geometry(0))).toEqual({ width: CROP_W, height: CROP_H });
    expect(displaySizePt(geometry(90))).toEqual({ width: CROP_H, height: CROP_W });
    expect(displaySizePt(geometry(180))).toEqual({ width: CROP_W, height: CROP_H });
    expect(displaySizePt(geometry(270))).toEqual({ width: CROP_H, height: CROP_W });
  });
});

describe('pdfToView 모서리 대응', () => {
  // 회전 후 화면 좌상단에 오는 원래 모서리: 0°=좌상, 90°=좌하, 180°=우하, 270°=우상 (시계 방향 회전)
  const topLeftCorner: Record<PageRotation, PdfPoint> = {
    0: { x: CROP.left, y: CROP.top },
    90: { x: CROP.left, y: CROP.bottom },
    180: { x: CROP.right, y: CROP.bottom },
    270: { x: CROP.right, y: CROP.top },
  };
  // 화면 우상단에 오는 원래 모서리
  const topRightCorner: Record<PageRotation, PdfPoint> = {
    0: { x: CROP.right, y: CROP.top },
    90: { x: CROP.left, y: CROP.top },
    180: { x: CROP.left, y: CROP.bottom },
    270: { x: CROP.right, y: CROP.bottom },
  };

  for (const rotation of ROTATIONS) {
    it(`${rotation}° 에서 화면 좌상단·우상단·우하단이 올바른 원래 모서리에 대응합니다`, () => {
      const scale = 1.5;
      const size = displaySizePt(geometry(rotation));
      const tl = pdfToView(geometry(rotation), scale, topLeftCorner[rotation]);
      expect(tl.x).toBeCloseTo(0, 9);
      expect(tl.y).toBeCloseTo(0, 9);

      const tr = pdfToView(geometry(rotation), scale, topRightCorner[rotation]);
      expect(tr.x).toBeCloseTo(size.width * scale, 9);
      expect(tr.y).toBeCloseTo(0, 9);

      // 좌상단의 대각선 반대편 모서리는 화면 우하단입니다.
      const opposite: PdfPoint = {
        x: CROP.left + CROP.right - topLeftCorner[rotation].x,
        y: CROP.bottom + CROP.top - topLeftCorner[rotation].y,
      };
      const br = pdfToView(geometry(rotation), scale, opposite);
      expect(br.x).toBeCloseTo(size.width * scale, 9);
      expect(br.y).toBeCloseTo(size.height * scale, 9);
    });
  }

  it('회전 0° 에서 PDF 의 위쪽(큰 y)이 화면 위쪽(작은 y)입니다', () => {
    const high = pdfToView(geometry(0), 1, { x: 100, y: 800 });
    const low = pdfToView(geometry(0), 1, { x: 100, y: 100 });
    expect(high.y).toBeLessThan(low.y);
    expect(high).toEqual({ x: 50, y: 22 });
  });

  it('회전 90° 에서 원래 쪽의 위쪽 글줄이 화면 오른쪽에 섭니다', () => {
    // 원래 쪽 위쪽(큰 y)에 있는 점은 시계 방향 90° 회전 뒤 오른쪽 가장자리 근처로 갑니다.
    const nearTop = pdfToView(geometry(90), 1, { x: 300, y: CROP.top - 10 });
    expect(nearTop.x).toBeCloseTo(CROP_H - 10, 9);
    expect(nearTop.y).toBeCloseTo(300 - CROP.left, 9);
  });
});

describe('왕복 변환', () => {
  for (const [label, crop] of CROPS) {
    for (const rotation of ROTATIONS) {
      it(`${label} × ${rotation}° 에서 점·사각형이 왕복 일치합니다`, () => {
        const random = pseudoRandom(Math.abs(rotation + crop.left * 7 + 13));
        const g = geometry(rotation, crop);
        for (let i = 0; i < 50; i += 1) {
          const scale = 0.1 + 8 * (random.next().value as number);
          const point: PdfPoint = {
            x: crop.left + (crop.right - crop.left) * (random.next().value as number),
            y: crop.bottom + (crop.top - crop.bottom) * (random.next().value as number),
          };
          const back = viewToPdf(g, scale, pdfToView(g, scale, point));
          expect(back.x).toBeCloseTo(point.x, 9);
          expect(back.y).toBeCloseTo(point.y, 9);

          const viewPoint = { x: 400 * (random.next().value as number), y: 400 * (random.next().value as number) };
          const viewBack = pdfToView(g, scale, viewToPdf(g, scale, viewPoint));
          expect(viewBack.x).toBeCloseTo(viewPoint.x, 9);
          expect(viewBack.y).toBeCloseTo(viewPoint.y, 9);

          const rect: PdfRect = {
            left: point.x,
            bottom: point.y,
            right: point.x + 40 * (random.next().value as number),
            top: point.y + 15 * (random.next().value as number),
          };
          const view = pdfRectToView(g, scale, rect);
          expect(view.width).toBeGreaterThanOrEqual(0);
          expect(view.height).toBeGreaterThanOrEqual(0);
          const rectBack = viewRectToPdf(g, scale, view);
          expect(rectBack.left).toBeCloseTo(rect.left, 9);
          expect(rectBack.bottom).toBeCloseTo(rect.bottom, 9);
          expect(rectBack.right).toBeCloseTo(rect.right, 9);
          expect(rectBack.top).toBeCloseTo(rect.top, 9);
        }
      });
    }
  }
});

describe('pdfRectToView', () => {
  it('90·270 회전이면 사각형의 폭·높이가 바뀝니다', () => {
    const rect: PdfRect = { left: 100, bottom: 200, right: 140, top: 210 }; // 40 × 10
    for (const rotation of ROTATIONS) {
      const view = pdfRectToView(geometry(rotation), 2, rect);
      const swapped = rotation === 90 || rotation === 270;
      expect(view.width).toBeCloseTo(swapped ? 20 : 80, 9);
      expect(view.height).toBeCloseTo(swapped ? 80 : 20, 9);
    }
  });

  it('CropBox 전체는 쪽 상자 전체가 됩니다', () => {
    for (const rotation of ROTATIONS) {
      const scale = 1.25;
      const size = displaySizePt(geometry(rotation));
      const view = pdfRectToView(geometry(rotation), scale, CROP);
      expect(view.x).toBeCloseTo(0, 9);
      expect(view.y).toBeCloseTo(0, 9);
      expect(view.width).toBeCloseTo(size.width * scale, 9);
      expect(view.height).toBeCloseTo(size.height * scale, 9);
    }
  });
});

describe('createPageTransform', () => {
  it('함수형 변환과 같은 결과를 내고 표시 크기를 알려 줍니다', () => {
    const g = geometry(270);
    const t = createPageTransform(g, 2);
    expect(t.width).toBeCloseTo(CROP_H * 2, 9);
    expect(t.height).toBeCloseTo(CROP_W * 2, 9);
    const point = { x: 123, y: 456 };
    expect(t.toView(point)).toEqual(pdfToView(g, 2, point));
    expect(t.toPdf(t.toView(point)).x).toBeCloseTo(point.x, 9);
  });
});

describe('withViewRotation (보기 회전을 더한 유효 쪽 정보)', () => {
  const info: PageInfo = {
    index: 3,
    size: { width: CROP_H, height: CROP_W },
    rotation: 90,
    mediaBox: { left: 0, bottom: 0, right: 700, top: 850 },
    cropBox: CROP,
    hasText: true,
  };

  it('회전 0 이면 받은 객체 그대로입니다', () => {
    expect(withViewRotation(info, 0)).toBe(info);
    expect(withViewRotation(info, 360)).toBe(info);
  });

  it('파일 회전에 보기 회전을 더하고, 크기는 그 회전의 표시 크기이며 나머지는 파일 값 그대로입니다', () => {
    for (const extra of [90, 180, 270] as const) {
      const turned = withViewRotation(info, extra);
      expect(turned.rotation).toBe(normalizeRotation(info.rotation + extra));
      expect(turned.size).toEqual(displaySizePt(turned));
      expect(turned.cropBox).toBe(info.cropBox);
      expect(turned.mediaBox).toBe(info.mediaBox);
      expect([turned.index, turned.hasText]).toEqual([info.index, info.hasText]);
    }
  });

  it('돌린 쪽의 표시 좌표는 원래 표시 좌표를 시계 방향으로 돌린 자리입니다', () => {
    const scale = 1.5;
    const base = createPageTransform(info, scale);
    const turned = createPageTransform(withViewRotation(info, 90), scale);
    const point: PdfPoint = { x: CROP.left + 100, y: CROP.bottom + 200 };
    const before = base.toView(point);
    const after = turned.toView(point);
    // 시계 방향 90°: (x, y) → (높이 - y, x)
    expect(after.x).toBeCloseTo(base.height - before.y, 9);
    expect(after.y).toBeCloseTo(before.x, 9);
    expect([turned.width, turned.height]).toEqual([base.height, base.width]);
  });
});
