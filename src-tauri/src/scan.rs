//! 뷰어 탭과 수명을 공유하지 않는 북스캔 작업입니다.
use crate::engine::EngineState;
use image::{DynamicImage, RgbaImage};
use mpdf_core::{
    Engine,
    scan_pdf::{self, Placement, Raster, Writer},
    types::OcrWord,
};
use mpdf_scan::{self as scan, analysis::analyze, *};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Instant,
};
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow, WebviewWindowBuilder};

#[derive(Default)]
pub struct State {
    completed: Mutex<Option<PathBuf>>,
    launch: Mutex<Option<Value>>,
    active: Mutex<Option<Arc<Task>>>,
    opening: Mutex<()>,
}
struct Task {
    phase: Mutex<String>,
    uncertain: Mutex<Vec<usize>>,
    summaries: Mutex<std::collections::BTreeMap<usize, Value>>,
    ocr_done: AtomicUsize,
    done: AtomicUsize,
    total: AtomicUsize,
    start: Instant,
    stage_start: Mutex<Instant>,
    paused: AtomicBool,
    stop: Arc<AtomicBool>,
}
impl Task {
    fn new() -> Self {
        Self {
            uncertain: Mutex::default(),
            summaries: Mutex::default(),
            phase: Mutex::new("작업 준비".into()),
            ocr_done: 0.into(),
            done: 0.into(),
            total: 0.into(),
            start: Instant::now(),
            stage_start: Mutex::new(Instant::now()),
            paused: false.into(),
            stop: Arc::default(),
        }
    }

    fn stage(&self, name: &str, n: usize) {
        #[cfg(test)]
        if std::env::var_os("MPDF_SCAN_IMAGES").is_some() {
            eprintln!(
                "단계 시작 {name} {:.3}s",
                self.start.elapsed().as_secs_f64()
            );
        }
        *self.phase.lock().unwrap() = name.into();
        *self.stage_start.lock().unwrap() = Instant::now();
        self.done.store(0, Ordering::Relaxed);
        self.total.store(n, Ordering::Relaxed)
    }
    fn tick(&self) {
        self.done.fetch_add(1, Ordering::Relaxed);
    }
    fn check(&self) -> Result<()> {
        while self.paused.load(Ordering::Acquire) && !self.stop.load(Ordering::Acquire) {
            std::thread::sleep(std::time::Duration::from_millis(80))
        }
        if self.stop.load(Ordering::Acquire) {
            return Err("작업을 중단했습니다. 완료한 쪽은 보관됩니다.".into());
        }
        Ok(())
    }
}
impl State {
    pub fn busy(&self) -> bool {
        self.active.lock().unwrap().is_some()
    }
    pub fn stop(&self) {
        if let Some(t) = self.active.lock().unwrap().as_ref() {
            t.stop.store(true, Ordering::Release)
        }
    }
}
pub fn show<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("scan") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
#[tauri::command]
pub async fn scan_open(
    app: AppHandle,
    path: Option<String>,
    quick: bool,
) -> std::result::Result<(), String> {
    let state = app.state::<State>();
    if path.is_some() && !state.busy() {
        *state.launch.lock().unwrap() = Some(json!({"path":path,"quick":quick}))
    }
    let _opening = state.opening.lock().unwrap();
    if app.get_webview_window("scan").is_none() {
        let mut config = app.config().app.windows[0].clone();
        config.label = "scan".into();
        config.title.push_str(" — 북스캔 작업");
        config.min_width = Some(930.);
        config.min_height = Some(600.);
        WebviewWindowBuilder::from_config(&app, &config)
            .and_then(|b| b.build())
            .map_err(|e| e.to_string())?;
    }
    show(&app);
    let _ = app.emit_to("scan", "mpdf://scan-open", ());
    Ok(())
}

#[tauri::command]
pub fn scan_status(state: tauri::State<State>) -> Value {
    let guard = state.active.lock().unwrap();
    let Some(t) = guard.as_ref() else {
        return Value::Null;
    };
    json!({
      "ocrDone":t.ocr_done.load(Ordering::Relaxed),
      "phase":*t.phase.lock().unwrap(),
      "done":t.done.load(Ordering::Relaxed),
      "total":t.total.load(Ordering::Relaxed),
      "elapsed":t.start.elapsed().as_secs(),
      "stageSeconds":t.stage_start.lock().unwrap().elapsed().as_secs(),
      "paused":t.paused.load(Ordering::Acquire)
    })
}

