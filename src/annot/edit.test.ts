import { describe, expect, it } from 'vitest';

import type { AnnotStyle, Annotation } from '../ipc';
import { BOX_HANDLES, editCapabilities, handlePosition, moveAnnotation, moveAnnotations, resizeAnnotation, resizeRect } from './edit';
import { buildBox, buildFreeText, buildInk, buildLine, buildMarkup, buildNote, MIN_SIZE_PT, type DraftContext } from './geometry';

const STYLE: AnnotStyle = { color: '#000000', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 10 };
const CONTEXT: DraftContext = { id: 'x', page: 0, style: STYLE, now: '' };
const PAGE = { left: 0, bottom: 0, right: 595, top: 842 };
const BASE = { bounds: PAGE, constrain: false };

describe('editCapabilities', () => {
  it('종류별로 이동·조절점을 정합니다', () => {
    expect(editCapabilities(buildMarkup('highlight', CONTEXT, [{ left: 0, bottom: 0, right: 1, top: 1 }]))).toEqual({
      move: false,
      handles: [],
    });
    expect(editCapabilities(buildNote(CONTEXT, { x: 50, y: 50 }, PAGE))).toEqual({ move: true, handles: [] });
    expect(editCapabilities(buildLine('arrow', CONTEXT, { x: 0, y: 0 }, { x: 9, y: 9 })).handles).toEqual(['start', 'end']);
    expect(editCapabilities(buildInk(CONTEXT, [[{ x: 0, y: 0 }]])).handles).toEqual(['nw', 'ne', 'se', 'sw']);
    expect(editCapabilities(buildBox('circle', CONTEXT, { x: 0, y: 0 }, { x: 9, y: 9 })).handles).toEqual(BOX_HANDLES);
    const foreign: Annotation = { ...buildBox('square', CONTEXT, { x: 0, y: 0 }, { x: 9, y: 9 }), foreign: true };
    expect(editCapabilities(foreign)).toEqual({ move: false, handles: [] });
  });

  it('자유 형광펜은 옮길 수만 있고 크기는 바꾸지 않습니다', () => {
    const marker = buildInk(CONTEXT, [[{ x: 10, y: 10 }, { x: 20, y: 30 }]], 'marker');
    expect(editCapabilities(marker)).toEqual({ move: true, handles: [] });
    expect(moveAnnotation(marker, 5, 5, PAGE).points).toEqual([[{ x: 15, y: 15 }, { x: 25, y: 35 }]]);
    expect(resizeAnnotation(marker, 'ne', { x: 100, y: 100 }, BASE)).toBe(marker);
  });

  it('조절점 위치는 rect 모서리·변 가운데, 선은 끝점입니다', () => {
    const box = buildBox('square', CONTEXT, { x: 10, y: 20 }, { x: 30, y: 60 });
    expect(handlePosition(box, 'nw')).toEqual({ x: 10, y: 60 });
    expect(handlePosition(box, 'e')).toEqual({ x: 30, y: 40 });
    const line = buildLine('line', CONTEXT, { x: 5, y: 6 }, { x: 7, y: 8 });
    expect(handlePosition(line, 'end')).toEqual({ x: 7, y: 8 });
  });
});

describe('moveAnnotation', () => {
  it('모든 좌표를 같이 옮기고 쪽 경계에서 멈춥니다', () => {
    const ink = buildInk(CONTEXT, [
      [
        { x: 10, y: 10 },
        { x: 20, y: 30 },
      ],
    ]);
    const moved = moveAnnotation(ink, 5, -100, PAGE);
    expect(moved.rect).toEqual({ left: 15, bottom: 0, right: 25, top: 20 });
    expect(moved.points[0]![0]).toEqual({ x: 15, y: 0 });
    const area = buildBox('areaHighlight', CONTEXT, { x: 580, y: 10 }, { x: 590, y: 20 });
    const pushed = moveAnnotation(area, 50, 0, PAGE);
    expect(pushed.rect.right).toBe(595);
    expect(pushed.quads[0]).toEqual(pushed.rect);
  });

  it('텍스트 형광펜류는 옮기지 않습니다', () => {
    const markup = buildMarkup('underline', CONTEXT, [{ left: 0, bottom: 0, right: 10, top: 10 }]);
    expect(moveAnnotation(markup, 10, 10, PAGE)).toBe(markup);
  });
});

