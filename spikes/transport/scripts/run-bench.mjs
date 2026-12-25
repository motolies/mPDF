// mPDF M0 S1 픽셀 전송 스파이크 실행기입니다.
// 릴리스 .app을 환경 변수로 반복 실행해 원시 결과를 out/raw/에 모으고, 집계 결과를 results/*.json에 씁니다.
// 사용: node scripts/run-bench.mjs <단계...> [--view=방식] [--n=횟수]
//   단계: startup, firstpage, memory, openprobe, transport, bundle, synth, summary
// 사전 조건: pnpm tauri build 로 .app과 .dmg를 만든 상태여야 합니다.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "out");
const RAW = path.join(OUT, "raw");
const RESULTS = path.join(ROOT, "results");
const BUNDLE = path.join(ROOT, "src-tauri/target/release/bundle");
const APP = path.join(BUNDLE, "macos/mpdf-transport-spike.app");
const BIN = path.join(APP, "Contents/MacOS/transport-spike");
const PDFIUM = path.join(APP, "Contents/Frameworks/libpdfium.dylib");
// 입력 문서는 환경 변수로 받습니다. 기본값은 저장소의 target/tmp/ 아래입니다.
const INPUTS = path.resolve(ROOT, "../../target/tmp");
const REAL = process.env.MPDF_REAL_FILE ?? path.join(INPUTS, "real-book.pdf");
const SYNTH_DIR = process.env.MPDF_SYNTH_DIR ?? path.join(INPUTS, "synth");
const SYNTH = path.join(SYNTH_DIR, "scan-500mb.pdf");
const TOOLS = path.join(OUT, "tools");
const CACHESTAT = path.join(TOOLS, "cachestat");

const args = process.argv.slice(2);
const opt = Object.fromEntries(args.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")));
const phases = args.filter((a) => !a.startsWith("--"));
const VIEW = opt.view ?? "ipc-rgba-put";

/** 고해상도 epoch 밀리초입니다. */
const now = () => performance.timeOrigin + performance.now();
/** 지정 시간만큼 기다립니다. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 소수 셋째 자리로 반올림합니다. */
const r3 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);
/** 바이트를 MiB로 바꿉니다. */
const mib = (b) => (b === null || b === undefined ? null : r3(b / 1048576));

/** 선형 보간 백분위수(R-7, numpy 기본값과 같음)입니다. */
function quantile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/** 숫자 배열의 n·중앙값·p95·평균·최소·최대를 계산합니다. */
function stats(arr) {
  const a = arr.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mean = a.reduce((s, x) => s + x, 0) / a.length;
  return {
    n: a.length,
    median: r3(quantile(a, 0.5)),
    p95: r3(quantile(a, 0.95)),
    mean: r3(mean),
    min: r3(a[0]),
    max: r3(a[a.length - 1]),
  };
}

/** 결과 JSON을 results/에 씁니다. */
function writeResult(name, obj) {
  fs.mkdirSync(RESULTS, { recursive: true });
  const p = path.join(RESULTS, name);
  fs.writeFileSync(p, JSON.stringify({ generated_at: new Date().toISOString(), ...obj }, null, 2) + "\n");
  console.log(`wrote ${path.relative(ROOT, p)}`);
}

/** 원시 실행 기록을 out/에 씁니다. */
function writeRaw(name, obj) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), JSON.stringify(obj));
}

/** 캐시 도구를 컴파일합니다. */
function buildTools() {
  fs.mkdirSync(TOOLS, { recursive: true });
  execFileSync("clang", ["-O2", "-o", CACHESTAT, path.join(ROOT, "scripts/cachestat.c")]);
}

/** 파일의 OS 캐시 상주량을 확인하거나(evict=true면) 비웁니다. 파일 내용은 바꾸지 않습니다. */
function cache(file, evict = false) {
  return JSON.parse(execFileSync(CACHESTAT, evict ? [file, "evict"] : [file]).toString());
}

/** macOS 화면 잠금 여부를 ioreg의 IOConsoleLocked로 확인합니다. 잠금 중에는 창이 가려진 것으로 처리됩니다. */
function screenLocked() {
  try {
    return /"IOConsoleLocked" = Yes/.test(execFileSync("ioreg", ["-n", "Root", "-d1"]).toString());
  } catch {
    return null;
  }
}

/** 측정 환경 정보를 모읍니다. */
function machine() {
  const sw = execFileSync("sw_vers").toString().trim().split("\n").map((l) => l.split(":\t"));
  const lock = fs.readFileSync(path.join(ROOT, "src-tauri/Cargo.lock"), "utf8");
  const ver = (name) => lock.match(new RegExp(`name = "${name}"\\nversion = "([^"]+)"`))?.[1] ?? null;
  let pdfiumVersion = null;
  try {
    pdfiumVersion = fs.readFileSync(path.join(ROOT, "../../src-tauri/libs/mac-arm64/VERSION"), "utf8").trim().split("\n").join(" ");
  } catch {}
  return {
    os: Object.fromEntries(sw),
    cpu: os.cpus()[0]?.model,
    cpu_count: os.cpus().length,
    total_mem_gib: r3(os.totalmem() / 2 ** 30),
    node: process.version,
    crates: { tauri: ver("tauri"), wry: ver("wry"), "pdfium-render": ver("pdfium-render"), "jpeg-encoder": ver("jpeg-encoder"), png: ver("png") },
    pdfium: pdfiumVersion,
    build: "cargo release (opt-level=3, lto, codegen-units=1, strip, panic=abort), pnpm tauri build",
  };
}

/** 문서 식별 정보(이름·크기)입니다. */
function docInfo(file, pageCount = null) {
  // 결과는 커밋하므로 실제 문서의 파일 이름은 적지 않습니다.
  return { name: file === REAL ? "real-book.pdf" : path.basename(file), bytes: fs.statSync(file).size, mib: mib(fs.statSync(file).size), page_count: pageCount };
}

/** 화면 잠금이 풀릴 때까지 기다립니다. 사용자의 자동 잠금 설정은 건드리지 않습니다. */
async function waitUnlocked() {
  let warned = false;
  while (screenLocked()) {
    if (!warned) console.log(`[${new Date().toISOString()}] 화면 잠김: 해제를 기다립니다`);
    warned = true;
    await sleep(15000);
  }
  if (warned) console.log(`[${new Date().toISOString()}] 화면 잠금 해제됨: 측정을 이어 갑니다`);
}

