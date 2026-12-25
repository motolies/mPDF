//! PDFium 전용 워커 스레드입니다.
//!
//! PDFium은 스레드 안전하지 않으므로 모든 호출을 이 스레드 하나에서 직렬로 처리합니다.
//! 요청은 `Job`으로 받고, 결과는 요청마다 넘겨받은 응답 클로저로 돌려줍니다.
//! (IPC 명령은 tokio oneshot으로, 커스텀 프로토콜은 `UriSchemeResponder`로 응답합니다.)

use crate::mem;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Instant;

/// PDFium 바인딩(dlopen + FPDF_InitLibrary)에 걸린 시간(ms)입니다.
pub static PDFIUM_BIND_MS: OnceLock<f64> = OnceLock::new();

/// 읽기 계측 리더의 누적 통계입니다. 계측 모드로 연 문서에만 채워집니다.
pub static READ_STATS: Mutex<Option<Arc<ReadStats>>> = Mutex::new(None);

/// 타일 렌더 요청입니다.
#[derive(Deserialize, Clone, Debug)]
pub struct TileReq {
    pub rid: u64,
    /// 0부터 시작하는 쪽 번호
    pub page: i32,
    /// "square": 쪽 폭의 80%를 덮는 정사각 타일, "full": 쪽 전체를 목표 폭에 맞춤
    pub kind: String,
    /// square: 타일 한 변(장치 픽셀), full: 목표 폭(장치 픽셀)
    pub size: i32,
    /// "rgba" | "jpeg" | "png"
    pub fmt: String,
    #[serde(default = "default_quality")]
    pub q: u8,
    /// 참이면 쪽 객체를 닫지 않고 재사용합니다(웜 렌더).
    #[serde(default)]
    pub keep_page: bool,
    /// 전송 경로 표시용 ("ipc" | "proto")
    #[serde(default)]
    pub via: String,
}

/// JPEG 기본 품질입니다.
fn default_quality() -> u8 {
    85
}

/// 요청 하나의 Rust 쪽 시간 측정값입니다. 단위는 마이크로초입니다.
#[derive(Serialize, Clone, Debug, Default)]
pub struct RustTiming {
    pub rid: u64,
    pub via: String,
    pub page: i32,
    pub fmt: String,
    pub w: i32,
    pub h: i32,
    pub scale: f32,
    /// 요청 접수 → 워커가 작업을 꺼낸 시점
    pub queue_us: u64,
    /// FPDF_LoadPage
    pub load_us: u64,
    /// 버퍼 할당 + FPDF_RenderPageBitmapWithMatrix
    pub render_us: u64,
    /// FPDF_ClosePage
    pub close_us: u64,
    /// JPEG/PNG 인코딩 (rgba는 0)
    pub encode_us: u64,
    /// 워커 처리 전체
    pub total_us: u64,
    pub bytes: usize,
    pub done_epoch_ms: f64,
}

/// 렌더 결과입니다.
pub struct Rendered {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
}

/// 문서 열기 결과입니다.
#[derive(Serialize, Clone, Debug)]
pub struct OpenInfo {
    pub page_count: i32,
    pub open_ms: f64,
    pub page0_w_pt: f32,
    pub page0_h_pt: f32,
    pub file_bytes: u64,
    pub counting_reader: bool,
    pub self_before: Option<mem::ProcMem>,
    pub self_after: Option<mem::ProcMem>,
    pub reads_after_open: Option<ReadSnapshot>,
}

/// Rust 단독 렌더 벤치마크 요청입니다.
#[derive(Deserialize, Clone, Debug)]
pub struct RustBenchReq {
    pub pages: Vec<i32>,
    /// (kind, size) 목록
    pub cases: Vec<(String, i32)>,
    pub warm_reps: u32,
    pub quality: u8,
}

/// 읽기 통계(원자 카운터)입니다.
#[derive(Default, Debug)]
pub struct ReadStats {
    bytes: AtomicU64,
    calls: AtomicU64,
    max_end: AtomicU64,
}

