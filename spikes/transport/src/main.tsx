// 스파이크 앱의 React 진입점입니다. 첫 페인트 시각을 잰 뒤 MPDF_BENCH_MODE가 지정한 벤치마크를 실행하고 종료합니다.
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import * as B from "./bench";

const T_MODULE = performance.now();
let started = false;

type Json = Record<string, unknown>;

/** 상태 표시줄 문구를 바꾸고 같은 내용을 진행 로그에 남깁니다. */
function setStatus(s: string) {
  const el = document.getElementById("status");
  if (el) el.textContent = s;
  void B.progress(`status ${s}`);
}

/** 요청 단위 타임아웃(ms)입니다. */
let REQ_TIMEOUT = 15000;

/** 쪽 전체를 폭 w로 렌더해 그립니다(요청 단위 타임아웃 적용). 멈추면 예외로 모드를 끝냅니다. */
async function showPage(stage: B.Stage, view: B.Method, page: number, w: number): Promise<B.Sample> {
  const s = await B.runOneT(stage, view, page, "full", w, 85, REQ_TIMEOUT);
  if (s.stuck) throw new Error(`stuck: ${view.id} full${w} 쪽 ${page} 단계 ${s.stuck_phase}`);
  return s;
}

/** 그리기 영역 요소를 반환합니다. */
function stageHost(): HTMLElement {
  return document.getElementById("stage")!;
}

/** 첫 화면 페인트 관련 측정값을 모읍니다. FCP 항목이 늦게 기록될 수 있어 잠시 기다립니다. */
async function startupInfo(tPaint: number): Promise<Json> {
  let paints = performance.getEntriesByType("paint");
  for (let i = 0; i < 10 && !paints.some((p) => p.name === "first-contentful-paint"); i++) {
    await B.sleep(20);
    paints = performance.getEntriesByType("paint");
  }
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  return {
    time_origin: performance.timeOrigin,
    module_ms: T_MODULE,
    raf2_ms: tPaint,
    raf2_epoch_ms: performance.timeOrigin + tPaint,
    paints: paints.map((p) => ({ name: p.name, start: p.startTime })),
    nav: nav
      ? {
          responseEnd: nav.responseEnd,
          domContentLoadedEventEnd: nav.domContentLoadedEventEnd,
          loadEventEnd: nav.loadEventEnd,
        }
      : null,
    timer_resolution_ms: B.timerResolution(),
    clock: await B.clockOffset(),
  };
}

/** 메모리 스냅숏을 찍습니다. */
function snap(label: string, cli: boolean): Promise<Json> {
  return invoke<Json>("mem_snapshot", { label, cli });
}

/** 문서를 엽니다. */
function openDoc(path: string, counting: boolean): Promise<B.OpenInfo> {
  return invoke<B.OpenInfo>("open_doc", { path, counting });
}

/** transport 모드: Rust 단독 렌더 벤치마크 후 전송 방식 × 크기 행렬을 측정합니다. */
async function modeTransport(env: B.Env, file: string): Promise<Json> {
  const open = await openDoc(file, false);
  const pageStart = B.num(env, "MPDF_BENCH_PAGE_START", 20);
  const q = B.num(env, "MPDF_BENCH_JPEG_Q", 85);
  const sizes = (env.MPDF_BENCH_SIZES ?? "sq512,sq1024,sq2048,full1190").split(",").map(B.parseSize);
  let rustBench: unknown = null;
  if (env.MPDF_BENCH_SKIP_RUST !== "1") {
    setStatus("rust bench start");
    const n = B.num(env, "MPDF_BENCH_RUST_PAGES", 20);
    rustBench = await invoke("rust_bench", {
      req: {
        pages: Array.from({ length: n }, (_, i) => (pageStart + i) % open.page_count),
        cases: sizes.map((s) => [s.kind, s.size]),
        warm_reps: 20,
        quality: q,
      },
    });
  }
  setStatus("rust bench done");
  if (env.MPDF_BENCH_SKIP_MATRIX === "1") return { open, rust_bench: rustBench, samples: [], params: null };
  const stage = new B.Stage(stageHost());
  const tm = await B.transportMatrix(stage, env, open.page_count, setStatus);
  return { open, rust_bench: rustBench, ...tm };
}

