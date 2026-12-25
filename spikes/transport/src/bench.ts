// 픽셀 전송 벤치마크 로직입니다. 요청 → 수신 → 디코드 → 캔버스 그리기 → 완료 확인 시점을 잽니다.
import { invoke } from "@tauri-apps/api/core";

export type Env = Record<string, string>;

export interface Boot {
  pid: number;
  process_start_epoch_ms: number | null;
  main_epoch_ms: number;
  setup_epoch_ms: number;
  pdfium_path: string;
  out_dir: string;
  env: Env;
}

export interface BenchConfig {
  boot: Boot;
  page_events: [string, number][];
  pdfium_bind_ms: number | null;
}

export interface OpenInfo {
  page_count: number;
  open_ms: number;
  page0_w_pt: number;
  page0_h_pt: number;
  file_bytes: number;
  counting_reader: boolean;
  self_before: unknown;
  self_after: unknown;
  reads_after_open: unknown;
}

export interface Method {
  id: string;
  via: "ipc" | "proto";
  fmt: "rgba" | "jpeg" | "png";
  draw: "put" | "bitmap" | "img";
}

// 비교 대상 전송 방식입니다. (a) ipc+RGBA, (b) 프로토콜+RGBA, (c) 프로토콜+JPEG, (d) ipc+JPEG, 추가로 PNG.
export const METHODS: Method[] = [
  { id: "ipc-rgba-put", via: "ipc", fmt: "rgba", draw: "put" },
  { id: "ipc-rgba-bitmap", via: "ipc", fmt: "rgba", draw: "bitmap" },
  { id: "proto-rgba-put", via: "proto", fmt: "rgba", draw: "put" },
  { id: "proto-rgba-bitmap", via: "proto", fmt: "rgba", draw: "bitmap" },
  { id: "ipc-jpeg-bitmap", via: "ipc", fmt: "jpeg", draw: "bitmap" },
  { id: "proto-jpeg-bitmap", via: "proto", fmt: "jpeg", draw: "bitmap" },
  { id: "proto-jpeg-img", via: "proto", fmt: "jpeg", draw: "img" },
  { id: "proto-png-bitmap", via: "proto", fmt: "png", draw: "bitmap" },
];

interface TileReq {
  rid: number;
  page: number;
  kind: "square" | "full";
  size: number;
  fmt: string;
  q: number;
  keep_page: boolean;
}

export interface Sample {
  rid: number;
  method: string;
  page: number;
  kind: string;
  size: number;
  w: number;
  h: number;
  bytes: number;
  /** 요청 → 데이터 수신(ArrayBuffer) */
  recv_ms: number;
  /** 수신 → 디코드 완료(ImageData/ImageBitmap) */
  decode_ms: number;
  /** 그리기 호출 */
  draw_ms: number;
  /** 1픽셀 getImageData로 그리기 완료를 강제 확인 */
  fence_ms: number;
  /** 다음 rAF까지 */
  frame_ms: number;
  frame_timeout: boolean;
  /** 요청 → 그리기 완료 확인 (주 지표) */
  total_ms: number;
  /** 요청 → 다음 프레임 */
  total_frame_ms: number;
  pixel: number[];
  t0_epoch_ms: number;
  rust?: unknown;
  warmup?: boolean;
  iter?: number;
  /** 요청 단위 타임아웃에 걸렸는지 */
  stuck?: boolean;
  /** 멈춘 단계 */
  stuck_phase?: string;
}

/** 요청 하나의 진행 단계입니다. 타임아웃 시 어디서 멈췄는지 기록합니다. */
export interface Trace {
  rid: number;
  method: string;
  size: string;
  page: number;
  phase: string;
}

/** 빈 추적 객체를 만듭니다. */
const newTrace = (): Trace => ({ rid: 0, method: "", size: "", page: -1, phase: "idle" });

/** 진행 로그 한 줄을 남깁니다. 하네스가 이 파일의 변화로 멈춤을 감지합니다. 실패해도 측정을 멈추지 않습니다. */
export async function progress(line: string): Promise<void> {
  try {
    await invoke("progress", { line });
  } catch {
    // 진행 로그 실패는 무시합니다.
  }
}

