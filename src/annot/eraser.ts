// 지우개의 닿음 판정과 지울 연산 만들기입니다(DOM 없음). 좌표는 PDF pt 입니다.
//
// - 지우개 자취는 포인터 표본 사이를 잇는 선분들이고, 각 선분을 반지름의 절반 간격으로 나눈 점마다 판정합니다.
//   빠르게 끌어 표본 사이가 벌어져도 그 사이의 주석을 놓치지 않습니다.
// - 펜(`ink`)은 획 단위로 지웁니다. 닿은 획만 빼고, 남은 획이 없으면 주석을 지웁니다.
//   그 밖의 종류는 선택 판정(`hitAnnotation`)과 같은 규칙으로 닿으면 주석 전체를 지웁니다
//   (채움 없는 도형은 테두리, 텍스트 상자·메모는 상자 안).
// - 남의 주석(`foreign`)은 지우지 않습니다.
import type { AnnotOp, Annotation, PdfPoint } from '../ipc';
import { boundsOfPoints, distance, insetRect, rectFromCorners, rectsIntersect, visualBounds } from './geometry';
import { distanceToPolyline, hitAnnotation } from './hit-test';

/** 지우개 반지름(CSS 픽셀)입니다. 확대와 무관하게 화면에서 같은 크기이고, 판정할 때 배율로 pt 로 바꿉니다. */
export const ERASER_RADIUS_PX = 8;

/** 한 주석에서 지울 부분입니다. 'all' 은 주석 전체, 집합은 지울 펜 획 번호들입니다. */
export type EraseMark = 'all' | ReadonlySet<number>;

/** 지우개 끌기 한 번에 모은 지울 대상입니다(주석 id → 지울 부분). */
export type EraseMarks = ReadonlyMap<string, EraseMark>;

/** 아무것도 지우지 않은 상태입니다. */
export const NO_ERASE_MARKS: EraseMarks = new Map();

/** 선분을 `step` 이하 간격의 점들로 나눕니다(양 끝 포함). 길이가 0 이면 점 하나입니다. */
export function sampleSegment(from: PdfPoint, to: PdfPoint, step: number): PdfPoint[] {
  const length = distance(from, to);
  const count = step > 0 ? Math.ceil(length / step) : 0;
  if (count === 0) return [{ ...from }];
  const points: PdfPoint[] = [];
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    points.push({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t });
  }
  return points;
}

/** 펜 주석에서 표본 점들이 닿은 획 번호입니다(이미 지울 획은 다시 보지 않음). */
function touchedStrokes(annotation: Annotation, samples: readonly PdfPoint[], radius: number, skip: ReadonlySet<number>): number[] {
  const reach = radius + annotation.style.strokeWidth / 2;
  const touched: number[] = [];
  annotation.points.forEach((stroke, index) => {
    if (skip.has(index)) return;
    if (samples.some((point) => distanceToPolyline(point, stroke) <= reach)) touched.push(index);
  });
  return touched;
}

/**
 * 지우개 자취 한 구간(`from` → `to`, 반지름 `radius` pt)이 닿은 대상을 `marks` 에 더한 새 표를 돌려줍니다.
 * 새로 닿은 것이 없으면 `marks` 를 그대로 돌려주므로, 호출자는 참조 비교로 다시 그릴지 정할 수 있습니다.
 * 클릭(제자리)은 `from` 과 `to` 를 같은 점으로 넘깁니다.
 */
export function eraseAlong(
  annotations: readonly Annotation[],
  marks: EraseMarks,
  from: PdfPoint,
  to: PdfPoint,
  radius: number,
): EraseMarks {
  const reachBox = insetRect(rectFromCorners(from, to), -radius);
  let samples: PdfPoint[] | null = null;
  let next: Map<string, EraseMark> | null = null;

  for (const annotation of annotations) {
    const current = marks.get(annotation.id);
    if (annotation.foreign || current === 'all') continue;
    // 자취의 경계 상자와 멀리 떨어진 주석은 점 판정을 건너뜁니다.
    if (!rectsIntersect(visualBounds(annotation), reachBox)) continue;
    samples ??= sampleSegment(from, to, radius / 2);

    let mark: EraseMark | null = null;
    if (annotation.kind === 'ink' || annotation.kind === 'marker') {
      const already = current ?? new Set<number>();
      const touched = touchedStrokes(annotation, samples, radius, already);
      if (touched.length === 0) continue;
      const strokes = new Set([...already, ...touched]);
      mark = strokes.size >= annotation.points.length ? 'all' : strokes;
    } else if (samples.some((point) => hitAnnotation(annotation, point, radius))) {
      mark = 'all';
    }
    if (!mark) continue;
    next ??= new Map(marks);
    next.set(annotation.id, mark);
  }
  return next ?? marks;
}

/** 펜 주석의 획을 지울 표에 따라 남길 것과 지울 것으로 나눕니다. */
function splitStrokes(annotation: Annotation, strokes: ReadonlySet<number>) {
  const kept: PdfPoint[][] = [];
  const erased: PdfPoint[][] = [];
  annotation.points.forEach((stroke, index) => (strokes.has(index) ? erased : kept).push(stroke));
  return { kept, erased };
}

/**
 * 지우는 중 보여 줄 모습입니다. `kept` 는 그대로 그릴 부분(없으면 null), `erased` 는 흐리게 그릴 부분입니다.
 * 표에 없는 주석은 그대로 남습니다.
 */
export function erasePreview(annotation: Annotation, marks: EraseMarks): { kept: Annotation | null; erased: Annotation | null } {
  const mark = marks.get(annotation.id);
  if (!mark) return { kept: annotation, erased: null };
  if (mark === 'all') return { kept: null, erased: annotation };
  const { kept, erased } = splitStrokes(annotation, mark);
  return { kept: { ...annotation, points: kept }, erased: { ...annotation, points: erased } };
}

/**
 * 지울 표를 주석 연산으로 바꿉니다. 손을 뗄 때 이 연산을 한 번에 commit 하면 실행 취소 한 단계입니다.
 * - 'all' 이거나 펜의 모든 획: delete
 * - 펜의 일부 획: 남은 획과 그 경계로 update
 * 표가 가리키는 주석이 목록에 없으면(그사이 지워짐) 건너뜁니다.
 */
export function eraseOps(annotations: readonly Annotation[], marks: EraseMarks): AnnotOp[] {
  const ops: AnnotOp[] = [];
  if (marks.size === 0) return ops;
  for (const annotation of annotations) {
    const mark = marks.get(annotation.id);
    if (!mark || annotation.foreign) continue;
    const kept = mark === 'all' ? [] : splitStrokes(annotation, mark).kept;
    if (kept.length === 0) {
      ops.push({ type: 'delete', id: annotation.id, page: annotation.page });
    } else {
      ops.push({ type: 'update', annotation: { ...annotation, points: kept, rect: boundsOfPoints(kept.flat()) } });
    }
  }
  return ops;
}
