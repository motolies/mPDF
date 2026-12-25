import { describe, expect, it, vi } from 'vitest';

import { CANCELLED, type Bitmap, type TileRequest } from '../ipc';
import {
  FETCH_FACTOR,
  MagnifierFetcher,
  type MagnifierImage,
  type MagnifierTarget,
  MAGNIFIER_HEIGHT,
  MAGNIFIER_WIDTH,
  fetchRegion,
  fullImageSize,
  magnifierScale,
  placeInWindow,
  placeMagnifier,
  regionCovers,
  toDevicePoint,
  viewRegion,
} from './magnifier-model';

const A4 = { width: 595, height: 842 };

describe('배율과 좌표', () => {
  it('현재 배율 × 화소 비율 × 2 로 요청합니다', () => {
    expect(magnifierScale(1.5, 2)).toBe(6);
    expect(toDevicePoint(10, 20, 2)).toEqual({ x: 40, y: 80 });
  });

  it('확대 그림 크기는 반올림하고, 보기 회전 90·270 이면 폭과 높이를 바꿉니다', () => {
    expect(fullImageSize(A4, 0, 2)).toEqual({ width: 1190, height: 1684 });
    expect(fullImageSize(A4, 90, 2)).toEqual({ width: 1684, height: 1190 });
    expect(fullImageSize(A4, 180, 0.5)).toEqual({ width: 298, height: 421 });
    expect(fullImageSize({ width: 0.1, height: 0.1 }, 0, 1)).toEqual({ width: 1, height: 1 });
  });
});

describe('받아 둘 영역', () => {
  const full = { width: 5000, height: 7000 };

  it('창의 FETCH_FACTOR 배 크기를 포인터 가운데로 잡습니다', () => {
    const region = fetchRegion({ x: 2500, y: 3500 }, 2, full)!;
    expect(region.width).toBe(MAGNIFIER_WIDTH * 2 * FETCH_FACTOR);
    expect(region.height).toBe(MAGNIFIER_HEIGHT * 2 * FETCH_FACTOR);
    expect(region.x + region.width / 2).toBe(2500);
    expect(region.y + region.height / 2).toBe(3500);
  });

  it('그림 범위로 자르고, 겹치지 않으면 null 입니다', () => {
    expect(fetchRegion({ x: 0, y: 0 }, 1, full)).toEqual({ x: 0, y: 0, width: MAGNIFIER_WIDTH, height: MAGNIFIER_HEIGHT });
    expect(fetchRegion({ x: -5000, y: 0 }, 1, full)).toBeNull();
  });

  it('조금 움직이면 받아 둔 영역으로 충분하고, 많이 움직이면 새로 받아야 합니다', () => {
    const center = { x: 2500, y: 3500 };
    const fetched = fetchRegion(center, 1, full)!;
    expect(regionCovers(fetched, viewRegion(center, 1), full)).toBe(true);
    expect(regionCovers(fetched, viewRegion({ x: 2500 + MAGNIFIER_WIDTH / 2, y: 3500 }, 1), full)).toBe(true);
    expect(regionCovers(fetched, viewRegion({ x: 2500 + MAGNIFIER_WIDTH / 2 + 1, y: 3500 }, 1), full)).toBe(false);
  });

  it('그림 가장자리에서는 그림 안쪽만 덮으면 충분합니다', () => {
    const small = { width: 300, height: 200 };
    const fetched = fetchRegion({ x: 150, y: 100 }, 1, small)!;
    expect(fetched).toEqual({ x: 0, y: 0, width: 300, height: 200 });
    expect(regionCovers(fetched, viewRegion({ x: 290, y: 190 }, 1), small)).toBe(true);
    expect(regionCovers(fetched, viewRegion({ x: -1000, y: -1000 }, 1), small)).toBe(true);
  });
});

describe('창 위치', () => {
  const viewport = { width: 1200, height: 800 };

  it('기본은 포인터 오른쪽 아래입니다', () => {
    expect(placeMagnifier(100, 100, viewport)).toEqual({ left: 120, top: 120 });
  });

  it('오른쪽·아래가 모자라면 반대쪽에 둡니다', () => {
    expect(placeMagnifier(1100, 700, viewport)).toEqual({ left: 1100 - 20 - MAGNIFIER_WIDTH, top: 700 - 20 - MAGNIFIER_HEIGHT });
  });

  it('어느 쪽에도 자리가 없으면 화면 안으로 자릅니다', () => {
    const tiny = { width: 400, height: 260 };
    const placed = placeMagnifier(200, 130, tiny);
    expect(placed.left).toBeGreaterThanOrEqual(8);
    expect(placed.left + MAGNIFIER_WIDTH).toBeLessThanOrEqual(400 - 8 + 0.001);
    expect(placed.top).toBeGreaterThanOrEqual(8);
  });
});

describe('placeInWindow', () => {
  it('포인터 점이 창 가운데에 오도록 그림을 옮깁니다', () => {
    const rect = { x: 1000, y: 2000, width: 1440, height: 880 };
    const placed = placeInWindow(rect, { x: 1720, y: 2440 }, 2);
    expect(placed).toEqual({ x: MAGNIFIER_WIDTH / 2 - 360, y: MAGNIFIER_HEIGHT / 2 - 220, width: 720, height: 440 });
  });
});