/// 읽기 통계의 직렬화용 스냅숏입니다.
#[derive(Serialize, Clone, Debug)]
pub struct ReadSnapshot {
    pub bytes: u64,
    pub calls: u64,
    pub max_end: u64,
}

impl ReadStats {
    /// 현재 값을 스냅숏으로 복사합니다.
    pub fn snapshot(&self) -> ReadSnapshot {
        ReadSnapshot {
            bytes: self.bytes.load(Ordering::Relaxed),
            calls: self.calls.load(Ordering::Relaxed),
            max_end: self.max_end.load(Ordering::Relaxed),
        }
    }
}

/// `File`을 감싸 PDFium이 실제로 읽은 바이트 수와 호출 수를 셉니다.
/// `load_pdf_from_file`도 내부적으로 `File`을 같은 리더 경로로 넘기므로 읽기 패턴이 같습니다.
struct CountingReader {
    f: File,
    pos: u64,
    stats: Arc<ReadStats>,
}

impl Read for CountingReader {
    /// 읽은 만큼 카운터를 올립니다.
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.f.read(buf)?;
        self.pos += n as u64;
        self.stats.bytes.fetch_add(n as u64, Ordering::Relaxed);
        self.stats.calls.fetch_add(1, Ordering::Relaxed);
        self.stats.max_end.fetch_max(self.pos, Ordering::Relaxed);
        Ok(n)
    }
}

impl Seek for CountingReader {
    /// 위치만 옮기고 현재 위치를 기억합니다.
    fn seek(&mut self, p: SeekFrom) -> std::io::Result<u64> {
        self.pos = self.f.seek(p)?;
        Ok(self.pos)
    }
}

type Reply<T> = Box<dyn FnOnce(Result<T, String>) + Send>;

/// 워커가 처리하는 작업입니다.
pub enum Job {
    Open {
        path: String,
        counting: bool,
        reply: Reply<OpenInfo>,
    },
    Render {
        req: TileReq,
        submitted: Instant,
        reply: Reply<Rendered>,
    },
    Bench {
        req: RustBenchReq,
        reply: Reply<serde_json::Value>,
    },
}

