// 주석 모양 규칙과 끌기 → 주석 변환입니다(DOM 없음). 좌표는 모두 PDF 사용자 공간(pt)입니다.
//
// 저장 결과(PDFium 이 만드는 외형, 코어가 직접 그리는 외형)와 화면 오버레이가 같은 모양이 되도록
// 수치를 이 파일 한 곳에 둡니다. 근거는 spikes/annot 결과의 PDFium 생성 외형과 코어 트랙과의 합의입니다.
import type { AnnotKind, AnnotStyle, Annotation, PdfPoint, PdfRect } from '../ipc';
import type { PageGeometry } from '../lib/coords';

// ───────────── 저장 결과와 맞춘 모양 수치 ─────────────
// 아래 상수와 arrowWingLength 식은 코어 대조 테스트(crates/mpdf-core/src/annot/geometry.rs)가 이 파일을
// 글자 그대로 읽어 비교합니다. 값이나 표기를 바꾸면 코어 쪽 값도 함께 바꿔야 cargo test 가 통과합니다.

/** 밑줄·취소선 굵기(pt)입니다. PDFium 생성 외형은 style.strokeWidth 와 무관하게 1pt 입니다. */
export const MARKUP_LINE_WIDTH = 1;
/** 밑줄 높이입니다. 쿼드 아래 변에서 이만큼 위에 긋습니다(PDFium: bottom + 1). */
export const UNDERLINE_OFFSET = 1;
/** PDF 기본 miter 한계입니다. SVG 기본값(4)과 달라 명시합니다. */
export const PDF_MITER_LIMIT = 10;
/** 화살촉 반각(도)입니다. */
export const ARROW_HALF_ANGLE_DEG = 25;
/** 메모 아이콘 한 변(pt)입니다. */
export const NOTE_SIZE = 20;

/** 화살촉 날개 길이(pt)입니다. 굵기 2pt 에서 12pt(스파이크 값)이고 굵을수록 길어집니다. */
export function arrowWingLength(strokeWidth: number): number {
  return Math.max(8, 6 + 3 * Math.max(0, strokeWidth));
}

// ───────────── 편집 기준값 ─────────────

/** 이보다 짧은 끌기(CSS 픽셀)는 주석을 만들지 않습니다. */
export const MIN_DRAG_PX = 4;
/** 크기 조절로 줄일 수 있는 최소 크기(pt)입니다. */
export const MIN_SIZE_PT = 4;
/** 클릭으로 만든 텍스트 박스의 기본 너비(pt)입니다. */
export const TEXT_BOX_DEFAULT_WIDTH = 200;

// ───────────── 사각형·점 도우미 ─────────────

/** 두 점을 감싸는 사각형입니다. */
export function rectFromCorners(a: PdfPoint, b: PdfPoint): PdfRect {
  return {
    left: Math.min(a.x, b.x),
    bottom: Math.min(a.y, b.y),
    right: Math.max(a.x, b.x),
    top: Math.max(a.y, b.y),
  };
}

/** 점 목록의 경계입니다. 비어 있으면 0 크기 사각형입니다. */
export function boundsOfPoints(points: readonly PdfPoint[]): PdfRect {
  if (points.length === 0) return { left: 0, bottom: 0, right: 0, top: 0 };
  let left = Infinity;
  let bottom = Infinity;
  let right = -Infinity;
  let top = -Infinity;
  for (const point of points) {
    left = Math.min(left, point.x);
    right = Math.max(right, point.x);
    bottom = Math.min(bottom, point.y);
    top = Math.max(top, point.y);
  }
  return { left, bottom, right, top };
}

/** 사각형들의 합집합 경계입니다. */
export function unionRects(rects: readonly PdfRect[]): PdfRect {
  if (rects.length === 0) return { left: 0, bottom: 0, right: 0, top: 0 };
  return rects.reduce((acc, rect) => ({
    left: Math.min(acc.left, rect.left),
    bottom: Math.min(acc.bottom, rect.bottom),
    right: Math.max(acc.right, rect.right),
    top: Math.max(acc.top, rect.top),
  }));
}

/** 두 사각형이 겹치는지 확인합니다(변이 맞닿아도 겹친 것으로 봅니다). */
export function rectsIntersect(a: PdfRect, b: PdfRect): boolean {
  return a.left <= b.right && b.left <= a.right && a.bottom <= b.top && b.bottom <= a.top;
}

/** 사각형 폭입니다. */
export function rectWidth(rect: PdfRect): number {
  return rect.right - rect.left;
}

/** 사각형 높이입니다. */
export function rectHeight(rect: PdfRect): number {
  return rect.top - rect.bottom;
}

/** 사각형을 사방으로 `amount` 만큼 줄입니다(음수면 늘립니다). 너무 줄면 가운데 0 크기가 됩니다. */
export function insetRect(rect: PdfRect, amount: number): PdfRect {
  const cx = (rect.left + rect.right) / 2;
  const cy = (rect.bottom + rect.top) / 2;
  const halfW = Math.max(0, rectWidth(rect) / 2 - amount);
  const halfH = Math.max(0, rectHeight(rect) / 2 - amount);
  return { left: cx - halfW, bottom: cy - halfH, right: cx + halfW, top: cy + halfH };
}

