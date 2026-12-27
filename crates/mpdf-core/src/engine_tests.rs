//! 내부 훅(워커 일시정지·처리 순서 기록·문서 통계)을 써서 우선순위·취소·양보·캐시 상한을
//! 결정적으로 확인하는 테스트입니다. 공개 API 동작은 `tests/engine.rs` 통합 테스트가 확인합니다.
//!
//! PDFium 바인딩은 프로세스당 한 번이므로 이 바이너리의 테스트는 엔진 하나를 함께 쓰고,
//! 워커를 붙잡는 테스트끼리 서로 방해하지 않게 직렬화합니다.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::types::{DocId, SearchOptions, TileRequest};
use crate::worker::Tuning;
use crate::{CoreError, Engine, ErrorKind, dev_library_path, fake_annot, test_pdf};

/// 이 테스트 바이너리의 쪽 캐시 크기입니다. 밀어내기를 확인하려고 작게 잡습니다.
pub(crate) const TEST_CACHE_CAPACITY: usize = 3;
/// 이 테스트 바이너리의 조정값입니다. 핸들 갈아 끼우기 기준을 작게 잡아 모든 엔진 테스트가
/// 보기용·훑기용 핸들 교체를 계속 거치게 합니다. 쪽 작업(M3)도 단계 나누기를 거치게 쪽 편집은 2쪽씩,
/// 내보내기는 쪽마다(1바이트 묶음) 끊습니다.
pub(crate) const TEST_TUNING: Tuning = Tuning {
    page_cache_capacity: TEST_CACHE_CAPACITY,
    view_rotate_pages: 4,
    scan_rotate_pages: 3,
    pass_page_loads: 2,
    chunk_bytes: 1,
};
/// 검색 양보 시험 문서의 쪽 수입니다.
pub(crate) const MANY_PAGES: usize = 300;

/// 함께 쓰는 엔진과 시험 문서 경로입니다. 엔진은 주석·저장 대역(`fake_annot`)을 씁니다.
pub(crate) struct Fixture {
    pub(crate) engine: Engine,
    pub(crate) dir: PathBuf,
    pub(crate) sample: PathBuf,
    pub(crate) many: PathBuf,
}

/// 엔진과 시험 문서를 처음 한 번 만듭니다.
pub(crate) fn fixture() -> &'static Fixture {
    static FIXTURE: OnceLock<Fixture> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let dir = root.join("../../target/tmp/mpdf-core-unit");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let sample = dir.join("sample.pdf");
        let many = dir.join("many.pdf");
        fs::write(&sample, test_pdf::sample_pdf()).unwrap();
        fs::write(&many, test_pdf::many_pages_pdf(MANY_PAGES)).unwrap();
        let library = dev_library_path(root.join("../../src-tauri/libs")).unwrap();
        let engine = Engine::start_with(
            library,
            dir.join("cache"),
            dir.join("data"),
            TEST_TUNING,
            fake_annot::FAKE,
        )
        .expect("엔진을 시작할 수 있어야 합니다");
        Fixture {
            engine,
            dir,
            sample,
            many,
        }
    })
}

/// 워커를 붙잡거나 대역 스위치를 바꾸는 테스트를 한 번에 하나씩 돌립니다.
pub(crate) fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 조건이 참이 될 때까지 최대 10초 기다립니다.
pub(crate) fn wait_until(what: &str, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !condition() {
        assert!(Instant::now() < deadline, "기다리다 시간 초과: {what}");
        thread::sleep(Duration::from_millis(1));
    }
}

/// 처리 순서 기록을 비웁니다.
pub(crate) fn clear_log(engine: &Engine) {
    engine.queue().log.lock().unwrap().clear();
}

/// 처리 순서 기록을 복사합니다.
pub(crate) fn log(engine: &Engine) -> Vec<String> {
    engine.queue().log.lock().unwrap().clone()
}

/// 0쪽 128×128 타일 요청입니다.
pub(crate) fn tile(doc: DocId, id: u64) -> TileRequest {
    TileRequest {
        doc_id: doc,
        page: 0,
        scale: 1.0,
        x: 0,
        y: 0,
        width: 128,
        height: 128,
        request_id: id,
        with_annotations: false,
        rotate: 0,
    }
}