/**
 * 앱을 한 번 실행하고 앱이 쓴 결과 JSON을 읽습니다.
 * 실행 중 화면이 잠기면(웹뷰가 멈추고 CPU 정책이 바뀌어 값이 대표성을 잃음) 앱을 종료하고 aborted_locked로 표시합니다.
 */
async function runAppOnce(mode, tag, env, timeoutMs, watchLock, stallMs = 90000) {
  fs.mkdirSync(RAW, { recursive: true });
  const outFile = path.join(RAW, `${mode}-${tag}.json`);
  const progressFile = path.join(RAW, `progress-${mode}-${tag}.log`);
  fs.rmSync(outFile, { force: true });
  fs.rmSync(progressFile, { force: true });
  const lockedBefore = screenLocked();
  const spawnEpoch = now();
  const child = spawn(BIN, [], {
    env: { ...process.env, MPDF_BENCH_MODE: mode, MPDF_BENCH_TAG: tag, MPDF_BENCH_OUT: RAW, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr = (stderr + d).slice(-8000);
  });
  let abortedLocked = false;
  let stalled = false;
  // 진행 로그 크기가 stallMs 동안 그대로면 멈춘 것으로 보고 앱을 종료합니다.
  let lastSize = -1;
  let lastChange = now();
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve("timeout");
    }, timeoutMs);
    const watchTimer = setInterval(() => {
      if (watchLock && screenLocked()) {
        abortedLocked = true;
        child.kill("SIGKILL");
        return;
      }
      const size = fs.existsSync(progressFile) ? fs.statSync(progressFile).size : 0;
      if (size !== lastSize) {
        lastSize = size;
        lastChange = now();
      } else if (now() - lastChange > stallMs) {
        stalled = true;
        child.kill("SIGKILL");
      }
    }, 2000);
    child.on("exit", (c, sig) => {
      clearTimeout(timer);
      clearInterval(watchTimer);
      resolve(c ?? sig);
    });
  });
  const progressLines = fs.existsSync(progressFile) ? fs.readFileSync(progressFile, "utf8").trim().split("\n") : [];
  const lastProgress = progressLines.at(-1) ?? null;
  const stuckLines = progressLines.filter((l) => / (STUCK|ABORT) /.test(l));
  const exitEpoch = now();
  const screen_locked = lockedBefore || abortedLocked || screenLocked();
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(outFile, "utf8"));
  } catch {}
  if (stalled) console.warn(`run ${mode}-${tag} stalled ${stallMs}ms: last progress = ${lastProgress}`);
  else if (!abortedLocked && (!data || !data.ok)) console.warn(`run ${mode}-${tag} failed: exit=${code} ${data?.error ?? stderr.slice(-500)}`);
  return { mode, tag, screen_locked, aborted_locked: abortedLocked, stalled, last_progress: lastProgress, stuck_lines: stuckLines, spawn_epoch_ms: spawnEpoch, exit_epoch_ms: exitEpoch, wall_ms: exitEpoch - spawnEpoch, exit_code: code, stderr_tail: stderr.slice(-1500), data };
}

/**
 * 앱을 실행합니다. allowLocked가 거짓이면 화면 잠금 해제를 기다린 뒤 실행하고, 실행 중 잠기면 다시 시도합니다.
 * before는 실행 직전에 호출할 준비 작업(예: 파일 캐시 비우기)이며 결과를 r.before에 붙입니다.
 */
async function runApp(mode, tag, env = {}, timeoutMs = 120000, { allowLocked = false, before = null } = {}) {
  // --allow-locked=1, --stall=<ms>는 계측 장치 자체를 시험할 때만 씁니다.
  const allow = allowLocked || opt["allow-locked"] === "1";
  const stallMs = Number(opt.stall ?? 90000);
  for (let attempt = 0; ; attempt++) {
    if (!allow) await waitUnlocked();
    const prep = before ? before() : null;
    const r = await runAppOnce(mode, tag, env, timeoutMs, !allow, stallMs);
    r.before = prep;
    r.attempt = attempt;
    if (!r.aborted_locked) return r;
    console.warn(`run ${mode}-${tag}: 실행 중 화면 잠김 → 중단하고 다시 시도합니다`);
  }
}

/** 실패·멈춘 실행의 요약입니다(어느 단계에서 멈췄는지 포함). */
function failures(runs) {
  return runs
    .filter((r) => !r.data?.ok)
    .map((r) => ({ tag: r.tag, exit_code: r.exit_code ?? null, stalled: r.stalled ?? null, last_progress: r.last_progress ?? null, stuck_lines: r.stuck_lines ?? [], error: r.data?.error ?? null }));
}

/** 스냅숏에서 프로세스 종류별 phys_footprint·RSS를 정리합니다. */
function memRow(s) {
  const kind = (name) =>
    name === "transport-spike" ? "app" : name.replace("com.apple.WebKit.", "webkit_").toLowerCase();
  const by = {};
  for (const p of s.procs) {
    const k = kind(p.name);
    by[k] ??= { phys_footprint_mib: 0, rss_mib: 0, count: 0 };
    by[k].phys_footprint_mib = r3(by[k].phys_footprint_mib + p.phys_footprint / 1048576);
    by[k].rss_mib = r3(by[k].rss_mib + p.resident_size / 1048576);
    by[k].count += 1;
  }
  return {
    label: s.label,
    total_phys_footprint_mib: mib(s.total_phys_footprint),
    total_rss_mib: mib(s.total_resident_size),
    footprint_cli_total_mib: mib(s.footprint_cli?.summary_bytes ?? null),
    by_process: by,
    app_diskio_bytesread_mib: mib(s.procs.find((p) => p.name === "transport-spike")?.diskio_bytesread ?? null),
  };
}

// ───────────────────────────── 단계: 콜드 스타트 ─────────────────────────────

