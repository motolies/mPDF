// 타일 렌더 요청 스케줄러입니다(DOM 없음).
//
// 사용법은 선언형입니다. 호출자는 화면이 바뀔 때마다 "지금 원하는 작업 전체"를 `sync` 로 넘깁니다.
// - 새로 원하는 작업은 대기열에 넣고, 우선순위가 낮은(값이 작은) 것부터 `maxInFlight` 개까지만 백엔드에 보냅니다.
// - 더 이상 원하지 않는 작업은 대기열에서 빼고, 이미 보낸 것은 `cancel` 로 취소를 요청합니다.
// - 배율·쪽 세대가 바뀌면 키가 달라지므로 이전 작업은 자연히 "원하지 않는 작업"이 되어 취소됩니다.
// - 취소 오류(`CANCELLED`)는 조용히 무시합니다.
import { CANCELLED, type Bitmap, type DocId, type TileRequest } from '../ipc';

/** 요청 번호를 뺀 렌더 요청 값입니다. */
export type RenderParams = Omit<TileRequest, 'requestId'>;

/** 스케줄러가 다루는 작업 하나입니다. `key` 가 같으면 같은 그림을 뜻합니다. */
export interface RenderJob<Meta = unknown> {
  key: string;
  /** 작을수록 먼저 보냅니다. */
  priority: number;
  params: RenderParams;
  /** 호출자가 결과를 처리할 때 쓰는 값입니다(스케줄러는 보지 않습니다). */
  meta: Meta;
}

/** 스케줄러 설정과 바깥 세계와의 연결입니다. 테스트에서는 가짜 함수를 넣습니다. */
export interface SchedulerOptions<Meta> {
  maxInFlight: number;
  retryAfterMs: number;
  render(request: TileRequest): Promise<Bitmap>;
  cancel(docId: DocId, requestIds: number[]): void;
  /**
   * 렌더 결과가 왔습니다. `stillWanted` 가 false 면 취소를 요청했지만 이미 그려져 온 늦은 결과입니다.
   */
  onResult(job: RenderJob<Meta>, bitmap: Bitmap, stillWanted: boolean): void;
  /** 취소가 아닌 오류입니다. 같은 키는 `retryAfterMs` 동안 다시 보내지 않습니다. */
  onError?(job: RenderJob<Meta>, error: unknown): void;
  /** 문서 안에서 유일한 요청 번호를 발급합니다. */
  nextRequestId(): number;
  now?(): number;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/** 백엔드에 보낸 작업입니다. 취소를 요청한 뒤에도 끝날 때까지는 동시 요청 수에 셉니다. */
interface InFlight<Meta> {
  job: RenderJob<Meta>;
  requestId: number;
  cancelled: boolean;
}

/** 현재 상태 요약입니다(테스트·디버깅용). */
export interface SchedulerStats {
  wanted: number;
  inFlight: number;
  cancelledInFlight: number;
  backoff: number;
}

// 우선순위 값 구성입니다. (묶음, 쪽 거리, 타일 거리) 순서로 비교되도록 자릿수를 나눕니다.
const PRIORITY_BAND_UNIT = 1e13;
const PRIORITY_PAGE_UNIT = 1e5;
const PRIORITY_TILE_MAX = PRIORITY_PAGE_UNIT - 1;

/**
 * 렌더 우선순위 값을 만듭니다(작을수록 먼저).
 * 같은 묶음 안에서는 가까운 쪽의 작업을 모두 보낸 뒤 다음 쪽으로 넘어가므로, 코어가 열어 둔 쪽 핸들을
 * 연달아 쓰고 쪽을 넘나들며 섞지 않습니다. 쪽 안에서는 화면 가운데에 가까운 타일부터입니다.
 */
export function composePriority(band: number, pageDistance: number, tileDistance = 0): number {
  return (
    band * PRIORITY_BAND_UNIT +
    Math.round(Math.max(0, pageDistance)) * PRIORITY_PAGE_UNIT +
    Math.min(PRIORITY_TILE_MAX, Math.round(Math.max(0, tileDistance)))
  );
}

/** 취소로 거부된 오류인지 판별합니다. 코어는 `message` 가 `CANCELLED` 인 Error 로 거부합니다(문자열 등도 받아 줌). */
export function isCancelledError(error: unknown): boolean {
  if (error === CANCELLED) return true;
  if (error instanceof Error) return error.message === CANCELLED;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return (error as { message: unknown }).message === CANCELLED;
  }
  return false;
}

/** 우선순위 대기열과 동시 요청 제한, 취소를 맡는 스케줄러입니다. */
export class RenderScheduler<Meta = unknown> {
  private wanted = new Map<string, RenderJob<Meta>>();
  private readonly inFlight = new Map<string, InFlight<Meta>>();
  private readonly backoffUntil = new Map<string, number>();
  private retryTimer: unknown = null;
  private disposed = false;

  constructor(private readonly options: SchedulerOptions<Meta>) {}