struct Session<'a>(&'a Engine, u32, Option<mpdf_core::types::DocState>);
impl Drop for Session<'_> {
    fn drop(&mut self) {
        let _ = self.0.close_scan(self.1);
    }
}
fn open<'a>(e: &'a Engine, path: &Path) -> Result<Session<'a>> {
    let info = e.open_document(path)?;
    let s = Session(e, info.doc_id, info.doc_state);
    if info.encrypted {
        return Err("암호화된 문서입니다".into());
    }
    Ok(s)
}
fn sources(e: &Engine, path: &Path) -> Result<Vec<Source>> {
    let mut list = metadata(path)?;
    if list[0].pdf {
        let src = list.remove(0);
        let session = open(e, path)?;
        e.ocr_source(session.1)?;
        for (frame, size) in e.page_sizes(session.1)?.iter().enumerate() {
            list.push(Source {
                frame,
                w: (size.width * 1000.).round() as u32,
                h: (size.height * 1000.).round() as u32,
                dpi: 72000.,
                ..src.clone()
            })
        }
    }
    Ok(list)
}
fn image_for<T>(
    e: &Engine,
    src: &Source,
    size: u32,
    op: impl FnOnce(DynamicImage) -> Result<T>,
) -> Result<T> {
    if !src.pdf {
        return src.process(op);
    }
    src.check()?;
    let s = open(e, &src.path)?;
    pdf_image(&s, src, size, op)
}
fn pdf_image<T>(
    s: &Session<'_>,
    src: &Source,
    size: u32,
    op: impl FnOnce(DynamicImage) -> Result<T>,
) -> Result<T> {
    let bm = s.0.render_thumbnail(s.1, src.frame as u32, size)?;
    op(RgbaImage::from_raw(bm.width, bm.height, bm.rgba)
        .ok_or("PDF 그림 오류")?
        .into())
}
#[tauri::command]
pub async fn scan_preview(
    window: WebviewWindow,
    source: Source,
    small: bool,
    large: Option<bool>,
    project: String,
) -> std::result::Result<tauri::ipc::Response, String> {
    if window.label() != "scan" {
        return Err("북스캔 창에서만 사용할 수 있습니다".into());
    }
    let e = window
        .state::<EngineState>()
        .engine()
        .map_err(|e| e.message)?;
    validate_id(&project).map_err(|e| e.to_string())?;
    let dir = window
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("scan")
        .join(project);
    tauri::async_runtime::spawn_blocking(move || {
        POOL.install(|| -> Result<_> {
            let size = if small {
                160
            } else if large.unwrap_or(false) {
                3200
            } else {
                1600
            };
            let dir = if small { dir } else { dir.join("large") };
            let file = dir.join(key(&(&source, size))?);
            source.check()?;
            if let Ok(bytes) = fs::read(&file) {
                if !small && let Ok(f) = fs::File::options().write(true).open(&file) {
                    let _ = f.set_modified(std::time::SystemTime::now());
                }
                return Ok(bytes);
            }
            let bytes = image_for(&e, &source, size, |im| jpeg(&im.thumbnail(size, size), 88))?;
            {
                fs::create_dir_all(&dir)?;
                let mut tmp = tempfile::NamedTempFile::new_in(file.parent().unwrap())?;
                std::io::Write::write_all(&mut tmp, &bytes)?;
                tmp.persist(file)?;
                if !small {
                    trim_previews(&dir)?;
                }
            }
            Ok(bytes)
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map(tauri::ipc::Response::new)
    .map_err(|e| e.to_string())
}
/// 기록 중인 임시 파일을 제외하고 가장 오래된 큰 미리보기부터 지웁니다.
fn trim_previews(dir: &Path) -> Result<()> {
    static TRIM: Mutex<()> = Mutex::new(());
    let _guard = TRIM.lock().unwrap();
    let mut files = vec![];
    let mut total = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_name().len() != 64 {
            continue;
        }
        let Ok(m) = entry.metadata() else { continue };
        total += m.len();
        files.push((m.modified()?, entry.path(), m.len()));
    }
    files.sort_unstable();
    for (_, file, size) in files {
        if total <= 512 * 1024 * 1024 {
            break;
        }
        fs::remove_file(file)?;
        total -= size;
    }
    Ok(())
}
#[derive(Deserialize, Serialize)]
struct Sheet {
    #[serde(default)]
    id: String,
    source: Source,
    placement: Placement,
    limit: u32,
    region: Option<[f32; 4]>,
}
#[derive(Deserialize)]
struct Output {
    paper: [f64; 2],
    sheets: Vec<Sheet>,
    quality: u8,
    ocr: String,
    #[serde(default)]
    workers: usize,
    #[serde(skip)]
    corrected: bool,
    #[serde(default, rename = "ocrDpi")]
    dpi: u32,
    target: Option<PathBuf>,
}

mod output;
mod recognition;
use output::export;

#[tauri::command]
pub async fn scan_command(
    window: WebviewWindow,
    action: String,
    data: Value,
) -> std::result::Result<Value, String> {
    if window.label() != "scan" {
        return Err("전용 창에서만 사용할 수 있습니다".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || run(&app, &action, data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
fn validate_id(id: &str) -> Result<()> {
    if id.is_empty() || id.len() > 80 || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("프로젝트 ID 오류".into());
    }
    Ok(())
}
fn clear_preview(app: &AppHandle, id: &str) {
    if let Ok(root) = app.path().app_cache_dir() {
        let cache = root.join("scan").join(id);
        if cache.is_dir()
            && let Err(err) = fs::remove_dir_all(cache)
        {
            eprintln!("[mpdf] 썸네일 캐시 정리 실패 {err}")
        }
    }
}
fn run(app: &AppHandle, action: &str, data: Value) -> Result<Value> {
    let state = app.state::<State>();
    let root = app.path().app_data_dir()?.join("scan-projects");
    let id = data["id"].as_str().unwrap_or("current");
    validate_id(id)?;
    let id = id.to_owned();
    let dir = root.join(&id);
    let file = dir.join("project.json");
    match action {
        "openResult" | "revealResult" => {
            let path = state
                .completed
                .lock()
                .unwrap()
                .clone()
                .ok_or("완성된 파일이 없습니다")?;
            if path.to_str() != data["path"].as_str() || !path.is_file() {
                return Err("출력 경로 오류".into());
            }
            if action == "openResult" {
                tauri_plugin_opener::open_path(path, None::<&str>)?
            } else {
                tauri_plugin_opener::reveal_item_in_dir(path)?
            }
            return Ok(Value::Null);
        }
        "background" => {
            if let Some(w) = app.get_webview_window("scan") {
                if app
                    .state::<crate::windows::WindowRegistry>()
                    .target()
                    .is_some()
                {
                    w.hide()?
                } else {
                    w.minimize()?
                }
            }
            return Ok(Value::Null);
        }
        "launch" => return Ok(state.launch.lock().unwrap().take().unwrap_or_default()),
        "list" => {
            fs::create_dir_all(&root)?;
            let mut list = vec![];
            for item in fs::read_dir(root)? {
                let item = item?;
                let file = item.path().join("project.json");
                if file.is_file() {
                    let Ok(v) = serde_json::from_slice::<Value>(&fs::read(&file)?) else {
                        eprintln!("[mpdf] 프로젝트 설정을 읽지 못했습니다 {}", file.display());
                        continue;
                    };
                    list.push((
                        file.metadata()?.modified()?,
                        json!({"id":v["id"],"name":v["name"],"pending":item.path().join("pending.json").is_file()}),
                    ))
                }
            }
            list.sort_by_key(|v| std::cmp::Reverse(v.0));
            return Ok(Value::Array(list.into_iter().map(|v| v.1).collect()));
        }
        "load" => {
            let mut project: Value = serde_json::from_slice(&fs::read(file)?)?;
            if let Some(pages) = project["pages"].as_array_mut() {
                for page in pages {
                    let source: Source = serde_json::from_value(page["source"].clone())?;
                    if let Err(err) = source.check() {
                        page["source"]["error"] = json!(format!(
                            "원본이 바뀌었거나 이동했습니다. 다시 연결하세요 · {err}"
                        ));
                        page["analysis"] = Value::Null;
                        page["uncertain"] = Value::Null;
                    }
                }
            }
            if let Ok(bytes) = fs::read(dir.join("pending.json"))
                && let Ok(pending) = serde_json::from_slice::<Value>(&bytes)
            {
                project["pending"] = pending;
            }
            return Ok(project);
        }
        "save" => {
            scan::save(&file, &data)?;
            return Ok(Value::Null);
        }
        "delete" => {
            if state.busy() {
                return Err("작업 중입니다".into());
            }
            if file.is_file() {
                fs::remove_dir_all(dir)?;
                clear_preview(app, &id);
            }
            return Ok(Value::Null);
        }
        "pause" | "resume" | "cancel" => {
            if let Some(t) = state.active.lock().unwrap().as_ref() {
                if action == "cancel" {
                    t.stop.store(true, Ordering::Release)
                } else {
                    t.paused.store(action == "pause", Ordering::Release)
                }
            }
            return Ok(Value::Null);
        }
        _ => {}
    }
    let e = app.state::<EngineState>().engine().map_err(|e| e.message)?;
    let task = Arc::new(Task::new());
    if action == "reading" {
        return recognition::review(&e, &dir, &task, action, data);
    }
    {
        let mut slot = state.active.lock().unwrap();
        if slot.is_some() {
            return Err("다른 작업 진행 중".into());
        }
        *slot = Some(task.clone())
    }
    struct Guard<'a>(&'a State);
    impl Drop for Guard<'_> {
        fn drop(&mut self) {
            self.0.active.lock().unwrap().take();
        }
    }
    let _guard = Guard(&state);
    // 표시에 실패하거나 창이 사라져도 진행 중인 작업은 계속합니다.
    let notifier = app.clone();
    let current = Arc::downgrade(&task);
    tauri::async_runtime::spawn(async move {
        loop {
            let status = scan_status(notifier.state::<State>());
            let _ = notifier.emit("mpdf://scan-progress", &status);
            if status.is_null() || current.strong_count() == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
    });
    let t = &*task;
    match action {
        "import" => {
            let files = expand(serde_json::from_value(data["paths"].clone())?)?;
            t.stage("가져오기", files.len());
            let pages = POOL.install(|| {
                files
                    .par_iter()
                    .map(|p| {
                        t.check()?;
                        let items = sources(&e, p).unwrap_or_else(|err| {
                            vec![Source {
                                path: p.clone(),
                                error: Some(err.to_string()),
                                dpi: 400.,
                                w: 1,
                                h: 1,
                                ..Default::default()
                            }]
                        });
                        t.tick();
                        Ok(items)
                    })
                    .collect::<Result<Vec<_>>>()
            })?;
            Ok(json!(pages.into_iter().flatten().collect::<Vec<_>>()))
        }
        "analyze" => {
            let pages: Vec<Source> = serde_json::from_value(data["pages"].clone())?;
            t.stage("자동 분석", pages.len());
            let pending = dir.join("pending.json");
            scan::save(&pending, &json!({"action":"analyze"}))?;
            let shared = pages
                .first()
                .filter(|s| s.pdf && pages.iter().all(|q| q.path == s.path))
                .map(|s| open(&e, &s.path))
                .transpose()?;
            let values = POOL.install(|| {
                pages
                    .par_iter()
                    .map(|s| {
                        t.check()?;
                        let result = (|| -> Result<Value> {
                            if s.path.as_os_str().is_empty() {
                                return Ok(json!({"blank":true}));
                            }
                            s.check()?;
                            let cache = dir.join("analysis").join(key(&(s, "v2"))?);
                            if let Ok(bytes) = fs::read(&cache)
                                && let Ok(value) = serde_json::from_slice(&bytes)
                            {
                                return Ok(value);
                            }
                            let a = if let Some(session) = &shared {
                                pdf_image(session, s, 1800, |im| Ok(analyze(&im)))?
                            } else {
                                image_for(&e, s, 1800, |im| Ok(analyze(&im)))?
                            };
                            scan::save(&cache, &a)?;
                            Ok(json!(a))
                        })()
                        .unwrap_or_else(|e| json!({"error":e.to_string(),"review":true}));
                        t.tick();
                        Ok(result)
                    })
                    .collect::<Result<Vec<_>>>()
            })?;
            if let Err(err) = fs::remove_file(pending) {
                eprintln!("[mpdf] 분석 상태 정리 실패 {err}")
            }
            Ok(Value::Array(values))
        }
        "editLine" | "retryPage" | "retryLine" => recognition::review(&e, &dir, t, action, data),
        "output" | "corrected" => {
            let mut o: Output = serde_json::from_value(data)?;
            o.corrected = action == "corrected";
            if let Some(target) = &o.target {
                if !target
                    .extension()
                    .is_some_and(|v| v.eq_ignore_ascii_case("pdf"))
                {
                    return Err("PDF 파일 경로를 선택하세요".into());
                }
                let parent = target.parent().ok_or("출력 경로 오류")?.canonicalize()?;
                if parent.starts_with(root.canonicalize()?) {
                    return Err("프로젝트 저장소 밖에 저장하세요".into());
                }
            }
            if o.target.is_none() {
                return export(&e, o, &dir, t);
            }
            let pending = dir.join("pending.json");
            scan::save(&pending, &json!({"action":"output","target":o.target}))?;
            let result = export(&e, o, &dir, t)?;
            *state.completed.lock().unwrap() = result["path"].as_str().map(PathBuf::from);
            if let Err(err) = fs::remove_file(pending) {
                eprintln!("[mpdf] 출력 상태 정리 실패 {err}")
            }
            Ok(result)
        }
        _ => Err("알 수 없는 작업입니다".into()),
    }
}
/// 진행 중 단위를 마치고 임시 출력이 정리될 때까지 종료를 늦춥니다.
pub fn drain<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<State>();
    state.stop();
    while state.busy() {
        std::thread::sleep(std::time::Duration::from_millis(50))
    }
}
pub fn shutdown<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        drain(&handle);
        if let Some(w) = handle.get_webview_window("scan") {
            let _ = w.destroy();
        }
    });
}

#[cfg(all(test, target_os = "macos"))]
mod tests;
#[cfg(all(test, target_os = "macos"))]
pub(crate) use tests::{verify_book, verify_vision};