const MIME: Record<string, string> = {
  rgba: "application/octet-stream",
  jpeg: "image/jpeg",
  png: "image/png",
};

let ridSeq = 1;

/** 웹뷰 시계 기준 epoch 밀리초입니다. */
export const nowEpoch = () => performance.timeOrigin + performance.now();

/** 지정 시간만큼 기다립니다. */
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 플랫폼별 커스텀 프로토콜 기본 URL을 반환합니다. */
function protoBase(): string {
  return navigator.userAgent.includes("Windows") ? "http://tile.localhost/t" : "tile://localhost/t";
}

/** 타일 요청을 커스텀 프로토콜 URL로 바꿉니다. */
function tileUrl(r: TileReq): string {
  return `${protoBase()}?rid=${r.rid}&page=${r.page}&kind=${r.kind}&size=${r.size}&fmt=${r.fmt}&q=${r.q}&keep=${r.keep_page ? 1 : 0}`;
}

/** 다음 애니메이션 프레임을 기다립니다. 창이 가려져 rAF가 멈추면 시간 제한으로 빠져나옵니다. */
function nextFrame(timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(true);
      }
    }, timeoutMs);
    requestAnimationFrame(() => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(false);
      }
    });
  });
}

/** 타일을 그릴 캔버스 하나를 관리합니다. 캔버스 1px = 장치 1px이 되도록 CSS 크기를 맞춥니다. */
export class Stage {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;

  /** 캔버스를 만들어 host에 붙입니다. */
  constructor(host: HTMLElement) {
    this.canvas = document.createElement("canvas");
    this.canvas.width = 1;
    this.canvas.height = 1;
    host.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d", { alpha: false })!;
  }

  /** 필요한 크기보다 작으면 캔버스를 키웁니다. */
  ensure(w: number, h: number) {
    if (this.canvas.width < w || this.canvas.height < h) {
      const dpr = window.devicePixelRatio || 1;
      this.canvas.width = Math.max(w, this.canvas.width);
      this.canvas.height = Math.max(h, this.canvas.height);
      this.canvas.style.width = `${this.canvas.width / dpr}px`;
      this.canvas.style.height = `${this.canvas.height / dpr}px`;
    }
  }

  /** 캔버스를 DOM에서 떼고 백킹 스토어를 해제합니다. */
  dispose() {
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.canvas.remove();
  }
}

