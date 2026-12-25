// 여백 잘라 보기의 주석 보호 판정입니다(순수 함수, `CropGuard.tsx` 가 씀).
// 판정용 썸네일은 mPDF 주석을 숨기고 그리므로, 잘라 보기를 끈 채 여백에 단 주석은 공통 상자가 잘라 낼 수 있습니다.
// 그 쪽 주석의 상자가 잘라 낼 범위(공통 상자의 바깥)에 조금이라도 걸치면 그 쪽은 자르지 않게 합니다.
// 남이 만든 주석(`foreign`)도 같은 규칙으로 봅니다.
import type { Annotation, CropBoxes, PageInsets, PdfRect, ViewRotation } from '../ipc';
import { displaySizePt, pdfRectToView, type PageGeometry } from '../lib/coords';
import { boxForPage, rotateInsets, usableCrop } from '../viewer';

/** 주석이 상자 밖으로 이만큼(쪽 길이에 대한 비율)까지 나간 것은 걸치지 않은 것으로 봅니다(반올림·선 굵기 오차). */
export const CROP_GUARD_TOLERANCE = 0.002;

/** 판정에 쓰는 주석의 모양입니다. */
export type GuardedAnnotation = Pick<Annotation, 'rect' | 'quads' | 'points'>;

/** 유한한 수인지 봅니다. */
function finite(value: number): boolean {
  return Number.isFinite(value);
}

/**
 * 주석이 차지하는 PDF 사각형입니다. 상자(`rect`)에 사각형 묶음(`quads`)과 점 묶음(`points`)의 범위를 더해
 * 어느 하나만 바깥으로 나가도 덮습니다. 쓸 수 있는 좌표가 하나도 없으면 null 입니다.
 */
export function annotationBounds(annotation: GuardedAnnotation): PdfRect | null {
  let left = Infinity;
  let bottom = Infinity;
  let right = -Infinity;
  let top = -Infinity;
  /** x·y 를 범위에 넣습니다. 수가 아니면 건너뜁니다. */
  const add = (x: number, y: number) => {
    if (!finite(x) || !finite(y)) return;
    left = Math.min(left, x);
    right = Math.max(right, x);
    bottom = Math.min(bottom, y);
    top = Math.max(top, y);
  };
  /** 사각형의 두 모서리를 범위에 넣습니다(뒤집힌 사각형도 받음). */
  const addRect = (rect: PdfRect) => {
    add(rect.left, rect.bottom);
    add(rect.right, rect.top);
  };
  addRect(annotation.rect);
  for (const quad of annotation.quads) addRect(quad);
  for (const stroke of annotation.points) for (const point of stroke) add(point.x, point.y);
  if (left > right || bottom > top) return null;
  return { left, bottom, right, top };
}

/**
 * 그 쪽의 주석 가운데 하나라도 잘라 낼 범위(`box` 의 바깥)에 걸치는지 봅니다.
 * - `pageInfo` 는 오버레이가 받는 쪽 정보로, 보기 회전을 더한 값입니다(`PageOverlayContext.pageInfo`).
 * - `box` 는 보기 회전 전의 쪽 기준 비율(`boxForPage`)이라, 같은 기준이 되도록 `viewRotation` 만큼 돌려 비교합니다.
 * - 주석 상자는 `pdfRectToView` 로 쪽 표시 좌표(좌상단 원점)로 바꾼 뒤 표시 크기(`displaySizePt`)로 나눠 비율로 봅니다.
 * 주석이 없거나 쪽 크기를 알 수 없으면 false 입니다.
 */
export function annotationsOutsideBox(
  annotations: readonly GuardedAnnotation[],
  pageInfo: PageGeometry,
  box: PageInsets,
  viewRotation: ViewRotation = 0,
): boolean {
  if (annotations.length === 0) return false;
  const size = displaySizePt(pageInfo);
  if (!(size.width > 0) || !(size.height > 0)) return false;
  const kept = rotateInsets(box, viewRotation);
  const minX = kept.left - CROP_GUARD_TOLERANCE;
  const minY = kept.top - CROP_GUARD_TOLERANCE;
  const maxX = 1 - kept.right + CROP_GUARD_TOLERANCE;
  const maxY = 1 - kept.bottom + CROP_GUARD_TOLERANCE;
  return annotations.some((annotation) => {
    const bounds = annotationBounds(annotation);
    if (!bounds) return false;
    const rect = pdfRectToView(pageInfo, 1, bounds);
    const x0 = rect.x / size.width;
    const y0 = rect.y / size.height;
    const x1 = (rect.x + rect.width) / size.width;
    const y1 = (rect.y + rect.height) / size.height;
    return x0 < minX || y0 < minY || x1 > maxX || y1 > maxY;
  });
}

/** 쪽 하나의 보호 판정에 쓰는 값입니다(`CropGuard` 가 구독하는 값). */
export interface CropGuardInput {
  /** 그 책의 여백 잘라 보기가 켜져 있는지(책 값, 없으면 설정의 기본값)입니다. */
  on: boolean;
  /** 그 책의 계산 결과(`DocSettings.crop`)입니다. 쪽 수·판정 기준 번호가 맞는 결과(`usableCrop`)만 씁니다. */
  crop: CropBoxes | null;
  /** 지금 문서의 쪽 수입니다. 결과의 쪽 수와 다르면 옛 결과라 판정하지 않습니다. */
  pageCount: number;
  page: number;
  /** 보기 회전을 더한 쪽 정보입니다. 아직 받지 못했으면 null 입니다. */
  pageInfo: PageGeometry | null;
  /** 그 쪽의 주석입니다. 아직 읽지 않았으면 undefined 입니다. */
  annotations: readonly GuardedAnnotation[] | undefined;
  viewRotation: ViewRotation;
}

/**
 * 쪽 하나를 보호할지 판정합니다. 걸치면 true, 안 걸치면 false 이고, 판정할 수 없으면(꺼짐, 결과 없음,
 * 쪽 수나 판정 기준 번호가 다른 옛 결과, 쪽 정보나 주석을 아직 모름) null 입니다. 판정은 통일한 공통 상자(`boxForPage`)만 보고, 그 쪽이 지금 잘렸는지는 보지 않습니다.
 */
export function cropGuardVerdict({ on, crop, pageCount, page, pageInfo, annotations, viewRotation }: CropGuardInput): boolean | null {
  const usable = on ? usableCrop(crop, pageCount) : null;
  if (!usable || !pageInfo || !annotations) return null;
  return annotationsOutsideBox(annotations, pageInfo, boxForPage(usable, page), viewRotation);
}
