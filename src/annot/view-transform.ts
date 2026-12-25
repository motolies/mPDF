// 오버레이의 좌표 연결입니다(DOM 없음). 변환 자체는 `src/lib/coords.ts` 만 쓰고,
// 여기서는 그 결과로 SVG 에 걸 아핀 행렬을 만들고 포인터 위치를 PDF 점으로 바꿉니다.
import type { PageInfo, PdfPoint, PdfRect } from '../ipc';
import { createPageTransform, type PageTransform, type ViewPoint, type ViewRect } from '../lib/coords';

/** SVG `matrix(a b c d e f)` 값입니다. 화면 = (a·x + c·y + e, b·x + d·y + f). */
export interface AffineMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

/**
 * PDF → 쪽 표시 좌표(CSS 픽셀) 변환을 아핀 행렬로 나타냅니다.
 * coords 로 세 점(원점, x 단위, y 단위)을 바꿔 행렬 계수를 얻으므로 회전·CropBox 규칙은 coords 한 곳에만 있습니다.
 */
export function pdfToViewMatrix(transform: PageTransform): AffineMatrix {
  const o = transform.toView({ x: 0, y: 0 });
  const ux = transform.toView({ x: 1, y: 0 });
  const uy = transform.toView({ x: 0, y: 1 });
  return { a: ux.x - o.x, b: ux.y - o.y, c: uy.x - o.x, d: uy.y - o.y, e: o.x, f: o.y };
}

/** 행렬을 SVG transform 문자열로 바꿉니다. */
export function matrixToSvg(m: AffineMatrix): string {
  const n = (value: number) => (Math.abs(value) < 1e-12 ? 0 : Number(value.toFixed(6)));
  return `matrix(${n(m.a)} ${n(m.b)} ${n(m.c)} ${n(m.d)} ${n(m.e)} ${n(m.f)})`;
}

/** 행렬을 점에 적용합니다(테스트·조절점 배치용). */
export function applyMatrix(m: AffineMatrix, point: PdfPoint): ViewPoint {
  return { x: m.a * point.x + m.c * point.y + m.e, y: m.b * point.x + m.d * point.y + m.f };
}

/** 오버레이 한 쪽에서 쓰는 좌표 도구 묶음입니다. */
export interface OverlayGeometry {
  transform: PageTransform;
  matrix: AffineMatrix;
  /** 화면 1 CSS 픽셀이 몇 pt 인지(허용 폭·최소 끌기 환산용)입니다. */
  ptPerPx: number;
  /** 쪽 상자 기준 CSS 픽셀 → PDF 점. 쪽 밖은 쪽 가장자리로 자릅니다. */
  viewToPdf(point: ViewPoint): PdfPoint;
  pdfToView(point: PdfPoint): ViewPoint;
  rectToView(rect: PdfRect): ViewRect;
}

/** 쪽 정보와 배율로 좌표 도구를 만듭니다. */
export function createOverlayGeometry(info: PageInfo, scale: number): OverlayGeometry {
  const transform = createPageTransform(info, scale);
  const clampView = (point: ViewPoint): ViewPoint => ({
    x: Math.min(transform.width, Math.max(0, point.x)),
    y: Math.min(transform.height, Math.max(0, point.y)),
  });
  return {
    transform,
    matrix: pdfToViewMatrix(transform),
    ptPerPx: 1 / scale,
    viewToPdf: (point) => transform.toPdf(clampView(point)),
    pdfToView: (point) => transform.toView(point),
    rectToView: (rect) => transform.rectToView(rect),
  };
}