/// 워커 스레드가 소유하는 PDFium 상태입니다.
struct WorkerState {
    pdfium: &'static Pdfium,
    /// 캐시한 쪽은 문서보다 먼저 닫아야 하므로 문서 앞에 둡니다.
    cached_page: Option<(i32, PdfPage<'static>)>,
    doc: Option<PdfDocument<'static>>,
}

/// PdfiumError를 문자열로 바꿉니다.
fn e2s<E: std::fmt::Debug>(e: E) -> String {
    format!("{e:?}")
}

/// 두 시점 사이를 마이크로초로 반환합니다.
fn us(a: Instant, b: Instant) -> u64 {
    b.duration_since(a).as_micros() as u64
}

/// 워커 스레드를 띄우고 작업 송신단을 반환합니다. PDFium 바인딩도 이 스레드에서 수행합니다.
pub fn spawn(lib_path: PathBuf, timings: Arc<Mutex<Vec<RustTiming>>>) -> mpsc::Sender<Job> {
    let (tx, rx) = mpsc::channel::<Job>();
    std::thread::Builder::new()
        .name("pdfium-worker".into())
        .spawn(move || {
            let t = Instant::now();
            let bindings = match Pdfium::bind_to_library(&lib_path) {
                Ok(b) => b,
                Err(e) => {
                    eprintln!("PDFium 바인딩 실패 {}: {e:?}", lib_path.display());
                    // 바인딩 실패 시 모든 요청에 오류로 응답합니다.
                    for job in rx {
                        fail(job, format!("pdfium bind failed: {e:?}"));
                    }
                    return;
                }
            };
            let pdfium: &'static Pdfium = Box::leak(Box::new(Pdfium::new(bindings)));
            let _ = PDFIUM_BIND_MS.set(t.elapsed().as_secs_f64() * 1000.0);
            let mut st = WorkerState {
                pdfium,
                cached_page: None,
                doc: None,
            };
            for job in rx {
                handle(&mut st, job, &timings);
            }
        })
        .expect("워커 스레드 생성 실패");
    tx
}

/// 작업을 오류로 응답합니다.
fn fail(job: Job, msg: String) {
    match job {
        Job::Open { reply, .. } => reply(Err(msg)),
        Job::Render { reply, .. } => reply(Err(msg)),
        Job::Bench { reply, .. } => reply(Err(msg)),
    }
}

/// 작업 하나를 처리합니다. 렌더 작업은 시간 측정값을 기록한 뒤 응답합니다.
fn handle(st: &mut WorkerState, job: Job, timings: &Arc<Mutex<Vec<RustTiming>>>) {
    match job {
        Job::Open {
            path,
            counting,
            reply,
        } => reply(open(st, &path, counting)),
        Job::Render {
            req,
            submitted,
            reply,
        } => {
            let start = Instant::now();
            let res = render_job(st, &req);
            match res {
                Ok((rendered, mut timing)) => {
                    timing.queue_us = us(submitted, start);
                    timing.total_us = us(start, Instant::now());
                    timing.done_epoch_ms = mem::epoch_ms();
                    timings.lock().unwrap().push(timing);
                    reply(Ok(rendered));
                }
                Err(e) => reply(Err(e)),
            }
        }
        Job::Bench { req, reply } => reply(rust_bench(st, &req)),
    }
}

/// 문서를 엽니다. `counting`이면 읽기 계측 리더로, 아니면 `load_pdf_from_file`로 엽니다.
fn open(st: &mut WorkerState, path: &str, counting: bool) -> Result<OpenInfo, String> {
    st.cached_page = None;
    st.doc = None;
    let file_bytes = std::fs::metadata(path).map_err(e2s)?.len();
    let me = std::process::id() as i32;
    let self_before = mem::proc_mem(me);
    let t = Instant::now();
    let doc = if counting {
        let stats = Arc::new(ReadStats::default());
        *READ_STATS.lock().unwrap() = Some(stats.clone());
        let reader = CountingReader {
            f: File::open(path).map_err(e2s)?,
            pos: 0,
            stats,
        };
        st.pdfium.load_pdf_from_reader(reader, None).map_err(e2s)?
    } else {
        *READ_STATS.lock().unwrap() = None;
        st.pdfium.load_pdf_from_file(path, None).map_err(e2s)?
    };
    let page_count = doc.pages().len();
    let open_ms = t.elapsed().as_secs_f64() * 1000.0;
    let self_after = mem::proc_mem(me);
    let (w, h) = match doc.pages().get(0) {
        Ok(p) => (p.width().value, p.height().value),
        Err(_) => (0.0, 0.0),
    };
    let reads_after_open = READ_STATS.lock().unwrap().as_ref().map(|s| s.snapshot());
    st.doc = Some(doc);
    Ok(OpenInfo {
        page_count,
        open_ms,
        page0_w_pt: w,
        page0_h_pt: h,
        file_bytes,
        counting_reader: counting,
        self_before,
        self_after,
        reads_after_open,
    })
}

/// 요청 종류에 따라 배율과 타일 영역을 계산합니다.
/// 반환값은 (배율, x, y, 폭, 높이)이며 x·y는 해당 배율의 장치 픽셀 좌표입니다.
fn geometry(page: &PdfPage, kind: &str, size: i32) -> (f32, i32, i32, i32, i32) {
    let pw = page.width().value;
    let ph = page.height().value;
    if kind == "full" {
        let s = size as f32 / pw;
        (s, 0, 0, size, (ph * s).round() as i32)
    } else {
        // 쪽 폭의 80%를 덮도록 배율을 정하고, 좌상단 10% 지점에서 시작합니다.
        let s = size as f32 / (0.8 * pw);
        (
            s,
            (0.1 * pw * s).round() as i32,
            (0.1 * ph * s).round() as i32,
            size,
            size,
        )
    }
}

/// 쪽의 지정 영역을 RGBA 버퍼로 렌더합니다. 버퍼를 직접 넘겨 PDFium이 그 안에 그리므로 추가 복사가 없습니다.
fn render_rgba(page: &PdfPage, scale: f32, x: i32, y: i32, w: i32, h: i32) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
    {
        let mut bmp =
            PdfBitmap::from_bytes(w, h, PdfBitmapFormat::BGRA, &mut buf).map_err(e2s)?;
        // reverse_byte_order 기본값(true)으로 PDFium이 RGBA 순서로 기록합니다.
        let cfg = PdfRenderConfig::new()
            .set_fixed_size(w, h)
            .clip(0, 0, w, h)
            .render_form_data(false)
            .reset_matrix(PdfMatrix::new(
                scale,
                0.0,
                0.0,
                scale,
                -(x as f32),
                -(y as f32),
            ))
            .map_err(e2s)?;
        page.render_into_bitmap_with_config(&mut bmp, &cfg)
            .map_err(e2s)?;
    }
    Ok(buf)
}

