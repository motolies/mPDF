// PDF 사용자 공간(pt, 좌하단 원점) ↔ 쪽 표시 좌표(CSS 픽셀, 좌상단 원점) 변환을 이 파일 한 곳에서만 처리합니다.
//
// 규칙
// - 화면에 보이는 영역은 CropBox 입니다(백엔드가 CropBox 가 없으면 MediaBox 를 넣어 줍니다).
// - 회전(/Rotate)은 시계 방향 각도입니다. 90·270 이면 표시 폭·높이가 CropBox 의 높이·폭과 바뀝니다.
// - 표시 좌표는 쪽 상자 좌상단을 (0, 0) 으로, 오른쪽·아래로 커집니다. `scale` 1 은 1pt 가 1 CSS 픽셀입니다.
import type { PageInfo, PdfPoint, PdfRect } from '../ipc';

/** 쪽 상자 좌상단 기준 표시 좌표(CSS 픽셀)의 점입니다. */
export interface ViewPoint {
  x: number;
  y: number;
}

/** 쪽 상자 좌상단 기준 표시 좌표(CSS 픽셀)의 사각형입니다. 폭·높이는 0 이상입니다. */
export interface ViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 회전 각도입니다(시계 방향). */
export type PageRotation = PageInfo['rotation'];

/** 변환에 필요한 쪽 정보입니다. `PageInfo` 를 그대로 넘겨도 됩니다. */
export type PageGeometry = Pick<PageInfo, 'rotation' | 'cropBox'>;

/** 한 쪽·한 배율에 묶인 변환기입니다. 같은 쪽에서 여러 번 변환할 때 씁니다. */
export interface PageTransform {
  readonly rotation: PageRotation;
  readonly scale: number;
  /** 쪽 상자의 표시 크기(CSS 픽셀)입니다. */
  readonly width: number;
  readonly height: number;
  toView(point: PdfPoint): ViewPoint;
  toPdf(point: ViewPoint): PdfPoint;
  rectToView(rect: PdfRect): ViewRect;
  rectToPdf(rect: ViewRect): PdfRect;
}

/** CropBox 를 좌·하·우·상 순서가 맞도록 정리한 값입니다. */
interface Box {
  left: number;
  bottom: number;
  width: number;
  height: number;
}

/** 아무 90도 배수 각도를 0·90·180·270 중 하나로 맞춥니다. 90 배수가 아니면 가장 가까운 배수로 맞춥니다. */
export function normalizeRotation(rotation: number): PageRotation {
  const quarter = ((Math.round(rotation / 90) % 4) + 4) % 4;
  return (quarter * 90) as PageRotation;
}

/** 뒤집힌 CropBox(left > right 등)도 받아들이도록 정리합니다. */
function normalizeBox(rect: PdfRect): Box {
  const left = Math.min(rect.left, rect.right);
  const bottom = Math.min(rect.bottom, rect.top);
  return {
    left,
    bottom,
    width: Math.abs(rect.right - rect.left),
    height: Math.abs(rect.top - rect.bottom),
  };
}

/** 회전을 반영한 쪽 표시 크기(pt)를 돌려줍니다. 백엔드의 `PageInfo.size` 와 같은 값이어야 합니다. */
export function displaySizePt(geometry: PageGeometry): { width: number; height: number } {
  const box = normalizeBox(geometry.cropBox);
  const rotation = normalizeRotation(geometry.rotation);
  return rotation === 90 || rotation === 270
    ? { width: box.height, height: box.width }
    : { width: box.width, height: box.height };
}

/**
 * PDF 점을 표시 좌표로 바꿉니다.
 * u·v 는 CropBox 좌하단 기준 pt 거리이고, 회전마다 표시 축에 대응시키는 방법만 다릅니다.
 */