/// 다른 스레드에서 작업을 돌리고, 그 요청이 큐에 들어갈 때까지 기다립니다.
pub(crate) fn spawn_queued<T: Send + 'static>(
    engine: &'static Engine,
    expected_len: usize,
    work: impl FnOnce(&'static Engine) -> T + Send + 'static,
) -> JoinHandle<T> {
    let handle = thread::spawn(move || work(engine));
    wait_until("요청이 큐에 들어감", || {
        engine.queue().len() >= expected_len
    });
    handle
}

/// 대기 중 취소한 타일은 워커가 붙잡혀 있어도 바로 Cancelled 로 응답받고,
/// 나머지는 정상 처리되는지 확인합니다. 없는 번호는 무시합니다.
#[test]
fn cancel_replies_immediately_and_skips_cancelled_tiles() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.sample).unwrap().doc_id;

    let pause = engine.pause();
    let handles: Vec<_> = (1..=5_u64)
        .map(|id| spawn_queued(engine, id as usize, move |e| e.render_tile(tile(doc, id))))
        .collect();
    engine.cancel_renders(doc, &[2, 4, 999]);
    engine.cancel_renders(doc + 1000, &[1]);
    assert_eq!(
        engine.queue().len(),
        3,
        "취소한 두 요청만 큐에서 빠져야 합니다"
    );

    let mut handles: Vec<Option<JoinHandle<_>>> = handles.into_iter().map(Some).collect();
    for index in [1, 3] {
        let result = handles[index].take().unwrap().join().unwrap();
        assert!(matches!(result, Err(CoreError::Cancelled)), "{result:?}");
    }
    drop(pause);
    for handle in handles.into_iter().flatten() {
        let bitmap = handle
            .join()
            .unwrap()
            .expect("취소하지 않은 타일은 그려져야 합니다");
        assert_eq!(bitmap.rgba.len(), 128 * 128 * 4);
    }
    engine.close_document(doc).unwrap();
}

/// 대기 중인 요청이 제어 > 타일 > 썸네일 > 검색 순으로, 같은 등급은 들어온 순서대로 처리되는지 확인합니다.
#[test]
fn priority_orders_control_tiles_thumbnails_then_search() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.sample).unwrap().doc_id;
    let many = engine.open_document(&f.many).unwrap().doc_id;

    let pause = engine.pause();
    clear_log(engine);
    let mut handles: Vec<JoinHandle<Result<(), CoreError>>> = Vec::new();
    handles.push(spawn_queued(engine, 1, move |e| {
        e.search(many, "JavaScript", SearchOptions::default(), 0, 3)
            .map(|_| ())
    }));
    // 디스크 캐시에 적중하지 않게 이 테스트에서만 쓰는 크기를 고릅니다.
    handles.push(spawn_queued(engine, 2, move |e| {
        e.render_thumbnail(doc, 1, 77).map(|_| ())
    }));
    handles.push(spawn_queued(engine, 3, move |e| {
        e.render_tile(tile(doc, 10)).map(|_| ())
    }));
    handles.push(spawn_queued(engine, 4, move |e| {
        e.render_thumbnail(doc, 2, 77).map(|_| ())
    }));
    handles.push(spawn_queued(engine, 5, move |e| {
        e.render_tile(tile(doc, 11)).map(|_| ())
    }));
    handles.push(spawn_queued(engine, 6, move |e| {
        e.page_info(doc, 0).map(|_| ())
    }));
    drop(pause);
    for handle in handles {
        handle.join().unwrap().unwrap();
    }

    // 핸들 갈아 끼우기·쉬는 틈 정리 기록은 처리 순서와 무관하므로 빼고 봅니다.
    let order: Vec<String> = log(engine)
        .into_iter()
        .filter(|label| !label.starts_with("rotate-") && !label.starts_with("release-"))
        .collect();
    assert_eq!(
        order,
        vec![
            "info:0", "tile:10", "tile:11", "thumb:1", "thumb:2", "search:0", "search:1",
            "search:2"
        ],
    );
    engine.close_document(doc).unwrap();
    engine.close_document(many).unwrap();
}

