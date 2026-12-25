import { describe, expect, it, vi } from 'vitest';

import type { Bitmap } from '../ipc';
import { ThumbnailAbortError, createThumbnailLoader, pageSizesRevision, thumbnailKey } from './thumbnail-loader';

/** 테스트가 직접 끝내 주는 썸네일 요청입니다. */
function deferredLoad() {
  let resolve: (bitmap: Bitmap) => void = () => {};
  const load = vi.fn(
    () =>
      new Promise<Bitmap>((done) => {
        resolve = done;
      }),
  );
  return { load, finish: () => resolve(bitmap()) };
}

function bitmap(): Bitmap {
  return { width: 1, height: 1, rgba: new Uint8ClampedArray(4) };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe('createThumbnailLoader', () => {
  it('동시에 진행하는 요청 수를 제한하고, 하나가 끝나면 다음 요청을 시작합니다', async () => {
    const loader = createThumbnailLoader({ concurrency: 2, cacheSize: 10 });
    const jobs = Array.from({ length: 4 }, () => deferredLoad());
    jobs.forEach((job, index) => void loader.get(`1:${index}`, job.load, new AbortController().signal));

    expect(jobs.map((job) => job.load.mock.calls.length)).toEqual([1, 1, 0, 0]);
    expect(loader.active).toBe(2);

    jobs[0]?.finish();
    await flush();
    expect(jobs.map((job) => job.load.mock.calls.length)).toEqual([1, 1, 1, 0]);
  });

  it('시작 전에 취소된 요청은 보내지 않고 취소 오류로 거부합니다', async () => {
    const loader = createThumbnailLoader({ concurrency: 1, cacheSize: 10 });
    const first = deferredLoad();
    const second = deferredLoad();
    void loader.get('1:0', first.load, new AbortController().signal);
    const controller = new AbortController();
    const pending = loader.get('1:1', second.load, controller.signal);

    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ThumbnailAbortError);
    first.finish();
    await flush();
    expect(second.load).not.toHaveBeenCalled();
  });

  it('받은 썸네일은 캐시에서 바로 돌려주고, 문서 단위로 비울 수 있습니다', async () => {
    const loader = createThumbnailLoader({ concurrency: 2, cacheSize: 10 });
    const job = deferredLoad();
    const result = loader.get('7:3:128', job.load, new AbortController().signal);
    job.finish();
    await result;

    const again = vi.fn(async () => bitmap());
    await loader.get('7:3:128', again, new AbortController().signal);
    expect(again).not.toHaveBeenCalled();
    expect(loader.peek('7:3:128')).not.toBeNull();

    loader.evict('7:');
    expect(loader.peek('7:3:128')).toBeNull();
  });

  it('같은 썸네일을 진행 중에 또 요청하면 새로 보내지 않고 결과를 함께 씁니다', async () => {
    const loader = createThumbnailLoader({ concurrency: 2, cacheSize: 10 });
    const job = deferredLoad();
    const first = loader.get('1:5:128', job.load, new AbortController().signal);
    const second = loader.get('1:5:128', job.load, new AbortController().signal);
    await flush();
    expect(job.load).toHaveBeenCalledTimes(1);

    job.finish();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
  });

  it('캐시가 넘치면 가장 오래 안 쓴 썸네일부터 버립니다', async () => {
    const loader = createThumbnailLoader({ concurrency: 4, cacheSize: 2 });
    const signal = new AbortController().signal;
    await loader.get('a', async () => bitmap(), signal);
    await loader.get('b', async () => bitmap(), signal);
    await loader.get('a', async () => bitmap(), signal); // a 를 최근으로
    await loader.get('c', async () => bitmap(), signal);

    expect(loader.peek('a')).not.toBeNull();
    expect(loader.peek('b')).toBeNull();
    expect(loader.peek('c')).not.toBeNull();
  });
});

describe('쪽 편집 뒤 썸네일 키', () => {
  it('같은 쪽 크기 배열은 같은 판 번호, 새 배열(쪽 편집 뒤)은 다른 판 번호입니다', () => {
    const before = [{ width: 595, height: 842 }];
    const after = [{ width: 595, height: 842 }];
    expect(pageSizesRevision(before)).toBe(pageSizesRevision(before));
    expect(pageSizesRevision(after)).not.toBe(pageSizesRevision(before));
  });

  it('키는 docId 로 시작해 문서 단위로 지울 수 있고, 판이 다르면 키도 다릅니다', () => {
    const loader = createThumbnailLoader({ concurrency: 1, cacheSize: 10 });
    expect(thumbnailKey(3, 1, 0, 128)).toBe('3:1:0:128');
    expect(thumbnailKey(3, 2, 0, 128)).not.toBe(thumbnailKey(3, 1, 0, 128));
    void loader.get(thumbnailKey(3, 1, 0, 128), async () => bitmap(), new AbortController().signal);
    return flush().then(() => {
      expect(loader.peek(thumbnailKey(3, 1, 0, 128))).not.toBeNull();
      loader.evict('3:');
      expect(loader.peek(thumbnailKey(3, 1, 0, 128))).toBeNull();
    });
  });
});
