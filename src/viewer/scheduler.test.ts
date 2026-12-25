import { describe, expect, it } from 'vitest';

import { CANCELLED, type Bitmap, type TileRequest } from '../ipc';
import { composePriority, isCancelledError, RenderScheduler, type RenderJob } from './scheduler';

/** 바깥에서 끝낼 수 있는 렌더 요청 하나입니다. */
interface PendingRender {
  request: TileRequest;
  resolve(bitmap: Bitmap): void;
  reject(error: unknown): void;
}

/** 가짜 백엔드와 스케줄러를 함께 만듭니다. 시간은 `clock.now` 로 직접 움직입니다. */
function setup(maxInFlight = 2) {
  const pending: PendingRender[] = [];
  const cancelled: number[][] = [];
  const results: Array<{ key: string; stillWanted: boolean }> = [];
  const errors: string[] = [];
  const clock = { now: 0 };
  const timers: Array<{ at: number; callback: () => void }> = [];
  let nextId = 1;
  let peak = 0;

  const scheduler = new RenderScheduler<null>({
    maxInFlight,
    retryAfterMs: 1000,
    render: (request) =>
      new Promise<Bitmap>((resolve, reject) => {
        pending.push({ request, resolve, reject });
        peak = Math.max(peak, pending.length);
      }),
    cancel: (_docId, ids) => cancelled.push(ids),
    onResult: (job, _bitmap, stillWanted) => results.push({ key: job.key, stillWanted }),
    onError: (job) => errors.push(job.key),
    nextRequestId: () => nextId++,
    now: () => clock.now,
    setTimer: (callback, ms) => {
      const timer = { at: clock.now + ms, callback };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      const index = timers.indexOf(handle as (typeof timers)[number]);
      if (index >= 0) timers.splice(index, 1);
    },
  });

  /** 대기 중인 요청 하나를 성공·실패로 끝내고 후속 처리가 돌 때까지 기다립니다. */
  async function finish(index: number, outcome: 'ok' | 'cancelled' | 'error' = 'ok') {
    const [item] = pending.splice(index, 1);
    if (!item) throw new Error(`대기 중인 요청이 없습니다: ${index}`);
    if (outcome === 'ok') item.resolve({ width: 1, height: 1, rgba: new Uint8ClampedArray(4) });
    else if (outcome === 'cancelled') item.reject(new Error(CANCELLED));
    else item.reject(new Error('boom'));
    await Promise.resolve();
    await Promise.resolve();
  }

  /** 시간을 움직이고 만기된 타이머를 실행합니다. */
  function advance(ms: number) {
    clock.now += ms;
    for (const timer of [...timers]) {
      if (timer.at <= clock.now) {
        timers.splice(timers.indexOf(timer), 1);
        timer.callback();
      }
    }
  }

  return {
    scheduler,
    pending,
    cancelled,
    results,
    errors,
    finish,
    advance,
    peak: () => peak,
    keysInFlight: () => pending.map((item) => keyOf(item.request)),
  };
}

/** 요청 값에서 테스트용 키를 되돌립니다(쪽·배율·x 로 구분). */
function keyOf(request: TileRequest): string {
  return `${request.page}@${request.scale}:${request.x}`;
}

/** 테스트용 작업을 만듭니다. */
function job(page: number, priority: number, scale = 1, x = 0): RenderJob<null> {
  return {
    key: `${page}@${scale}:${x}`,
    priority,
    params: { docId: 7, page, scale, x, y: 0, width: 16, height: 16, withAnnotations: true },
    meta: null,
  };
}