/** startup 실행 하나에서 구간별 시간을 계산합니다. */
function startupRow(r) {
  const d = r.data;
  const st = d.startup;
  const fcp = st.paints.find((p) => p.name === "first-contentful-paint");
  const fcpEpoch = fcp ? st.time_origin + fcp.start : null;
  const pageStarted = d.page_events.find((e) => e[0] === "started")?.[1] ?? null;
  const b = d.boot;
  const offsets = st.clock.map((c) => c.offset_ms).sort((x, y) => x - y);
  return {
    tag: r.tag,
    exit_code: r.exit_code,
    screen_locked: r.screen_locked,
    spawn_to_fcp_ms: r3(fcpEpoch - r.spawn_epoch_ms),
    spawn_to_raf2_ms: r3(st.raf2_epoch_ms - r.spawn_epoch_ms),
    spawn_to_kernel_start_ms: r3(b.process_start_epoch_ms - r.spawn_epoch_ms),
    kernel_start_to_main_ms: r3(b.main_epoch_ms - b.process_start_epoch_ms),
    main_to_setup_ms: r3(b.setup_epoch_ms - b.main_epoch_ms),
    setup_to_page_started_ms: r3(pageStarted - b.setup_epoch_ms),
    page_started_to_fcp_ms: r3(fcpEpoch - pageStarted),
    time_origin_to_fcp_ms: fcp?.start ?? null,
    paint_via_raf: st.paint_via_raf,
    pdfium_bind_ms: r3(d.pdfium_bind_ms),
    webview_timer_resolution_ms: st.timer_resolution_ms,
    clock_offset_rust_minus_webview_ms: r3(quantile(offsets, 0.5)),
  };
}

/** 콜드 스타트를 반복 측정합니다. 첫 실행(빌드 직후 첫 실행)은 따로 보고합니다. */
async function phaseStartup() {
  const n = Number(opt.n ?? 10);
  const runs = [];
  for (let i = 0; i <= n; i++) {
    runs.push(await runApp("startup", `s${i}`));
    await sleep(1500);
  }
  // 앱 바이너리와 libpdfium을 OS 캐시에서 비운 뒤 실행(디스크에서 다시 읽는 경우)
  const evictRuns = [];
  for (let i = 0; i < 5; i++) {
    const r = await runApp("startup", `e${i}`, {}, 120000, { before: () => [cache(BIN, true), cache(PDFIUM, true)] });
    r.cache_evicted = r.before;
    evictRuns.push(r);
    await sleep(1500);
  }
  writeRaw("runs-startup.json", { runs, evictRuns });
  const rows = runs.map(startupRow);
  const erows = evictRuns.map(startupRow);
  const keys = ["spawn_to_fcp_ms", "spawn_to_raf2_ms", "spawn_to_kernel_start_ms", "kernel_start_to_main_ms", "main_to_setup_ms", "setup_to_page_started_ms", "page_started_to_fcp_ms", "pdfium_bind_ms"];
  const agg = (rs) => Object.fromEntries(keys.map((k) => [k, stats(rs.map((x) => x[k]))]));
  writeResult("startup.json", {
    question: "콜드 스타트(프로세스 시작 → 첫 화면)",
    conditions: {
      machine: machine(),
      how: "하네스가 .app 안의 실행 파일을 직접 spawn(LaunchServices 미경유). 시작 시각 = spawn 직전 Node 시각, 첫 화면 = WebKit first-contentful-paint(performance.timeOrigin + startTime). 보조로 React 첫 렌더 후 rAF 2회 시점(spawn_to_raf2_ms).",
      repeats: n,
      discarded_first_run: "빌드 직후 첫 실행은 코드 서명 검사·dyld 캐시 등으로 느릴 수 있어 first_run으로 따로 보고하고 통계에서 제외",
      file_cache: "warm: 앱 바이너리가 OS 캐시에 있는 상태 / binary_evicted: 실행 전마다 실행 파일과 libpdfium.dylib을 msync(MS_INVALIDATE)로 캐시에서 비움. WebKit 프레임워크는 dyld 공유 캐시에 있어 비우지 않음",
      timer_note: "WebKit performance.now() 해상도 1ms",
    },
    first_run: rows[0],
    warm: { stats: agg(rows.slice(1)), runs: rows.slice(1) },
    binary_evicted: { stats: agg(erows), runs: erows },
    target_ms: 1000,
  });
}

// ───────────────────────────── 단계: 첫 쪽 표시 ─────────────────────────────

/** firstpage 실행 하나에서 지표를 뽑습니다. */
function firstpageRow(r) {
  const d = r.data;
  const f = d.firstpage;
  const firstVisibleEpoch = f.t_preview_epoch_ms ?? f.t_full_epoch_ms;
  const self = f.after?.procs?.find((p) => p.name === "transport-spike");
  return {
    tag: r.tag,
    ok: d.ok,
    screen_locked: r.screen_locked,
    view: f.view,
    preview_w: f.preview_w,
    cache_resident_before_mib: mib(r.cache?.resident_after ?? null),
    rust_open_ms: r3(f.open.open_ms),
    open_roundtrip_ms: r3(f.t_open_end_epoch_ms - f.t_open_start_epoch_ms),
    preview_total_ms: r3(f.preview?.total_ms ?? null),
    full_total_ms: r3(f.full.total_ms),
    full_rust_render_ms: r3((f.full.rust?.render_us ?? NaN) / 1000),
    full_rust_load_ms: r3((f.full.rust?.load_us ?? NaN) / 1000),
    open_to_first_visible_ms: r3(firstVisibleEpoch - f.t_open_start_epoch_ms),
    open_to_full_ms: r3(f.open_to_full_ms),
    spawn_to_first_visible_ms: r3(firstVisibleEpoch - r.spawn_epoch_ms),
    spawn_to_full_ms: r3(f.t_full_epoch_ms - r.spawn_epoch_ms),
    app_diskio_bytesread_mib: mib(self?.diskio_bytesread ?? null),
    page_count: f.open.page_count,
  };
}