/** 한 방식으로 타일 하나를 요청해 화면에 그리고 구간별 시간을 잽니다. */
export async function runOne(
  stage: Stage,
  m: Method,
  page: number,
  kind: "square" | "full",
  size: number,
  q = 85,
  tr: Trace = newTrace(),
): Promise<Sample> {
  const req: TileReq = { rid: ridSeq++, page, kind, size, fmt: m.fmt, q, keep_page: false };
  const ctx = stage.ctx;
  Object.assign(tr, { rid: req.rid, method: m.id, size: `${kind}${size}`, page, phase: "request" });
  const t0Epoch = nowEpoch();
  const t0 = performance.now();
  let t1: number;
  let t2: number;
  let w = 0;
  let h = 0;
  let bytes = 0;
  if (m.draw === "img") {
    // <img> 경로: 전송과 디코드를 분리할 수 없어 decode() 완료까지를 recv로 기록합니다.
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.src = tileUrl(req);
    await img.decode();
    t1 = performance.now();
    t2 = t1;
    tr.phase = "draw";
    w = img.naturalWidth;
    h = img.naturalHeight;
    stage.ensure(w, h);
    ctx.drawImage(img, 0, 0);
  } else {
    let buf: ArrayBuffer;
    if (m.via === "ipc") {
      buf = await invoke<ArrayBuffer>("render_ipc", { req });
    } else {
      const res = await fetch(tileUrl(req));
      if (!res.ok) throw new Error(`tile ${res.status}: ${await res.text()}`);
      buf = await res.arrayBuffer();
    }
    t1 = performance.now();
    tr.phase = "decode";
    if (!(buf instanceof ArrayBuffer)) throw new Error(`not ArrayBuffer: ${typeof buf}`);
    bytes = buf.byteLength;
    if (m.fmt === "rgba") {
      w = size;
      h = bytes / (4 * w);
      const data = new ImageData(new Uint8ClampedArray(buf), w, h);
      if (m.draw === "put") {
        t2 = performance.now();
        stage.ensure(w, h);
        ctx.putImageData(data, 0, 0);
      } else {
        const bmp = await createImageBitmap(data);
        t2 = performance.now();
        stage.ensure(w, h);
        ctx.drawImage(bmp, 0, 0);
        bmp.close();
      }
    } else {
      const bmp = await createImageBitmap(new Blob([buf], { type: MIME[m.fmt] }));
      t2 = performance.now();
      w = bmp.width;
      h = bmp.height;
      stage.ensure(w, h);
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
    }
  }
  const t3 = performance.now();
  tr.phase = "fence";
  // 1픽셀 읽기로 앞선 그리기 명령이 실제로 끝났는지 강제 확인합니다(GPU 캔버스 동기화).
  const px = ctx.getImageData(w >> 1, h >> 1, 1, 1).data;
  const t4 = performance.now();
  tr.phase = "frame";
  const timedOut = await nextFrame();
  const t5 = performance.now();
  tr.phase = "done";
  return {
    rid: req.rid,
    method: m.id,
    page,
    kind,
    size,
    w,
    h,
    bytes,
    recv_ms: t1 - t0,
    decode_ms: t2 - t1,
    draw_ms: t3 - t2,
    fence_ms: t4 - t3,
    frame_ms: t5 - t4,
    frame_timeout: timedOut,
    total_ms: t4 - t0,
    total_frame_ms: t5 - t0,
    pixel: [px[0], px[1], px[2], px[3]],
    t0_epoch_ms: t0Epoch,
  };
}

/**
 * runOne에 요청 단위 타임아웃을 씌웁니다. 시간 안에 끝나지 않으면 멈춘 방식·크기·쪽·단계를 담은 stuck 샘플을 반환하고
 * 진행 로그에 STUCK 줄을 남깁니다. 멈춘 요청은 백그라운드에서 계속 남을 수 있습니다.
 */
export async function runOneT(
  stage: Stage,
  m: Method,
  page: number,
  kind: "square" | "full",
  size: number,
  q: number,
  timeoutMs: number,
): Promise<Sample> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const tr = newTrace();
  const r = await Promise.race([runOne(stage, m, page, kind, size, q, tr), timeout]);
  clearTimeout(timer);
  if (r) return r;
  const stuck: Sample = {
    rid: tr.rid,
    method: m.id,
    page,
    kind,
    size,
    w: 0,
    h: 0,
    bytes: 0,
    recv_ms: NaN,
    decode_ms: NaN,
    draw_ms: NaN,
    fence_ms: NaN,
    frame_ms: NaN,
    frame_timeout: false,
    total_ms: NaN,
    total_frame_ms: NaN,
    pixel: [],
    t0_epoch_ms: nowEpoch() - timeoutMs,
    stuck: true,
    stuck_phase: tr.phase,
  };
  await progress(`STUCK method=${m.id} size=${kind}${size} page=${page} rid=${tr.rid} phase=${tr.phase} timeout_ms=${timeoutMs}`);
  return stuck;
}

/** performance.now()의 최소 관측 간격(ms)을 잽니다. */
export function timerResolution(): number {
  let min = Infinity;
  let last = performance.now();
  const end = last + 30;
  for (;;) {
    const t = performance.now();
    if (t !== last) {
      min = Math.min(min, t - last);
      last = t;
    }
    if (t > end) break;
  }
  return min;
}

/** 웹뷰 시계와 Rust 시계의 차이(rust - webview, ms)를 왕복 중간값 기준으로 잽니다. */
export async function clockOffset(): Promise<{ offset_ms: number; rtt_ms: number }[]> {
  const out = [];
  for (let i = 0; i < 7; i++) {
    const a = nowEpoch();
    const r = await invoke<number>("epoch_now");
    const b = nowEpoch();
    out.push({ offset_ms: r - (a + b) / 2, rtt_ms: b - a });
  }
  return out;
}