describe('RenderScheduler', () => {
  it('우선순위가 높은(값이 작은) 작업부터 보냅니다', async () => {
    const t = setup(2);
    t.scheduler.sync([job(1, 30), job(2, 10), job(3, 20), job(4, 0)]);
    expect(t.keysInFlight()).toEqual(['4@1:0', '2@1:0']);
    await t.finish(0);
    expect(t.keysInFlight()).toEqual(['2@1:0', '3@1:0']);
    await t.finish(0);
    await t.finish(0);
    expect(t.keysInFlight()).toEqual(['1@1:0']);
  });

  it('동시 요청 수를 넘지 않습니다', async () => {
    const t = setup(2);
    t.scheduler.sync(Array.from({ length: 20 }, (_, i) => job(i, i)));
    while (t.pending.length > 0) await t.finish(0);
    expect(t.peak()).toBe(2);
    expect(t.results).toHaveLength(20);
  });

  it('요청 번호는 모두 다릅니다', async () => {
    const t = setup(3);
    const ids = new Set<number>();
    for (let round = 0; round < 5; round += 1) {
      t.scheduler.sync([job(round, 0), job(round + 100, 1), job(round + 200, 2)]);
      t.pending.forEach((item) => ids.add(item.request.requestId));
      while (t.pending.length > 0) await t.finish(0);
    }
    expect(ids.size).toBe(15);
  });

  it('원하지 않게 된 작업은 보낸 것은 취소하고, 대기 중인 것은 보내지 않습니다', async () => {
    const t = setup(2);
    t.scheduler.sync([job(1, 0), job(2, 1), job(3, 2), job(4, 3)]);
    const sentIds = t.pending.map((item) => item.request.requestId);
    t.scheduler.sync([job(5, 0)]);
    expect(t.cancelled).toEqual([sentIds]);
    // 취소를 요청한 두 건이 끝날 때까지는 동시 요청 수에 셉니다(워커가 아직 붙잡고 있을 수 있음).
    expect(t.keysInFlight()).toEqual(['1@1:0', '2@1:0']);
    await t.finish(0, 'cancelled');
    expect(t.keysInFlight()).toEqual(['2@1:0', '5@1:0']);
    await t.finish(0, 'cancelled');
    await t.finish(0);
    expect(t.errors).toEqual([]);
    expect(t.results).toEqual([{ key: '5@1:0', stillWanted: true }]);
    expect(t.pending).toHaveLength(0);
  });

  it('CANCELLED 거부는 형태와 상관없이 조용히 무시합니다', async () => {
    expect(isCancelledError(CANCELLED)).toBe(true);
    expect(isCancelledError(new Error(CANCELLED))).toBe(true);
    expect(isCancelledError({ message: CANCELLED })).toBe(true);
    expect(isCancelledError(new Error('boom'))).toBe(false);

    const t = setup(1);
    t.scheduler.sync([job(1, 0)]);
    const [item] = t.pending.splice(0, 1);
    item!.reject(CANCELLED);
    await Promise.resolve();
    await Promise.resolve();
    expect(t.errors).toEqual([]);
    // 아직 원하는 작업이면 다시 보냅니다.
    expect(t.keysInFlight()).toEqual(['1@1:0']);
  });

  it('배율이 바뀌면 이전 배율 작업을 취소하고, 늦게 온 결과는 원하지 않음으로 표시합니다', async () => {
    const t = setup(2);
    t.scheduler.sync([job(1, 0, 1), job(1, 1, 1, 1024)]);
    t.scheduler.sync([job(1, 0, 2), job(1, 1, 2, 1024)]);
    expect(t.cancelled).toHaveLength(1);
    expect(t.cancelled[0]).toHaveLength(2);
    // 취소가 늦어 이미 그려진 결과가 와도 원하지 않는 결과로 넘깁니다.
    await t.finish(0, 'ok');
    expect(t.results).toEqual([{ key: '1@1:0', stillWanted: false }]);
    expect(t.keysInFlight()).toEqual(['1@1:1024', '1@2:0']);
  });

  it('취소를 요청했던 작업을 다시 원하면 끝난 뒤 새로 보내거나 결과를 씁니다', async () => {
    const t = setup(1);
    t.scheduler.sync([job(1, 0)]);
    t.scheduler.sync([]);
    t.scheduler.sync([job(1, 0)]);
    // 같은 키를 중복해서 보내지 않습니다.
    expect(t.pending).toHaveLength(1);
    await t.finish(0, 'ok');
    expect(t.results).toEqual([{ key: '1@1:0', stillWanted: true }]);
    expect(t.pending).toHaveLength(0);
  });

  it('다시 동기화하면 바뀐 우선순위로 순서를 다시 정합니다', async () => {
    const t = setup(1);
    t.scheduler.sync([job(1, 0), job(2, 1), job(3, 2)]);
    t.scheduler.sync([job(1, 0), job(2, 9), job(3, 1)]);
    await t.finish(0);
    expect(t.keysInFlight()).toEqual(['3@1:0']);
  });

  it('취소가 아닌 오류는 알리고, 대기 시간이 지나면 다시 시도합니다', async () => {
    const t = setup(1);
    t.scheduler.sync([job(1, 0)]);
    await t.finish(0, 'error');
    expect(t.errors).toEqual(['1@1:0']);
    expect(t.pending).toHaveLength(0);
    t.scheduler.sync([job(1, 0)]);
    expect(t.pending).toHaveLength(0);
    t.advance(1000);
    expect(t.keysInFlight()).toEqual(['1@1:0']);
  });

  it('reset 은 보낸 작업을 모두 취소하고 대기열을 비웁니다', async () => {
    const t = setup(2);
    t.scheduler.sync([job(1, 0), job(2, 1), job(3, 2)]);
    t.scheduler.reset();
    expect(t.cancelled.flat()).toHaveLength(2);
    await t.finish(0, 'cancelled');
    await t.finish(0, 'cancelled');
    expect(t.pending).toHaveLength(0);
    expect(t.scheduler.stats()).toMatchObject({ wanted: 0, inFlight: 0 });
  });

  it('dispose 뒤에 온 결과는 버립니다', async () => {
    const t = setup(1);
    t.scheduler.sync([job(1, 0)]);
    t.scheduler.dispose();
    await t.finish(0, 'ok');
    expect(t.results).toEqual([]);
  });

  it('render 가 동기 예외를 던져도 오류로 처리합니다', async () => {
    const errors: string[] = [];
    const scheduler = new RenderScheduler<null>({
      maxInFlight: 1,
      retryAfterMs: 1000,
      render: () => {
        throw new Error('동기 실패');
      },
      cancel: () => {},
      onResult: () => {},
      onError: (failed) => errors.push(failed.key),
      nextRequestId: () => 1,
      now: () => 0,
      setTimer: () => null,
      clearTimer: () => {},
    });
    scheduler.sync([job(1, 0)]);
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual(['1@1:0']);
  });
});