/// 긴 검색 묶음이 한 쪽마다 큐에 양보해, 검색 도중 들어온 요청이 검색이 끝나기 전에 처리되는지 확인합니다.
#[test]
fn long_search_yields_to_later_requests() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.many).unwrap().doc_id;
    clear_log(engine);

    let search = thread::spawn(move || {
        fixture().engine.search(
            doc,
            "JavaScript",
            SearchOptions::default(),
            0,
            MANY_PAGES as u32,
        )
    });
    wait_until("검색이 시작됨", || {
        log(engine).iter().any(|l| l == "search:0")
    });
    let pause = engine.pause();
    let searched_before_pause = log(engine)
        .iter()
        .filter(|l| l.starts_with("search:"))
        .count();
    assert!(
        searched_before_pause < MANY_PAGES,
        "검색이 끝나기 전에 끼어들어야 합니다({searched_before_pause}쪽 처리)"
    );
    assert!(!search.is_finished());

    let tile_handle = spawn_queued(engine, 2, move |e| {
        let info = e.page_info(doc, 5);
        info.map(|i| i.index)
    });
    drop(pause);
    assert_eq!(tile_handle.join().unwrap().unwrap(), 5);
    let chunk = search.join().unwrap().unwrap();
    assert_eq!(
        chunk.hits.len(),
        MANY_PAGES,
        "모든 쪽에서 한 번씩 찾아야 합니다"
    );
    assert_eq!(chunk.next_page, None);

    let order = log(engine);
    let pause_at = order.iter().position(|l| l == "pause").unwrap();
    assert_eq!(order[pause_at + 1], "info:5", "{order:?}");
    assert!(order[pause_at + 2].starts_with("search:"), "{order:?}");
    engine.close_document(doc).unwrap();
}

/// 문서를 닫으면 그 문서의 대기 요청이 모두 Cancelled 로 응답받고, 닫은 뒤에는 UnknownDocument 인지 확인합니다.
#[test]
fn close_cancels_pending_requests_of_that_document() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.sample).unwrap().doc_id;
    let other = engine.open_document(&f.sample).unwrap().doc_id;

    let pause = engine.pause();
    let mut pending: Vec<JoinHandle<Result<(), CoreError>>> = Vec::new();
    pending.push(spawn_queued(engine, 1, move |e| {
        e.render_tile(tile(doc, 1)).map(|_| ())
    }));
    pending.push(spawn_queued(engine, 2, move |e| {
        e.render_thumbnail(doc, 3, 91).map(|_| ())
    }));
    pending.push(spawn_queued(engine, 3, move |e| {
        e.search(doc, "fox", SearchOptions::default(), 0, 5)
            .map(|_| ())
    }));
    let survivor = spawn_queued(engine, 4, move |e| {
        e.render_tile(tile(other, 1)).map(|_| ())
    });
    let closer = thread::spawn(move || fixture().engine.close_document(doc));

    for handle in pending {
        let result = handle.join().unwrap();
        assert!(matches!(result, Err(CoreError::Cancelled)), "{result:?}");
    }
    drop(pause);
    closer.join().unwrap().unwrap();
    survivor.join().unwrap().unwrap();
    assert!(matches!(
        engine.page_sizes(doc),
        Err(CoreError::UnknownDocument(_))
    ));
    assert!(matches!(
        engine.close_document(doc),
        Err(CoreError::UnknownDocument(_))
    ));
    engine.close_document(other).unwrap();
}

/// 쪽 캐시가 상한을 넘지 않고, 검색·썸네일은 캐시에 쪽을 남기지 않는지 확인합니다.
#[test]
fn page_cache_is_bounded_and_ignores_one_off_pages() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.sample).unwrap().doc_id;
    assert_eq!(engine.stats(doc).unwrap().cached_pages, 0);

    engine
        .search(doc, "JavaScript", SearchOptions::default(), 0, 5)
        .unwrap();
    engine.render_thumbnail(doc, 0, 40).unwrap();
    assert_eq!(
        engine.stats(doc).unwrap().cached_pages,
        0,
        "검색·썸네일은 쪽을 캐시에 남기지 않아야 합니다"
    );

    for page in 0..5 {
        let mut request = tile(doc, 100 + page as u64);
        request.page = page;
        engine.render_tile(request).unwrap();
        let cached = engine.stats(doc).unwrap().cached_pages;
        assert_eq!(cached, (page as usize + 1).min(TEST_CACHE_CAPACITY));
    }
    engine.close_document(doc).unwrap();

    let again = engine.open_document(&f.sample).unwrap().doc_id;
    assert_eq!(
        engine.stats(again).unwrap().cached_pages,
        0,
        "닫은 문서의 쪽은 캐시에서 빠져야 합니다"
    );
    engine.close_document(again).unwrap();
}

