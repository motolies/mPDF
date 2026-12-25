//! 실제 대용량 문서로 엔진을 재는 측정 테스트입니다(`#[ignore]`, 기본 테스트에서는 돌지 않습니다).
//!
//! 실행:
//! ```text
//! cargo test --release -p mpdf-core --lib measure::report -- --ignored --nocapture
//! ```
//! 환경 변수(`MPDF_MEASURE_DOCS` 만 필수이고, 없으면 재지 않고 건너뜁니다):
//! - `MPDF_MEASURE_DOCS`: `이름=경로` 를 `;` 로 이은 목록(예: `real=<스캔 책>;synth=<합성 500MB>`)
//! - `MPDF_MEASURE_CAPACITIES`: 쪽 캐시 크기 목록(기본: `0,1,2,4,6,8,12`)
//! - `MPDF_MEASURE_BACKENDS`: 주석 준비 방식 목록 `none`(읽기·숨기기 끔)·`real`(기본: `real`)
//! - `MPDF_MEASURE_OUT`: 결과를 쓸 폴더(기본: checkout 의 `target/tmp/measure/m1-core`)
//!
//! 주석 저장 측정(M2)은 `measure::save_report` 입니다. `MPDF_MEASURE_SAVE_SOURCE` 로 받은 실제 책을
//! APFS 복제(`cp -c`)한 사본에만 씁니다.
//!
//! PDFium 바인딩은 프로세스당 한 번이고 피크 메모리가 설정끼리 섞이지 않아야 하므로,
//! `report` 는 (문서, 캐시 크기)마다 이 테스트 바이너리를 자식 프로세스로 다시 띄워 `child` 만 돌립니다.
//! 입력 문서는 읽기만 합니다.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use crate::annot_backend::AnnotBackend;
use crate::types::{
    AnnotKind, AnnotOp, AnnotStyle, Annotation, PdfPoint, PdfRect, SaveMode, SearchOptions,
    TileRequest,
};
use crate::worker::Tuning;
use crate::{Engine, dev_library_path};

const DEFAULT_CAPACITIES: &str = "0,1,2,4,6,8,12";

/// 측정 결과를 두는 기본 폴더(`<checkout>/target/tmp/measure/<이름>`)입니다.
fn default_out(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/tmp/measure")
        .join(name)
}

/// 측정할 문서를 환경 변수에서 읽습니다. 없으면 건너뛴다는 안내를 찍고 `None` 을 돌려줍니다.
fn measure_input(key: &str) -> Option<String> {
    let value = std::env::var(key).ok();
    if value.is_none() {
        println!("[measure] 건너뜀: {key} 없음");
    }
    value
}

/// 화면 너비(장치 픽셀)입니다. 1600px 창에 쪽 너비 맞춤으로 봅니다.
const VIEWPORT_WIDTH: f32 = 1600.0;
/// 타일 한 변(픽셀)입니다.
const TILE: u32 = 1024;
/// 앞으로 넘겨 볼 쪽 수입니다.
const FORWARD_PAGES: u32 = 30;
/// 되돌아가 볼 쪽 수입니다.
const BACK_PAGES: u32 = 8;

/// 경과 시간(ms)입니다.
fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

/// 바이트를 MiB 로 바꿉니다.
fn mib(bytes: u64) -> f64 {
    bytes as f64 / 1048576.0
}

/// (현재 RSS, 현재 phys_footprint) 바이트입니다. macOS 가 아니면 0 입니다.
fn memory_now() -> (u64, u64) {
    #[cfg(target_os = "macos")]
    unsafe {
        let mut info: libc::rusage_info_v4 = std::mem::zeroed();
        let ok = libc::proc_pid_rusage(
            libc::getpid(),
            libc::RUSAGE_INFO_V4,
            &mut info as *mut libc::rusage_info_v4 as *mut libc::rusage_info_t,
        );
        if ok == 0 {
            return (info.ri_resident_size, info.ri_phys_footprint);
        }
    }
    (0, 0)
}

/// 2ms 간격으로 메모리를 재서 최댓값을 기억하는 감시 스레드입니다.
struct Sampler {
    stop: Arc<AtomicBool>,
    peak_rss: Arc<AtomicU64>,
    peak_footprint: Arc<AtomicU64>,
    handle: Option<thread::JoinHandle<()>>,
}

impl Sampler {
    /// 감시를 시작합니다.
    fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let peak_rss = Arc::new(AtomicU64::new(0));
        let peak_footprint = Arc::new(AtomicU64::new(0));
        let (s, r, f) = (stop.clone(), peak_rss.clone(), peak_footprint.clone());
        let handle = thread::spawn(move || {
            while !s.load(Ordering::Relaxed) {
                let (rss, footprint) = memory_now();
                r.fetch_max(rss, Ordering::Relaxed);
                f.fetch_max(footprint, Ordering::Relaxed);
                thread::sleep(Duration::from_millis(2));
            }
        });
        Self {
            stop,
            peak_rss,
            peak_footprint,
            handle: Some(handle),
        }
    }

    /// 지금까지의 (최대 RSS, 최대 footprint) 입니다.
    fn peaks(&self) -> (u64, u64) {
        (
            self.peak_rss.load(Ordering::Relaxed),
            self.peak_footprint.load(Ordering::Relaxed),
        )
    }
}