/** firstpage 모드: 앱 시작 직후 문서를 열어 첫 쪽(선택 시 미리보기 먼저)을 표시하기까지 잽니다. */
async function modeFirstPage(env: B.Env, file: string): Promise<Json> {
  const view = B.methodById(env.MPDF_BENCH_VIEW_METHOD ?? "ipc-rgba-put");
  const previewW = B.num(env, "MPDF_BENCH_PREVIEW_W", 0);
  const fullW = B.num(env, "MPDF_BENCH_FULL_W", 1190);
  await B.progress("firstpage open");
  const tOpen0 = B.nowEpoch();
  const open = await openDoc(file, false);
  const tOpen1 = B.nowEpoch();
  const stage = new B.Stage(stageHost());
  let preview: B.Sample | null = null;
  let tPreview: number | null = null;
  if (previewW > 0) {
    preview = await showPage(stage, view, 0, previewW);
    tPreview = B.nowEpoch();
  }
  const full = await showPage(stage, view, 0, fullW);
  const tFull = B.nowEpoch();
  await B.progress("firstpage shown");
  await B.attachRust(preview ? [preview, full] : [full]);
  // 시간 측정이 끝난 뒤 앱 프로세스의 실제 디스크 읽기량(ri_diskio_bytesread)을 기록합니다.
  const after = await snap("after_first_page", false);
  return {
    after,
    view: view.id,
    preview_w: previewW,
    full_w: fullW,
    open,
    t_open_start_epoch_ms: tOpen0,
    t_open_end_epoch_ms: tOpen1,
    t_preview_epoch_ms: tPreview,
    t_full_epoch_ms: tFull,
    open_to_preview_ms: tPreview !== null ? tPreview - tOpen0 : null,
    open_to_full_ms: tFull - tOpen0,
    preview,
    full,
  };
}

/** memory 모드: 유휴 → 문서 열기 → 첫 쪽 → 여러 쪽 넘김 → 안정화 시점의 메모리를 잽니다. */
async function modeMemory(env: B.Env, file: string): Promise<Json> {
  const idleMs = B.num(env, "MPDF_BENCH_IDLE_MS", 5000);
  const view = B.methodById(env.MPDF_BENCH_VIEW_METHOD ?? "ipc-rgba-put");
  const keep = B.num(env, "MPDF_BENCH_KEEP", 3);
  const flip = B.num(env, "MPDF_BENCH_FLIP", 30);
  const fullW = B.num(env, "MPDF_BENCH_FULL_W", 1190);
  const flipDelay = B.num(env, "MPDF_BENCH_FLIP_DELAY_MS", 50);
  const settleMs = B.num(env, "MPDF_BENCH_SETTLE_MS", 3000);
  const snaps: Json[] = [];
  setStatus("idle");
  await B.sleep(idleMs);
  snaps.push(await snap("idle", true));
  const open = await openDoc(file, false);
  snaps.push(await snap("after_open", true));
  const stages: B.Stage[] = [];
  const flips: B.Sample[] = [];
  for (let i = 0; i < flip; i++) {
    setStatus(`flip ${i + 1}/${flip}`);
    const st = new B.Stage(stageHost());
    stages.push(st);
    flips.push(await showPage(st, view, i % open.page_count, fullW));
    // 뷰어처럼 최근 keep개 쪽 캔버스만 유지합니다.
    while (stages.length > keep) stages.shift()!.dispose();
    if (i === 0) snaps.push(await snap("first_page", true));
    await B.sleep(flipDelay);
  }
  await B.attachRust(flips);
  snaps.push(await snap("after_flip", true));
  await B.sleep(settleMs);
  snaps.push(await snap("settled", true));
  return { view: view.id, keep, flip, full_w: fullW, idle_ms: idleMs, open, flips, snaps };
}