/** 환경 변수 숫자 값을 읽습니다. */
export function num(env: Env, key: string, dflt: number): number {
  const v = env[key];
  return v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : dflt;
}

/** 환경 변수로 고른 방식 목록을 반환합니다. */
export function pickMethods(env: Env): Method[] {
  const want = env.MPDF_BENCH_METHODS;
  if (!want) return METHODS;
  const ids = want.split(",").map((s) => s.trim());
  return METHODS.filter((m) => ids.includes(m.id));
}

/** 방식 id로 방식을 찾습니다. */
export function methodById(id: string): Method {
  const m = METHODS.find((x) => x.id === id);
  if (!m) throw new Error(`unknown method ${id}`);
  return m;
}

/** "sq512" 같은 크기 표기를 (kind, size)로 바꿉니다. */
export function parseSize(s: string): { kind: "square" | "full"; size: number; label: string } {
  const size = parseInt(s.replace(/\D+/g, ""), 10);
  return { kind: s.startsWith("full") ? "full" : "square", size, label: s };
}

/** 누적된 Rust 측정값을 가져와 rid로 샘플에 붙입니다. */
export async function attachRust(samples: Sample[]) {
  const rt = await invoke<{ rid: number }[]>("take_timings");
  const byRid = new Map(rt.map((r) => [r.rid, r]));
  for (const s of samples) if (s.rust === undefined) s.rust = byRid.get(s.rid) ?? null;
}

/**
 * 전송 방식 × 타일 크기 행렬을 측정합니다.
 * 반복 i마다 같은 쪽을 모든 방식이 연속으로 렌더하고, 방식 순서를 반복마다 회전해 순서 효과를 줄입니다.
 */
export async function transportMatrix(
  stage: Stage,
  env: Env,
  pageCount: number,
  setStatus: (s: string) => void,
): Promise<{ samples: Sample[]; params: unknown; aborted: string | null; stuck: unknown[] }> {
  const iters = num(env, "MPDF_BENCH_ITER", 30);
  const warm = num(env, "MPDF_BENCH_WARMUP", 3);
  const q = num(env, "MPDF_BENCH_JPEG_Q", 85);
  const pageStart = num(env, "MPDF_BENCH_PAGE_START", 20);
  const sizes = (env.MPDF_BENCH_SIZES ?? "sq512,sq1024,sq2048,full1190").split(",").map(parseSize);
  const methods = pickMethods(env);
  const reqTimeout = num(env, "MPDF_BENCH_REQ_TIMEOUT_MS", 15000);
  const maxStuck = num(env, "MPDF_BENCH_MAX_STUCK", 5);
  const pages = Array.from({ length: warm + iters }, (_, i) => (pageStart + i) % pageCount);
  const samples: Sample[] = [];
  let stuckCount = 0;
  let aborted: string | null = null;
  outer: for (const sz of sizes) {
    setStatus(`transport ${sz.label}`);
    await progress(`size ${sz.label} start`);
    for (let i = 0; i < warm + iters; i++) {
      for (let k = 0; k < methods.length; k++) {
        const m = methods[(i + k) % methods.length];
        const s = await runOneT(stage, m, pages[i], sz.kind, sz.size, q, reqTimeout);
        s.warmup = i < warm;
        s.iter = i;
        samples.push(s);
        if (s.stuck && ++stuckCount >= maxStuck) {
          aborted = `stuck ${stuckCount}회: 마지막 ${s.method} ${sz.label} 쪽 ${s.page} 단계 ${s.stuck_phase}`;
          await progress(`ABORT ${aborted}`);
          break outer;
        }
      }
      await progress(`size ${sz.label} iter ${i + 1}/${warm + iters} done`);
    }
    await attachRust(samples);
  }
  await attachRust(samples);
  return {
    samples,
    aborted,
    stuck: samples.filter((s) => s.stuck).map((s) => ({ method: s.method, kind: s.kind, size: s.size, page: s.page, rid: s.rid, phase: s.stuck_phase, iter: s.iter })),
    params: { iters, warm, q, pageStart, sizes, methods: methods.map((m) => m.id), pages, reqTimeout, maxStuck },
  };
}