/** 쪽에서 보이는 영역(CropBox)입니다. 주석 좌표는 이 안으로 자릅니다. */
export function pageBounds(geometry: PageGeometry): PdfRect {
  const box = geometry.cropBox;
  return rectFromCorners({ x: box.left, y: box.bottom }, { x: box.right, y: box.top });
}

/** 점을 사각형 안으로 자릅니다. */
export function clampPoint(point: PdfPoint, bounds: PdfRect): PdfPoint {
  return {
    x: Math.min(bounds.right, Math.max(bounds.left, point.x)),
    y: Math.min(bounds.top, Math.max(bounds.bottom, point.y)),
  };
}

/** 점 사이 거리입니다. */
export function distance(a: PdfPoint, b: PdfPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** `origin` 에서 방향 `(dx, dy)` 로 갈 때 `bounds` 안에 머무는 최대 비율(0~1)입니다. */
function maxScaleInside(origin: PdfPoint, dx: number, dy: number, bounds: PdfRect): number {
  let t = 1;
  if (dx > 0) t = Math.min(t, (bounds.right - origin.x) / dx);
  if (dx < 0) t = Math.min(t, (bounds.left - origin.x) / dx);
  if (dy > 0) t = Math.min(t, (bounds.top - origin.y) / dy);
  if (dy < 0) t = Math.min(t, (bounds.bottom - origin.y) / dy);
  return Math.max(0, t);
}

/**
 * Shift 정사각·정원: `origin` 에서 `point` 쪽으로 같은 변 길이의 정사각형 모서리를 돌려줍니다.
 * 변 길이는 두 축 중 긴 쪽이고, 쪽 밖으로 나가면 들어가는 만큼 줄입니다(정사각을 유지).
 */
export function constrainSquare(origin: PdfPoint, point: PdfPoint, bounds: PdfRect): PdfPoint {
  const dx = point.x - origin.x;
  const dy = point.y - origin.y;
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  const sx = dx < 0 ? -1 : 1;
  const sy = dy < 0 ? -1 : 1;
  const t = maxScaleInside(origin, sx * side, sy * side, bounds);
  return { x: origin.x + sx * side * t, y: origin.y + sy * side * t };
}

/**
 * Shift 45도 고정: `origin` 에서 `point` 방향을 가장 가까운 45도 배수로 맞춥니다.
 * 길이는 원래 거리이고, 쪽 밖으로 나가면 들어가는 만큼 줄입니다(각도를 유지).
 */
export function constrain45(origin: PdfPoint, point: PdfPoint, bounds: PdfRect): PdfPoint {
  const dx = point.x - origin.x;
  const dy = point.y - origin.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return { ...origin };
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(dy, dx) / step) * step;
  // cos(90°) 같은 값이 6e-17 로 남지 않게 정리합니다.
  const ux = Math.abs(Math.cos(angle)) < 1e-9 ? 0 : Math.cos(angle);
  const uy = Math.abs(Math.sin(angle)) < 1e-9 ? 0 : Math.sin(angle);
  const t = maxScaleInside(origin, ux * length, uy * length, bounds);
  return { x: origin.x + ux * length * t, y: origin.y + uy * length * t };
}

// ───────────── 종류별 그림 기하 ─────────────

/**
 * 화살촉 양 날개 끝점입니다. 획은 날개1 → 끝점 → 날개2 의 열린 꺾은선입니다(본선과 같은 굵기).
 * 날개 길이는 선 길이의 절반을 넘지 않게 줄입니다.
 */
export function arrowWings(start: PdfPoint, end: PdfPoint, strokeWidth: number): [PdfPoint, PdfPoint] {
  const angle = Math.atan2(end.y - start.y, end.x - start.x);
  const half = (ARROW_HALF_ANGLE_DEG * Math.PI) / 180;
  const length = Math.min(arrowWingLength(strokeWidth), distance(start, end) / 2);
  return [
    { x: end.x - length * Math.cos(angle - half), y: end.y - length * Math.sin(angle - half) },
    { x: end.x - length * Math.cos(angle + half), y: end.y - length * Math.sin(angle + half) },
  ];
}

/** 밑줄·취소선 한 줄의 양 끝점입니다(쿼드 하나당 한 줄). */
export function markupLine(kind: 'underline' | 'strikeout', quad: PdfRect): [PdfPoint, PdfPoint] {
  const y = kind === 'underline' ? quad.bottom + UNDERLINE_OFFSET : (quad.bottom + quad.top) / 2;
  return [
    { x: quad.left, y },
    { x: quad.right, y },
  ];
}

