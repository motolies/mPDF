import { describe, expect, it } from 'vitest';

import {
  cellRect,
  computeGridLayout,
  dropTargetAt,
  fitPageInBox,
  scrollTopToRevealCell,
  visibleCellRange,
  type GridMetrics,
} from './grid-layout';

const metrics: GridMetrics = { box: 100, labelHeight: 20, gap: 10, padding: 20 };

describe('격자 배치', () => {
  it('화면 너비에 들어가는 만큼 열을 두고 격자를 가운데 놓습니다', () => {
    // 여백을 뺀 560 에 100 칸 + 10 간격이 5개 들어갑니다(5*100 + 4*10 = 540).
    const layout = computeGridLayout(12, 600, metrics);
    expect(layout.columns).toBe(5);
    expect(layout.rows).toBe(3);
    expect(layout.left).toBe(30);
    expect(layout.totalHeight).toBe(20 * 2 + 3 * 120 + 2 * 10);
    expect(cellRect(layout, 6)).toEqual({ x: 30 + 110, y: 20 + 130, width: 100, height: 120 });
  });

  it('너비가 좁아도 한 열은 두고, 칸이 없으면 높이가 0 입니다', () => {
    expect(computeGridLayout(3, 50, metrics).columns).toBe(1);
    expect(computeGridLayout(0, 600, metrics).totalHeight).toBe(0);
  });

  it('958쪽에서도 보이는 줄(과 여유 줄)의 칸만 그립니다', () => {
    const layout = computeGridLayout(958, 600, metrics);
    // 한 줄 130px, 화면 400px. 스크롤 1300 은 9번 줄(1190~1310) 안이고 화면 아래 1700 은 13번 줄입니다.
    // 위아래 한 줄씩 더해 8~14번 줄을 그립니다.
    const range = visibleCellRange(layout, 1300, 400, 1);
    expect(range.start).toBe(8 * 5);
    expect(range.end).toBe(15 * 5);
    expect(range.end - range.start).toBeLessThan(40);
    const last = visibleCellRange(layout, layout.totalHeight - 400, 400, 1);
    expect(last.end).toBe(958);
  });

  it('칸이 가려져 있으면 보이도록 스크롤 위치를 돌려주고, 보이면 null 입니다', () => {
    const layout = computeGridLayout(100, 600, metrics);
    expect(scrollTopToRevealCell(layout, 0, 0, 400)).toBeNull();
    // 30번째 칸 = 6번째 줄, 위치 20 + 6*130 = 800
    expect(scrollTopToRevealCell(layout, 30, 0, 400)).toBe(800 + 120 + 10 - 400);
    expect(scrollTopToRevealCell(layout, 0, 500, 400)).toBe(10);
    expect(scrollTopToRevealCell(layout, 999, 0, 400)).toBeNull();
  });
});

describe('끌어 놓을 자리', () => {
  const layout = computeGridLayout(12, 600, metrics); // 5열, 왼쪽 30

  it('칸의 왼쪽 절반이면 그 앞, 오른쪽 절반이면 그 뒤입니다', () => {
    // 첫 줄 두 번째 칸(x 140~240)
    expect(dropTargetAt(layout, 150, 60)).toEqual({ index: 1, line: { x: 135, y: 20, height: 120 } });
    expect(dropTargetAt(layout, 230, 60)).toEqual({ index: 2, line: { x: 245, y: 20, height: 120 } });
  });

  it('줄의 왼쪽 바깥은 그 줄의 맨 앞, 오른쪽 바깥은 그 줄의 맨 뒤입니다', () => {
    expect(dropTargetAt(layout, 0, 200).index).toBe(5);
    expect(dropTargetAt(layout, 599, 200)).toMatchObject({ index: 10, line: { x: 30 + 4 * 110 + 105 } });
  });

  it('마지막 줄의 빈 칸 쪽은 맨 뒤이고, 격자 아래·위 바깥은 마지막·첫 줄로 봅니다', () => {
    // 셋째 줄에는 칸이 2개(10, 11)뿐입니다.
    expect(dropTargetAt(layout, 500, 300).index).toBe(12);
    expect(dropTargetAt(layout, 500, 5000).index).toBe(12);
    expect(dropTargetAt(layout, 40, -50).index).toBe(0);
  });

  it('줄 사이 간격은 아래 줄로 봅니다', () => {
    // 첫 줄 끝 140, 간격 140~150 → 둘째 줄
    expect(dropTargetAt(layout, 40, 145).index).toBe(5);
  });
});

describe('썸네일 크기', () => {
  it('쪽을 정사각형 상자 안에 비율대로 넣습니다', () => {
    expect(fitPageInBox({ width: 595, height: 842 }, 144)).toEqual({ width: 102, height: 144 });
    expect(fitPageInBox({ width: 842, height: 595 }, 144)).toEqual({ width: 144, height: 102 });
    expect(fitPageInBox({ width: 0, height: 0 }, 100)).toEqual({ width: 71, height: 100 });
  });
});