/// 윤곽 없는 OCR 글꼴(GlyphLessFont 구조)의 보이지 않는 텍스트도 검색 강조·텍스트 선택 사각형이
/// 글꼴 메트릭 기준으로 나오고, 같은 줄에서 멀리 떨어진 글자는 따로 나뉘는지 확인합니다.
/// 먼저 이 글꼴에서 윤곽 기준 사각형이 실제로 넓이 0 이거나 빠지는지(실제 책에서 본 결함)를 재현합니다.
#[test]
fn glyphless_ocr_text_gets_metric_based_rects() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("glyphless.pdf");
    fs::write(&path, test_pdf::glyphless_pdf()).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;

    let ko_len = test_pdf::GLYPHLESS_LINE
        .chars()
        .take_while(|c| *c != ' ')
        .count() as i32;
    let outline = engine.with_text_page(doc, 0, move |b, text| {
        crate::text::merged_rects(b, text, 0, ko_len)
    });
    // 실제 책에서 본 결함: 넓이 0 이거나 높이 0.024pt 처럼 보이지 않는 실 같은 상자가 됩니다.
    let invisible = |r: &crate::types::PdfRect| {
        (r.right - r.left).abs() < 0.5 || (r.top - r.bottom).abs() < 0.5
    };
    assert!(
        outline.iter().all(invisible),
        "재현 전제: 윤곽 기준 사각형은 보이지 않을 만큼 얇아야 합니다: {outline:?}"
    );

    let hits = engine
        .search(doc, "자바스크립트", SearchOptions::default(), 0, 1)
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].rects.len(), 1, "{:?}", hits[0].rects);
    let rect = hits[0].rects[0];
    let near = |a: f32, b: f32| (a - b).abs() < 1.0;
    assert!(
        near(rect.left, 72.0)
            && near(rect.right, 72.0 + 6.0 * 24.0)
            && near(rect.bottom, 700.0 - 0.2 * 24.0)
            && near(rect.top, 700.0 + 0.8 * 24.0),
        "글꼴 메트릭(어센트 800·디센트 -200, 폭 1em) 기준이어야 합니다: {rect:?}"
    );

    let selection = engine
        .text_rects(
            doc,
            0,
            crate::types::PdfPoint { x: 74.0, y: 668.0 },
            crate::types::PdfPoint { x: 446.0, y: 668.0 },
        )
        .unwrap();
    assert!(
        selection.text.starts_with("AB") && selection.text.ends_with("CD"),
        "{selection:?}"
    );
    assert_eq!(
        selection.rects.len(),
        2,
        "멀리 떨어진 글자는 따로 둡니다: {:?}",
        selection.rects
    );
    assert!(near(selection.rects[0].right, 120.0) && near(selection.rects[1].left, 400.0));
    engine.close_document(doc).unwrap();
}

/// 처리 순서 기록에서 표지 작업의 수입니다.
fn cover_jobs(engine: &Engine) -> usize {
    log(engine).iter().filter(|label| *label == "cover").count()
}

/// 표지 썸네일이 긴 변을 맞춰 그려지고, 두 번째 요청과 `render_thumbnail` 이 만들어 둔 캐시는 워커를
/// 거치지 않으며, 임시 세션을 남기지 않는지 확인합니다.
#[test]
fn cover_thumbnail_draws_once_and_shares_cache() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("cover.pdf");
    fs::copy(&f.sample, &path).unwrap();
    let before = engine.open_document(&f.sample).unwrap().doc_id;
    clear_log(engine);

    // 첫 쪽은 612×792 입니다.
    let first = engine.cover_thumbnail(&path, 200).unwrap();
    assert_eq!((first.width, first.height), (155, 200));
    assert_eq!(first.rgba.len(), 155 * 200 * 4);
    assert!(
        first.rgba.as_chunks::<4>().0.iter().any(|p| p[0] < 200),
        "빈 그림이 아니어야 합니다"
    );
    assert_eq!(cover_jobs(engine), 1);
    assert!(
        matches!(engine.stats(before + 1), Err(CoreError::UnknownDocument(_))),
        "워커에 임시 세션이 남으면 안 됩니다"
    );

    let second = engine.cover_thumbnail(&path, 200).unwrap();
    assert_eq!((second.width, second.height), (155, 200));
    assert_eq!(cover_jobs(engine), 1, "두 번째는 캐시에서 나와야 합니다");

    // 표지 캐시와 열린 문서의 0쪽 썸네일 캐시는 서로 적중합니다.
    let doc = engine.open_document(&path).unwrap().doc_id;
    clear_log(engine);
    engine.render_thumbnail(doc, 0, 200).unwrap();
    assert!(!log(engine).iter().any(|label| label == "thumb:0"));
    engine.render_thumbnail(doc, 0, 120).unwrap();
    engine.cover_thumbnail(&path, 120).unwrap();
    assert_eq!(cover_jobs(engine), 0);

    engine.close_document(doc).unwrap();
    engine.close_document(before).unwrap();
}

