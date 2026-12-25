// 선택한 주석의 이동·크기 조절 계산입니다(DOM 없음). 좌표는 PDF pt 이고 쪽 경계(CropBox) 안으로 자릅니다.
//
// 종류별 편집 방식(판단):
// - 텍스트 형광펜·밑줄·취소선: 글자에 붙은 표시라 옮기거나 크기를 바꾸지 않습니다(선택·속성 변경·삭제만).
// - 메모: 아이콘 크기가 20×20pt 로 정해져 있어 이동만 합니다.
// - 자유 형광펜: 이동만 합니다.
// - 사각형·타원·영역 형광펜·텍스트 박스: 8방향 조절점. Shift 로 모서리를 끌면 가로세로 비율을 유지합니다.
// - 선·화살표: 양 끝점. Shift 로 반대쪽 끝점 기준 45도 단위로 고정합니다.
// - 펜: 네 모서리로 전체를 같은 비율로 늘리고 줄입니다(선 굵기는 그대로).
import type { Annotation, PdfPoint, PdfRect } from '../ipc';
import {
  boundsOfPoints,
  clampPoint,
  constrain45,
  distance,
  MIN_SIZE_PT,
  rectHeight,
  rectWidth,
  unionRects,
} from './geometry';

/** 조절점 이름입니다. 방향은 PDF 공간 기준(n = 위쪽 = y 가 큰 쪽)입니다. */
export type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'start' | 'end';

/** 상자 조절점 8개입니다. */
export const BOX_HANDLES: readonly HandleId[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
/** 모서리 조절점 4개입니다. */
export const CORNER_HANDLES: readonly HandleId[] = ['nw', 'ne', 'se', 'sw'];

/** 종류별로 할 수 있는 편집입니다. */
export interface EditCapabilities {
  move: boolean;
  handles: readonly HandleId[];
}

/** 텍스트 박스 너비가 바뀌었을 때 줄을 다시 나누는 함수입니다. 줄 목록과 필요한 상자 높이(pt)를 돌려줍니다. */
export type TextRelayout = (contents: string, width: number, fontSize: number) => { lines: string[]; height: number };

/** 크기 조절 옵션입니다. */
export interface ResizeOptions {
  bounds: PdfRect;
  /** Shift: 상자는 비율 유지, 선은 45도 고정입니다. */
  constrain: boolean;
  minSize?: number;
  /** 텍스트 박스에만 씁니다. */
  relayout?: TextRelayout;
}

/** 주석 종류별 편집 가능 범위입니다. 남의 주석은 아무것도 못 합니다. */
export function editCapabilities(annotation: Annotation): EditCapabilities {
  if (annotation.foreign) return { move: false, handles: [] };
  switch (annotation.kind) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
      return { move: false, handles: [] };
    case 'note':
    case 'marker':
      return { move: true, handles: [] };
    case 'line':
    case 'arrow':
      return { move: true, handles: ['start', 'end'] };
    case 'ink':
      return { move: true, handles: CORNER_HANDLES };
    case 'areaHighlight':
    case 'square':
    case 'circle':
    case 'freeText':
      return { move: true, handles: BOX_HANDLES };
  }
}

/** 조절점의 PDF 좌표입니다. 선·화살표는 끝점, 나머지는 `rect` 의 모서리·변 가운데입니다. */
export function handlePosition(annotation: Annotation, handle: HandleId): PdfPoint {
  const stroke = annotation.points[0] ?? [];
  if (handle === 'start') return { ...(stroke[0] ?? { x: annotation.rect.left, y: annotation.rect.bottom }) };
  if (handle === 'end') return { ...(stroke[stroke.length - 1] ?? { x: annotation.rect.right, y: annotation.rect.top }) };
  const r = annotation.rect;
  const cx = (r.left + r.right) / 2;
  const cy = (r.bottom + r.top) / 2;
  const x = handle.includes('w') ? r.left : handle.includes('e') ? r.right : cx;
  const y = handle.includes('n') ? r.top : handle.includes('s') ? r.bottom : cy;
  return { x, y };
}

/** 점을 옮긴 사본입니다. */
function shift(point: PdfPoint, dx: number, dy: number): PdfPoint {
  return { x: point.x + dx, y: point.y + dy };
}

/** 사각형을 옮긴 사본입니다. */
function shiftRect(rect: PdfRect, dx: number, dy: number): PdfRect {
  return { left: rect.left + dx, bottom: rect.bottom + dy, right: rect.right + dx, top: rect.top + dy };
}

/**
 * 사각형 `r` 을 `(dx, dy)` 만큼 옮길 때 쪽 밖으로 나가지 않는 이동량입니다.
 * 쪽보다 큰 축은 계산이 뒤집히므로 그 축은 움직이지 않습니다.
 */