/** 사각형·타원의 선이 지나는 사각형입니다. PDFium 처럼 굵기의 절반만큼 안쪽입니다. */
export function shapeStrokeRect(rect: PdfRect, strokeWidth: number): PdfRect {
  return insetRect(rect, strokeWidth / 2);
}

/**
 * 주석이 화면에서 차지하는 경계입니다(선 굵기·화살촉 포함). 선택 테두리와 쪽 경계 검사에 씁니다.
 */
export function visualBounds(annotation: Annotation): PdfRect {
  const { kind, style } = annotation;
  if (kind === 'line' || kind === 'arrow' || kind === 'ink' || kind === 'marker') {
    const points = annotation.points.flat();
    const extra: PdfPoint[] = [];
    if (kind === 'arrow') {
      const stroke = annotation.points[0];
      if (stroke && stroke.length >= 2) extra.push(...arrowWings(stroke[0]!, stroke[stroke.length - 1]!, style.strokeWidth));
    }
    return insetRect(boundsOfPoints([...points, ...extra]), -style.strokeWidth / 2);
  }
  return annotation.rect;
}

/** 여러 주석을 함께 감싸는 경계입니다(여러 선택의 테두리). 비어 있으면 0 크기 사각형입니다. */
export function selectionBounds(annotations: readonly Annotation[]): PdfRect {
  return unionRects(annotations.map(visualBounds));
}

// ───────────── 끌기 → 주석 ─────────────

/** 새 주석을 만들 때 공통으로 쓰는 값입니다. */
export interface DraftContext {
  id: string;
  page: number;
  style: AnnotStyle;
  /** 수정 시각(ISO 8601)입니다. */
  now: string;
}

/** 종류만 정한 빈 주석입니다. */
function baseAnnotation(kind: AnnotKind, context: DraftContext, rect: PdfRect): Annotation {
  return {
    id: context.id,
    page: context.page,
    kind,
    rect,
    quads: [],
    points: [],
    style: { ...context.style },
    contents: '',
    textLines: [],
    modified: context.now,
    foreign: false,
  };
}

/** 사각형·타원·영역 형광펜을 만듭니다. 영역 형광펜은 쿼드에도 같은 사각형을 넣습니다. */
export function buildBox(
  kind: 'square' | 'circle' | 'areaHighlight',
  context: DraftContext,
  a: PdfPoint,
  b: PdfPoint,
): Annotation {
  const rect = rectFromCorners(a, b);
  const annotation = baseAnnotation(kind, context, rect);
  if (kind === 'areaHighlight') annotation.quads = [{ ...rect }];
  return annotation;
}

/** 선·화살표를 만듭니다. 점 두 개(시작, 끝)만 저장하고 화살촉은 그릴 때 계산합니다. */
export function buildLine(kind: 'line' | 'arrow', context: DraftContext, start: PdfPoint, end: PdfPoint): Annotation {
  const annotation = baseAnnotation(kind, context, rectFromCorners(start, end));
  annotation.points = [[{ ...start }, { ...end }]];
  return annotation;
}

/** 펜 또는 자유 형광펜(`marker`) 주석을 만듭니다. 획 여러 개를 받을 수 있습니다. */
export function buildInk(
  context: DraftContext,
  strokes: readonly (readonly PdfPoint[])[],
  kind: 'ink' | 'marker' = 'ink',
): Annotation {
  const points = strokes.filter((stroke) => stroke.length > 0).map((stroke) => stroke.map((point) => ({ ...point })));
  return { ...baseAnnotation(kind, context, boundsOfPoints(points.flat())), points };
}

/** 텍스트 형광펜·밑줄·취소선을 만듭니다. `rect` 는 쿼드의 합집합입니다. */
export function buildMarkup(
  kind: 'highlight' | 'underline' | 'strikeout',
  context: DraftContext,
  quads: readonly PdfRect[],
): Annotation {
  const annotation = baseAnnotation(kind, context, unionRects(quads));
  annotation.quads = quads.map((quad) => ({ ...quad }));
  return annotation;
}

/** 메모를 만듭니다. 아이콘(20×20pt) 가운데가 `at` 에 오되 쪽 안에 들어가게 옮깁니다. */
export function buildNote(context: DraftContext, at: PdfPoint, bounds: PdfRect, contents = ''): Annotation {
  const half = NOTE_SIZE / 2;
  const x = Math.min(Math.max(at.x, bounds.left + half), bounds.right - half);
  const y = Math.min(Math.max(at.y, bounds.bottom + half), bounds.top - half);
  const annotation = baseAnnotation('note', context, { left: x - half, bottom: y - half, right: x + half, top: y + half });
  annotation.contents = contents;
  return annotation;
}

/** 텍스트 박스를 만듭니다. 줄 목록은 호출자가 상자 너비에 맞춰 나눈 값입니다. */
export function buildFreeText(context: DraftContext, rect: PdfRect, contents: string, lines: readonly string[]): Annotation {
  const annotation = baseAnnotation('freeText', context, { ...rect });
  annotation.contents = contents;
  annotation.textLines = [...lines];
  return annotation;
}