impl Drop for Sampler {
    /// 감시 스레드를 멈춥니다.
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

/// 값 목록의 (중앙값, 90 백분위, 최댓값) 입니다.
fn spread(values: &[f64]) -> (f64, f64, f64) {
    if values.is_empty() {
        return (0.0, 0.0, 0.0);
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let at = |q: f64| sorted[((sorted.len() - 1) as f64 * q).round() as usize];
    (at(0.5), at(0.9), sorted[sorted.len() - 1])
}

/// 측정 결과(이름 → 값)를 모읍니다.
#[derive(Default)]
struct Record(BTreeMap<String, f64>);

impl Record {
    /// 값을 기록합니다.
    fn put(&mut self, key: &str, value: f64) {
        self.0.insert(key.to_owned(), (value * 10.0).round() / 10.0);
    }

    /// 분포를 기록합니다.
    fn put_spread(&mut self, key: &str, values: &[f64]) {
        let (p50, p90, max) = spread(values);
        self.put(&format!("{key}_p50"), p50);
        self.put(&format!("{key}_p90"), p90);
        self.put(&format!("{key}_max"), max);
    }

    /// 메모리 기록입니다.
    fn put_memory(&mut self, key: &str) {
        let (rss, footprint) = memory_now();
        self.put(&format!("{key}_rss_mb"), mib(rss));
        self.put(&format!("{key}_footprint_mb"), mib(footprint));
    }

    /// `키=값` 줄들로 직렬화합니다.
    fn to_lines(&self) -> String {
        self.0.iter().map(|(k, v)| format!("{k}={v}\n")).collect()
    }

    /// `키=값` 줄들을 읽습니다.
    fn from_lines(text: &str) -> Self {
        let mut record = Record::default();
        for line in text.lines() {
            if let Some((k, v)) = line.split_once('=')
                && let Ok(v) = v.parse()
            {
                record.0.insert(k.to_owned(), v);
            }
        }
        record
    }

    /// 값을 읽습니다. 없으면 NaN 입니다.
    fn get(&self, key: &str) -> f64 {
        self.0.get(key).copied().unwrap_or(f64::NAN)
    }
}

/// 쪽 하나를 너비 맞춤 배율로 덮는 타일 요청 목록입니다.
fn page_tiles(
    engine: &Engine,
    doc: u32,
    page: u32,
    scale: f32,
    next_id: &mut u64,
) -> Vec<TileRequest> {
    let size = engine.page_sizes(doc).unwrap()[page as usize];
    let width = (size.width * scale).round().max(1.0) as u32;
    let height = (size.height * scale).round().max(1.0) as u32;
    let mut tiles = Vec::new();
    for y in (0..height).step_by(TILE as usize) {
        for x in (0..width).step_by(TILE as usize) {
            *next_id += 1;
            tiles.push(TileRequest {
                doc_id: doc,
                page,
                scale,
                x: x as i32,
                y: y as i32,
                width: TILE.min(width - x),
                height: TILE.min(height - y),
                request_id: *next_id,
                with_annotations: true,
                rotate: 0,
            });
        }
    }
    tiles
}

/// 주석 읽기·숨기기를 하지 않는 묶음입니다(M2 도입 전 쪽 넘기기와 비교용).
const NO_ANNOT_PREPARE: AnnotBackend = AnnotBackend {
    read_page: |_, _, _, _| Ok(Vec::new()),
    hide_native: |_, _| Ok(0),
    ..AnnotBackend::REAL
};

/// 자식 프로세스가 쓸 주석·저장 묶음입니다. `MPDF_MEASURE_CHILD_BACKEND=none` 이면 읽기·숨기기를 끕니다.
fn child_backend() -> AnnotBackend {
    match std::env::var("MPDF_MEASURE_CHILD_BACKEND").as_deref() {
        Ok("none") => NO_ANNOT_PREPARE,
        _ => AnnotBackend::REAL,
    }
}

/// 자식 프로세스: 환경 변수로 받은 문서·캐시 크기로 시나리오 하나를 재고 결과를 파일에 씁니다.
#[test]
#[ignore = "측정 전용: measure::report 가 자식 프로세스로 실행합니다"]
fn child() {
    let Ok(doc_path) = std::env::var("MPDF_MEASURE_CHILD_DOC") else {
        return;
    };
    let capacity: usize = std::env::var("MPDF_MEASURE_CHILD_CAPACITY")
        .unwrap()
        .parse()
        .unwrap();
    let out = PathBuf::from(std::env::var("MPDF_MEASURE_CHILD_OUT").unwrap());
    let cache = PathBuf::from(std::env::var("MPDF_MEASURE_CHILD_CACHE").unwrap());
    let _ = fs::remove_dir_all(&cache);

    let mut r = Record::default();
    let sampler = Sampler::start();
    r.put_memory("start");
    let library =
        dev_library_path(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs"))
            .unwrap();
    let t = Instant::now();
    let backend = child_backend();
    let engine = Engine::start_with(
        library,
        cache.clone(),
        cache.join("data"),
        Tuning {
            page_cache_capacity: capacity,
            ..Tuning::DEFAULT
        },
        backend,
    )
    .unwrap();
    r.put("engine_start_ms", ms(t));

    let t = Instant::now();
    let info = engine.open_document(Path::new(&doc_path)).unwrap();
    r.put("open_ms", ms(t));
    let doc = info.doc_id;
    r.put("pages", info.page_count as f64);
    r.put("open_read_mb", mib(engine.stats(doc).unwrap().bytes_read));
    r.put_memory("after_open");

    let t = Instant::now();
    let outline = engine.outline(doc).unwrap();
    r.put("outline_ms", ms(t));
    /// 목차 항목 수를 하위 항목까지 셉니다.
    fn count(nodes: &[crate::types::OutlineNode]) -> usize {
        nodes.iter().map(|n| 1 + count(&n.children)).sum()
    }
    r.put("outline_nodes", count(&outline) as f64);
    r.put(
        "outline_with_page",
        outline.iter().filter(|n| n.page.is_some()).count() as f64,
    );

    let size0 = engine.page_sizes(doc).unwrap()[0];
    let scale = VIEWPORT_WIDTH / size0.width;
    r.put("page0_w_pt", size0.width as f64);
    r.put("page0_h_pt", size0.height as f64);
    let mut next_id = 0_u64;

    // 첫 쪽: 첫 타일과 나머지 타일
    let tiles = page_tiles(&engine, doc, 0, scale, &mut next_id);
    r.put("tiles_per_page", tiles.len() as f64);
    let t = Instant::now();
    engine.render_tile(tiles[0].clone()).unwrap();
    r.put("first_tile_ms", ms(t));
    r.put_memory("after_first_tile");
    let t = Instant::now();
    for tile in &tiles[1..] {
        engine.render_tile(tile.clone()).unwrap();
    }
    r.put("page0_rest_tiles_ms", ms(t));

    // 앞으로 넘기기: 쪽마다 저해상도 미리보기(1/4 배율, 타일 하나) → 선명한 타일 전부
    let mut forward_page = Vec::new();
    let mut forward_preview = Vec::new();
    let mut forward_first_sharp = Vec::new();
    let mut forward_other_sharp = Vec::new();
    let last = (FORWARD_PAGES).min(info.page_count - 1);
    for page in 1..=last {
        let page_start = Instant::now();
        let preview = page_tiles(&engine, doc, page, scale / 4.0, &mut next_id);
        let t = Instant::now();
        for tile in preview {
            engine.render_tile(tile).unwrap();
        }
        forward_preview.push(ms(t));
        for (index, tile) in page_tiles(&engine, doc, page, scale, &mut next_id)
            .into_iter()
            .enumerate()
        {
            let t = Instant::now();
            engine.render_tile(tile).unwrap();
            if index == 0 {
                forward_first_sharp.push(ms(t));
            } else {
                forward_other_sharp.push(ms(t));
            }
        }
        forward_page.push(ms(page_start));
    }
    r.put_spread("fwd_page_ms", &forward_page);
    r.put_spread("fwd_preview_ms", &forward_preview);
    r.put_spread("fwd_first_sharp_ms", &forward_first_sharp);
    r.put_spread("fwd_other_sharp_ms", &forward_other_sharp);
    r.put_memory("after_forward");

    // 되돌아가기: 선명한 타일만
    let mut back_page = Vec::new();
    for page in (last.saturating_sub(BACK_PAGES)..last).rev() {
        let t = Instant::now();
        for tile in page_tiles(&engine, doc, page, scale, &mut next_id) {
            engine.render_tile(tile).unwrap();
        }
        back_page.push(ms(t));
    }
    r.put_spread("back_page_ms", &back_page);

    // 확대: 마지막으로 본 쪽을 1.5배로, 화면에 보이는 2×2 타일
    let zoom_page = last.saturating_sub(BACK_PAGES);
    let t = Instant::now();
    for tile in page_tiles(&engine, doc, zoom_page, scale * 1.5, &mut next_id)
        .into_iter()
        .take(4)
    {
        engine.render_tile(tile).unwrap();
    }
    r.put("zoom_4tiles_ms", ms(t));

    // 두 쪽에 걸친 화면: 아직 안 본 n 쪽 아래 줄과 n+1 쪽 위 줄 타일을 번갈아 요청합니다.
    // 화면에 동시에 보이는 쪽 수보다 캐시가 작으면 쪽을 오갈 때마다 다시 디코딩합니다.
    let pair = (last + 10).min(info.page_count.saturating_sub(2));
    let lower: Vec<_> = page_tiles(&engine, doc, pair, scale, &mut next_id);
    let upper: Vec<_> = page_tiles(&engine, doc, pair + 1, scale, &mut next_id);
    let row = |tiles: &[TileRequest], bottom: bool| -> Vec<TileRequest> {
        let y = if bottom {
            tiles.iter().map(|t| t.y).max().unwrap_or(0)
        } else {
            0
        };
        tiles.iter().filter(|t| t.y == y).cloned().collect()
    };
    let (a, b) = (row(&lower, true), row(&upper, false));
    let t = Instant::now();
    for _ in 0..3 {
        for (x, y) in a.iter().zip(&b) {
            engine.render_tile(x.clone()).unwrap();
            engine.render_tile(y.clone()).unwrap();
        }
    }
    r.put("two_page_interleave_ms", ms(t));
    r.put(
        "two_page_interleave_tiles",
        (a.len().min(b.len()) * 2 * 3) as f64,
    );
    r.put_memory("after_view");
    let (peak_rss, peak_footprint) = sampler.peaks();
    r.put("view_peak_rss_mb", mib(peak_rss));
    r.put("view_peak_footprint_mb", mib(peak_footprint));

    // 검색: 100쪽을 25쪽 묶음으로
    for (key, query) in [("search_ko", "자바스크립트"), ("search_en", "function")] {
        let t = Instant::now();
        let mut hits = 0;
        let mut from = Some(0);
        let end = 100.min(info.page_count);
        while let Some(page) = from {
            if page >= end {
                break;
            }
            let chunk = engine
                .search(doc, query, SearchOptions::default(), page, 25)
                .unwrap();
            hits += chunk.hits.len();
            from = chunk.next_page;
        }
        r.put(&format!("{key}_100p_ms"), ms(t));
        r.put(&format!("{key}_100p_hits"), hits as f64);
    }

    // 썸네일: 디스크 캐시 미적중 10쪽 → 같은 10쪽 적중
    let pages: Vec<u32> = (40..50).filter(|&p| p < info.page_count).collect();
    let mut miss = Vec::new();
    let mut hit = Vec::new();
    for &page in &pages {
        let t = Instant::now();
        engine.render_thumbnail(doc, page, 256).unwrap();
        miss.push(ms(t));
    }
    for &page in &pages {
        let t = Instant::now();
        engine.render_thumbnail(doc, page, 256).unwrap();
        hit.push(ms(t));
    }
    r.put_spread("thumb_miss_ms", &miss);
    r.put_spread("thumb_hit_ms", &hit);
    let thumb_bytes: u64 = fs::read_dir(cache.join("thumbnails"))
        .into_iter()
        .flatten()
        .flatten()
        .flat_map(|dir| fs::read_dir(dir.path()).into_iter().flatten().flatten())
        .filter_map(|file| file.metadata().ok().map(|m| m.len()))
        .sum();
    r.put(
        "thumb_avg_kb",
        thumb_bytes as f64 / 1024.0 / pages.len().max(1) as f64,
    );

    let (peak_rss, peak_footprint) = sampler.peaks();
    r.put("total_peak_rss_mb", mib(peak_rss));
    r.put("total_peak_footprint_mb", mib(peak_footprint));
    r.put("total_read_mb", mib(engine.stats(doc).unwrap().bytes_read));
    engine.close_document(doc).unwrap();
    r.put_memory("after_close");
    drop(sampler);
    fs::write(out, r.to_lines()).unwrap();
}

/// 부모: (문서, 캐시 크기)마다 자식 프로세스를 띄워 재고, 표로 정리해 출력·저장합니다.
#[test]
#[ignore = "측정 전용: 실제 대용량 문서가 필요합니다"]
fn report() {
    let Some(docs) = measure_input("MPDF_MEASURE_DOCS") else {
        return;
    };
    let capacities =
        std::env::var("MPDF_MEASURE_CAPACITIES").unwrap_or_else(|_| DEFAULT_CAPACITIES.into());
    // 주석 읽기·숨기기 없음(`none`, M2 도입 전과 같음)과 실제(`real`)를 함께 잴 수 있습니다.
    let backends = std::env::var("MPDF_MEASURE_BACKENDS").unwrap_or_else(|_| "real".into());
    let out_dir =
        std::env::var("MPDF_MEASURE_OUT").map_or_else(|_| default_out("m1-core"), PathBuf::from);
    fs::create_dir_all(&out_dir).unwrap();
    let exe = std::env::current_exe().unwrap();

    let mut table = String::new();
    for doc in docs.split(';').filter(|d| !d.trim().is_empty()) {
        let (name, path) = doc.split_once('=').expect("이름=경로 형식이어야 합니다");
        if !Path::new(path).is_file() {
            println!("[measure] 건너뜀: {path} 없음");
            continue;
        }
        let mut rows = Vec::new();
        let combos = capacities.split(',').flat_map(|capacity| {
            backends
                .split(',')
                .map(move |backend| (capacity.trim(), backend.trim()))
        });
        for (capacity, backend) in combos {
            let label = format!("{capacity}-{backend}");
            let result = out_dir.join(format!("measure-{name}-cap{label}.txt"));
            let _ = fs::remove_file(&result);
            let status = Command::new(&exe)
                .args([
                    "measure::child",
                    "--exact",
                    "--ignored",
                    "--nocapture",
                    "--test-threads",
                    "1",
                ])
                .env("MPDF_MEASURE_CHILD_DOC", path)
                .env("MPDF_MEASURE_CHILD_CAPACITY", capacity)
                .env("MPDF_MEASURE_CHILD_BACKEND", backend)
                .env("MPDF_MEASURE_CHILD_OUT", &result)
                .env(
                    "MPDF_MEASURE_CHILD_CACHE",
                    out_dir.join(format!("cache-{name}-{capacity}")),
                )
                .status()
                .unwrap();
            assert!(status.success(), "{name} cap {label} 측정 실패");
            let record = Record::from_lines(&fs::read_to_string(&result).unwrap());
            println!("[measure] {name} cap={label}\n{}", record.to_lines());
            rows.push((label, record));
        }
        table.push_str(&format!("\n## {name}: {path}\n\n"));
        let columns = [
            "pages",
            "page0_w_pt",
            "page0_h_pt",
            "tiles_per_page",
            "engine_start_ms",
            "start_rss_mb",
            "after_open_rss_mb",
            "open_ms",
            "open_read_mb",
            "outline_ms",
            "outline_nodes",
            "outline_with_page",
            "first_tile_ms",
            "after_first_tile_rss_mb",
            "after_forward_rss_mb",
            "fwd_page_ms_p50",
            "fwd_page_ms_p90",
            "fwd_page_ms_max",
            "fwd_preview_ms_p50",
            "fwd_first_sharp_ms_p50",
            "fwd_other_sharp_ms_p50",
            "back_page_ms_p50",
            "back_page_ms_max",
            "zoom_4tiles_ms",
            "two_page_interleave_tiles",
            "two_page_interleave_ms",
            "view_peak_rss_mb",
            "view_peak_footprint_mb",
            "after_view_rss_mb",
            "after_close_rss_mb",
            "search_ko_100p_ms",
            "search_ko_100p_hits",
            "search_en_100p_ms",
            "search_en_100p_hits",
            "thumb_miss_ms_p50",
            "thumb_miss_ms_max",
            "thumb_hit_ms_p50",
            "thumb_hit_ms_max",
            "thumb_avg_kb",
            "total_peak_rss_mb",
            "total_read_mb",
        ];
        table.push_str("| 항목 |");
        for (capacity, _) in &rows {
            table.push_str(&format!(" cap {capacity} |"));
        }
        table.push_str("\n|---|");
        for _ in &rows {
            table.push_str("---|");
        }
        table.push('\n');
        for column in columns {
            table.push_str(&format!("| {column} |"));
            for (_, record) in &rows {
                table.push_str(&format!(" {} |", record.get(column)));
            }
            table.push('\n');
        }
    }
    println!("{table}");
    fs::write(out_dir.join("measure-report.md"), table).unwrap();
}

/// 저장 측정 반복 횟수입니다(회마다 새 사본·새 프로세스).
const SAVE_RUNS: usize = 3;

/// 실제 책 쪽에 놓을 시험 주석입니다.
fn bench_annotation(id: &str, kind: AnnotKind, page: u32) -> Annotation {
    let rect = |l: f32, b: f32, r: f32, t: f32| PdfRect {
        left: l,
        bottom: b,
        right: r,
        top: t,
    };
    let p = |x: f32, y: f32| PdfPoint { x, y };
    let mut a = Annotation {
        id: id.into(),
        page,
        kind,
        rect: rect(60.0, 60.0, 200.0, 140.0),
        quads: Vec::new(),
        points: Vec::new(),
        style: AnnotStyle {
            color: "#e53935".into(),
            fill_color: None,
            opacity: 1.0,
            stroke_width: 2.0,
            font_size: 14.0,
        },
        contents: String::new(),
        text_lines: Vec::new(),
        modified: "2026-12-24T12:00:00Z".into(),
        foreign: false,
    };
    match kind {
        AnnotKind::AreaHighlight => {
            a.rect = rect(60.0, 300.0, 400.0, 340.0);
            a.quads = vec![a.rect];
            a.style.opacity = 0.4;
        }
        AnnotKind::FreeText => {
            a.rect = rect(60.0, 500.0, 400.0, 560.0);
            a.contents = "측정용 한글 텍스트 박스".into();
            a.text_lines = vec!["측정용 한글".into(), "텍스트 박스".into()];
        }
        AnnotKind::Note => {
            a.rect = rect(440.0, 600.0, 460.0, 620.0);
            a.contents = "메모".into();
        }
        AnnotKind::Ink | AnnotKind::Line | AnnotKind::Arrow => {
            a.points = vec![vec![p(80.0, 200.0), p(160.0, 260.0), p(240.0, 210.0)]];
            if kind != AnnotKind::Ink {
                a.points[0].truncate(2);
            }
            a.rect = rect(80.0, 200.0, 240.0, 260.0);
        }
        _ => {}
    }
    a
}

/// 자식 프로세스: 실제 책 사본을 보다가 주석 5개를 저장하고, 다시 5개 연산을 저장합니다.
#[test]
#[ignore = "측정 전용: measure::save_report 가 자식 프로세스로 실행합니다"]
fn save_child() {
    let Ok(doc_path) = std::env::var("MPDF_MEASURE_SAVE_DOC") else {
        return;
    };
    let out = PathBuf::from(std::env::var("MPDF_MEASURE_SAVE_OUT").unwrap());
    let cache = PathBuf::from(std::env::var("MPDF_MEASURE_SAVE_CACHE").unwrap());
    let _ = fs::remove_dir_all(&cache);
    let library =
        dev_library_path(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs"))
            .unwrap();
    let engine = Engine::start(library, cache.clone(), cache.join("data")).unwrap();
    let mut r = Record::default();
    let path = Path::new(&doc_path);
    let original_size = fs::metadata(path).unwrap().len();
    let info = engine.open_document(path).unwrap();
    let doc = info.doc_id;
    let scale = VIEWPORT_WIDTH / engine.page_sizes(doc).unwrap()[0].width;
    let mut next_id = 0_u64;
    let first_tile = |page: u32, next_id: &mut u64| {
        let tile = page_tiles(&engine, doc, page, scale, next_id).remove(0);
        let t = Instant::now();
        engine.render_tile(tile).unwrap();
        ms(t)
    };
    // 보던 상태를 흉내 냅니다: 앞 20쪽의 첫 타일을 그려 둡니다.
    for page in 0..20 {
        first_tile(page, &mut next_id);
    }
    r.put("before_save_page10_tile_ms", first_tile(10, &mut next_id));
    let sampler = Sampler::start();
    let base = memory_now().0;

    let ops: Vec<AnnotOp> = [
        (AnnotKind::Square, 10),
        (AnnotKind::Ink, 11),
        (AnnotKind::AreaHighlight, 12),
        (AnnotKind::FreeText, 13),
        (AnnotKind::Note, 14),
    ]
    .into_iter()
    .map(|(kind, page)| AnnotOp::Create {
        annotation: bench_annotation(&format!("bench-{page}"), kind, page),
    })
    .collect();
    let t = Instant::now();
    engine.apply_annotation_ops(doc, ops).unwrap();
    r.put("apply5_ms", ms(t));
    let t = Instant::now();
    let outcome = engine.save(doc).unwrap();
    r.put("save1_ms", ms(t));
    r.put("save1_applied", outcome.applied_ops as f64);
    r.put(
        "save1_incremental",
        (outcome.mode == SaveMode::Incremental) as u8 as f64,
    );
    r.put(
        "save1_growth_kb",
        (outcome.file_size - original_size) as f64 / 1024.0,
    );
    r.put(
        "save1_peak_delta_mb",
        mib(sampler.peaks().0.saturating_sub(base)),
    );
    put_save_breakdown(&engine, &mut r, "save1");
    // 저장 직후 같은 파일을 한 번 더 열면 파일 캐시가 데워진 상태의 열기 시간입니다(다시 열기와 비교).
    let t = Instant::now();
    let warm = engine.open_document(path).unwrap().doc_id;
    r.put("save1_open_again_warm_ms", ms(t));
    engine.close_document(warm).unwrap();
    r.put("after_save_page0_tile_ms", first_tile(0, &mut next_id));
    r.put("after_save_page10_tile_ms", first_tile(10, &mut next_id));
    let t = Instant::now();
    let listed = engine.list_annotations(doc, 10, 5).unwrap();
    r.put("after_save_list5_ms", ms(t));
    r.put(
        "after_save_listed_ours",
        listed.annotations.iter().filter(|a| !a.foreign).count() as f64,
    );

    let mut moved = bench_annotation("bench-10", AnnotKind::Square, 10);
    moved.rect.left += 30.0;
    moved.rect.right += 30.0;
    let second: Vec<AnnotOp> = vec![
        AnnotOp::Update { annotation: moved },
        AnnotOp::Delete {
            id: "bench-11".into(),
            page: 11,
        },
        AnnotOp::Create {
            annotation: bench_annotation("bench-20", AnnotKind::Line, 20),
        },
        AnnotOp::Create {
            annotation: bench_annotation("bench-21", AnnotKind::Circle, 21),
        },
        AnnotOp::Create {
            annotation: bench_annotation("bench-22", AnnotKind::Arrow, 22),
        },
    ];
    let before_second = fs::metadata(path).unwrap().len();
    engine.apply_annotation_ops(doc, second).unwrap();
    let t = Instant::now();
    let outcome = engine.save(doc).unwrap();
    r.put("save2_ms", ms(t));
    r.put("save2_applied", outcome.applied_ops as f64);
    r.put(
        "save2_growth_kb",
        (outcome.file_size - before_second) as f64 / 1024.0,
    );
    put_save_breakdown(&engine, &mut r, "save2");
    r.put("after_save2_page0_tile_ms", first_tile(0, &mut next_id));
    r.put("total_peak_rss_mb", mib(sampler.peaks().0));
    engine.close_document(doc).unwrap();
    drop(sampler);
    fs::write(out, r.to_lines()).unwrap();
}

/// 워커가 남긴 마지막 저장의 단계별 시간(주석 기록·save_document·다시 열기)을 기록합니다.
fn put_save_breakdown(engine: &Engine, r: &mut Record, prefix: &str) {
    let log = engine.queue().log.lock().unwrap().clone();
    let number = |line: &str, key: &str| -> Option<f64> {
        line.split(key)
            .nth(1)?
            .split("ms")
            .next()?
            .trim()
            .parse()
            .ok()
    };
    if let Some(line) = log.iter().rev().find(|l| l.starts_with("save-time")) {
        if let Some(v) = number(line, "apply=") {
            r.put(&format!("{prefix}_apply_ops_ms"), v);
        }
        if let Some(v) = number(line, "save_document=") {
            r.put(&format!("{prefix}_save_document_ms"), v);
        }
    }
    let reopen = log.iter().rev().find(|l| l.starts_with("reopen-time"));
    if let Some(v) = reopen.and_then(|l| number(l, "reopen-time")) {
        r.put(&format!("{prefix}_reopen_ms"), v);
    }
}

/// 부모: 실제 책을 회마다 새로 복제해 저장 측정을 반복하고 표로 정리합니다. 원본은 읽기만 합니다.
#[test]
#[ignore = "측정 전용: 실제 대용량 문서가 필요합니다"]
fn save_report() {
    let Some(source) = measure_input("MPDF_MEASURE_SAVE_SOURCE") else {
        return;
    };
    if !Path::new(&source).is_file() {
        println!("[measure] 건너뜀: {source} 없음");
        return;
    }
    // 실제 책 사본도 이 폴더에 만듭니다.
    let out_dir = default_out("m2-core");
    fs::create_dir_all(&out_dir).unwrap();
    let exe = std::env::current_exe().unwrap();
    let mut rows = Vec::new();
    for run in 0..SAVE_RUNS {
        let copy = out_dir.join(format!("save-run{run}.pdf"));
        let _ = fs::remove_file(&copy);
        let cloned = Command::new("cp")
            .arg("-c")
            .arg(&source)
            .arg(&copy)
            .status()
            .unwrap();
        assert!(cloned.success(), "APFS 복제 실패");
        let result = out_dir.join(format!("save-run{run}.txt"));
        let _ = fs::remove_file(&result);
        let status = Command::new(&exe)
            .args([
                "measure::save_child",
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads",
                "1",
            ])
            .env("MPDF_MEASURE_SAVE_DOC", &copy)
            .env("MPDF_MEASURE_SAVE_OUT", &result)
            .env(
                "MPDF_MEASURE_SAVE_CACHE",
                out_dir.join(format!("cache-{run}")),
            )
            .status()
            .unwrap();
        assert!(status.success(), "저장 측정 {run} 실패");
        rows.push(Record::from_lines(&fs::read_to_string(&result).unwrap()));
        let _ = fs::remove_file(&copy);
    }
    let columns = [
        "before_save_page10_tile_ms",
        "apply5_ms",
        "save1_ms",
        "save1_applied",
        "save1_incremental",
        "save1_growth_kb",
        "save1_peak_delta_mb",
        "save1_apply_ops_ms",
        "save1_save_document_ms",
        "save1_reopen_ms",
        "save1_open_again_warm_ms",
        "after_save_page0_tile_ms",
        "after_save_page10_tile_ms",
        "after_save_list5_ms",
        "after_save_listed_ours",
        "save2_ms",
        "save2_applied",
        "save2_growth_kb",
        "save2_apply_ops_ms",
        "save2_save_document_ms",
        "save2_reopen_ms",
        "after_save2_page0_tile_ms",
        "total_peak_rss_mb",
    ];
    let mut table = format!("\n## 저장 측정: {source} 사본\n\n| 항목 |");
    for run in 0..SAVE_RUNS {
        table.push_str(&format!(" 회 {run} |"));
    }
    table.push_str("\n|---|");
    for _ in 0..SAVE_RUNS {
        table.push_str("---|");
    }
    table.push('\n');
    for column in columns {
        table.push_str(&format!("| {column} |"));
        for record in &rows {
            table.push_str(&format!(" {} |", record.get(column)));
        }
        table.push('\n');
    }
    println!("{table}");
    fs::write(out_dir.join("save-report.md"), table).unwrap();
}

/// 메모리 진단에 쓸 조정값입니다. `MPDF_MEM_VIEW_ROTATE`·`MPDF_MEM_SCAN_ROTATE` 로 핸들 갈아 끼우기
/// 기준을, `MPDF_MEM_CAP` 으로 쪽 캐시 크기를 바꿀 수 있습니다(아주 큰 값이면 갈아 끼우지 않는 것과 같습니다).
fn memory_tuning() -> Tuning {
    let read = |key: &str| -> Option<usize> { std::env::var(key).ok()?.parse().ok() };
    Tuning {
        view_rotate_pages: read("MPDF_MEM_VIEW_ROTATE")
            .unwrap_or(Tuning::DEFAULT.view_rotate_pages),
        scan_rotate_pages: read("MPDF_MEM_SCAN_ROTATE")
            .map(|v| v as u32)
            .unwrap_or(Tuning::DEFAULT.scan_rotate_pages),
        page_cache_capacity: read("MPDF_MEM_CAP").unwrap_or(Tuning::DEFAULT.page_cache_capacity),
        ..Tuning::DEFAULT
    }
}

/// 자식 프로세스: 한 가지 훑기 작업을 하면서 100쪽마다 phys_footprint 를 기록합니다.
///
/// 작업(`MPDF_MEM_MODE`): `list-none`(주석 준비 없이 쪽 열고 닫기만), `list`(주석 목록),
/// `search`(검색), `tiles`(쪽마다 첫 타일), `all`(열기 직후 주석 목록 → 검색 → 타일 순서).
#[test]
#[ignore = "측정 전용: measure::memory_report 가 자식 프로세스로 실행합니다"]
fn memory_child() {
    let Ok(mode) = std::env::var("MPDF_MEM_MODE") else {
        return;
    };
    let Some(doc_path) = measure_input("MPDF_MEM_DOC") else {
        return;
    };
    let out = PathBuf::from(std::env::var("MPDF_MEM_OUT").unwrap());
    let cache = PathBuf::from(std::env::var("MPDF_MEM_CACHE").unwrap());
    let _ = fs::remove_dir_all(&cache);
    let library =
        dev_library_path(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs"))
            .unwrap();
    let backend = if mode == "list-none" {
        NO_ANNOT_PREPARE
    } else {
        AnnotBackend::REAL
    };
    let engine = Engine::start_with(
        library,
        cache.clone(),
        cache.join("data"),
        memory_tuning(),
        backend,
    )
    .unwrap();
    let mut r = Record::default();
    let footprint = || mib(memory_now().1);
    r.put("fp_start", footprint());
    let info = engine.open_document(Path::new(&doc_path)).unwrap();
    let doc = info.doc_id;
    let pages = std::env::var("MPDF_MEM_PAGES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(info.page_count)
        .min(info.page_count);
    r.put("pages", pages as f64);
    r.put("fp_open", footprint());
    let read_at_open = engine.stats(doc).unwrap().bytes_read;
    let sampler = Sampler::start();

    let steps: Vec<&str> = match mode.as_str() {
        "list-none" | "list" => vec!["list"],
        "all" => vec!["list", "search", "tiles"],
        other => vec![other],
    };
    let scale = VIEWPORT_WIDTH / engine.page_sizes(doc).unwrap()[0].width;
    let mut next_id = 0_u64;
    for step in steps {
        let t = Instant::now();
        let mut tile_times = Vec::new();
        for start in (0..pages).step_by(100) {
            let count = (pages - start).min(100);
            match step {
                "list" => {
                    engine.list_annotations(doc, start, count).unwrap();
                }
                "search" => {
                    engine
                        .search(doc, "자바스크립트", SearchOptions::default(), start, count)
                        .unwrap();
                }
                "tiles" => {
                    for page in start..start + count {
                        let tile = page_tiles(&engine, doc, page, scale, &mut next_id).remove(0);
                        let t = Instant::now();
                        engine.render_tile(tile).unwrap();
                        tile_times.push(ms(t));
                    }
                }
                other => panic!("모르는 작업 {other}"),
            }
            r.put(&format!("{step}_fp_at_{:04}", start + count), footprint());
        }
        r.put(&format!("{step}_ms"), ms(t));
        if !tile_times.is_empty() {
            r.put_spread("tiles_page_ms", &tile_times);
        }
        r.put(&format!("{step}_fp_end"), footprint());
    }
    let stats = engine.stats(doc).unwrap();
    r.put("read_mb_after_open", mib(stats.bytes_read - read_at_open));
    r.put("cached_pages", stats.cached_pages as f64);
    r.put(
        "live_pages",
        crate::page_cache::live::PAGES.load(Ordering::Relaxed) as f64,
    );
    r.put(
        "live_text_pages",
        crate::page_cache::live::TEXT_PAGES.load(Ordering::Relaxed) as f64,
    );
    r.put("fp_peak", mib(sampler.peaks().1));
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            /// macOS libmalloc: 해제됐지만 영역에 남은 메모리를 OS 에 돌려줍니다(zone 이 null 이면 전부).
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        let t = Instant::now();
        let released = unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
        r.put("relief_ms", ms(t));
        r.put("relief_released_mb", mib(released as u64));
        r.put("fp_after_relief", footprint());
    }
    if let Ok(marker) = std::env::var("MPDF_MEM_HOLD") {
        // 진단용: 외부 도구(vmmap)가 이 프로세스를 들여다볼 수 있게 표시 파일을 쓰고 잠시 기다립니다.
        fs::write(&marker, std::process::id().to_string()).unwrap();
        std::thread::sleep(Duration::from_secs(15));
        #[cfg(target_os = "macos")]
        {
            unsafe extern "C" {
                /// macOS libmalloc: 기본 할당 영역입니다.
                fn malloc_default_zone() -> *mut std::ffi::c_void;
                /// macOS libmalloc: 해제됐지만 영역에 남은 메모리를 OS 에 돌려줍니다.
                fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
            }
            let released = unsafe { malloc_zone_pressure_relief(malloc_default_zone(), 0) };
            r.put("relief_default_zone_mb", mib(released as u64));
            r.put("fp_after_default_relief", footprint());
        }
        fs::write(format!("{marker}.2"), "relieved").unwrap();
        std::thread::sleep(Duration::from_secs(15));
    }
    r.put(
        "scan_open_total_ms",
        crate::worker::DUPLICATE_MICROS.load(Ordering::Relaxed) as f64 / 1000.0,
    );
    let rotations = engine
        .queue()
        .log
        .lock()
        .unwrap()
        .iter()
        .filter(|l| l.starts_with("rotate-"))
        .count();
    r.put("rotations", rotations as f64);
    engine.close_document(doc).unwrap();
    r.put("fp_after_close", footprint());
    r.put(
        "live_pages_after_close",
        crate::page_cache::live::PAGES.load(Ordering::Relaxed) as f64,
    );
    drop(sampler);
    fs::write(out, r.to_lines()).unwrap();
}

/// 부모: 작업마다 자식 프로세스를 띄워 메모리 진단을 하고 결과를 출력·저장합니다.
/// 문서는 `MPDF_MEM_DOC` 으로 받고(자식이 그대로 물려받음) 읽기만 합니다.
#[test]
#[ignore = "측정 전용: 실제 대용량 문서가 필요합니다"]
fn memory_report() {
    if measure_input("MPDF_MEM_DOC").is_none() {
        return;
    }
    let modes = std::env::var("MPDF_MEM_MODES").unwrap_or_else(|_| "list-none,list,search".into());
    let out_dir = default_out("m2-core/memory");
    fs::create_dir_all(&out_dir).unwrap();
    let exe = std::env::current_exe().unwrap();
    let mut report = String::new();
    for mode in modes.split(',') {
        let result = out_dir.join(format!("memory-{mode}.txt"));
        let _ = fs::remove_file(&result);
        let mut command = Command::new(&exe);
        command
            .args([
                "measure::memory_child",
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads",
                "1",
            ])
            .env("MPDF_MEM_MODE", mode)
            .env("MPDF_MEM_OUT", &result)
            .env("MPDF_MEM_CACHE", out_dir.join(format!("cache-{mode}")));
        let status = command.status().unwrap();
        assert!(status.success(), "메모리 진단 {mode} 실패");
        let lines = fs::read_to_string(&result).unwrap();
        report.push_str(&format!("\n## {mode}\n{lines}"));
    }
    println!("{report}");
    fs::write(out_dir.join("memory-report.md"), report).unwrap();
}

/// 쪽 작업(M3)을 실제 스캔 책(958쪽, 526MB, 우리 주석 9개)으로 잽니다(#[ignore]).
///
/// ```text
/// cargo test --release -p mpdf-core --lib measure::pages_report -- --ignored --nocapture
/// ```
/// 작업(`MPDF_PAGES_MODES`, 기본 전부): `split100`(100쪽씩 나누기), `split479`(두 덩어리로 나누기),
/// `extract-all`(전체 추출), `merge`(split100 결과 합치기), `edit-small`(맨 끝 쪽을 앞으로·한 쪽 삭제·
/// 주석 있는 쪽 회전, 제자리), `edit-reverse`(쪽 순서 뒤집기, 제자리). 작업마다 자식 프로세스에서
/// 걸린 시간·footprint 최댓값·끝 footprint 를 재고, 결과 파일에서 우리 주석 9개가 모든 값 그대로 다시
/// 읽히는지 확인합니다. 원본은 `MPDF_PAGES_SOURCE`(없으면 건너뜀)이고, 그 APFS 복제 사본만 엽니다.
/// 사본과 출력은 `target/tmp/measure/m3-core` 아래에만 쓰고, 출력은 끝나면 지웁니다(`MPDF_PAGES_KEEP` 이 있으면 남김).
///
/// 조정(선택): `MPDF_PAGES_CHUNK_MB`(내보내기 묶음 크기), `MPDF_PAGES_PASS`(쪽 편집 단계당 불러올 쪽 수),
/// `MPDF_PAGES_HOLD`(표시 파일 경로, 끝난 뒤 vmmap 으로 들여다볼 수 있게 12초 기다림).
/// libmalloc 의 캐시 영향은 `MallocSpaceEfficient=1` 을 붙여 실행해 비교합니다.
#[test]
#[ignore = "측정 전용(실제 책 사본 필요)"]
fn pages_report() {
    let modes = std::env::var("MPDF_PAGES_MODES")
        .unwrap_or_else(|_| "split100,split479,extract-all,merge,edit-small,edit-reverse".into());
    let Some(source) = measure_input("MPDF_PAGES_SOURCE") else {
        return;
    };
    let out_dir = default_out("m3-core");
    let work = out_dir.join("work");
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();
    let book = work.join("book.pdf");
    assert!(
        Command::new("cp")
            .arg("-c")
            .arg(&source)
            .arg(&book)
            .status()
            .unwrap()
            .success(),
        "APFS 복제 실패"
    );
    let exe = std::env::current_exe().unwrap();
    let mut report = String::new();
    for mode in modes.split(',') {
        let result = work.join(format!("result-{mode}.txt"));
        let status = Command::new(&exe)
            .args([
                "measure::pages_child",
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads",
                "1",
            ])
            .env("MPDF_PAGES_MODE", mode)
            .env("MPDF_PAGES_WORK", &work)
            .env("MPDF_PAGES_OUT", &result)
            .status()
            .unwrap();
        assert!(status.success(), "쪽 작업 측정 {mode} 실패");
        let lines = fs::read_to_string(&result).unwrap();
        println!("\n## {mode}\n{lines}");
        report.push_str(&format!("\n## {mode}\n{lines}"));
    }
    fs::write(out_dir.join("pages-report.md"), report).unwrap();
    if std::env::var("MPDF_PAGES_KEEP").is_err() {
        let _ = fs::remove_dir_all(&work);
    }
}

/// 우리 주석이 있는 쪽(실제 책)입니다.
const ANNOTATED_PAGES: [u32; 3] = [499, 502, 504];

/// 문서의 `pages` 쪽에 있는 우리 주석을 id 순으로 읽습니다.
fn our_annotations(engine: &Engine, doc: crate::types::DocId, pages: &[u32]) -> Vec<Annotation> {
    let mut found: Vec<Annotation> = pages
        .iter()
        .flat_map(|&page| engine.list_annotations(doc, page, 1).unwrap().annotations)
        .filter(|a| !a.foreign)
        .collect();
    found.sort_by(|a, b| a.id.cmp(&b.id));
    found
}

/// 원래 주석을 쪽 대응(`map`)으로 옮긴 기대값과 `path` 에서 다시 읽은 값이 같은지 확인합니다.
fn assert_moved(engine: &Engine, path: &Path, original: &[Annotation], map: impl Fn(u32) -> u32) {
    let doc = engine.open_document(path).unwrap().doc_id;
    let mut expected: Vec<Annotation> = original
        .iter()
        .cloned()
        .map(|mut a| {
            a.page = map(a.page);
            a
        })
        .collect();
    expected.sort_by(|a, b| a.id.cmp(&b.id));
    let mut pages: Vec<u32> = expected.iter().map(|a| a.page).collect();
    pages.sort_unstable();
    pages.dedup();
    assert_eq!(
        our_annotations(engine, doc, &pages),
        expected,
        "{}",
        path.display()
    );
    engine.close_document(doc).unwrap();
}

/// 쪽 작업 측정 자식입니다. `measure::pages_report` 가 환경 변수와 함께 실행합니다.
#[test]
#[ignore = "측정 전용: measure::pages_report 가 자식 프로세스로 실행합니다"]
fn pages_child() {
    use crate::types::{PageEdit, PageEditEntry, PageRange};
    let Ok(mode) = std::env::var("MPDF_PAGES_MODE") else {
        return;
    };
    let work = PathBuf::from(std::env::var("MPDF_PAGES_WORK").unwrap());
    let out = PathBuf::from(std::env::var("MPDF_PAGES_OUT").unwrap());
    let cache = work.join(format!("cache-{mode}"));
    let library =
        dev_library_path(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs"))
            .unwrap();
    // `MPDF_PAGES_CHUNK_MB` 로 내보내기 묶음 크기를 바꿔 볼 수 있습니다.
    let tuning = Tuning {
        chunk_bytes: std::env::var("MPDF_PAGES_CHUNK_MB")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .map_or(Tuning::DEFAULT.chunk_bytes, |mb| mb << 20),
        pass_page_loads: std::env::var("MPDF_PAGES_PASS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(Tuning::DEFAULT.pass_page_loads),
        ..Tuning::DEFAULT
    };
    let engine = Engine::start_with(
        library,
        cache.clone(),
        cache.join("data"),
        tuning,
        AnnotBackend::REAL,
    )
    .unwrap();
    let footprint = || mib(memory_now().1);
    let mut r = Record::default();
    r.put("fp_start", footprint());
    r.put("chunk_mb", (tuning.chunk_bytes >> 20) as f64);
    r.put("pass_page_loads", tuning.pass_page_loads as f64);

    // 제자리 편집은 따로 복제한 사본에서 합니다(다른 작업의 원본을 바꾸지 않게).
    let book = work.join("book.pdf");
    let source = if mode.starts_with("edit") {
        let copy = work.join(format!("{mode}.pdf"));
        assert!(
            Command::new("cp")
                .arg("-c")
                .arg(&book)
                .arg(&copy)
                .status()
                .unwrap()
                .success()
        );
        copy
    } else {
        book.clone()
    };
    let info = engine.open_document(&source).unwrap();
    let doc = info.doc_id;
    let count = info.page_count;
    let original = our_annotations(&engine, doc, &ANNOTATED_PAGES);
    assert_eq!(original.len(), 9, "실제 책 사본의 우리 주석 9개");
    r.put("fp_open", footprint());

    let sampler = Sampler::start();
    let started = Instant::now();
    let mut outputs: Vec<PathBuf> = Vec::new();
    match mode.as_str() {
        "split100" | "split479" => {
            let per: u32 = mode[5..].parse().unwrap();
            let dir = work.join(&mode);
            fs::create_dir_all(&dir).unwrap();
            outputs = engine.split_every(doc, per, &dir, "part").unwrap();
        }
        "extract100" => {
            let target = work.join("extract100.pdf");
            engine
                .extract_pages(
                    doc,
                    vec![PageRange {
                        first: 450,
                        last: 549,
                    }],
                    &target,
                )
                .unwrap();
            outputs.push(target);
        }
        "extract-all" => {
            let target = work.join("extract-all.pdf");
            engine
                .extract_pages(
                    doc,
                    vec![PageRange {
                        first: 0,
                        last: count - 1,
                    }],
                    &target,
                )
                .unwrap();
            outputs.push(target);
        }
        "merge" => {
            let dir = work.join("split100");
            let mut parts: Vec<PathBuf> = fs::read_dir(&dir)
                .expect("split100 을 먼저 돌려야 합니다")
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| x == "pdf"))
                .collect();
            parts.sort();
            let target = work.join("merged.pdf");
            assert_eq!(engine.merge_files(parts, &target).unwrap(), count);
            outputs.push(target);
        }
        "edit-small" => {
            // 결과: 맨 끝 쪽, 0쪽, 2쪽 … 끝-1쪽(1쪽 삭제). 주석이 있는 499쪽은 90도 돌립니다.
            let mut pages = vec![PageEditEntry {
                source: count - 1,
                rotate_by: 0,
            }];
            pages.push(PageEditEntry {
                source: 0,
                rotate_by: 0,
            });
            pages.extend((2..count - 1).map(|source| PageEditEntry {
                source,
                rotate_by: if source == 499 { 90 } else { 0 },
            }));
            engine
                .apply_page_edits(
                    doc,
                    PageEdit {
                        pages,
                        blanks: Vec::new(),
                    },
                    None,
                    None,
                )
                .unwrap();
            outputs.push(source.clone());
        }
        "edit-reverse" => {
            let pages = (0..count)
                .rev()
                .map(|source| PageEditEntry {
                    source,
                    rotate_by: 0,
                })
                .collect();
            engine
                .apply_page_edits(
                    doc,
                    PageEdit {
                        pages,
                        blanks: Vec::new(),
                    },
                    None,
                    None,
                )
                .unwrap();
            outputs.push(source.clone());
        }
        other => panic!("모르는 작업 {other}"),
    }
    r.put("op_ms", ms(started));
    r.put("fp_peak", mib(sampler.peaks().1));
    r.put("rss_peak", mib(sampler.peaks().0));
    r.put("fp_end", footprint());
    drop(sampler);
    r.put("outputs", outputs.len() as f64);
    let bytes: u64 = outputs
        .iter()
        .map(|p| fs::metadata(p).map(|m| m.len()).unwrap_or(0))
        .sum();
    r.put("out_mb", mib(bytes));
    engine.close_document(doc).unwrap();
    r.put("fp_after_close", footprint());

    // 우리 주석 확인
    let verify = Instant::now();
    match mode.as_str() {
        "split100" => {
            let (first, second): (Vec<Annotation>, Vec<Annotation>) =
                original.iter().cloned().partition(|a| a.page < 500);
            assert_moved(&engine, &outputs[4], &first, |p| p - 400);
            assert_moved(&engine, &outputs[5], &second, |p| p - 500);
        }
        "split479" => assert_moved(&engine, &outputs[1], &original, |p| p - 479),
        "extract100" => assert_moved(&engine, &outputs[0], &original, |p| p - 450),
        "extract-all" | "merge" => assert_moved(&engine, &outputs[0], &original, |p| p),
        "edit-small" => assert_moved(&engine, &outputs[0], &original, |p| p),
        "edit-reverse" => assert_moved(&engine, &outputs[0], &original, |p| count - 1 - p),
        _ => {}
    }
    r.put("verify_ms", ms(verify));
    if let Ok(marker) = std::env::var("MPDF_PAGES_HOLD") {
        // 진단용: 외부 도구(vmmap)가 들여다볼 수 있게 표시 파일을 쓰고 잠시 기다립니다.
        fs::write(&marker, std::process::id().to_string()).unwrap();
        std::thread::sleep(Duration::from_secs(12));
    }
    if mode == "edit-small" {
        let doc = engine.open_document(&outputs[0]).unwrap().doc_id;
        r.put(
            "rotation_499",
            engine.page_info(doc, 499).unwrap().rotation as f64,
        );
        engine.close_document(doc).unwrap();
    }
    // 합치기가 쓰는 split100 결과만 남기고 지웁니다.
    let keep = std::env::var("MPDF_PAGES_KEEP").is_ok();
    if mode != "split100" && !keep {
        for path in &outputs {
            let _ = fs::remove_file(path);
        }
    }
    if mode == "merge" && !keep {
        let _ = fs::remove_dir_all(work.join("split100"));
    }
    let _ = fs::remove_dir_all(&cache);
    fs::write(&out, r.to_lines()).unwrap();
}