/** openprobe 모드: 읽기 계측 리더로 열어 PDFium이 실제로 읽은 바이트 수와 RSS 변화를 잽니다. */
async function modeOpenProbe(env: B.Env, file: string): Promise<Json> {
  const view = B.methodById(env.MPDF_BENCH_VIEW_METHOD ?? "ipc-rgba-put");
  const pagesAfter = B.num(env, "MPDF_BENCH_PROBE_PAGES", 10);
  const snaps: Json[] = [];
  const reads: Json = {};
  snaps.push(await snap("before_open", false));
  const open = await openDoc(file, true);
  reads.after_open = await invoke("read_stats");
  snaps.push(await snap("after_open", false));
  const stage = new B.Stage(stageHost());
  const samples: B.Sample[] = [];
  samples.push(await showPage(stage, view, 0, 1190));
  reads.after_first_page = await invoke("read_stats");
  snaps.push(await snap("after_first_page", false));
  for (let i = 1; i <= pagesAfter; i++) samples.push(await showPage(stage, view, i, 1190));
  reads[`after_${pagesAfter + 1}_pages`] = await invoke("read_stats");
  snaps.push(await snap(`after_${pagesAfter + 1}_pages`, false));
  await B.attachRust(samples);
  return { view: view.id, open, reads, snaps, samples };
}

/** 벤치마크 모드를 실행하고 결과 JSON을 쓴 뒤 종료합니다. */
async function main(tPaint: number, viaRaf: boolean) {
  const cfg = await invoke<B.BenchConfig>("bench_config");
  const env = cfg.boot.env;
  const mode = env.MPDF_BENCH_MODE;
  const tag = env.MPDF_BENCH_TAG ?? String(Date.now());
  if (!mode) {
    setStatus("manual mode: MPDF_BENCH_MODE 없음");
    return;
  }
  REQ_TIMEOUT = B.num(env, "MPDF_BENCH_REQ_TIMEOUT_MS", 15000);
  setStatus(`${mode} start`);
  const result: Json = {
    mode,
    tag,
    ua: navigator.userAgent,
    dpr: window.devicePixelRatio,
    screen: { w: screen.width, h: screen.height },
    boot: cfg.boot,
  };
  try {
    result.startup = { ...(await startupInfo(tPaint)), paint_via_raf: viaRaf };
    // 페이지 로드 이벤트는 첫 페인트 이후 다시 읽어야 finished가 들어 있습니다.
    const cfg2 = await invoke<B.BenchConfig>("bench_config");
    result.page_events = cfg2.page_events;
    result.pdfium_bind_ms = cfg2.pdfium_bind_ms;
    const file = env.MPDF_BENCH_FILE;
    if (mode !== "startup" && !file) throw new Error("MPDF_BENCH_FILE 없음");
    if (mode === "transport") result.transport = await modeTransport(env, file);
    else if (mode === "firstpage") result.firstpage = await modeFirstPage(env, file);
    else if (mode === "memory") result.memory = await modeMemory(env, file);
    else if (mode === "openprobe") result.openprobe = await modeOpenProbe(env, file);
    else if (mode !== "startup") throw new Error(`unknown mode ${mode}`);
    result.ok = true;
  } catch (e) {
    result.ok = false;
    result.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
  }
  result.end_epoch_ms = B.nowEpoch();
  await invoke("write_out", { name: `${mode}-${tag}.json`, content: JSON.stringify(result) });
  setStatus(`${mode} done ok=${result.ok}${result.error ? ` error=${String(result.error).split("\n")[0]}` : ""}`);
  if (env.MPDF_BENCH_NO_EXIT !== "1") await invoke("exit_app", { code: result.ok ? 0 : 1 });
}

/** 첫 렌더 직후 두 번의 rAF로 첫 페인트 시점을 잡고 벤치마크를 시작합니다. */
function App() {
  useEffect(() => {
    if (started) return;
    started = true;
    let fired = false;
    const go = (viaRaf: boolean) => {
      if (fired) return;
      fired = true;
      if (!viaRaf) console.warn("rAF 미발생: 시간 제한 경로로 시작합니다");
      void main(performance.now(), viaRaf);
    };
    requestAnimationFrame(() => requestAnimationFrame(() => go(true)));
    setTimeout(() => go(false), 3000);
  }, []);
  return (
    <>
      <h1 style={{ margin: 8, fontSize: 16 }}>mPDF transport spike</h1>
      <div id="status" />
      <div id="stage" />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
