// M0 S1 픽셀 전송 스파이크의 진입점입니다.
// 환경 변수 MPDF_BENCH_MODE가 있으면 프런트엔드가 벤치마크를 자동 실행하고 결과를 쓴 뒤 종료합니다.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod mem;
mod worker;

use serde::Serialize;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Instant;
use tauri::ipc::Response;
use tauri::webview::PageLoadEvent;
use worker::{Job, OpenInfo, RustBenchReq, RustTiming, TileReq};

/// 앱 시작 시점에 확정되는 정보입니다.
#[derive(Serialize, Clone)]
struct BootInfo {
    pid: i32,
    /// 커널이 기록한 프로세스 시작 시각
    process_start_epoch_ms: Option<f64>,
    /// main() 진입 시각
    main_epoch_ms: f64,
    /// Tauri setup 훅 실행 시각
    setup_epoch_ms: f64,
    pdfium_path: String,
    out_dir: String,
    /// 벤치마크 모드에서 App Nap을 막았는지
    app_nap_disabled: bool,
    env: BTreeMap<String, String>,
}

/// 프런트엔드에 넘기는 설정과 부팅 측정값입니다.
#[derive(Serialize)]
struct BenchConfig {
    boot: BootInfo,
    page_events: Vec<(String, f64)>,
    pdfium_bind_ms: Option<f64>,
}

/// Tauri 관리 상태입니다.
struct AppState {
    worker: mpsc::Sender<Job>,
    timings: Arc<Mutex<Vec<RustTiming>>>,
    boot: Mutex<BootInfo>,
    page_events: Arc<Mutex<Vec<(String, f64)>>>,
}

/// PDFium 동적 라이브러리 경로를 찾습니다. 번들(.app/Contents/Frameworks) → 환경 변수 → 저장소 경로 순입니다.
fn pdfium_path() -> PathBuf {
    if let Ok(p) = std::env::var("MPDF_PDFIUM_PATH") {
        return p.into();
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let cand = dir.join("../Frameworks/libpdfium.dylib");
            if cand.exists() {
                return cand;
            }
        }
    }
    PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../src-tauri/libs/mac-arm64/lib/libpdfium.dylib"
    ))
}

/// 벤치마크 모드에서 App Nap·타이머 병합을 막아, 창이 가려지거나 화면이 잠겨도 앱 프로세스가 억제되지 않게 합니다.
/// 창이 보이는 상태에서는 App Nap이 걸리지 않으므로 측정값에 영향이 없습니다.
#[cfg(target_os = "macos")]
fn disable_app_nap() -> bool {
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
    let info = NSProcessInfo::processInfo();
    let reason = NSString::from_str("mPDF transport benchmark");
    let token = info.beginActivityWithOptions_reason(
        NSActivityOptions::UserInitiated | NSActivityOptions::LatencyCritical,
        &reason,
    );
    // 프로세스가 끝날 때까지 활동을 유지합니다.
    std::mem::forget(token);
    true
}

/// macOS 외 플랫폼에서는 아무것도 하지 않습니다.
#[cfg(not(target_os = "macos"))]
fn disable_app_nap() -> bool {
    false
}

/// MPDF_BENCH_* 환경 변수를 모읍니다.
fn bench_env() -> BTreeMap<String, String> {
    std::env::vars()
        .filter(|(k, _)| k.starts_with("MPDF_BENCH_"))
        .collect()
}

/// 커스텀 프로토콜 질의 문자열을 타일 요청으로 바꿉니다.
fn parse_tile_query(q: &str) -> Result<TileReq, String> {
    let mut m = BTreeMap::new();
    for kv in q.split('&') {
        if let Some((k, v)) = kv.split_once('=') {
            m.insert(k.to_string(), v.to_string());
        }
    }
    let get = |k: &str| m.get(k).cloned().ok_or(format!("missing {k}"));
    Ok(TileReq {
        rid: get("rid")?.parse().map_err(|e| format!("{e}"))?,
        page: get("page")?.parse().map_err(|e| format!("{e}"))?,
        kind: get("kind")?,
        size: get("size")?.parse().map_err(|e| format!("{e}"))?,
        fmt: get("fmt")?,
        q: m.get("q").and_then(|v| v.parse().ok()).unwrap_or(85),
        keep_page: m.get("keep").map(|v| v == "1").unwrap_or(false),
        via: "proto".into(),
    })
}

