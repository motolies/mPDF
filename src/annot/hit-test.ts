// 주석 히트 테스트입니다(DOM 없음). PDF 공간에서 계산하고, 허용 폭은 호출자가 화면 픽셀을 배율로 나눠 넘깁니다.
// 회전·균일 배율은 거리를 보존하므로 회전된 쪽에서도 같은 계산이 맞습니다.
import type { Annotation, PdfPoint, PdfRect } from '../ipc';
import { arrowWings, rectHeight, rectsIntersect, rectWidth, shapeStrokeRect, visualBounds } from './geometry';

/** 점에서 선분까지의 거리입니다. */
export function distanceToSegment(point: PdfPoint, a: PdfPoint, b: PdfPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return Math.hypot(point.x - a.x, point.y - a.y);
  const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

/** 점에서 꺾은선까지의 거리입니다. 점이 하나면 그 점까지의 거리입니다. */
export function distanceToPolyline(point: PdfPoint, polyline: readonly PdfPoint[]): number {
  if (polyline.length === 0) return Infinity;
  if (polyline.length === 1) return Math.hypot(point.x - polyline[0]!.x, point.y - polyline[0]!.y);
  let best = Infinity;
  for (let i = 0; i < polyline.length - 1; i += 1) {
    best = Math.min(best, distanceToSegment(point, polyline[i]!, polyline[i + 1]!));
  }
  return best;
}

/** 점이 사각형(사방으로 `margin` 만큼 넓힌) 안에 있는지 확인합니다. */
export function rectContains(rect: PdfRect, point: PdfPoint, margin = 0): boolean {
  return (
    point.x >= rect.left - margin &&
    point.x <= rect.right + margin &&
    point.y >= rect.bottom - margin &&
    point.y <= rect.top + margin
  );
}

/** 점에서 사각형 테두리까지의 거리입니다(안쪽이면 가장 가까운 변까지). */
function distanceToRectBorder(rect: PdfRect, point: PdfPoint): number {
  if (rectContains(rect, point)) {
    return Math.min(point.x - rect.left, rect.right - point.x, point.y - rect.bottom, rect.top - point.y);
  }
  const dx = Math.max(rect.left - point.x, 0, point.x - rect.right);
  const dy = Math.max(rect.bottom - point.y, 0, point.y - rect.top);
  return Math.hypot(dx, dy);
}

/**
 * 점에서 타원 둘레까지의 대략적인 거리입니다. 정규화한 반지름의 차이에 짧은 반지름을 곱해 근사합니다.
 * 히트 테스트 허용 폭 안팎을 가르기에는 충분히 정확합니다.
 */
function distanceToEllipse(rect: PdfRect, point: PdfPoint): { border: number; inside: boolean } {
  const rx = rectWidth(rect) / 2;
  const ry = rectHeight(rect) / 2;
  if (rx <= 0 || ry <= 0) return { border: distanceToRectBorder(rect, point), inside: false };
  const cx = rect.left + rx;
  const cy = rect.bottom + ry;
  const r = Math.hypot((point.x - cx) / rx, (point.y - cy) / ry);
  return { border: Math.abs(r - 1) * Math.min(rx, ry), inside: r <= 1 };
}

/**
 * 주석 하나가 점에 맞는지 확인합니다.
 * - 텍스트 형광펜류·영역 형광펜·텍스트 박스·메모: 사각형(쿼드) 안
 * - 사각형·타원: 선 가까이, 채움이 있으면 안쪽도
 * - 선·화살표·펜·자유 형광펜: 선에서 굵기의 절반 + 허용 폭 이내
 */
export function hitAnnotation(annotation: Annotation, point: PdfPoint, tolerance: number): boolean {
  const { kind, style } = annotation;
  switch (kind) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
    case 'areaHighlight':
      return annotation.quads.some((quad) => rectContains(quad, point, tolerance));
    case 'freeText':
    case 'note':
      return rectContains(annotation.rect, point, tolerance);
    case 'square': {
      const stroke = shapeStrokeRect(annotation.rect, style.strokeWidth);
      if (style.fillColor && rectContains(annotation.rect, point)) return true;
      return distanceToRectBorder(stroke, point) <= style.strokeWidth / 2 + tolerance;
    }
    case 'circle': {
      const stroke = shapeStrokeRect(annotation.rect, style.strokeWidth);
      const { border, inside } = distanceToEllipse(stroke, point);
      if (style.fillColor && inside) return true;
      return border <= style.strokeWidth / 2 + tolerance;
    }
    case 'line':
    case 'arrow':
    case 'ink':
    case 'marker': {
      const reach = style.strokeWidth / 2 + tolerance;
      if (annotation.points.some((stroke) => distanceToPolyline(point, stroke) <= reach)) return true;
      if (kind === 'arrow') {
        const stroke = annotation.points[0];
        if (stroke && stroke.length >= 2) {
          const end = stroke[stroke.length - 1]!;
          const [w1, w2] = arrowWings(stroke[0]!, end, style.strokeWidth);
          return distanceToPolyline(point, [w1, end, w2]) <= reach;
        }
      }
      return false;
    }
  }
}

/**
 * 점에 맞는 가장 위(배열 뒤쪽)의 주석을 찾습니다. 남의 주석(`foreign`)은 고를 수 없으므로 건너뜁니다.
 * `preferId` 가 맞으면 겹친 다른 주석보다 먼저 고릅니다(이미 선택한 주석을 계속 끌 수 있게).
 */
export function hitTest(
  annotations: readonly Annotation[],
  point: PdfPoint,
  tolerance: number,
  preferId: string | null = null,
): Annotation | null {
  if (preferId) {
    const preferred = annotations.find((annotation) => annotation.id === preferId);
    if (preferred && !preferred.foreign && hitAnnotation(preferred, point, tolerance)) return preferred;
  }
  for (let i = annotations.length - 1; i >= 0; i -= 1) {
    const annotation = annotations[i]!;
    if (!annotation.foreign && hitAnnotation(annotation, point, tolerance)) return annotation;
  }
  return null;
}

/**
 * 영역 선택 상자와 겹치는 주석을 그리는 순서대로 돌려줍니다. 남의 주석(`foreign`)은 고르지 않습니다.
 * 판정은 화면에 그린 경계 상자(`visualBounds`) 기준이라 채움 없는 도형도 상자가 걸치면 고릅니다.
 */
export function annotationsInRect(annotations: readonly Annotation[], rect: PdfRect): Annotation[] {
  return annotations.filter((annotation) => !annotation.foreign && rectsIntersect(visualBounds(annotation), rect));
}