/// RGBA 버퍼를 요청 형식으로 인코딩합니다. rgba는 그대로 반환합니다.
pub fn encode(fmt: &str, q: u8, rgba: Vec<u8>, w: i32, h: i32) -> Result<(Vec<u8>, &'static str), String> {
    match fmt {
        "rgba" => Ok((rgba, "application/octet-stream")),
        "jpeg" => {
            let mut out: Vec<u8> = Vec::with_capacity(rgba.len() / 8);
            let enc = jpeg_encoder::Encoder::new(&mut out, q);
            enc.encode(&rgba, w as u16, h as u16, jpeg_encoder::ColorType::Rgba)
                .map_err(e2s)?;
            Ok((out, "image/jpeg"))
        }
        "png" => {
            let mut out: Vec<u8> = Vec::with_capacity(rgba.len() / 4);
            {
                let mut enc = png::Encoder::new(&mut out, w as u32, h as u32);
                enc.set_color(png::ColorType::Rgba);
                enc.set_depth(png::BitDepth::Eight);
                enc.set_compression(png::Compression::Fast);
                let mut wr = enc.write_header().map_err(e2s)?;
                wr.write_image_data(&rgba).map_err(e2s)?;
            }
            Ok((out, "image/png"))
        }
        other => Err(format!("unknown fmt {other}")),
    }
}

/// 렌더 요청 하나를 처리합니다. 쪽 열기·렌더·닫기·인코딩을 따로 잽니다.
fn render_job(st: &mut WorkerState, req: &TileReq) -> Result<(Rendered, RustTiming), String> {
    let doc = st.doc.as_ref().ok_or("no document")?;
    let t0 = Instant::now();
    let (rgba, scale, w, h, t1, t2, t3);
    if req.keep_page {
        // 웜 모드: 캐시한 쪽을 재사용합니다.
        if st.cached_page.as_ref().map(|(i, _)| *i) != Some(req.page) {
            st.cached_page = None;
            st.cached_page = Some((req.page, doc.pages().get(req.page).map_err(e2s)?));
        }
        let page = &st.cached_page.as_ref().unwrap().1;
        t1 = Instant::now();
        let g = geometry(page, &req.kind, req.size);
        rgba = render_rgba(page, g.0, g.1, g.2, g.3, g.4)?;
        t2 = Instant::now();
        t3 = t2;
        (scale, w, h) = (g.0, g.3, g.4);
    } else {
        // 콜드 모드: 매번 쪽을 열고, 닫는 시간도 따로 잽니다.
        let page = doc.pages().get(req.page).map_err(e2s)?;
        t1 = Instant::now();
        let g = geometry(&page, &req.kind, req.size);
        rgba = render_rgba(&page, g.0, g.1, g.2, g.3, g.4)?;
        t2 = Instant::now();
        drop(page);
        t3 = Instant::now();
        (scale, w, h) = (g.0, g.3, g.4);
    }
    let (bytes, mime) = encode(&req.fmt, req.q, rgba, w, h)?;
    let t4 = Instant::now();
    let timing = RustTiming {
        rid: req.rid,
        via: req.via.clone(),
        page: req.page,
        fmt: req.fmt.clone(),
        w,
        h,
        scale,
        load_us: us(t0, t1),
        render_us: us(t1, t2),
        close_us: us(t2, t3),
        encode_us: us(t3, t4),
        bytes: bytes.len(),
        ..Default::default()
    };
    Ok((Rendered { bytes, mime }, timing))
}