describe('moveAnnotations', () => {
  it('묶음 전체가 쪽 안에 머물도록 이동량을 한 번만 줄여 서로의 간격을 지킵니다', () => {
    const left = buildBox('square', { ...CONTEXT, id: 'a' }, { x: 10, y: 100 }, { x: 30, y: 120 });
    const right = buildBox('square', { ...CONTEXT, id: 'b' }, { x: 560, y: 100 }, { x: 580, y: 120 });
    // 오른쪽 주석은 15pt 만 더 갈 수 있으므로 둘 다 15pt 만 옮깁니다(왼쪽만 50pt 가지 않음).
    const [movedLeft, movedRight] = moveAnnotations([left, right], 50, 0, PAGE);
    expect(movedLeft?.rect.left).toBe(25);
    expect(movedRight?.rect.right).toBe(595);
  });

  it('옮길 수 없는 종류는 그대로 두고 나머지만 옮기며, 순서를 지킵니다', () => {
    const markup = buildMarkup('highlight', { ...CONTEXT, id: 'm' }, [{ left: 590, bottom: 0, right: 595, top: 10 }]);
    const note = buildNote({ ...CONTEXT, id: 'n' }, { x: 100, y: 100 }, PAGE);
    const moved = moveAnnotations([markup, note], 20, 0, PAGE);
    // 글자 표시가 쪽 끝에 있어도 이동량을 줄이지 않습니다(옮길 수 있는 것만 경계를 봄).
    expect(moved[0]).toBe(markup);
    expect(moved[1]?.rect.left).toBe(note.rect.left + 20);
    expect(moveAnnotations([markup], 20, 0, PAGE)).toEqual([markup]);
  });
});

describe('resizeRect', () => {
  const rect = { left: 100, bottom: 100, right: 200, top: 150 };

  it('반대쪽은 고정하고 최소 크기보다 작아지거나 뒤집히지 않습니다', () => {
    expect(resizeRect(rect, 'e', { x: 300, y: 0 }, PAGE, false)).toEqual({ ...rect, right: 300 });
    expect(resizeRect(rect, 'n', { x: 0, y: 50 }, PAGE, false)).toEqual({ ...rect, top: 100 + MIN_SIZE_PT });
    expect(resizeRect(rect, 'sw', { x: 150, y: 120 }, PAGE, false)).toEqual({ left: 150, bottom: 120, right: 200, top: 150 });
  });

  it('쪽 경계 밖으로는 늘어나지 않습니다', () => {
    expect(resizeRect(rect, 'ne', { x: 900, y: 900 }, PAGE, false)).toEqual({ left: 100, bottom: 100, right: 595, top: 842 });
  });

  it('Shift 로 모서리를 끌면 비율을 유지합니다(쪽 경계·최소 크기 포함)', () => {
    const square = resizeRect(rect, 'ne', { x: 400, y: 160 }, PAGE, true);
    expect(square.right - square.left).toBeCloseTo(300, 9);
    expect(square.top - square.bottom).toBeCloseTo(150, 9);
    const limited = resizeRect(rect, 'ne', { x: 2000, y: 2000 }, PAGE, true);
    expect((limited.right - limited.left) / (limited.top - limited.bottom)).toBeCloseTo(2, 9);
    expect(limited.right).toBeLessThanOrEqual(595 + 1e-9);
    const tiny = resizeRect(rect, 'sw', { x: 199, y: 149 }, PAGE, true);
    expect(tiny.top - tiny.bottom).toBeCloseTo(MIN_SIZE_PT, 9);
  });
});

