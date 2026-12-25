import { describe, expect, it } from 'vitest';

import type { PdfPoint } from '../ipc';
import { dedupePoints, finishStroke, simplifyPoints, smoothPoints, strokeOptionsForScale } from './ink';

/** 점에서 꺾은선까지의 최소 거리입니다(검증용). */
function distanceToPolyline(point: PdfPoint, line: PdfPoint[]): number {
  let best = Infinity;
  for (let i = 0; i < line.length - 1; i += 1) {
    const a = line[i]!;
    const b = line[i + 1]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy)));
  }
  return best;
}

describe('dedupePoints', () => {
  it('가까운 연속 점을 버리되 처음·끝 점은 남깁니다', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 0.1, y: 0 },
      { x: 0.2, y: 0 },
      { x: 2, y: 0 },
      { x: 2.05, y: 0 },
    ];
    expect(dedupePoints(points, 1)).toEqual([
      { x: 0, y: 0 },
      { x: 2.05, y: 0 },
    ]);
  });
});

describe('simplifyPoints (RDP)', () => {
  it('직선 위의 점은 모두 지우고 꺾이는 점은 남깁니다', () => {
    const line = Array.from({ length: 50 }, (_, i) => ({ x: i, y: 0 }));
    expect(simplifyPoints(line, 0.1)).toEqual([
      { x: 0, y: 0 },
      { x: 49, y: 0 },
    ]);
    const corner = [...line, ...Array.from({ length: 50 }, (_, i) => ({ x: 49, y: i + 1 }))];
    expect(simplifyPoints(corner, 0.1)).toEqual([
      { x: 0, y: 0 },
      { x: 49, y: 0 },
      { x: 49, y: 50 },
    ]);
  });

  it('원래 점들이 단순화한 경로에서 허용 오차 이상 벗어나지 않습니다', () => {
    const wave = Array.from({ length: 400 }, (_, i) => ({ x: i * 0.5, y: 20 * Math.sin(i / 20) }));
    const tolerance = 0.3;
    const simplified = simplifyPoints(wave, tolerance);
    expect(simplified.length).toBeLessThan(wave.length / 4);
    for (const point of wave) expect(distanceToPolyline(point, simplified)).toBeLessThanOrEqual(tolerance + 1e-9);
  });
});

describe('smoothPoints', () => {
  it('원래 점을 모두 지나고 긴 구간에 점을 끼워 넣습니다', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 20, y: 20 },
      { x: 40, y: 0 },
    ];
    const smooth = smoothPoints(points, 4, 8);
    for (const point of points) expect(smooth).toContainEqual(point);
    expect(smooth.length).toBeGreaterThan(points.length);
    expect(smooth.length).toBeLessThanOrEqual(points.length + 2 * 8);
  });
});

describe('finishStroke', () => {
  it('제자리 클릭(한 점·같은 점)은 빈 획입니다', () => {
    const options = strokeOptionsForScale(1);
    expect(finishStroke([{ x: 5, y: 5 }], options)).toEqual([]);
    expect(
      finishStroke(
        [
          { x: 5, y: 5 },
          { x: 5.1, y: 5 },
        ],
        options,
      ),
    ).toEqual([]);
  });

  it('배율이 클수록 pt 기준 허용 오차가 작아져 점이 더 촘촘히 남습니다', () => {
    const circle = Array.from({ length: 360 }, (_, i) => ({
      x: 100 + 50 * Math.cos((i * Math.PI) / 180),
      y: 100 + 50 * Math.sin((i * Math.PI) / 180),
    }));
    const low = finishStroke(circle, strokeOptionsForScale(0.5));
    const high = finishStroke(circle, strokeOptionsForScale(4));
    expect(high.length).toBeGreaterThan(low.length);
    // 좌표는 0.01pt 로 반올림합니다.
    for (const point of high) expect(Math.round(point.x * 100) / 100).toBe(point.x);
  });
});