describe('MagnifierFetcher', () => {
  /** 요청을 쌓아 두고 시험이 직접 끝내는 가짜 백엔드입니다. */
  function setup() {
    const requests: Array<{ request: TileRequest; resolve: (bitmap: Bitmap) => void; reject: (error: unknown) => void }> = [];
    const cancelled: number[] = [];
    const images: MagnifierImage[] = [];
    let id = 100;
    const fetcher = new MagnifierFetcher({
      backend: {
        renderTile: (request) =>
          new Promise<Bitmap>((resolve, reject) => {
            requests.push({ request, resolve, reject });
          }),
        cancelRenders: async (_docId, ids) => {
          cancelled.push(...ids);
        },
      },
      nextRequestId: () => ++id,
      onImage: (image) => images.push(image),
    });
    return { fetcher, requests, cancelled, images };
  }

  const bitmap: Bitmap = { width: 1, height: 1, rgba: new Uint8ClampedArray(4) };

  /** 쪽 0, 배율 4, 화소 비율 2 의 대상입니다. */
  function target(x: number, y: number, overrides: Partial<MagnifierTarget> = {}): MagnifierTarget {
    return { docId: 1, page: 0, scale: 4, rotate: 0, dpr: 2, full: { width: 2380, height: 3368 }, center: { x, y }, ...overrides };
  }

  /** 대기 중인 마이크로태스크를 흘려보냅니다. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('창보다 넓은 영역을 주석 포함·보기 회전·뷰어와 같은 발급기의 번호로 요청합니다', async () => {
    const t = setup();
    t.fetcher.update(target(1000, 1500, { rotate: 90, full: { width: 3368, height: 2380 } }));
    await settle();
    expect(t.requests).toHaveLength(1);
    const request = t.requests[0]!.request;
    expect(request).toMatchObject({ docId: 1, page: 0, scale: 4, requestId: 101, withAnnotations: true, rotate: 90 });
    expect(request.width).toBe(MAGNIFIER_WIDTH * 2 * FETCH_FACTOR);
    expect(request.x + request.width / 2).toBe(1000);
  });

  it('받는 중이거나 받아 둔 영역 안에서 움직이면 새로 요청하지 않습니다', async () => {
    const t = setup();
    t.fetcher.update(target(1000, 1500));
    t.fetcher.update(target(1010, 1505));
    await settle();
    expect(t.requests).toHaveLength(1);
    t.requests[0]!.resolve(bitmap);
    await settle();
    expect(t.images).toHaveLength(1);
    t.fetcher.update(target(1100, 1550));
    await settle();
    expect(t.requests).toHaveLength(1);
    expect(t.cancelled).toEqual([]);
  });

  it('영역을 벗어나면 받는 중인 요청을 취소하고 새로 요청하며, 늦게 온 결과는 버립니다', async () => {
    const t = setup();
    t.fetcher.update(target(1000, 1500));
    await settle();
    t.fetcher.update(target(1000 + MAGNIFIER_WIDTH * 2, 1500));
    await settle();
    expect(t.cancelled).toEqual([101]);
    expect(t.requests).toHaveLength(2);
    t.requests[0]!.resolve(bitmap);
    t.requests[1]!.resolve(bitmap);
    await settle();
    expect(t.images).toHaveLength(1);
    expect(t.images[0]!.region.x).toBe(t.requests[1]!.request.x);
  });

  it('쪽·배율·회전이 바뀌면 받아 둔 그림을 이어 쓰지 않습니다', async () => {
    const t = setup();
    t.fetcher.update(target(1000, 1500));
    await settle();
    t.requests[0]!.resolve(bitmap);
    await settle();
    t.fetcher.update(target(1000, 1500, { scale: 5 }));
    await settle();
    expect(t.requests).toHaveLength(2);
    expect(t.images[0]!.key).not.toBe('1:0:5:0');
  });

  it('취소로 거부된 결과는 조용히 버리고, 실패한 영역은 벗어날 때까지 다시 요청하지 않습니다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup();
    t.fetcher.update(target(1000, 1500));
    await settle();
    t.requests[0]!.reject(new Error(CANCELLED));
    await settle();
    expect(warn).not.toHaveBeenCalled();
    t.fetcher.update(target(1000, 1500));
    await settle();
    expect(t.requests).toHaveLength(2);
    t.requests[1]!.reject(new Error('렌더 실패'));
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
    t.fetcher.update(target(1010, 1500));
    await settle();
    expect(t.requests).toHaveLength(2);
    t.fetcher.update(target(1000 + MAGNIFIER_WIDTH * 2, 1500));
    await settle();
    expect(t.requests).toHaveLength(3);
    warn.mockRestore();
  });

  it('cancel 은 받는 중인 요청만 취소하고 결과를 버립니다', async () => {
    const t = setup();
    t.fetcher.update(target(1000, 1500));
    await settle();
    t.fetcher.cancel();
    t.fetcher.cancel();
    await settle();
    expect(t.cancelled).toEqual([101]);
    t.requests[0]!.resolve(bitmap);
    await settle();
    expect(t.images).toEqual([]);
  });

  it('창이 그림 밖이면 요청하지 않습니다', async () => {
    const t = setup();
    t.fetcher.update(target(-5000, -5000));
    await settle();
    expect(t.requests).toEqual([]);
  });
});