/** 첫 쪽 표시 시간을 캐시 빈/찬 상태 × 미리보기 유무로 측정합니다. */
async function phaseFirstPage(file = REAL, label = "real") {
  const n = Number(opt.n ?? 5);
  const variants = [
    { name: "direct", env: { MPDF_BENCH_PREVIEW_W: "0" } },
    { name: "preview300", env: { MPDF_BENCH_PREVIEW_W: "300" } },
  ];
  const groups = {};
  const allRuns = [];
  for (const cacheMode of ["cold", "warm"]) {
    if (cacheMode === "warm") await runApp("firstpage", `${label}-warmup`, { MPDF_BENCH_FILE: file, MPDF_BENCH_VIEW_METHOD: VIEW });
    for (const v of variants) {
      const rows = [];
      for (let i = 0; i < n; i++) {
        const r = await runApp(
          "firstpage",
          `${label}-${cacheMode}-${v.name}-${i}`,
          { MPDF_BENCH_FILE: file, MPDF_BENCH_VIEW_METHOD: VIEW, ...v.env },
          120000,
          { before: () => cache(file, cacheMode === "cold") },
        );
        r.cache = r.before;
        allRuns.push(r);
        if (r.data?.ok) rows.push(firstpageRow(r));
        await sleep(1000);
      }
      const keys = Object.keys(rows[0] ?? {}).filter((k) => typeof rows[0][k] === "number");
      groups[`${cacheMode}-${v.name}`] = { stats: Object.fromEntries(keys.map((k) => [k, stats(rows.map((x) => x[k]))])), runs: rows };
    }
  }
  writeRaw(`runs-firstpage-${label}.json`, allRuns);
  const pc = allRuns.find((r) => r.data?.ok)?.data.firstpage.open.page_count ?? null;
  writeResult(`firstpage-${label}.json`, {
    question: "500MB 스캔 문서의 첫 페이지 표시 시간",
    conditions: {
      machine: machine(),
      doc: docInfo(file, pc),
      view_method: VIEW,
      full_w_px: 1190,
      how: "앱 첫 페인트 직후 open_doc(load_pdf_from_file) → 0쪽 전체를 폭 1190px(A4 폭 2x 상당)로 렌더해 캔버스에 그리고 1px getImageData로 완료 확인. preview300은 폭 300px 미리보기를 먼저 그린 뒤 1190px로 교체.",
      cache_modes: "cold: 실행 전마다 문서를 OS 파일 캐시에서 비움(msync MS_INVALIDATE, 파일 내용 불변). warm: 직전 실행이 읽은 부분이 캐시에 있음",
      repeats_per_group: n,
      metrics: "open_to_first_visible_ms = 열기 요청 → 첫 화면(미리보기 또는 전체) 표시, spawn_to_first_visible_ms = 프로세스 spawn → 첫 화면",
    },
    groups,
    failures: failures(allRuns),
    target_ms: 2000,
  });
}

// ───────────────────────────── 단계: 메모리 ─────────────────────────────

/** 유휴·열람 중 메모리를 측정합니다. */
async function phaseMemory(file = REAL, label = "real") {
  const n = Number(opt.n ?? 3);
  const views = (opt.views ?? VIEW).split(",");
  const out = {};
  const allRuns = [];
  for (const v of views) {
    const runs = [];
    for (let i = 0; i < n; i++) {
      const r = await runApp("memory", `${label}-${v}-${i}`, { MPDF_BENCH_FILE: file, MPDF_BENCH_VIEW_METHOD: v }, 300000);
      allRuns.push(r);
      if (r.data?.ok) runs.push(r);
      await sleep(2000);
    }
    const perRun = runs.map((r) => ({
      tag: r.tag,
      screen_locked: r.screen_locked,
      snapshots: r.data.memory.snaps.map(memRow),
      open_self_rss_delta_mib: mib(r.data.memory.open.self_after.resident_size - r.data.memory.open.self_before.resident_size),
      open_self_footprint_delta_mib: mib(r.data.memory.open.self_after.phys_footprint - r.data.memory.open.self_before.phys_footprint),
      flip_total_ms: stats(r.data.memory.flips.slice(1).map((s) => s.total_ms)),
      peak_lifetime_phys_footprint_mib: mib(
        r.data.memory.snaps.at(-1).procs.reduce((s, p) => s + p.lifetime_max_phys_footprint, 0),
      ),
    }));
    const labels = perRun[0]?.snapshots.map((s) => s.label) ?? [];
    const byLabel = Object.fromEntries(
      labels.map((l) => [
        l,
        {
          total_phys_footprint_mib: stats(perRun.map((p) => p.snapshots.find((s) => s.label === l)?.total_phys_footprint_mib)),
          total_rss_mib: stats(perRun.map((p) => p.snapshots.find((s) => s.label === l)?.total_rss_mib)),
          footprint_cli_total_mib: stats(perRun.map((p) => p.snapshots.find((s) => s.label === l)?.footprint_cli_total_mib)),
        },
      ]),
    );
    out[v] = { by_label: byLabel, runs: perRun };
  }
  writeRaw(`runs-memory-${label}.json`, allRuns);
  const pc = allRuns.find((r) => r.data?.ok)?.data.memory.open.page_count ?? null;
  writeResult(`memory-${label}.json`, {
    question: "유휴 메모리와 문서 열람 중 메모리 (앱 + WebKit 보조 프로세스 합산)",
    conditions: {
      machine: machine(),
      doc: docInfo(file, pc),
      repeats: n,
      scenario:
        "첫 페인트 후 5초 대기(idle) → load_pdf_from_file(after_open) → 0쪽 표시(first_page) → 0~29쪽을 차례로 폭 1190px 전체 쪽으로 렌더·표시(쪽 사이 50ms, 최근 3쪽 캔버스만 유지)(after_flip) → 3초 대기(settled)",
      processes: "앱 프로세스 + responsibility_get_pid_responsible_for_pid가 앱 PID인 프로세스(com.apple.WebKit.WebContent, GPU, Networking)",
      metrics:
        "total_phys_footprint_mib = proc_pid_rusage ri_phys_footprint 합(Activity Monitor '메모리'와 같은 지표, GPU 소유 메모리 포함). total_rss_mib = ri_resident_size 합(공유 프레임워크 쪽이 중복 집계되어 과대). footprint_cli_total_mib = /usr/bin/footprint Summary",
    },
    views: out,
    failures: failures(allRuns),
    targets_mib: { idle: 150, viewing_500mb_doc: 500 },
  });
}

// ───────────────────────────── 단계: 열기 I/O ─────────────────────────────