/// 설정·부팅 측정값을 반환합니다.
#[tauri::command]
fn bench_config(state: tauri::State<'_, AppState>) -> BenchConfig {
    BenchConfig {
        boot: state.boot.lock().unwrap().clone(),
        page_events: state.page_events.lock().unwrap().clone(),
        pdfium_bind_ms: worker::PDFIUM_BIND_MS.get().copied(),
    }
}

/// Rust 쪽 현재 epoch 밀리초입니다. 웹뷰 시계와의 오프셋 확인에 씁니다.
#[tauri::command]
fn epoch_now() -> f64 {
    mem::epoch_ms()
}

/// 문서를 엽니다. `counting`이면 읽기 계측 리더를 씁니다.
#[tauri::command]
async fn open_doc(
    state: tauri::State<'_, AppState>,
    path: String,
    counting: bool,
) -> Result<OpenInfo, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    state
        .worker
        .send(Job::Open {
            path,
            counting,
            reply: Box::new(move |r| {
                let _ = tx.send(r);
            }),
        })
        .map_err(|_| "worker gone".to_string())?;
    rx.await.map_err(|_| "worker dropped".to_string())?
}

/// 방식 (a)/(d): 타일을 렌더해 `tauri::ipc::Response` 원시 바이트로 반환합니다(프런트에서 ArrayBuffer).
#[tauri::command]
async fn render_ipc(state: tauri::State<'_, AppState>, req: TileReq) -> Result<Response, String> {
    let submitted = Instant::now();
    let mut req = req;
    req.via = "ipc".into();
    let (tx, rx) = tokio::sync::oneshot::channel();
    state
        .worker
        .send(Job::Render {
            req,
            submitted,
            reply: Box::new(move |r| {
                let _ = tx.send(r);
            }),
        })
        .map_err(|_| "worker gone".to_string())?;
    let r = rx.await.map_err(|_| "worker dropped".to_string())??;
    Ok(Response::new(r.bytes))
}

/// Rust 단독 렌더·인코딩 벤치마크를 실행합니다.
#[tauri::command]
async fn rust_bench(
    state: tauri::State<'_, AppState>,
    req: RustBenchReq,
) -> Result<serde_json::Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    state
        .worker
        .send(Job::Bench {
            req,
            reply: Box::new(move |r| {
                let _ = tx.send(r);
            }),
        })
        .map_err(|_| "worker gone".to_string())?;
    rx.await.map_err(|_| "worker dropped".to_string())?
}

/// 누적된 Rust 쪽 시간 측정값을 꺼내고 비웁니다.
#[tauri::command]
fn take_timings(state: tauri::State<'_, AppState>) -> Vec<RustTiming> {
    std::mem::take(&mut *state.timings.lock().unwrap())
}

/// 읽기 계측 리더의 누적 통계를 반환합니다.
#[tauri::command]
fn read_stats() -> Option<worker::ReadSnapshot> {
    worker::READ_STATS
        .lock()
        .unwrap()
        .as_ref()
        .map(|s| s.snapshot())
}

/// 앱과 WebKit 보조 프로세스의 메모리 스냅숏을 찍습니다. `footprint` CLI가 오래 걸리므로 블로킹 스레드에서 실행합니다.
#[tauri::command]
async fn mem_snapshot(label: String, cli: bool) -> Result<mem::MemSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || mem::snapshot(&label, cli))
        .await
        .map_err(|e| format!("{e}"))
}

/// 결과 파일을 출력 폴더에 씁니다.
#[tauri::command]
fn write_out(
    state: tauri::State<'_, AppState>,
    name: String,
    content: String,
) -> Result<String, String> {
    if name.contains('/') || name.contains("..") {
        return Err("invalid name".into());
    }
    let dir = PathBuf::from(&state.boot.lock().unwrap().out_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("{e}"))?;
    let p = dir.join(name);
    std::fs::write(&p, content).map_err(|e| format!("{e}"))?;
    Ok(p.display().to_string())
}