function clampDelta(r: PdfRect, dx: number, dy: number, bounds: PdfRect): { mx: number; my: number } {
  const clampedDx = Math.min(Math.max(dx, bounds.left - r.left), bounds.right - r.right);
  const clampedDy = Math.min(Math.max(dy, bounds.bottom - r.bottom), bounds.top - r.top);
  return {
    mx: bounds.left - r.left <= bounds.right - r.right ? clampedDx : 0,
    my: bounds.bottom - r.bottom <= bounds.top - r.top ? clampedDy : 0,
  };
}

/**
 * 주석을 `(dx, dy)` 만큼 옮깁니다. 주석 위치(rect)가 쪽 밖으로 나가지 않도록 이동량을 줄입니다.
 * 옮길 수 없는 종류면 그대로 돌려줍니다.
 */
export function moveAnnotation(annotation: Annotation, dx: number, dy: number, bounds: PdfRect): Annotation {
  if (!editCapabilities(annotation).move) return annotation;
  const r = annotation.rect;
  const { mx, my } = clampDelta(r, dx, dy, bounds);
  if (mx === 0 && my === 0) return annotation;
  return {
    ...annotation,
    rect: shiftRect(r, mx, my),
    quads: annotation.quads.map((quad) => shiftRect(quad, mx, my)),
    points: annotation.points.map((stroke) => stroke.map((point) => shift(point, mx, my))),
  };
}

/**
 * 여러 주석을 같은 거리만큼 함께 옮깁니다(여러 선택의 끌기·방향키). 입력 순서대로 돌려줍니다.
 * 옮길 수 있는 주석들을 감싸는 사각형이 쪽 밖으로 나가지 않도록 이동량을 한 번만 줄이므로,
 * 가장자리에 닿아도 묶음의 모양이 흐트러지지 않습니다. 옮길 수 없는 종류(글자 표시 등)는 그대로입니다.
 */
export function moveAnnotations(annotations: readonly Annotation[], dx: number, dy: number, bounds: PdfRect): Annotation[] {
  const movable = annotations.filter((annotation) => editCapabilities(annotation).move);
  if (movable.length === 0) return [...annotations];
  const { mx, my } = clampDelta(unionRects(movable.map((annotation) => annotation.rect)), dx, dy, bounds);
  // 묶음 사각형이 쪽 안에 머무르면 각 주석도 쪽 안이므로 moveAnnotation 이 이동량을 더 줄이지 않습니다.
  return annotations.map((annotation) => moveAnnotation(annotation, mx, my, bounds));
}

/**
 * 상자 하나를 조절점으로 바꿉니다. 반대쪽 변·모서리는 고정이고, 최소 크기보다 작아지거나 뒤집히지 않습니다.
 * `keepAspect` 면 모서리 조절점에서 원래 비율을 유지합니다.
 */
export function resizeRect(
  rect: PdfRect,
  handle: HandleId,
  point: PdfPoint,
  bounds: PdfRect,
  keepAspect: boolean,
  minSize = MIN_SIZE_PT,
): PdfRect {
  const p = clampPoint(point, bounds);
  let { left, bottom, right, top } = rect;
  if (handle.includes('w')) left = Math.min(p.x, right - minSize);
  if (handle.includes('e')) right = Math.max(p.x, left + minSize);
  if (handle.includes('s')) bottom = Math.min(p.y, top - minSize);
  if (handle.includes('n')) top = Math.max(p.y, bottom + minSize);

  const isCorner = handle.length === 2;
  if (keepAspect && isCorner && rectWidth(rect) > 0 && rectHeight(rect) > 0) {
    const fixedX = handle.includes('w') ? rect.right : rect.left;
    const fixedY = handle.includes('s') ? rect.top : rect.bottom;
    const sx = handle.includes('w') ? -1 : 1;
    const sy = handle.includes('s') ? -1 : 1;
    const w0 = rectWidth(rect);
    const h0 = rectHeight(rect);
    let scale = Math.max((right - left) / w0, (top - bottom) / h0);
    // 쪽 경계 안에 들어가도록 줄이고, 최소 크기보다는 크게 둡니다.
    const roomX = sx > 0 ? bounds.right - fixedX : fixedX - bounds.left;
    const roomY = sy > 0 ? bounds.top - fixedY : fixedY - bounds.bottom;
    scale = Math.min(scale, roomX / w0, roomY / h0);
    scale = Math.max(scale, minSize / Math.min(w0, h0));
    const w = w0 * scale;
    const h = h0 * scale;
    left = sx > 0 ? fixedX : fixedX - w;
    right = sx > 0 ? fixedX + w : fixedX;
    bottom = sy > 0 ? fixedY : fixedY - h;
    top = sy > 0 ? fixedY + h : fixedY;
  }
  return { left, bottom, right, top };
}

/**
 * 텍스트 박스 상자를 바꾼 뒤 줄을 다시 나눕니다. 높이는 글이 다 들어가는 높이 이상으로 두고,
 * 늘어난 만큼 아래로 넓히되 쪽 밖으로 나가면 위로 올립니다.
 */
