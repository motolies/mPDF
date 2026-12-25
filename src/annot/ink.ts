// 펜 획의 점 솎기와 부드럽게 만들기입니다(DOM 없음). 좌표는 PDF pt 입니다.
//
// 저장 결과(PDFium Ink 외형)는 점을 직선으로 잇습니다. 그래서 화면에서만 곡선으로 그리면 저장 뒤 모양이
// 달라집니다. 대신 솎은 점 사이를 Catmull-Rom 곡선으로 메워 "부드러운 점 목록"을 저장하고,
// 화면과 저장 결과가 같은 꺾은선을 그리게 합니다.
import type { PdfPoint } from '../ipc';

/** 획 처리 기준값입니다. 길이는 화면 CSS 픽셀 기준이며 호출자가 배율로 나눠 pt 로 넘깁니다. */
export interface StrokeOptions {
  /** 이보다 가까운 연속 점은 버립니다(pt). */
  minDistance: number;
  /** 직선 근사 허용 오차(pt)입니다. 클수록 점이 줄어듭니다. */
  tolerance: number;
  /** 부드럽게 메울 때 한 조각의 최대 길이(pt)입니다. */
  smoothStep: number;
  /** 한 구간에 끼워 넣을 최대 점 수입니다. */
  maxInsert: number;
}

/** 화면 배율에 맞춘 기본 기준값입니다(100% 에서 0.75px 간격, 0.5px 오차, 4px 조각). */
export function strokeOptionsForScale(scale: number): StrokeOptions {
  const px = 1 / Math.max(scale, 1e-6);
  return { minDistance: 0.75 * px, tolerance: 0.5 * px, smoothStep: 4 * px, maxInsert: 8 };
}

/** 앞 점과 `minDistance` 보다 가까운 점을 버립니다. 마지막 점은 항상 남깁니다. */
export function dedupePoints(points: readonly PdfPoint[], minDistance: number): PdfPoint[] {
  if (points.length <= 2) return points.map((point) => ({ ...point }));
  const result: PdfPoint[] = [{ ...points[0]! }];
  for (let i = 1; i < points.length - 1; i += 1) {
    const point = points[i]!;
    const last = result[result.length - 1]!;
    if (Math.hypot(point.x - last.x, point.y - last.y) >= minDistance) result.push({ ...point });
  }
  const end = points[points.length - 1]!;
  const last = result[result.length - 1]!;
  if (result.length > 1 && Math.hypot(end.x - last.x, end.y - last.y) < minDistance) result.pop();
  result.push({ ...end });
  return result;
}

/** 점에서 선분까지의 거리입니다. */
function distanceToSegment(point: PdfPoint, a: PdfPoint, b: PdfPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return Math.hypot(point.x - a.x, point.y - a.y);
  const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

/**
 * Ramer–Douglas–Peucker 단순화입니다. 원래 경로에서 `tolerance` 이상 벗어나지 않는 최소 점만 남깁니다.
 * 재귀 대신 스택을 써서 긴 획에서도 호출 깊이가 늘지 않습니다.
 */
export function simplifyPoints(points: readonly PdfPoint[], tolerance: number): PdfPoint[] {
  if (points.length <= 2) return points.map((point) => ({ ...point }));
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop()!;
    let maxDistance = -1;
    let index = -1;
    for (let i = first + 1; i < last; i += 1) {
      const d = distanceToSegment(points[i]!, points[first]!, points[last]!);
      if (d > maxDistance) {
        maxDistance = d;
        index = i;
      }
    }
    if (index >= 0 && maxDistance > tolerance) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  const result: PdfPoint[] = [];
  for (let i = 0; i < points.length; i += 1) if (keep[i]) result.push({ ...points[i]! });
  return result;
}

/**
 * 점 사이를 Catmull-Rom 곡선(균일 매개변수)으로 메웁니다. 원래 점은 모두 그대로 지납니다.
 * 구간마다 `smoothStep` 길이 단위로 최대 `maxInsert` 개의 점을 끼워 넣습니다.
 */
export function smoothPoints(points: readonly PdfPoint[], smoothStep: number, maxInsert: number): PdfPoint[] {
  if (points.length <= 2) return points.map((point) => ({ ...point }));
  const result: PdfPoint[] = [{ ...points[0]! }];
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = points[Math.min(points.length - 1, i + 2)]!;
    const length = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const inserts = Math.min(maxInsert, Math.max(0, Math.ceil(length / Math.max(smoothStep, 1e-6)) - 1));
    for (let k = 1; k <= inserts; k += 1) {
      const t = k / (inserts + 1);
      const t2 = t * t;
      const t3 = t2 * t;
      result.push({
        x: 0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
        y: 0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
      });
    }
    result.push({ ...p2 });
  }
  return result;
}

/** 좌표를 소수 둘째 자리(0.01pt)로 줄입니다. 저장 크기를 줄이고 화면·저장 결과 차이는 보이지 않습니다. */
export function roundPoint(point: PdfPoint): PdfPoint {
  return { x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 };
}

/**
 * 포인터로 그린 점 목록을 저장할 획으로 만듭니다: 가까운 점 버리기 → 단순화 → 곡선 메우기 → 반올림.
 * 점이 하나뿐이면(제자리 클릭) 빈 배열을 돌려줘 주석을 만들지 않게 합니다.
 */
export function finishStroke(points: readonly PdfPoint[], options: StrokeOptions): PdfPoint[] {
  const deduped = dedupePoints(points, options.minDistance);
  const first = deduped[0];
  if (!first || deduped.length < 2) return [];
  if (deduped.every((point) => Math.hypot(point.x - first.x, point.y - first.y) < options.minDistance)) return [];
  const simplified = simplifyPoints(deduped, options.tolerance);
  return smoothPoints(simplified, options.smoothStep, options.maxInsert).map(roundPoint);
}
