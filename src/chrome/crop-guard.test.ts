import { describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import type { CropBoxes, PageInfo, PageInsets, PdfRect } from '../ipc';
import { withViewRotation } from '../lib/coords';
import { CROP_VERSION } from '../viewer/crop-plan';
import {
  CROP_GUARD_TOLERANCE,
  annotationBounds,
  annotationsOutsideBox,
  cropGuardVerdict,
  type CropGuardInput,
  type GuardedAnnotation,
} from './crop-guard';

/** 쪽 정보입니다. 기본은 원점 (0,0) 의 500 × 1000pt, 회전 없음입니다. */
function pageInfo(cropBox: PdfRect = { left: 0, bottom: 0, right: 500, top: 1000 }, rotation: PageInfo['rotation'] = 0): PageInfo {
  const width = cropBox.right - cropBox.left;
  const height = cropBox.top - cropBox.bottom;
  const swap = rotation === 90 || rotation === 270;
  return {
    index: 0,
    size: swap ? { width: height, height: width } : { width, height },
    rotation,
    mediaBox: cropBox,
    cropBox,
    hasText: false,
  };
}

/** 상자만 있는 주석입니다. */
function boxed(rect: PdfRect): GuardedAnnotation {
  return { rect, quads: [], points: [] };
}

/** 좌우 10%, 위아래 5% 를 잘라 내는 상자입니다(500 × 1000pt 에서 x 50~450, y 50~950 이 남음). */
const BOX: PageInsets = { left: 0.1, top: 0.05, right: 0.1, bottom: 0.05 };

describe('annotationBounds', () => {
  it('상자·사각형 묶음·점 묶음을 모두 덮고, 뒤집힌 상자도 받으며, 쓸 좌표가 없으면 null 입니다', () => {
    expect(
      annotationBounds({
        rect: { left: 100, bottom: 100, right: 200, top: 200 },
        quads: [{ left: 90, bottom: 150, right: 120, top: 160 }],
        points: [[{ x: 150, y: 250 }]],
      }),
    ).toEqual({ left: 90, bottom: 100, right: 200, top: 250 });
    expect(annotationBounds(boxed({ left: 200, bottom: 300, right: 100, top: 100 }))).toEqual({ left: 100, bottom: 100, right: 200, top: 300 });
    expect(annotationBounds(boxed({ left: Number.NaN, bottom: 0, right: Number.NaN, top: 0 }))).toBeNull();
  });
});

describe('annotationsOutsideBox', () => {
  it('주석이 없거나 모두 남는 범위 안이면 false 입니다', () => {
    expect(annotationsOutsideBox([], pageInfo(), BOX)).toBe(false);
    expect(annotationsOutsideBox([boxed({ left: 60, bottom: 60, right: 440, top: 940 })], pageInfo(), BOX)).toBe(false);
  });

  it('잘라 낼 범위에 조금이라도 걸치면 true 이고, 허용 오차 안쪽은 걸치지 않은 것으로 봅니다', () => {
    // 왼쪽 여백(x < 50)에 2pt 걸침: 0.004 > 오차 0.002
    expect(annotationsOutsideBox([boxed({ left: 48, bottom: 500, right: 100, top: 520 })], pageInfo(), BOX)).toBe(true);
    // 오차 안쪽(0.5pt = 0.001)
    expect(annotationsOutsideBox([boxed({ left: 49.5, bottom: 500, right: 100, top: 520 })], pageInfo(), BOX)).toBe(false);
    expect(CROP_GUARD_TOLERANCE).toBe(0.002);
    // 위쪽 여백(PDF y > 950)과 아래쪽 여백(y < 50)
    expect(annotationsOutsideBox([boxed({ left: 100, bottom: 900, right: 120, top: 960 })], pageInfo(), BOX)).toBe(true);
    expect(annotationsOutsideBox([boxed({ left: 100, bottom: 40, right: 120, top: 60 })], pageInfo(), BOX)).toBe(true);
  });

  it('여백에 통째로 들어간 주석과, 상자는 안쪽이어도 점·사각형이 바깥으로 나간 주석도 걸친 것으로 봅니다', () => {
    expect(annotationsOutsideBox([boxed({ left: 460, bottom: 500, right: 490, top: 530 })], pageInfo(), BOX)).toBe(true);
    const ink: GuardedAnnotation = {
      rect: { left: 100, bottom: 100, right: 200, top: 200 },
      quads: [],
      points: [[{ x: 150, y: 150 }, { x: 30, y: 150 }]],
    };
    expect(annotationsOutsideBox([ink], pageInfo(), BOX)).toBe(true);
    // 여럿 중 하나만 걸쳐도 true 입니다.
    expect(annotationsOutsideBox([boxed({ left: 60, bottom: 60, right: 70, top: 70 }), ink], pageInfo(), BOX)).toBe(true);
  });

  it('원점이 0 이 아닌 쪽(CropBox 가 옮겨진 쪽)도 쪽 상자 기준으로 봅니다', () => {
    const shifted = pageInfo({ left: 100, bottom: 200, right: 600, top: 1200 });
    // 쪽 상자 안에서 x 150~550, y 250~1150 이 남습니다.
    expect(annotationsOutsideBox([boxed({ left: 160, bottom: 260, right: 540, top: 1140 })], shifted, BOX)).toBe(false);
    expect(annotationsOutsideBox([boxed({ left: 140, bottom: 600, right: 200, top: 620 })], shifted, BOX)).toBe(true);
    // 원점이 0 인 쪽의 좌표로 보면 안쪽인 주석이, 옮겨진 쪽에서는 왼쪽 여백입니다.
    expect(annotationsOutsideBox([boxed({ left: 60, bottom: 600, right: 120, top: 620 })], shifted, BOX)).toBe(true);
  });

  it('보기 회전을 더한 쪽 정보와 그만큼 돌린 상자로 보아, 회전과 무관하게 같은 답입니다', () => {
    // 좌우만 크게 자르는 상자: 회전하지 않으면 왼쪽 여백(x < 100)이 잘립니다.
    const sides: PageInsets = { left: 0.2, top: 0, right: 0, bottom: 0 };
    const leftMargin = [boxed({ left: 40, bottom: 500, right: 80, top: 520 })];
    const centre = [boxed({ left: 200, bottom: 500, right: 300, top: 520 })];
    const base = pageInfo();
    for (const rotation of [0, 90, 180, 270] as const) {
      const rotated = withViewRotation(base, rotation);
      expect(annotationsOutsideBox(leftMargin, rotated, sides, rotation)).toBe(true);
      expect(annotationsOutsideBox(centre, rotated, sides, rotation)).toBe(false);
    }
    // 상자를 돌리지 않으면(잘못된 기준) 90° 에서 왼쪽 여백의 주석을 놓칩니다(회전을 반영하는지 확인).
    expect(annotationsOutsideBox(leftMargin, withViewRotation(base, 90), sides, 0)).toBe(false);
  });

  it('파일 자체가 돌아간 쪽(/Rotate)도 표시 방향 기준의 상자로 봅니다', () => {
    // /Rotate 90: 표시 폭 1000, 높이 500. PDF 의 아래쪽(y 작음)이 표시 왼쪽입니다.
    const turned = pageInfo(undefined, 90);
    const sides: PageInsets = { left: 0.1, top: 0, right: 0, bottom: 0 };
    expect(annotationsOutsideBox([boxed({ left: 200, bottom: 20, right: 300, top: 60 })], turned, sides)).toBe(true);
    expect(annotationsOutsideBox([boxed({ left: 200, bottom: 200, right: 300, top: 260 })], turned, sides)).toBe(false);
  });
});

describe('cropGuardVerdict (CropGuard 의 판정)', () => {
  const crop: CropBoxes = {
    pageCount: 10,
    oddPages: { left: 0.1, top: 0.05, right: 0.1, bottom: 0.05 },
    evenPages: { left: 0.1, top: 0.05, right: 0.1, bottom: 0.05 },
    exceptions: [],
    complete: true,
    version: CROP_VERSION,
  };
  const margin = [boxed({ left: 10, bottom: 500, right: 40, top: 520 })];
  const input: CropGuardInput = { on: true, crop, pageCount: 10, page: 1, pageInfo: pageInfo(), annotations: margin, viewRotation: 0 };

  it('여백에 걸친 주석이 있으면 true, 없으면(빈 쪽 포함) false 입니다', () => {
    expect(cropGuardVerdict(input)).toBe(true);
    expect(cropGuardVerdict({ ...input, annotations: [] })).toBe(false);
    expect(cropGuardVerdict({ ...input, annotations: [boxed({ left: 100, bottom: 500, right: 200, top: 520 })] })).toBe(false);
  });

  it('꺼져 있거나, 결과가 없거나 낡았거나(쪽 수가 다름), 쪽 정보·주석을 아직 모르면 판정하지 않습니다(null)', () => {
    expect(cropGuardVerdict({ ...input, on: false })).toBeNull();
    expect(cropGuardVerdict({ ...input, crop: null })).toBeNull();
    expect(cropGuardVerdict({ ...input, pageCount: 11 })).toBeNull();
    // 판정 기준 번호가 없거나 다른 옛 결과도 다시 잰 결과가 올 때까지 판정하지 않습니다.
    const { version: _omit, ...unversioned } = crop;
    expect(cropGuardVerdict({ ...input, crop: unversioned })).toBeNull();
    expect(cropGuardVerdict({ ...input, crop: { ...crop, version: CROP_VERSION - 1 } })).toBeNull();
    expect(cropGuardVerdict({ ...input, pageInfo: null })).toBeNull();
    expect(cropGuardVerdict({ ...input, annotations: undefined })).toBeNull();
  });

  it('쪽이 예외(자르지 않음)여도 공통 상자로 판정해, 지금 잘렸는지에 따라 흔들리지 않습니다', () => {
    expect(cropGuardVerdict({ ...input, crop: { ...crop, exceptions: [1] } })).toBe(true);
  });
});