/// 크기 범위 밖·없는 파일·PDF 가 아닌 파일·쪽이 없는 파일은 오류이고, 실패해도 임시 세션이 남지 않는지 확인합니다.
#[test]
fn cover_thumbnail_reports_errors_and_closes() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    for size in [0, 2049] {
        assert!(matches!(
            engine.cover_thumbnail(&f.sample, size),
            Err(CoreError::InvalidArgument(_))
        ));
    }
    let kind = |path: &Path| engine.cover_thumbnail(path, 100).unwrap_err().kind();
    assert_eq!(kind(&f.dir.join("cover-missing.pdf")), ErrorKind::NotFound);
    let text = f.dir.join("cover-text.pdf");
    fs::write(&text, "not a pdf").unwrap();
    assert_eq!(kind(&text), ErrorKind::InvalidDocument);

    let empty = f.dir.join("cover-no-pages.pdf");
    fs::write(&empty, test_pdf::many_pages_pdf(0)).unwrap();
    let before = engine.open_document(&f.sample).unwrap().doc_id;
    let error = engine.cover_thumbnail(&empty, 100).unwrap_err();
    assert!(
        matches!(error, CoreError::PageOutOfRange { page_count: 0, .. }),
        "{error:?}"
    );
    assert!(matches!(
        engine.stats(before + 1),
        Err(CoreError::UnknownDocument(_))
    ));
    engine.close_document(before).unwrap();
}

/// 글자층은 다시 그리지 않고 스캔 쪽의 회전과 해상도는 유지합니다.
#[test]
fn ocr_render_skips_text_and_respects_rotation() {
    let _guard = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.sample).unwrap().doc_id;
    assert!(engine.render_ocr_page(doc, 0, 250).unwrap().is_none());
    engine.close_document(doc).unwrap();
    let path = f.dir.join("ocr-render.pdf");
    fs::write(&path, test_pdf::corners_pdf()).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let bitmap = engine.render_ocr_page(doc, 1, 144).unwrap().unwrap();
    assert_eq!((bitmap.width, bitmap.height), (600, 400));
    assert_eq!(&bitmap.rgba[..3], &[0, 0, 0]);
    engine.close_document(doc).unwrap();
}

/// OCR 사본의 한글 검색 위치와 보이는 내용, 원본·대상 보호를 확인합니다.
#[test]
fn ocr_copy_is_searchable() {
    use std::sync::{Arc, atomic::AtomicBool};
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let target = f.dir.join("ocr-copy.pdf");
    let original = fs::read(&f.sample).unwrap();
    let doc = engine.open_document(&f.sample).unwrap().doc_id;
    let key = engine.ocr_source(doc).unwrap();
    let layer = vec![(
        0,
        vec![crate::types::OcrWord {
            text: "한글ABC".into(),
            left: 0.05,
            top: 0.05,
            right: 0.2,
            bottom: 0.08,
        }],
    )];
    let write = |target: &Path, cancelled: bool| {
        engine.write_ocr_copy(
            doc,
            target,
            layer.clone(),
            Arc::new(AtomicBool::new(cancelled)),
            &key,
        )
    };
    assert!(matches!(
        write(&f.sample, false),
        Err(CoreError::TargetOpenElsewhere)
    ));
    assert!(matches!(write(&target, true), Err(CoreError::Cancelled)));
    assert!(!target.exists());
    write(&target, false).unwrap();
    assert!(write(&target, false).is_err());
    let new_doc = engine.open_document(&target).unwrap().doc_id;
    let hits = engine
        .search(new_doc, "한글ABC", SearchOptions::default(), 0, 1)
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 1);
    let rect = hits[0].rects[0];
    assert!(
        (rect.left - 30.6).abs() < 1.0 && (rect.right - 122.4).abs() < 1.0,
        "{rect:?}"
    );
    assert!(
        engine.render_tile(tile(doc, 100)).unwrap().rgba
            == engine.render_tile(tile(new_doc, 101)).unwrap().rgba
    );
    // 검색 강조와 같은 위치를 끌어 복사·글자 형광펜에 쓰는 결과를 확인합니다.
    let at = |x| crate::types::PdfPoint {
        x,
        y: (rect.bottom + rect.top) / 2.0,
    };
    let selection = engine
        .text_rects(new_doc, 0, at(rect.left + 1.), at(rect.right - 1.))
        .unwrap();
    assert_eq!(selection.text, "한글ABC");
    assert!(!selection.rects.is_empty());
    assert_eq!(fs::read(&f.sample).unwrap(), original);
    engine.close_document(doc).unwrap();
    engine.close_document(new_doc).unwrap();
}