/** load_pdf_from_file이 파일 전체를 올리는지, 일부만 읽는지 확인합니다. */
async function phaseOpenProbe(file = REAL, label = "real") {
  const res = {};
  const allRuns = [];
  for (const cacheMode of ["cold", "warm"]) {
    const r = await runApp("openprobe", `${label}-${cacheMode}`, { MPDF_BENCH_FILE: file, MPDF_BENCH_VIEW_METHOD: VIEW }, 120000, {
      before: () => cache(file, cacheMode === "cold"),
    });
    const c = r.before;
    r.cache = c;
    allRuns.push(r);
    if (!r.data?.ok) continue;
    const p = r.data.openprobe;
    const self = (s) => s.procs.find((x) => x.name === "transport-spike");
    res[cacheMode] = {
      screen_locked: r.screen_locked,
      cache_resident_before_mib: mib(c.resident_after),
      file_bytes: p.open.file_bytes,
      rust_open_ms: r3(p.open.open_ms),
      page_count: p.open.page_count,
      reads: Object.fromEntries(
        Object.entries(p.reads).map(([k, v]) => [
          k,
          { bytes: v.bytes, mib: mib(v.bytes), calls: v.calls, max_offset_mib: mib(v.max_end), fraction_of_file: r3(v.bytes / p.open.file_bytes) },
        ]),
      ),
      app_process: p.snaps.map((s) => ({
        label: s.label,
        rss_mib: mib(self(s).resident_size),
        phys_footprint_mib: mib(self(s).phys_footprint),
        diskio_bytesread_mib: mib(self(s).diskio_bytesread),
      })),
    };
  }
  writeRaw(`runs-openprobe-${label}.json`, allRuns);
  writeResult(`open-io-${label}.json`, {
    question: "load_pdf_from_file이 526MB 파일을 통째로 메모리에 올리는가, 필요한 부분만 읽는가",
    conditions: {
      machine: machine(),
      doc: docInfo(file, res.warm?.page_count ?? res.cold?.page_count ?? null),
      how:
        "pdfium-render 0.9.8의 load_pdf_from_file은 File을 load_pdf_from_reader에 넘기고, FPDF_LoadCustomDocument의 블록 콜백이 매번 seek+read합니다(소스 확인). 같은 경로에 File을 감싼 계측 리더를 넣어 PDFium이 요청한 바이트·호출 수를 세고, 앱 프로세스 RSS·phys_footprint·실제 디스크 읽기(ri_diskio_bytesread)를 함께 기록했습니다. memory 단계(load_pdf_from_file 직접 사용)의 open 전후 RSS 변화도 참고합니다.",
      checkpoints: "after_open → after_first_page(0쪽 1190px 렌더) → after_11_pages(0~10쪽)",
    },
    results: res,
    failures: failures(allRuns),
  });
}

// ───────────────────────────── 단계: 전송 방식 ─────────────────────────────

/** 샘플 하나를 집계용 행으로 바꿉니다. 프런트 시간 = 전체 - Rust 처리(대기+렌더+인코딩). */
function sampleRow(s) {
  const rt = s.rust ?? {};
  const rustMs = rt.total_us !== undefined ? (rt.queue_us + rt.total_us) / 1000 : NaN;
  return {
    size: s.kind === "full" ? `full${s.size}` : `sq${s.size}`,
    method: s.method,
    w: s.w,
    h: s.h,
    total_ms: s.total_ms,
    total_frame_ms: s.total_frame_ms,
    front_ms: s.total_ms - rustMs,
    transfer_ms: s.method.endsWith("-img") ? NaN : s.recv_ms - rustMs,
    decode_ms: s.method.endsWith("-img") ? NaN : s.decode_ms,
    draw_ms: s.draw_ms,
    fence_ms: s.fence_ms,
    frame_ms: s.frame_ms,
    rust_ms: rustMs,
    rust_load_ms: rt.load_us / 1000,
    rust_render_ms: rt.render_us / 1000,
    rust_close_ms: rt.close_us / 1000,
    rust_encode_ms: rt.encode_us / 1000,
    rust_queue_ms: rt.queue_us / 1000,
    bytes: s.bytes || rt.bytes,
    frame_timeout: s.frame_timeout,
    alpha_ok: s.pixel?.[3] === 255,
  };
}

/** Rust 단독 벤치 결과를 집계합니다. */
function rustBenchAgg(rb) {
  return rb.cases.map((c) => ({
    size: c.kind === "full" ? `full${c.size}` : `sq${c.size}`,
    w: c.w,
    h: c.h,
    scale: r3(c.scale),
    rgba_bytes: c.w * c.h * 4,
    cold_load_ms: stats(c.cold_load_us.map((x) => x / 1000)),
    cold_render_ms: stats(c.cold_render_us.map((x) => x / 1000)),
    warm_render_ms: stats(c.warm_render_us.slice(1).map((x) => x / 1000)),
    jpeg_encode_ms: stats(c.jpeg_encode_us.map((x) => x / 1000)),
    jpeg_bytes: stats(c.jpeg_bytes),
    png_fast_encode_ms: stats(c.png_encode_us.map((x) => x / 1000)),
    png_fast_bytes: stats(c.png_bytes),
  }));
}