describe('resizeAnnotation', () => {
  it('선 끝점을 옮기고 Shift 면 45도로 고정하며 너무 짧아지면 무시합니다', () => {
    const line = buildLine('line', CONTEXT, { x: 100, y: 100 }, { x: 200, y: 100 });
    const moved = resizeAnnotation(line, 'end', { x: 150, y: 210 }, BASE);
    expect(moved.points[0]).toEqual([
      { x: 100, y: 100 },
      { x: 150, y: 210 },
    ]);
    expect(moved.rect).toEqual({ left: 100, bottom: 100, right: 150, top: 210 });
    // (20, 110) 은 79.7° → 90° 로 고정, (50, 110) 은 65.6° → 45° 로 고정됩니다.
    const snapped = resizeAnnotation(line, 'end', { x: 120, y: 210 }, { ...BASE, constrain: true });
    expect(snapped.points[0]![1]!.x).toBeCloseTo(100, 9);
    const diagonal = resizeAnnotation(line, 'end', { x: 150, y: 210 }, { ...BASE, constrain: true });
    const end = diagonal.points[0]![1]!;
    expect(end.x - 100).toBeCloseTo(end.y - 100, 9);
    expect(resizeAnnotation(line, 'start', { x: 199, y: 101 }, BASE)).toBe(line);
  });

  it('펜은 반대쪽 모서리를 고정점으로 같은 비율로 늘립니다', () => {
    const ink = buildInk(CONTEXT, [
      [
        { x: 100, y: 100 },
        { x: 140, y: 120 },
      ],
    ]);
    const scaled = resizeAnnotation(ink, 'ne', { x: 180, y: 130 }, BASE);
    // 폭 40 → 80(2배), 높이 20 → 40
    expect(scaled.points[0]).toEqual([
      { x: 100, y: 100 },
      { x: 180, y: 140 },
    ]);
    const shrunk = resizeAnnotation(ink, 'sw', { x: 139, y: 119.9 }, BASE);
    expect(shrunk.rect.right - shrunk.rect.left).toBeCloseTo(MIN_SIZE_PT, 9);
  });

  it('텍스트 박스는 너비를 바꾸면 줄을 다시 나누고 글이 다 들어가게 높이를 늘립니다', () => {
    const box = buildFreeText(CONTEXT, { left: 100, bottom: 700, right: 300, top: 720 }, 'a b c d', ['a b c d']);
    const relayout = (contents: string, width: number) => {
      const lines = width < 100 ? contents.split(' ') : [contents];
      return { lines, height: lines.length * 12 + 8 };
    };
    const narrow = resizeAnnotation(box, 'e', { x: 150, y: 0 }, { ...BASE, relayout });
    expect(narrow.textLines).toEqual(['a', 'b', 'c', 'd']);
    expect(narrow.rect).toEqual({ left: 100, bottom: 720 - 56, right: 150, top: 720 });
    // 쪽 아래로 넘치면 위로 올립니다.
    const low = buildFreeText(CONTEXT, { left: 100, bottom: 10, right: 300, top: 30 }, 'a b c d', ['a b c d']);
    const lifted = resizeAnnotation(low, 'e', { x: 150, y: 0 }, { ...BASE, relayout });
    expect(lifted.rect.bottom).toBe(0);
    expect(lifted.rect.top).toBe(56);
  });

  it('영역 형광펜은 쿼드도 함께 바뀌고, 맞지 않는 조절점은 무시합니다', () => {
    const area = buildBox('areaHighlight', CONTEXT, { x: 0, y: 0 }, { x: 50, y: 50 });
    const resized = resizeAnnotation(area, 'se', { x: 80, y: 10 }, BASE);
    expect(resized.quads).toEqual([resized.rect]);
    expect(resizeAnnotation(area, 'start', { x: 1, y: 1 }, BASE)).toBe(area);
  });
});