/// 별도 저장 핸들을 새로 여는 묶음 경계의 양쪽에서 검색이 되는지 확인합니다.
#[test]
fn ocr_copy_multiple_passes() {
    use std::sync::{Arc, atomic::AtomicBool};
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let target = f.dir.join("ocr-multi.pdf");
    let doc = engine.open_document(&f.many).unwrap().doc_id;
    let key = engine.ocr_source(doc).unwrap();
    let count = crate::pages::PASS_PAGE_LOADS as u32 + 1;
    let layer = (0..count)
        .map(|page| {
            (
                page,
                vec![crate::types::OcrWord {
                    text: format!("한글{page}"),
                    left: 0.1,
                    top: 0.5,
                    right: 0.3,
                    bottom: 0.55,
                }],
            )
        })
        .collect();
    engine
        .write_ocr_copy(doc, &target, layer, Arc::new(AtomicBool::new(false)), &key)
        .unwrap();
    let new_doc = engine.open_document(&target).unwrap().doc_id;
    for page in [0, count - 2, count - 1] {
        let hits = engine
            .search(
                new_doc,
                &format!("한글{page}"),
                SearchOptions::default(),
                page,
                1,
            )
            .unwrap()
            .hits;
        assert_eq!(hits.len(), 1);
    }
    engine.close_document(doc).unwrap();
    engine.close_document(new_doc).unwrap();
}

/// /Rotate 90인 쪽의 표시 위치가 PDF 좌표로 바뀌고, 외부 변경 시 결과를 버립니다.
#[test]
fn ocr_copy_rotation_and_source_change() {
    use std::sync::{Arc, atomic::AtomicBool};
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let source = f.dir.join("ocr-rotated-input.pdf");
    let target = f.dir.join("ocr-rotated.pdf");
    fs::write(&source, test_pdf::corners_pdf()).unwrap();
    let doc = engine.open_document(&source).unwrap().doc_id;
    let key = engine.ocr_source(doc).unwrap();
    let write = |path: &Path| {
        engine.write_ocr_copy(
            doc,
            path,
            vec![(
                1,
                vec![crate::types::OcrWord {
                    text: "회전".into(),
                    left: 0.2,
                    top: 0.3,
                    right: 0.4,
                    bottom: 0.4,
                }],
            )],
            Arc::new(AtomicBool::new(false)),
            &key,
        )
    };
    write(&target).unwrap();
    let new_doc = engine.open_document(&target).unwrap().doc_id;
    let hits = engine
        .search(new_doc, "회전", SearchOptions::default(), 1, 1)
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 1);
    let rects = &hits[0].rects;
    assert!(
        rects.iter().any(|r| (r.bottom - 60.).abs() < 1.)
            && rects.iter().any(|r| (r.top - 120.).abs() < 1.),
        "{rects:?}"
    );
    let changed = f.dir.join("ocr-changed.pdf");
    fs::write(&source, test_pdf::sample_pdf()).unwrap();
    assert!(matches!(write(&changed), Err(CoreError::FileChanged)));
    assert!(!changed.exists());
    engine.close_document(doc).unwrap();
    engine.close_document(new_doc).unwrap();
}