function fitTextBox(annotation: Annotation, rect: PdfRect, bounds: PdfRect, relayout: TextRelayout): Annotation {
  const { lines, height } = relayout(annotation.contents, rectWidth(rect), annotation.style.fontSize);
  let { left, right, top } = rect;
  const boxHeight = Math.max(rectHeight(rect), height);
  let bottom = top - boxHeight;
  if (bottom < bounds.bottom) {
    const lift = Math.min(bounds.bottom - bottom, Math.max(0, bounds.top - top));
    top += lift;
    bottom += lift;
  }
  left = Math.max(left, bounds.left);
  right = Math.min(right, bounds.right);
  return { ...annotation, rect: { left, bottom, right, top }, textLines: lines };
}

/**
 * 조절점으로 크기를 바꿉니다. 종류에 맞지 않는 조절점이면 그대로 돌려줍니다.
 * - 상자류: `resizeRect`(영역 형광펜은 쿼드도 같은 값, 텍스트 박스는 줄을 다시 나눔)
 * - 선·화살표: 끝점 이동(Shift 45도), 최소 길이보다 짧아지면 바꾸지 않음
 * - 펜: 반대쪽 모서리 기준 같은 비율로 모든 점을 늘리고 줄임
 */
export function resizeAnnotation(
  annotation: Annotation,
  handle: HandleId,
  point: PdfPoint,
  options: ResizeOptions,
): Annotation {
  if (!editCapabilities(annotation).handles.includes(handle)) return annotation;
  const minSize = options.minSize ?? MIN_SIZE_PT;
  const { bounds } = options;

  switch (annotation.kind) {
    case 'line':
    case 'arrow': {
      const stroke = annotation.points[0];
      if (!stroke || stroke.length < 2) return annotation;
      const start = stroke[0]!;
      const end = stroke[stroke.length - 1]!;
      const fixed = handle === 'start' ? end : start;
      const moved = options.constrain ? constrain45(fixed, point, bounds) : clampPoint(point, bounds);
      if (distance(fixed, moved) < minSize) return annotation;
      const next = handle === 'start' ? [moved, end] : [start, moved];
      return { ...annotation, points: [next], rect: boundsOfPoints(next) };
    }
    case 'ink':
      return scaleInk(annotation, handle, point, bounds, minSize);
    case 'areaHighlight': {
      const rect = resizeRect(annotation.rect, handle, point, bounds, options.constrain, minSize);
      return { ...annotation, rect, quads: [{ ...rect }] };
    }
    case 'freeText': {
      const rect = resizeRect(annotation.rect, handle, point, bounds, options.constrain, minSize);
      return options.relayout ? fitTextBox(annotation, rect, bounds, options.relayout) : { ...annotation, rect };
    }
    case 'square':
    case 'circle':
      return { ...annotation, rect: resizeRect(annotation.rect, handle, point, bounds, options.constrain, minSize) };
    default:
      return annotation;
  }
}

/** 펜 주석을 모서리 조절점으로 같은 비율 조절합니다. 반대쪽 모서리가 고정점입니다. */
function scaleInk(annotation: Annotation, handle: HandleId, point: PdfPoint, bounds: PdfRect, minSize: number): Annotation {
  const box = boundsOfPoints(annotation.points.flat());
  const w0 = rectWidth(box);
  const h0 = rectHeight(box);
  const longest = Math.max(w0, h0);
  if (longest <= 0) return annotation;
  const fixedX = handle.includes('w') ? box.right : box.left;
  const fixedY = handle.includes('s') ? box.top : box.bottom;
  const sx = handle.includes('w') ? -1 : 1;
  const sy = handle.includes('s') ? -1 : 1;
  const p = clampPoint(point, bounds);
  // 뒤집히지 않도록 고정점에서 조절점 방향으로의 거리만 봅니다.
  const reachX = Math.max(0, sx * (p.x - fixedX));
  const reachY = Math.max(0, sy * (p.y - fixedY));
  let scale = Math.max(w0 > 0 ? reachX / w0 : 0, h0 > 0 ? reachY / h0 : 0);
  const roomX = sx > 0 ? bounds.right - fixedX : fixedX - bounds.left;
  const roomY = sy > 0 ? bounds.top - fixedY : fixedY - bounds.bottom;
  if (w0 > 0) scale = Math.min(scale, roomX / w0);
  if (h0 > 0) scale = Math.min(scale, roomY / h0);
  scale = Math.max(scale, minSize / longest);
  const points = annotation.points.map((stroke) =>
    stroke.map((pt) => ({ x: fixedX + (pt.x - fixedX) * scale, y: fixedY + (pt.y - fixedY) * scale })),
  );
  return { ...annotation, points, rect: boundsOfPoints(points.flat()) };
}

/** 텍스트 형광펜류의 `rect` 를 쿼드 합집합으로 다시 맞춥니다(쿼드를 직접 바꾼 경우). */
export function refreshMarkupRect(annotation: Annotation): Annotation {
  return annotation.quads.length > 0 ? { ...annotation, rect: unionRects(annotation.quads) } : annotation;
}

/** 수정 시각을 지금으로 바꾼 사본입니다. */
export function touchModified(annotation: Annotation, now: string): Annotation {
  return { ...annotation, modified: now };
}