export function pdfToView(geometry: PageGeometry, scale: number, point: PdfPoint): ViewPoint {
  const box = normalizeBox(geometry.cropBox);
  const u = point.x - box.left;
  const v = point.y - box.bottom;
  switch (normalizeRotation(geometry.rotation)) {
    case 0:
      return { x: u * scale, y: (box.height - v) * scale };
    case 90:
      return { x: v * scale, y: u * scale };
    case 180:
      return { x: (box.width - u) * scale, y: v * scale };
    case 270:
      return { x: (box.height - v) * scale, y: (box.width - u) * scale };
  }
}

/** 표시 좌표를 PDF 점으로 바꿉니다. `pdfToView` 의 역변환입니다. */
export function viewToPdf(geometry: PageGeometry, scale: number, point: ViewPoint): PdfPoint {
  const box = normalizeBox(geometry.cropBox);
  const px = point.x / scale;
  const py = point.y / scale;
  let u: number;
  let v: number;
  switch (normalizeRotation(geometry.rotation)) {
    case 0:
      u = px;
      v = box.height - py;
      break;
    case 90:
      u = py;
      v = px;
      break;
    case 180:
      u = box.width - px;
      v = py;
      break;
    case 270:
      u = box.width - py;
      v = box.height - px;
      break;
  }
  return { x: box.left + u, y: box.bottom + v };
}

/** PDF 사각형을 표시 사각형으로 바꿉니다. 두 모서리를 변환한 뒤 최소·최대로 정리합니다. */
export function pdfRectToView(geometry: PageGeometry, scale: number, rect: PdfRect): ViewRect {
  const a = pdfToView(geometry, scale, { x: rect.left, y: rect.bottom });
  const b = pdfToView(geometry, scale, { x: rect.right, y: rect.top });
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

/** 표시 사각형을 PDF 사각형으로 바꿉니다. 두 모서리를 변환한 뒤 좌·하·우·상으로 정리합니다. */
export function viewRectToPdf(geometry: PageGeometry, scale: number, rect: ViewRect): PdfRect {
  const a = viewToPdf(geometry, scale, { x: rect.x, y: rect.y });
  const b = viewToPdf(geometry, scale, { x: rect.x + rect.width, y: rect.y + rect.height });
  return {
    left: Math.min(a.x, b.x),
    bottom: Math.min(a.y, b.y),
    right: Math.max(a.x, b.x),
    top: Math.max(a.y, b.y),
  };
}

/**
 * 보기 회전(시계 방향, 파일은 바꾸지 않음)을 더한 유효 쪽 정보를 만듭니다.
 * `rotation` 에 보기 회전을 더하고 `size` 를 그 회전의 표시 크기로 바꿉니다. 나머지 필드는 파일 값 그대로입니다.
 * 회전이 0 이면 받은 객체를 그대로 돌려줍니다. 결과를 `createPageTransform` 에 넘기면 돌아간 쪽의 표시 좌표가 됩니다.
 */
export function withViewRotation(info: PageInfo, viewRotation: number): PageInfo {
  const extra = normalizeRotation(viewRotation);
  if (extra === 0) return info;
  const rotation = normalizeRotation(info.rotation + extra);
  const swap = extra === 90 || extra === 270;
  return {
    ...info,
    rotation,
    size: swap ? { width: info.size.height, height: info.size.width } : info.size,
  };
}

/** 한 쪽·한 배율의 변환기를 만듭니다. 주석 오버레이·검색 강조가 이 객체를 씁니다. */
export function createPageTransform(geometry: PageGeometry, scale: number): PageTransform {
  const size = displaySizePt(geometry);
  return {
    rotation: normalizeRotation(geometry.rotation),
    scale,
    width: size.width * scale,
    height: size.height * scale,
    toView: (point) => pdfToView(geometry, scale, point),
    toPdf: (point) => viewToPdf(geometry, scale, point),
    rectToView: (rect) => pdfRectToView(geometry, scale, rect),
    rectToPdf: (rect) => viewRectToPdf(geometry, scale, rect),
  };
}