/// Rust 단독 렌더 벤치마크입니다. 전송 없이 콜드 렌더(매번 쪽 열기), 웜 렌더(같은 쪽 반복),
/// JPEG·PNG 인코딩 시간을 잽니다.
fn rust_bench(st: &mut WorkerState, req: &RustBenchReq) -> Result<serde_json::Value, String> {
    st.cached_page = None;
    let doc = st.doc.as_ref().ok_or("no document")?;
    let mut cases = vec![];
    for (kind, size) in &req.cases {
        let mut cold_load = vec![];
        let mut cold_render = vec![];
        let mut cold_close = vec![];
        let mut jpeg_us = vec![];
        let mut jpeg_bytes = vec![];
        let mut png_us = vec![];
        let mut png_bytes = vec![];
        let mut dims = (0, 0, 0.0f32);
        for &p in &req.pages {
            let t0 = Instant::now();
            let page = doc.pages().get(p).map_err(e2s)?;
            let t1 = Instant::now();
            let (scale, x, y, w, h) = geometry(&page, kind, *size);
            dims = (w, h, scale);
            let rgba = render_rgba(&page, scale, x, y, w, h)?;
            let t2 = Instant::now();
            drop(page);
            let t3 = Instant::now();
            cold_load.push(us(t0, t1));
            cold_render.push(us(t1, t2));
            cold_close.push(us(t2, t3));
            let t4 = Instant::now();
            let (j, _) = encode("jpeg", req.quality, rgba.clone(), w, h)?;
            let t5 = Instant::now();
            let (pn, _) = encode("png", 0, rgba, w, h)?;
            let t6 = Instant::now();
            jpeg_us.push(us(t4, t5));
            jpeg_bytes.push(j.len());
            png_us.push(us(t5, t6));
            png_bytes.push(pn.len());
        }
        // 웜 렌더: 첫 쪽을 열어 둔 채 같은 영역을 반복 렌더합니다.
        let mut warm_render = vec![];
        if let Some(&p0) = req.pages.first() {
            let page = doc.pages().get(p0).map_err(e2s)?;
            let (scale, x, y, w, h) = geometry(&page, kind, *size);
            for _ in 0..req.warm_reps {
                let t = Instant::now();
                let _ = render_rgba(&page, scale, x, y, w, h)?;
                warm_render.push(us(t, Instant::now()));
            }
        }
        cases.push(serde_json::json!({
            "kind": kind, "size": size, "w": dims.0, "h": dims.1, "scale": dims.2,
            "pages": req.pages,
            "cold_load_us": cold_load, "cold_render_us": cold_render, "cold_close_us": cold_close,
            "warm_render_us": warm_render,
            "jpeg_encode_us": jpeg_us, "jpeg_bytes": jpeg_bytes, "jpeg_quality": req.quality,
            "png_encode_us": png_us, "png_bytes": png_bytes,
        }));
    }
    Ok(serde_json::json!({ "cases": cases }))
}