/// 진행 로그 한 줄을 출력 폴더의 progress-<모드>-<태그>.log에 덧붙입니다. 하네스가 멈춤 감지와 멈춘 위치 기록에 씁니다.
#[tauri::command]
fn progress(state: tauri::State<'_, AppState>, line: String) -> Result<(), String> {
    use std::io::Write;
    let boot = state.boot.lock().unwrap();
    let mode = boot.env.get("MPDF_BENCH_MODE").cloned().unwrap_or_else(|| "manual".into());
    let tag = boot.env.get("MPDF_BENCH_TAG").cloned().unwrap_or_else(|| "untagged".into());
    let dir = PathBuf::from(&boot.out_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("{e}"))?;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(format!("progress-{mode}-{tag}.log")))
        .map_err(|e| format!("{e}"))?;
    writeln!(f, "{:.1} {}", mem::epoch_ms(), line).map_err(|e| format!("{e}"))
}

/// 앱을 종료합니다.
#[tauri::command]
fn exit_app(app: tauri::AppHandle, code: i32) {
    app.exit(code);
}

/// 워커·상태를 준비하고 Tauri 앱을 실행합니다.
fn main() {
    let main_epoch_ms = mem::epoch_ms();
    let pid = std::process::id() as i32;
    let app_nap_disabled = std::env::var("MPDF_BENCH_MODE").is_ok() && disable_app_nap();
    let lib = pdfium_path();
    let timings = Arc::new(Mutex::new(Vec::new()));
    let worker_tx = worker::spawn(lib.clone(), timings.clone());
    let proto_tx = worker_tx.clone();
    let page_events: Arc<Mutex<Vec<(String, f64)>>> = Arc::new(Mutex::new(Vec::new()));
    let page_events_hook = page_events.clone();
    let out_dir = std::env::var("MPDF_BENCH_OUT")
        .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../out").to_string());

    let state = AppState {
        worker: worker_tx,
        timings,
        boot: Mutex::new(BootInfo {
            pid,
            process_start_epoch_ms: mem::process_start_epoch_ms(pid),
            main_epoch_ms,
            setup_epoch_ms: 0.0,
            pdfium_path: lib.display().to_string(),
            out_dir,
            app_nap_disabled,
            env: bench_env(),
        }),
        page_events,
    };

    tauri::Builder::default()
        .manage(state)
        .setup(|app| {
            use tauri::Manager;
            let st = app.state::<AppState>();
            st.boot.lock().unwrap().setup_epoch_ms = mem::epoch_ms();
            Ok(())
        })
        .on_page_load(move |_wv, payload| {
            let ev = match payload.event() {
                PageLoadEvent::Started => "started",
                PageLoadEvent::Finished => "finished",
            };
            page_events_hook
                .lock()
                .unwrap()
                .push((ev.to_string(), mem::epoch_ms()));
        })
        // 방식 (b)/(c): 커스텀 URI 스킴. macOS에서는 tile://localhost/t?..., Windows에서는 http://tile.localhost/t?...
        .register_asynchronous_uri_scheme_protocol("tile", move |_ctx, request, responder| {
            let submitted = Instant::now();
            let req = match parse_tile_query(request.uri().query().unwrap_or("")) {
                Ok(r) => r,
                Err(e) => {
                    responder.respond(
                        http::Response::builder()
                            .status(400)
                            .header("Access-Control-Allow-Origin", "*")
                            .body(e.into_bytes())
                            .unwrap(),
                    );
                    return;
                }
            };
            let job = Job::Render {
                req,
                submitted,
                reply: Box::new(move |res| {
                    let resp = match res {
                        Ok(r) => http::Response::builder()
                            .status(200)
                            .header("Content-Type", r.mime)
                            .header("Access-Control-Allow-Origin", "*")
                            .header("Cache-Control", "no-store")
                            .body(r.bytes)
                            .unwrap(),
                        Err(e) => http::Response::builder()
                            .status(500)
                            .header("Access-Control-Allow-Origin", "*")
                            .body(e.into_bytes())
                            .unwrap(),
                    };
                    responder.respond(resp);
                }),
            };
            if let Err(mpsc::SendError(Job::Render { reply, .. })) = proto_tx.send(job) {
                reply(Err("worker gone".into()));
            }
        })
        .invoke_handler(tauri::generate_handler![
            bench_config,
            epoch_now,
            open_doc,
            render_ipc,
            rust_bench,
            take_timings,
            read_stats,
            mem_snapshot,
            write_out,
            progress,
            exit_app
        ])
        .run(tauri::generate_context!())
        .expect("tauri 실행 실패");
}
