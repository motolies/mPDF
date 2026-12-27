import { describe, it, expect } from 'vitest';
import { fresh, layout, pt, resetEdits, type Page } from './model';
const page = (order: number): Page => ({
  id: String(order),
  order,
  rotation: 0,
  edit: {},
  source: { path: order + '.png', frame: 0, w: 1000, h: 1500, dpi: 254, bytes: 200, pdf: false, stamp: 'abc' },
});
describe('북스캔 배치', () => {
  it('표지와 제외 쪽을 빼고 순서에 따라 그룹을 재계산하며 개별 설정을 유지합니다', () => {
    const p = fresh();
    p.pages = [
      { ...page(1), cover: 'front' },
      page(2),
      { ...page(3), excluded: true },
      { ...page(4), edit: { x: 3 } },
      { ...page(5), cover: 'back' },
    ];
    p.groups = {
      body: { y: 4, scale: 99 },
      odd: { scale: 102 },
      even: { x: 5 },
      front: { scale: 107 },
      back: { scale: 94 },
    };
    const result = layout(p);
    expect(result.width).toBeCloseTo(100);
    expect(result.height).toBeCloseTo(150);
    expect(result.rows.map((i) => i.edit.scale)).toEqual([107, 102, 99, 99, 94]);
    expect(result.rows[3]?.edit.x).toBe(3);
    expect(result.rows[0]?.edit.y).toBe(0);
    p.pages.reverse();
    expect(layout(p).rows[1]?.edit).toMatchObject({ scale: 102, x: 3, y: 4 });
    p.even = true;
    expect(layout(p).rows[1]?.edit).toMatchObject({ scale: 99, x: 3, y: 4 });
    expect(resetEdits(p).pages.map((i) => i.order)).toEqual([5, 4, 3, 2, 1]);
    expect(resetEdits(p).pages.every((i) => !i.rotation)).toBe(true);
  });
  it('미리보기 중심과 PDF 좌표가 회전·배율·자르기 뒤에도 일치합니다', () => {
    const p = fresh();
    p.paper = 'A4';
    p.size = [210, 297];
    for (const rotation of [0, 90, 180, 270]) {
      p.pages = [{ ...page(1), rotation, edit: { scale: 105, x: 3, y: -2, crop: [0.1, 0.15, 0.9, 0.7], angle: 0.5 } }];
      const r = layout(p).rows[0]!;
      const m = r.sheet.placement.matrix;
      expect((m[0]! + m[2]!) / 2 + m[4]!).toBeCloseTo(r.cx * pt);
      expect((m[1]! + m[3]!) / 2 + m[5]!).toBeCloseTo((297 - r.cy) * pt);
      expect(r.clipped).toBe(true);
    }
  });
  it('무효한 자르기를 막고 PDF 원본 크기의 변환은 항등 행렬입니다', () => {
    const p = fresh(),
      q = page(1);
    p.pages = [q];
    Object.assign(q.source, { pdf: true, w: 595000, h: 842000, dpi: 72000 });
    const m = layout(p).rows[0]!.sheet.placement.matrix;
    [1, 0, 0, 1, 0, 0].forEach((v, i) => expect(m[i]).toBeCloseTo(v));
    q.edit.crop = [0.7, 0, 0.3, 1];
    expect(layout(p).valid).toBe(false);
  });
});

it('홀수 쪽의 공통 영역을 넘는 삽화는 자르지 않고 검수 대상으로 표시합니다', () => {
  const p = fresh();
  p.pages = Array.from({ length: 7 }, (_, i) => ({
    ...page(i),
    analysis: { crop: i === 6 ? [0.01, 0.1, 0.98, 0.9] : [0.15, 0.1, 0.85, 0.9] },
  }));
  const result = layout(p);
  expect(result.rows[6]?.issues).toContain('공통 영역 초과');
  expect(result.rows[6]?.edit.crop).toEqual([0.01, 0.1, 0.98, 0.9]);
  expect(result.rows[0]?.edit.crop).toEqual([0.15, 0.1, 0.85, 0.9]);
});

it('보정 초기화는 원본 해상도를 되살리고 순서와 빈 쪽, 제외 상태를 유지합니다', () => {
  const p = fresh(),
    q = page(1);
  q.originalDpi = 400;
  q.originalEstimated = true;
  q.source.estimated = false;
  q.excluded = true;
  q.rotation = 90;
  q.edit = { scale: 134, crop: [0.1, 0.2, 0.8, 0.8] };
  p.pages = [{ ...page(2), source: { ...q.source, path: '' } }, q];
  const restored = resetEdits(p);
  expect(restored.pages.map((i) => i.id)).toEqual(['2', '1']);
  expect(restored.pages[1]).toMatchObject({
    id: '1',
    excluded: true,
    rotation: 0,
    edit: {},
    source: { dpi: 400, estimated: true },
  });
  expect(q.source.dpi).toBe(254);
});

it('앞표지 배율은 공통 용지와 뒤표지·본문 배치를 바꾸지 않습니다', () => {
  const p = fresh();
  p.pages = [{ ...page(1), cover: 'front' }, page(2), page(3), { ...page(4), cover: 'back' }];
  const before = layout(p);
  for (const scale of [95, 105]) {
    p.groups.front = { scale };
    const after = layout(p);
    expect(after.width).toEqual(before.width);
    expect(after.height).toEqual(before.height);
    expect(after.rows[0]?.clipped).toEqual(scale > 100);
    expect(after.rows.slice(1)).toEqual(before.rows.slice(1));
  }
});
it('쪽 순서와 압축 품질은 인식 결과를 유지하고 회전과 OCR 해상도 변경은 재인식을 표시합니다', () => {
  const p = fresh();
  const q = page(1);
  p.pages = [q, page(2)];
  q.reading = {
    layout: layout(p).rows[0]!.signature,
    total: 4,
    priority: 0,
    low: 1,
    split: 0,
    modified: 1,
    checked: 1,
  };
  p.pages.reverse();
  p.quality = 80;
  p.workers = 6;
  expect(layout(p).rows[1]!.needsOcr).toBe(false);
  q.rotation = 180;
  expect(layout(p).rows[1]!.stale).toBe(true);
  q.rotation = 0;
  p.ocrDpi = 400;
  expect(layout(p).rows[1]!.stale).toBe(true);
});