/** 전송 방식 × 타일 크기 행렬을 측정하고 집계합니다. */
async function phaseTransport(file = REAL, label = "real") {
  const runsN = Number(opt.runs ?? 2);
  const runs = [];
  if (opt.from) {
    // 이미 있는 원시 결과(out/ 기준 경로, 쉼표 구분)를 다시 집계합니다. 잠금 여부는 runs-*.json이 없으므로 앱 결과의 시각으로 판단할 수 없어 null로 둡니다.
    for (const rel of opt.from.split(",")) {
      const data = JSON.parse(fs.readFileSync(path.join(OUT, rel), "utf8"));
      runs.push({ tag: data.tag, screen_locked: opt.locked === undefined ? null : opt.locked === "1", data });
    }
    label = opt.label ?? label;
  } else {
    for (let i = 0; i < runsN; i++) {
      const r = await runApp("transport", `${label}-${i}`, { MPDF_BENCH_FILE: file, ...(opt.iter ? { MPDF_BENCH_ITER: opt.iter } : {}) }, 1800000);
      runs.push(r);
      await sleep(2000);
    }
    writeRaw(`runs-transport-${label}.json`, runs.map((r) => ({ ...r, data: undefined, raw_file: `raw/transport-${r.tag}.json` })));
  }
  const ok = runs.filter((r) => r.data?.ok);
  const rows = ok.flatMap((r) => r.data.transport.samples.filter((s) => !s.warmup && !s.stuck).map(sampleRow));
  const stuckRows = ok.flatMap((r) => r.data.transport.samples.filter((s) => s.stuck));
  const cellsMap = new Map();
  for (const row of rows) {
    const k = `${row.size}|${row.method}`;
    if (!cellsMap.has(k)) cellsMap.set(k, []);
    cellsMap.get(k).push(row);
  }
  const metricKeys = ["total_ms", "front_ms", "transfer_ms", "decode_ms", "draw_ms", "fence_ms", "frame_ms", "total_frame_ms", "rust_ms", "rust_load_ms", "rust_render_ms", "rust_close_ms", "rust_encode_ms", "rust_queue_ms", "bytes"];
  const cells = [...cellsMap.entries()].map(([k, rs]) => {
    const [size, method] = k.split("|");
    return {
      size,
      method,
      w: rs[0].w,
      h: rs[0].h,
      n: rs.length,
      stuck: stuckRows.filter((s) => s.method === method && (s.kind === "full" ? `full${s.size}` : `sq${s.size}`) === size).length,
      frame_timeouts: rs.filter((x) => x.frame_timeout).length,
      alpha_ok_ratio: r3(rs.filter((x) => x.alpha_ok).length / rs.length),
      ...Object.fromEntries(metricKeys.map((m) => [m, stats(rs.map((x) => x[m]))])),
    };
  });
  // 크기별로 front_ms 중앙값이 작은 순 / total_ms 중앙값이 작은 순 순위
  const sizes = [...new Set(cells.map((c) => c.size))];
  const ranking = Object.fromEntries(
    sizes.map((s) => {
      const cs = cells.filter((c) => c.size === s);
      return [
        s,
        {
          by_front_median: [...cs].sort((a, b) => a.front_ms.median - b.front_ms.median).map((c) => [c.method, c.front_ms.median]),
          by_total_median: [...cs].sort((a, b) => a.total_ms.median - b.total_ms.median).map((c) => [c.method, c.total_ms.median]),
        },
      ];
    }),
  );
  const first = ok[0]?.data;
  writeResult(`transport-${label}.json`, {
    question: "Rust → 웹뷰 타일 전송 방식 비교",
    conditions: {
      machine: machine(),
      doc: docInfo(file, first?.transport.open.page_count ?? null),
      dpr: first?.dpr,
      app_runs: ok.length,
      run_status: runs.map((r) => ({
        tag: r.tag,
        ok: !!r.data?.ok,
        exit_code: r.exit_code ?? null,
        stalled: r.stalled ?? null,
        last_progress: r.last_progress ?? null,
        aborted: r.data?.transport?.aborted ?? null,
        stuck: r.data?.transport?.stuck ?? [],
        error: r.data?.error ?? null,
      })),
      screen_locked_per_run: ok.map((r) => r.screen_locked),
      params: first?.transport.params,
      tile_geometry:
        "sqN = N×N 장치 픽셀 정사각 타일. 쪽 폭의 80%를 덮도록 배율을 정하고(배율 = N / (0.8 × 쪽 폭 pt)) 쪽 좌상단 10% 지점부터 그립니다. full1190 = 쪽 전체를 폭 1190px(A4 595pt × 2)에 맞춤, 높이는 쪽 비율에 따름.",
      render: "요청마다 FPDF_LoadPage → 버퍼 직접 렌더(FPDF_RenderPageBitmapWithMatrix + clip, RGBA) → FPDF_ClosePage (콜드 쪽 렌더). PDFium 전용 스레드 1개.",
      encode: "JPEG = jpeg-encoder 0.7 품질 85(4:2:0), PNG = png 0.18 Compression::Fast, RGBA = 무압축",
      order: "반복 i마다 같은 쪽을 모든 방식이 연속 렌더하고, 방식 순서를 반복마다 회전",
      timing:
        "프런트: performance.now()(WebKit 해상도 1ms). total_ms = 요청 → 그리기 후 1px getImageData 완료(그리기 완료 강제 확인). Rust: Instant(µs). front_ms = total_ms − rust_ms(워커 대기+쪽 열기+렌더+닫기+인코딩) = IPC/프로토콜 왕복 + 디코드 + 그리기. transfer_ms = 수신 시점 − rust_ms(디코드 전). proto-jpeg-img는 전송·디코드를 분리할 수 없어 transfer/decode를 비웁니다.",
      statistics: "warmup 제외, 중앙값·p95는 선형 보간(R-7)",
      methods: {
        "ipc-rgba-put": "(a) tauri::ipc::Response 원시 RGBA → ImageData → putImageData",
        "ipc-rgba-bitmap": "(a) 위와 같고 createImageBitmap(ImageData) → drawImage",
        "proto-rgba-put": "(b) 커스텀 URI 스킴(register_asynchronous_uri_scheme_protocol) 원시 RGBA → fetch → arrayBuffer → putImageData",
        "proto-rgba-bitmap": "(b) 위와 같고 createImageBitmap → drawImage",
        "ipc-jpeg-bitmap": "(d) ipc::Response JPEG → Blob → createImageBitmap → drawImage",
        "proto-jpeg-bitmap": "(c) 커스텀 스킴 JPEG → fetch → blob → createImageBitmap → drawImage",
        "proto-jpeg-img": "(c) 커스텀 스킴 JPEG → <img>.decode() → drawImage",
        "proto-png-bitmap": "추가: 커스텀 스킴 PNG(Fast) → createImageBitmap → drawImage",
      },
    },
    cells,
    ranking,
    rust_bench: first?.transport.rust_bench ? rustBenchAgg(first.transport.rust_bench) : null,
    rust_bench_note:
      "Rust 단독(전송 없음): cold = 요청마다 쪽 열기·렌더·닫기, warm = 같은 쪽을 열어 둔 채 같은 영역 반복 렌더(첫 회 제외). 인코딩은 cold 렌더 결과로 측정.",
  });
}