describe('composePriority', () => {
  it('묶음 → 쪽 거리 → 타일 거리 순서로 비교됩니다', () => {
    // 쪽 거리가 가까우면 그 쪽의 먼 타일도 다음 쪽의 가까운 타일보다 먼저입니다(쪽을 섞지 않음).
    expect(composePriority(1, 0, 5000)).toBeLessThan(composePriority(1, 1, 0));
    // 묶음이 앞서면 쪽 거리와 무관하게 먼저입니다.
    expect(composePriority(0, 900_000, 99_999)).toBeLessThan(composePriority(1, 0, 0));
    // 아주 먼 타일 거리도 다음 쪽 거리 단위를 넘지 않습니다.
    expect(composePriority(1, 3, 10_000_000)).toBeLessThan(composePriority(1, 4, 0));
    expect(composePriority(2, -5, -1)).toBe(composePriority(2, 0, 0));
  });

  it('스케줄러에 넣으면 한 쪽의 타일을 모두 보낸 뒤 다음 쪽으로 넘어갑니다', async () => {
    const t = setup(1);
    // 두 쪽(10: 화면 가운데가 있는 쪽, 11: 아래 쪽)의 타일을 화면 가운데 거리로 섞어 둡니다.
    t.scheduler.sync([
      { ...job(11, composePriority(1, 40, 10), 1, 0), key: 'b0' },
      { ...job(10, composePriority(1, 0, 900), 1, 0), key: 'a0' },
      { ...job(11, composePriority(1, 40, 20), 1, 1024), key: 'b1' },
      { ...job(10, composePriority(1, 0, 300), 1, 1024), key: 'a1' },
    ]);
    const order: number[] = [];
    while (t.pending.length > 0) {
      order.push(t.pending[0]!.request.page);
      await t.finish(0);
    }
    expect(order).toEqual([10, 10, 11, 11]);
  });
});
