// 썸네일 요청 대기열입니다.
// 동시에 보내는 요청 수를 제한하고, 시작 전에 화면에서 사라진(취소된) 요청은 보내지 않습니다.
// 받은 결과는 최근에 쓴 순서로 몇 장만 메모리에 둡니다(되돌아 스크롤할 때 다시 받지 않도록).
import type { Bitmap } from '../ipc';

interface Job {
  key: string;
  load: () => Promise<Bitmap>;
  signal: AbortSignal;
  resolve: (bitmap: Bitmap) => void;
  reject: (error: unknown) => void;
}

/** 대기열 설정입니다. */
export interface ThumbnailLoaderOptions {
  /** 동시에 진행할 최대 요청 수입니다. */
  concurrency: number;
  /** 메모리에 둘 최대 썸네일 수입니다. */
  cacheSize: number;
}

/** 취소로 거부될 때 쓰는 오류입니다. */
export class ThumbnailAbortError extends Error {
  constructor() {
    super('썸네일 요청이 취소되었습니다.');
    this.name = 'AbortError';
  }
}

/** 썸네일 대기열입니다. */
export interface ThumbnailLoader {
  /**
   * `key` 의 썸네일을 받습니다. 캐시에 있으면 바로 돌려줍니다.
   * `signal` 이 시작 전에 취소되면 `load` 를 부르지 않고 `ThumbnailAbortError` 로 거부합니다.
   */
  get(key: string, load: () => Promise<Bitmap>, signal: AbortSignal): Promise<Bitmap>;
  /** 캐시에 있는 썸네일을 바로 돌려줍니다. 없으면 null 입니다. */
  peek(key: string): Bitmap | null;
  /** 키가 `prefix` 로 시작하는 캐시를 지웁니다(문서를 닫을 때). */
  evict(prefix: string): void;
  /** 진행 중인 요청 수입니다(테스트용). */
  readonly active: number;
}

/** 문서의 썸네일 캐시를 비웁니다(문서를 닫을 때, 쪽 편집 뒤). */
export function evictThumbnails(docId: number): void {
  thumbnailLoader.evict(`${docId}:`);
}

/** 쪽 크기 배열 → 판 번호입니다. 쪽 편집 뒤에는 docId 가 같아도 새 배열이 오므로 판 번호가 달라집니다. */
const revisions = new WeakMap<readonly unknown[], number>();
let nextRevision = 1;

/**
 * 탭의 쪽 크기 배열에 붙인 판 번호를 돌려줍니다. 썸네일 캐시 키에 넣어, 쪽 순서가 바뀌거나 지워진 뒤
 * 같은 docId·쪽 번호·크기의 낡은 그림을 다시 쓰지 않게 합니다.
 */
export function pageSizesRevision(pageSizes: readonly unknown[]): number {
  let revision = revisions.get(pageSizes);
  if (revision === undefined) {
    revision = nextRevision;
    nextRevision += 1;
    revisions.set(pageSizes, revision);
  }
  return revision;
}

/** 썸네일 캐시 키입니다: 'docId:판:쪽:크기'. 문서 단위로 지울 수 있게 docId 로 시작합니다. */
export function thumbnailKey(docId: number, revision: number, page: number, size: number): string {
  return `${docId}:${revision}:${page}:${size}`;
}

/** 썸네일 대기열을 만듭니다. */
export function createThumbnailLoader(options: ThumbnailLoaderOptions): ThumbnailLoader {
  const queue: Job[] = [];
  const cache = new Map<string, Bitmap>();
  /** 진행 중인 요청입니다. 같은 키를 또 요청하면(다시 마운트 등) 새로 보내지 않고 이 결과를 함께 씁니다. */
  const inflight = new Map<string, Promise<Bitmap>>();
  let active = 0;

  /** 캐시에 넣고, 넘치면 가장 오래 안 쓴 것부터 버립니다. */
  function remember(key: string, bitmap: Bitmap): void {
    cache.delete(key);
    cache.set(key, bitmap);
    while (cache.size > options.cacheSize) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  /** 자리가 나는 대로 대기 중인 요청을 시작합니다. 취소된 요청은 건너뜁니다. */
  function pump(): void {
    while (active < options.concurrency && queue.length > 0) {
      const job = queue.shift();
      if (!job) break;
      if (job.signal.aborted) {
        job.reject(new ThumbnailAbortError());
        continue;
      }
      const cached = cache.get(job.key);
      if (cached) {
        job.resolve(cached);
        continue;
      }
      const running = inflight.get(job.key);
      if (running) {
        running.then(job.resolve, job.reject);
        continue;
      }
      active += 1;
      const request = job.load().then((bitmap) => {
        remember(job.key, bitmap);
        return bitmap;
      });
      inflight.set(job.key, request);
      request.then(job.resolve, job.reject).finally(() => {
        inflight.delete(job.key);
        active -= 1;
        pump();
      });
    }
  }

  return {
    get(key, load, signal) {
      const cached = cache.get(key);
      if (cached) {
        remember(key, cached);
        return Promise.resolve(cached);
      }
      if (signal.aborted) return Promise.reject(new ThumbnailAbortError());
      return new Promise<Bitmap>((resolve, reject) => {
        const job: Job = { key, load, signal, resolve, reject };
        queue.push(job);
        // 기다리는 중에 취소되면 대기열에서 바로 뺍니다.
        signal.addEventListener(
          'abort',
          () => {
            const index = queue.indexOf(job);
            if (index >= 0) {
              queue.splice(index, 1);
              reject(new ThumbnailAbortError());
            }
          },
          { once: true },
        );
        pump();
      });
    },

    peek: (key) => cache.get(key) ?? null,

    evict(prefix) {
      for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
    },

    get active() {
      return active;
    },
  };
}

/** 모든 썸네일 패널이 함께 쓰는 요청 대기열입니다(동시 요청 2개, 캐시 64장). */
export const thumbnailLoader = createThumbnailLoader({ concurrency: 2, cacheSize: 64 });