// ───────────────────────────── 단계: Rust 단독 렌더 ─────────────────────────────

/** 전송 없이 PDFium 렌더·인코딩 시간만 잽니다(연속 작업이라 화면 잠금·가림의 영향을 받지 않음을 확인함). */
async function phaseRustBench(file = REAL, label = "real") {
  const pages = opt.pages ?? "30";
  const suffix = opt.suffix ? `-${opt.suffix}` : "";
  const sizesEnv = opt.sizes ? { MPDF_BENCH_SIZES: opt.sizes } : {};
  const r = await runApp("transport", `rust-${label}${suffix}`, { MPDF_BENCH_FILE: file, MPDF_BENCH_SKIP_MATRIX: "1", MPDF_BENCH_RUST_PAGES: pages, ...sizesEnv }, 900000, { allowLocked: true });
  writeRaw(`runs-rustbench-${label}${suffix}.json`, { ...r, data: undefined, raw_file: `raw/transport-rust-${label}${suffix}.json` });
  if (!r.data?.ok) return;
  const t = r.data.transport;
  writeResult(`render-${label}${suffix}.json`, {
    question: "PDFium 렌더·인코딩 시간 (Rust 단독, 전송 없음)",
    conditions: {
      machine: machine(),
      doc: docInfo(file, t.open.page_count),
      screen_locked: r.screen_locked,
      pages: `${pages}쪽(20쪽부터 연속)`,
      how: "cold = 쪽마다 FPDF_LoadPage → RGBA 버퍼 직접 렌더 → FPDF_ClosePage. warm = 첫 쪽을 열어 둔 채 같은 영역을 20회 반복(첫 회 제외). 인코딩은 cold 렌더 결과로 측정(JPEG 품질 85 4:2:0 jpeg-encoder 0.7, PNG png 0.18 Fast).",
      tile_geometry: "sqN = N×N, 배율 = N / (0.8 × 쪽 폭 pt), 쪽 좌상단 10% 지점부터. full1190 = 쪽 전체를 폭 1190px에 맞춤",
      lock_check: "화면이 보이는 상태(smoke)와 잠긴 상태에서 같은 값(차이 5% 이내)을 확인함",
    },
    open: { rust_open_ms: r3(t.open.open_ms), page_count: t.open.page_count, page0_pt: [t.open.page0_w_pt, t.open.page0_h_pt] },
    cases: rustBenchAgg(t.rust_bench),
  });
}

// ───────────────────────────── 단계: 번들 크기 ─────────────────────────────

/** 폴더 안 파일 크기 합을 구합니다. */
function dirBytes(p) {
  let total = 0;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const q = path.join(p, e.name);
    if (e.isDirectory()) total += dirBytes(q);
    else if (e.isFile()) total += fs.statSync(q).size;
  }
  return total;
}

/** .app, .dmg 크기를 측정합니다. */
function phaseBundle() {
  const dmgDir = path.join(BUNDLE, "dmg");
  const dmg = fs.readdirSync(dmgDir).find((f) => f.endsWith(".dmg"));
  const duKiB = Number(execFileSync("du", ["-sk", APP]).toString().split("\t")[0]);
  const parts = {
    executable: fs.statSync(BIN).size,
    libpdfium_dylib: fs.statSync(PDFIUM).size,
    resources_dir: fs.existsSync(path.join(APP, "Contents/Resources")) ? dirBytes(path.join(APP, "Contents/Resources")) : 0,
  };
  writeResult("bundle.json", {
    question: "릴리스 번들 크기 (.app, .dmg)",
    conditions: { machine: machine(), note: "코드 서명 없음. 프런트엔드(React 19 + 측정 코드)는 실행 파일에 내장. libpdfium.dylib(8179)은 bundle.macOS.frameworks로 포함" },
    app: { file_bytes_sum: dirBytes(APP), file_mib: mib(dirBytes(APP)), du_kib: duKiB, du_mib: r3(duKiB / 1024), parts_bytes: parts, parts_mib: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, mib(v)])) },
    dmg: dmg ? { name: dmg, bytes: fs.statSync(path.join(dmgDir, dmg)).size, mib: mib(fs.statSync(path.join(dmgDir, dmg)).size) } : null,
    target_mib: 20,
  });
}

// ───────────────────────────── 단계: 합성 문서 ─────────────────────────────

/** 합성 문서가 준비됐으면(DONE 파일) 같은 측정을 수행하고, 아니면 미측정으로 기록합니다. */
async function phaseSynth() {
  if (!synthReady()) {
    writeResult("synth-status.json", { measured: false, reason: "DONE 파일 없음(MPDF_SYNTH_DIR)", checked_at: new Date().toISOString() });
    return;
  }
  await phaseRustBench(SYNTH, "synth");
  await phaseTransport(SYNTH, "synth");
  await phaseFirstPage(SYNTH, "synth");
  await phaseMemory(SYNTH, "synth");
  await phaseOpenProbe(SYNTH, "synth");
  writeResult("synth-status.json", { measured: true, doc: docInfo(SYNTH) });
}

// ───────────────────────────── 단계: 요약 ─────────────────────────────

/** results/의 JSON을 읽습니다. 없으면 null입니다. */
function readResult(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(RESULTS, name), "utf8"));
  } catch {
    return null;
  }
}

/** 중앙값·p95 쌍을 뽑습니다. */
const mp = (s) => (s ? { median: s.median, p95: s.p95, n: s.n } : null);