  /** 지금 원하는 작업 전체를 알려 줍니다. 목록에 없는 작업은 버리거나 취소합니다. */
  sync(jobs: Iterable<RenderJob<Meta>>): void {
    if (this.disposed) return;
    const next = new Map<string, RenderJob<Meta>>();
    for (const job of jobs) next.set(job.key, job);
    this.wanted = next;

    const toCancel = new Map<DocId, number[]>();
    for (const [key, flight] of this.inFlight) {
      if (flight.cancelled || next.has(key)) continue;
      flight.cancelled = true;
      const ids = toCancel.get(flight.job.params.docId) ?? [];
      ids.push(flight.requestId);
      toCancel.set(flight.job.params.docId, ids);
    }
    this.sendCancels(toCancel);
    this.pump();
  }

  /** 대기열을 비우고 보낸 작업을 모두 취소합니다(화면 복귀·탭 정리 때 사용). */
  reset(): void {
    this.sync([]);
    this.backoffUntil.clear();
    this.clearRetryTimer();
  }

  /** 더 이상 쓰지 않습니다. 늦게 온 결과는 모두 버립니다. */
  dispose(): void {
    this.reset();
    this.disposed = true;
  }

  /** 상태 요약을 돌려줍니다. */
  stats(): SchedulerStats {
    let cancelledInFlight = 0;
    for (const flight of this.inFlight.values()) if (flight.cancelled) cancelledInFlight += 1;
    return {
      wanted: this.wanted.size,
      inFlight: this.inFlight.size,
      cancelledInFlight,
      backoff: this.backoffUntil.size,
    };
  }

  /** 같은 키가 실패 후 대기 중인지 알려 줍니다. */
  isBackingOff(key: string): boolean {
    const until = this.backoffUntil.get(key);
    if (until === undefined) return false;
    if (until <= this.now()) {
      this.backoffUntil.delete(key);
      return false;
    }
    return true;
  }

  /** 동시 요청 수가 남는 만큼 우선순위가 높은 작업부터 보냅니다. */
  private pump(): void {
    if (this.disposed || this.inFlight.size >= this.options.maxInFlight) return;
    const candidates: RenderJob<Meta>[] = [];
    for (const job of this.wanted.values()) {
      if (!this.inFlight.has(job.key) && !this.isBackingOff(job.key)) candidates.push(job);
    }
    candidates.sort((a, b) => a.priority - b.priority || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const job of candidates) {
      if (this.inFlight.size >= this.options.maxInFlight) break;
      this.issue(job);
    }
  }

  /** 작업 하나를 백엔드에 보냅니다. */
  private issue(job: RenderJob<Meta>): void {
    const flight: InFlight<Meta> = { job, requestId: this.options.nextRequestId(), cancelled: false };
    this.inFlight.set(job.key, flight);
    let promise: Promise<Bitmap>;
    try {
      promise = this.options.render({ ...job.params, requestId: flight.requestId });
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise.then(
      (bitmap) => this.settle(flight, bitmap, null),
      (error: unknown) => this.settle(flight, null, error),
    );
  }

  /**
   * 보낸 작업이 끝났을 때 처리합니다.
   * 성공이면 (취소를 요청했더라도) 결과를 넘기고, 취소 오류는 무시하며, 그 밖의 오류는 잠시 재시도를 막습니다.
   */
  private settle(flight: InFlight<Meta>, bitmap: Bitmap | null, error: unknown): void {
    const key = flight.job.key;
    if (this.inFlight.get(key) === flight) this.inFlight.delete(key);
    if (this.disposed) return;

    if (bitmap) {
      const current = this.wanted.get(key);
      if (current) this.wanted.delete(key);
      this.options.onResult(current ?? flight.job, bitmap, current !== undefined);
    } else if (!isCancelledError(error) && !flight.cancelled) {
      this.backoffUntil.set(key, this.now() + this.options.retryAfterMs);
      this.options.onError?.(flight.job, error);
      this.scheduleRetry();
    }
    this.pump();
  }

  /** 문서별로 모아 둔 취소 요청을 보냅니다. */
  private sendCancels(toCancel: Map<DocId, number[]>): void {
    for (const [docId, ids] of toCancel) {
      if (ids.length > 0) this.options.cancel(docId, ids);
    }
  }

  /** 실패 대기 시간이 지나면 다시 보내 보도록 타이머를 겁니다. */
  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    const setTimer = this.options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
    this.retryTimer = setTimer(() => {
      this.retryTimer = null;
      // 더 이상 원하지 않는 키의 대기 기록은 지워 타이머가 쓸데없이 반복되지 않게 합니다.
      for (const key of [...this.backoffUntil.keys()]) {
        if (!this.wanted.has(key)) this.backoffUntil.delete(key);
      }
      this.pump();
      if (this.backoffUntil.size > 0) this.scheduleRetry();
    }, this.options.retryAfterMs);
  }

  /** 재시도 타이머를 멈춥니다. */
  private clearRetryTimer(): void {
    if (this.retryTimer === null) return;
    const clearTimer = this.options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as number));
    clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  /** 현재 시각(ms)입니다. */
  private now(): number {
    return this.options.now ? this.options.now() : performance.now();
  }
}
