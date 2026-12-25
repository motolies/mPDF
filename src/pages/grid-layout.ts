// 쪽 개요 격자의 배치 계산입니다. 칸 크기가 모두 같아 위치를 바로 계산하고, 보이는 줄만 그립니다(958쪽에서도 가볍게).
// 끌어서 옮길 때 포인터 위치를 '칸 사이 번호'(넣을 자리)와 표시선 위치로 바꾸는 계산도 여기 둡니다.
import type { PageSize } from '../ipc/types';

/** 썸네일 크기 단계입니다. */
export type ThumbSize = 'small' | 'medium' | 'large';

/** 단계별 썸네일 상자(정사각형) 한 변의 길이(CSS 픽셀)입니다. */
export const THUMB_BOX_SIZES: Readonly<Record<ThumbSize, number>> = { small: 96, medium: 144, large: 208 };

/** 격자 치수 설정입니다. */
export interface GridMetrics {
  /** 썸네일 상자 한 변의 길이입니다. 쪽은 이 정사각형 안에 비율대로 들어갑니다(돌려도 넘치지 않음). */
  box: number;
  /** 상자 아래 쪽 번호 줄의 높이입니다. */
  labelHeight: number;
  /** 칸 사이 간격입니다. */
  gap: number;
  /** 격자 바깥 여백입니다. */
  padding: number;
}

/** 계산한 격자 배치입니다. */
export interface GridLayout {
  count: number;
  columns: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  gap: number;
  padding: number;
  /** 첫 열의 왼쪽 위치입니다(격자를 가운데 둠). */
  left: number;
  /** 전체 높이입니다. */
  totalHeight: number;
}

/** 칸 하나의 위치입니다. */
export interface CellRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 끌어 놓을 자리입니다. `index` 는 칸 사이 번호(0 = 맨 앞, count = 맨 뒤)이고 `line` 은 표시선 위치입니다. */
export interface DropTarget {
  index: number;
  line: { x: number; y: number; height: number };
}

/** 칸 수·화면 너비로 격자 배치를 계산합니다. */
export function computeGridLayout(count: number, viewportWidth: number, metrics: GridMetrics): GridLayout {
  const cellWidth = metrics.box;
  const cellHeight = metrics.box + metrics.labelHeight;
  const available = Math.max(0, viewportWidth - metrics.padding * 2);
  const columns = Math.max(1, Math.floor((available + metrics.gap) / (cellWidth + metrics.gap)));
  const contentWidth = columns * cellWidth + (columns - 1) * metrics.gap;
  const left = Math.max(metrics.padding, Math.floor((viewportWidth - contentWidth) / 2));
  const rows = count > 0 ? Math.ceil(count / columns) : 0;
  const totalHeight = rows > 0 ? metrics.padding * 2 + rows * cellHeight + (rows - 1) * metrics.gap : 0;
  return { count, columns, rows, cellWidth, cellHeight, gap: metrics.gap, padding: metrics.padding, left, totalHeight };
}

/** 칸(0부터)의 위치입니다. */
export function cellRect(layout: GridLayout, index: number): CellRect {
  const row = Math.floor(index / layout.columns);
  const column = index % layout.columns;
  return {
    x: layout.left + column * (layout.cellWidth + layout.gap),
    y: layout.padding + row * (layout.cellHeight + layout.gap),
    width: layout.cellWidth,
    height: layout.cellHeight,
  };
}

/** `y` 위치가 속한 줄 번호입니다(줄 사이 간격은 아래 줄로 봄). */
function rowAt(layout: GridLayout, y: number): number {
  const pitch = layout.cellHeight + layout.gap;
  return Math.max(0, Math.min(layout.rows - 1, Math.floor((y - layout.padding + layout.gap) / pitch)));
}

/**
 * 스크롤 위치와 화면 높이로 그릴 칸 범위를 계산합니다(`end` 미포함).
 * 위·아래로 `overscanRows` 줄을 더 그려 빠르게 스크롤할 때 빈칸이 덜 보이게 합니다.
 */
export function visibleCellRange(
  layout: GridLayout,
  scrollTop: number,
  viewportHeight: number,
  overscanRows = 1,
): { start: number; end: number } {
  if (layout.count === 0 || viewportHeight <= 0) return { start: 0, end: 0 };
  const firstRow = Math.max(0, rowAt(layout, scrollTop) - overscanRows);
  const lastRow = Math.min(layout.rows - 1, rowAt(layout, scrollTop + viewportHeight) + overscanRows);
  return { start: firstRow * layout.columns, end: Math.min(layout.count, (lastRow + 1) * layout.columns) };
}

/** 칸이 화면 안에 다 보이도록 하는 스크롤 위치입니다. 이미 보이면 null 입니다. */
export function scrollTopToRevealCell(layout: GridLayout, index: number, scrollTop: number, viewportHeight: number): number | null {
  if (index < 0 || index >= layout.count || viewportHeight <= 0) return null;
  const rect = cellRect(layout, index);
  const margin = Math.min(layout.gap, layout.padding);
  const top = rect.y - margin;
  const bottom = rect.y + rect.height + margin;
  if (top >= scrollTop && bottom <= scrollTop + viewportHeight) return null;
  if (top < scrollTop || bottom - top > viewportHeight) return Math.max(0, top);
  return Math.max(0, bottom - viewportHeight);
}

/** 포인터 위치(격자 내용 좌표)를 끌어 놓을 자리로 바꿉니다. 칸의 왼쪽 절반이면 그 앞, 오른쪽 절반이면 그 뒤입니다. */
export function dropTargetAt(layout: GridLayout, x: number, y: number): DropTarget {
  if (layout.count === 0) return { index: 0, line: { x: layout.left, y: layout.padding, height: layout.cellHeight } };
  const row = rowAt(layout, y);
  const rowStart = row * layout.columns;
  const rowCount = Math.min(layout.columns, layout.count - rowStart);
  const pitch = layout.cellWidth + layout.gap;
  const top = layout.padding + row * (layout.cellHeight + layout.gap);
  const column = Math.floor((x - layout.left + layout.gap / 2) / pitch);
  /** `column` 칸의 왼쪽(before) 또는 오른쪽(after) 간격 가운데에 선을 둡니다. */
  const lineAt = (col: number, side: 'before' | 'after') => {
    const cellLeft = layout.left + col * pitch;
    const lineX = side === 'before' ? cellLeft - layout.gap / 2 : cellLeft + layout.cellWidth + layout.gap / 2;
    return { x: lineX, y: top, height: layout.cellHeight };
  };
  if (column < 0) return { index: rowStart, line: lineAt(0, 'before') };
  if (column >= rowCount) return { index: rowStart + rowCount, line: lineAt(rowCount - 1, 'after') };
  const cellLeft = layout.left + column * pitch;
  if (x < cellLeft + layout.cellWidth / 2) return { index: rowStart + column, line: lineAt(column, 'before') };
  return { index: rowStart + column + 1, line: lineAt(column, 'after') };
}

/** 쪽을 정사각형 상자 안에 비율대로 넣은 크기입니다. 크기가 비정상이면 A4 비율로 대신합니다. */
export function fitPageInBox(size: PageSize | undefined, box: number): { width: number; height: number } {
  const width = size && size.width > 0 ? size.width : 595;
  const height = size && size.height > 0 ? size.height : 842;
  const scale = box / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