/** 결과 파일을 모아 스펙 6절 표, 전송 비교표, 열기 I/O 요약을 summary.json에 씁니다. */
function phaseSummary() {
  const startup = readResult("startup.json");
  const bundle = readResult("bundle.json");
  const spec6 = {
    install_file: { target: "20MB 이하", dmg_mib: bundle?.dmg?.mib ?? null, app_mib: bundle?.app?.file_mib ?? null, met: bundle?.dmg ? bundle.dmg.mib <= 20 : null },
    cold_start: {
      target: "1초 이내",
      spawn_to_first_paint_ms: mp(startup?.warm?.stats?.spawn_to_fcp_ms),
      binary_evicted_ms: mp(startup?.binary_evicted?.stats?.spawn_to_fcp_ms),
      first_run_after_build_ms: startup?.first_run?.spawn_to_fcp_ms ?? null,
      met: startup ? startup.warm.stats.spawn_to_fcp_ms.p95 <= 1000 : null,
    },
    first_page: {},
    idle_memory: {},
    viewing_memory: {},
    annotation_save: { target: "1초 이내", measured: false, reason: "S1 범위 밖(별도 스파이크)" },
  };
  for (const label of ["real", "synth"]) {
    const fp = readResult(`firstpage-${label}.json`);
    if (fp) {
      const g = (k) => fp.groups[k]?.stats;
      spec6.first_page[label] = {
        target: "2초 이내",
        doc: fp.conditions.doc,
        open_to_first_visible_ms: Object.fromEntries(Object.keys(fp.groups).map((k) => [k, mp(g(k)?.open_to_first_visible_ms)])),
        spawn_to_first_visible_ms: Object.fromEntries(Object.keys(fp.groups).map((k) => [k, mp(g(k)?.spawn_to_first_visible_ms)])),
        rust_open_ms: Object.fromEntries(Object.keys(fp.groups).map((k) => [k, mp(g(k)?.rust_open_ms)])),
        met: Object.values(fp.groups).every((x) => (x.stats?.open_to_first_visible_ms?.p95 ?? Infinity) <= 2000),
      };
    }
    const mem = readResult(`memory-${label}.json`);
    if (mem) {
      for (const [view, v] of Object.entries(mem.views)) {
        const at = (l) => mp(v.by_label[l]?.total_phys_footprint_mib);
        spec6.idle_memory[`${label}:${view}`] = { target_mib: 150, idle_phys_footprint_mib: at("idle"), met: (v.by_label.idle?.total_phys_footprint_mib?.p95 ?? Infinity) <= 150 };
        const worst = Math.max(...["first_page", "after_flip", "settled"].map((l) => v.by_label[l]?.total_phys_footprint_mib?.p95 ?? -Infinity));
        spec6.viewing_memory[`${label}:${view}`] = {
          target_mib: 500,
          after_open: at("after_open"),
          first_page: at("first_page"),
          after_flip_30_pages: at("after_flip"),
          settled: at("settled"),
          peak_lifetime_phys_footprint_mib: stats(v.runs.map((r) => r.peak_lifetime_phys_footprint_mib)),
          met: worst <= 500,
        };
      }
    }
  }
  const transport = {};
  for (const label of ["real", "synth", "preliminary-visible"]) {
    const t = readResult(`transport-${label}.json`);
    if (!t) continue;
    const bySize = {};
    for (const c of t.cells) {
      bySize[c.size] ??= { w: c.w, h: c.h, methods: {} };
      bySize[c.size].methods[c.method] = {
        total_ms: mp(c.total_ms),
        front_ms: mp(c.front_ms),
        transfer_ms: mp(c.transfer_ms),
        decode_ms: mp(c.decode_ms),
        draw_plus_fence_ms: c.draw_ms && c.fence_ms ? { median: r3(c.draw_ms.median + c.fence_ms.median) } : null,
        rust_render_ms: mp(c.rust_render_ms),
        rust_encode_ms: mp(c.rust_encode_ms),
        bytes_median: c.bytes?.median ?? null,
      };
    }
    transport[label] = { doc: t.conditions.doc, screen_locked_per_run: t.conditions.screen_locked_per_run, by_size: bySize, ranking: t.ranking };
  }
  const openIo = {};
  for (const label of ["real", "synth"]) {
    const o = readResult(`open-io-${label}.json`);
    if (o) openIo[label] = { doc: o.conditions.doc, results: o.results };
  }
  const render = {};
  for (const label of ["real", "synth"]) {
    const r = readResult(`render-${label}.json`);
    if (r) render[label] = { doc: r.conditions.doc, cases: r.cases.map((c) => ({ size: c.size, w: c.w, h: c.h, cold_render_ms: mp(c.cold_render_ms), warm_render_ms: mp(c.warm_render_ms), jpeg_encode_ms: mp(c.jpeg_encode_ms), jpeg_bytes_median: c.jpeg_bytes?.median, png_fast_encode_ms: mp(c.png_fast_encode_ms), rgba_bytes: c.rgba_bytes })) };
  }
  const prev = readResult("summary.json");
  writeResult("summary.json", {
    note: "모든 값은 이 PC에서 실측한 값입니다. 추정값은 estimate 표시가 있는 항목뿐입니다. 상세 조건은 같은 폴더의 개별 결과 파일을 보세요.",
    recommendation: prev?.recommendation ?? null,
    spec6,
    transport,
    render_rust_only: render,
    open_io: openIo,
    synth: readResult("synth-status.json"),
  });
}

/** 합성 문서가 준비됐는지(DONE 파일) 확인합니다. */
function synthReady() {
  return fs.existsSync(path.join(SYNTH_DIR, "DONE")) && fs.existsSync(SYNTH);
}

/** 지정한 단계를 차례로 실행합니다. --doc=synth면 개별 단계를 합성 문서로 실행합니다. */
async function main() {
  if (!fs.existsSync(BIN)) throw new Error(`앱이 없습니다: ${BIN} (pnpm tauri build 먼저)`);
  buildTools();
  const useSynth = opt.doc === "synth";
  if (useSynth && !synthReady()) throw new Error("합성 문서 미준비");
  const file = useSynth ? SYNTH : REAL;
  const label = opt.label ?? (useSynth ? "synth" : "real");
  for (const ph of phases) {
    console.log(`== ${ph} (${label})`);
    if (ph === "startup") await phaseStartup();
    else if (ph === "firstpage") await phaseFirstPage(file, label);
    else if (ph === "memory") await phaseMemory(file, label);
    else if (ph === "openprobe") await phaseOpenProbe(file, label);
    else if (ph === "transport") await phaseTransport(file, label);
    else if (ph === "rustbench") await phaseRustBench(file, label);
    else if (ph === "bundle") phaseBundle();
    else if (ph === "summary") phaseSummary();
    else if (ph === "synth") await phaseSynth();
    else throw new Error(`unknown phase ${ph}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
