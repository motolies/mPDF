import { describe, expect, it, vi } from 'vitest';

import type { PageInfo, PageLink, PageSize } from '../ipc';
import { createPageLinkCache, layoutLinks, linkLabel } from './links';

const PAGE: PageInfo = {
  index: 0,
  size: { width: 600, height: 800 },
  rotation: 0,
  mediaBox: { left: 0, bottom: 0, right: 600, top: 800 },
  cropBox: { left: 0, bottom: 0, right: 600, top: 800 },
  hasText: true,
};

const TO_PAGE: PageLink = { rect: { left: 100, bottom: 700, right: 200, top: 720 }, target: { type: 'page', page: 4, point: null } };
const TO_URI: PageLink = { rect: { left: 10, bottom: 10, right: 60, top: 30 }, target: { type: 'uri', uri: 'https://example.com/a' } };

describe('linkLabel', () => {
  it('쪽 링크는 1부터 센 쪽 번호, 주소 링크는 주소를 보입니다', () => {
    expect(linkLabel(TO_PAGE)).toBe('5쪽으로 이동');
    expect(linkLabel(TO_URI)).toBe('https://example.com/a');
  });
});

describe('layoutLinks', () => {
  it('PDF 사각형을 배율에 맞는 화면 사각형(좌상단 원점)으로 바꿉니다', () => {
    const [box] = layoutLinks([TO_PAGE], PAGE, 2);
    expect(box!.rect).toEqual({ x: 200, y: 160, width: 200, height: 40 });
    expect(box!.label).toBe('5쪽으로 이동');
    expect(box!.link).toBe(TO_PAGE);
  });

  it('회전한 쪽 정보(보기 회전 포함)를 따릅니다', () => {
    const rotated: PageInfo = { ...PAGE, rotation: 90, size: { width: 800, height: 600 } };
    const [box] = layoutLinks([TO_PAGE], rotated, 1);
    // 90° 회전: x = v(아래로부터 거리), y = u(왼쪽으로부터 거리)
    expect(box!.rect).toEqual({ x: 700, y: 100, width: 20, height: 100 });
  });

  it('넓이가 없는 링크는 뺍니다', () => {
    const flat: PageLink = { ...TO_URI, rect: { left: 10, bottom: 10, right: 10, top: 30 } };
    expect(layoutLinks([flat, TO_URI], PAGE, 1)).toHaveLength(1);
  });
});

describe('createPageLinkCache', () => {
  const sizesA: PageSize[] = [{ width: 600, height: 800 }];

  it('같은 쪽은 한 번만 요청하고, 받는 중인 요청은 함께 기다립니다', async () => {
    const pageLinks = vi.fn(async () => [TO_PAGE]);
    const cache = createPageLinkCache(() => ({ pageLinks }));
    expect(cache.peek(1, sizesA, 0)).toBeUndefined();
    const [a, b] = await Promise.all([cache.load(1, sizesA, 0), cache.load(1, sizesA, 0)]);
    expect(a).toEqual([TO_PAGE]);
    expect(b).toBe(a);
    expect(await cache.load(1, sizesA, 0)).toBe(a);
    expect(cache.peek(1, sizesA, 0)).toBe(a);
    expect(pageLinks).toHaveBeenCalledTimes(1);
  });

  it('문서나 쪽 구성이 바뀌면 다시 받습니다', async () => {
    const pageLinks = vi.fn(async () => [TO_URI]);
    const cache = createPageLinkCache(() => ({ pageLinks }));
    await cache.load(1, sizesA, 0);
    const sizesB = [...sizesA];
    expect(cache.peek(1, sizesB, 0)).toBeUndefined();
    await cache.load(1, sizesB, 0);
    await cache.load(2, sizesB, 0);
    expect(pageLinks).toHaveBeenCalledTimes(3);
    expect(pageLinks).toHaveBeenLastCalledWith(2, 0);
  });

  it('실패하면 빈 배열을 주고 캐시하지 않아 다음에 다시 받습니다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pageLinks = vi.fn().mockRejectedValueOnce(new Error('실패')).mockResolvedValueOnce([TO_PAGE]);
    const cache = createPageLinkCache(() => ({ pageLinks }));
    expect(await cache.load(1, sizesA, 3)).toEqual([]);
    expect(cache.peek(1, sizesA, 3)).toBeUndefined();
    expect(await cache.load(1, sizesA, 3)).toEqual([TO_PAGE]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
