import { describe, expect, it } from 'vitest';

import { TileCache, type TileKind } from './tile-cache';

/** 해제 기록을 남기는 캐시를 만듭니다. */
function setup() {
  const released: string[] = [];
  const cache = new TileCache<string>((entry) => released.push(entry.key));
  const add = (key: string, page: number, pixels: number, kind: TileKind = 'tile', scaleKey = '1') =>
    cache.add({
      key,
      kind,
      page,
      generation: '0',
      scaleKey,
      pixels,
      surface: key,
      fraction: { left: 0, top: 0, width: 1, height: 1 },
    });
  return { cache, released, add };
}

describe('TileCache', () => {
  it('종류별 총 픽셀을 셉니다', () => {
    const { cache, add } = setup();
    add('a', 0, 100);
    add('b', 0, 50);
    add('p', 0, 30, 'preview');
    expect(cache.totalPixels('tile')).toBe(150);
    expect(cache.totalPixels('preview')).toBe(30);
    cache.delete('a');
    expect(cache.totalPixels('tile')).toBe(50);
  });

  it('상한을 넘으면 가장 오래 안 쓴 것부터 해제하되 고정된 것은 남깁니다', () => {
    const { cache, released, add } = setup();
    add('old', 0, 100);
    add('pinned', 1, 100);
    add('recent', 2, 100);
    add('newest', 3, 100);
    cache.touch('old'); // old 를 가장 최근으로
    const removed = cache.evictToBudget('tile', 250, new Set(['pinned']));
    expect(removed).toBe(2);
    expect(released).toEqual(['recent', 'newest']);
    expect(cache.has('pinned')).toBe(true);
    expect(cache.has('old')).toBe(true);
    expect(cache.totalPixels('tile')).toBe(200);
  });

  it('고정된 것만으로 상한을 넘으면 넘은 채로 둡니다', () => {
    const { cache, add } = setup();
    add('a', 0, 100);
    add('b', 0, 100);
    cache.evictToBudget('tile', 50, new Set(['a', 'b']));
    expect(cache.size).toBe(2);
  });

  it('다른 종류의 상한 계산에 섞지 않습니다', () => {
    const { cache, add } = setup();
    add('p', 0, 1000, 'preview');
    add('t', 0, 10);
    cache.evictToBudget('tile', 100, new Set());
    expect(cache.has('p')).toBe(true);
    expect(cache.has('t')).toBe(true);
  });

  it('쪽별로 찾고 조건으로 지웁니다(이전 배율 타일 정리)', () => {
    const { cache, released, add } = setup();
    add('old-scale', 4, 10, 'tile', '1');
    add('new-scale', 4, 10, 'tile', '2');
    add('other-page', 5, 10, 'tile', '1');
    expect(cache.forPage(4).map((entry) => entry.key).sort()).toEqual(['new-scale', 'old-scale']);
    expect(cache.deleteWhere(4, (entry) => entry.scaleKey !== '2')).toBe(1);
    expect(released).toEqual(['old-scale']);
    expect(cache.pages().sort()).toEqual([4, 5]);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.pages()).toEqual([]);
    expect(cache.totalPixels('tile')).toBe(0);
  });

  it('같은 키를 다시 넣으면 이전 것을 해제합니다', () => {
    const { cache, released, add } = setup();
    add('a', 0, 10);
    add('a', 0, 20);
    expect(released).toEqual(['a']);
    expect(cache.totalPixels('tile')).toBe(20);
  });
});
