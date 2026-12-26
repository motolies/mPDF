//! 엔진 주석·저장 흐름(M2)을 대역(`fake_annot`)으로 확인하는 테스트입니다.
//!
//! 대역은 실제 PDFium 으로 Square 주석을 만들고 Hidden 플래그로 숨기므로, 숨기기 순서·쪽 캐시 재진입·
//! 저장 뒤 보기용 핸들 재개·타일에 그려지지 않음을 픽셀까지 확인합니다. 실제 `annot`·`save` 모듈과의
//! 전 구간은 `tests/annotations.rs` 가 확인합니다.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use crate::engine::lock;
use crate::engine_tests::{
    MANY_PAGES, clear_log, fixture, log, serial, spawn_queued, tile, wait_until,
};
use crate::journal::EditOp;
use crate::thumb_cache::ThumbCache;
use crate::types::{
    AnnotKind, AnnotOp, AnnotStyle, Annotation, Bookmark, DocId, DocState, PdfRect, RecoveredEdits,
    SaveMode, StateView,
};
use crate::{CoreError, Engine, fake_annot};

/// 대역이 빨간 테두리 사각형으로 그리는 mPDF 주석입니다.
fn square(id: &str, page: u32, rect: [f32; 4]) -> Annotation {
    Annotation {
        id: id.into(),
        page,
        kind: AnnotKind::Square,
        rect: PdfRect {
            left: rect[0],
            bottom: rect[1],
            right: rect[2],
            top: rect[3],
        },
        quads: Vec::new(),
        points: Vec::new(),
        style: AnnotStyle {
            color: "#ff0000".into(),
            fill_color: None,
            opacity: 1.0,
            stroke_width: 1.0,
            font_size: 0.0,
        },
        contents: "메모 내용".into(),
        text_lines: Vec::new(),
        modified: "2026-12-24T12:00:00Z".into(),
        foreign: false,
    }
}

/// 만들기 연산입니다.
fn create(annotation: Annotation) -> AnnotOp {
    AnnotOp::Create { annotation }
}

/// 0쪽 빈 곳(100,100)-(250,180)에 놓는 mPDF 주석입니다.
fn ours(id: &str) -> Annotation {
    square(id, 0, [100.0, 100.0, 250.0, 180.0])
}

/// 시험 문서를 이름을 바꿔 복사합니다(저장 시험이 원본 시험 문서를 바꾸지 않게 합니다).
fn copy_sample(name: &str) -> PathBuf {
    let f = fixture();
    let path = f.dir.join(name);
    fs::copy(&f.sample, &path).unwrap();
    path
}

/// 쪽의 PDF 좌표 (x, y) 근처(2배 배율 8×8 픽셀)에 빨간 픽셀이 있는지 봅니다.
fn red_at(engine: &Engine, doc: DocId, page: u32, x: f32, y: f32) -> bool {
    let height = engine.page_sizes(doc).unwrap()[page as usize].height;
    let mut request = tile(doc, 9_000);
    request.page = page;
    request.scale = 2.0;
    request.x = (x * 2.0) as i32 - 4;
    request.y = ((height - y) * 2.0) as i32 - 4;
    request.width = 8;
    request.height = 8;
    request.with_annotations = true;
    let bitmap = engine.render_tile(request).unwrap();
    bitmap
        .rgba
        .as_chunks::<4>()
        .0
        .iter()
        .any(|p| p[0] > 200 && p[1] < 100 && p[2] < 100)
}

/// 문서의 현재 저널 경로입니다.
fn journal_path(engine: &Engine, doc: DocId) -> PathBuf {
    let entry = engine.entry(doc).unwrap();
    let key = lock(&entry.edits).journal_key.clone();
    engine.journal.path(&key)
}

/// 파일의 저널 키입니다(열기 전 지난 실행의 저널을 만들 때 씁니다).
fn file_key(path: &std::path::Path) -> String {
    let meta = fs::metadata(path).unwrap();
    ThumbCache::doc_key(path, meta.len(), meta.modified().ok())
}

/// 미저장 연산 수입니다.
fn pending(engine: &Engine, doc: DocId) -> usize {
    lock(&engine.entry(doc).unwrap().edits).pending_len()
}

/// 저장한 mPDF 주석은 다시 연 보기용 핸들에서 목록에 보이고 타일에는 그려지지 않으며,
/// 남의 주석은 그대로 그려지는지 확인합니다. 숨기기를 끄면 같은 주석이 그려지는 것으로 대조합니다.
#[test]
fn saved_annotations_are_listed_but_not_drawn() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let path = copy_sample("m2-save.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;

    engine
        .apply_annotation_ops(doc, vec![create(ours("ours-1"))])
        .unwrap();
    assert!(
        !red_at(engine, doc, 0, 100.0, 140.0),
        "미저장 연산은 타일에 그리지 않습니다"
    );
    let before = engine.list_annotations(doc, 0, 1).unwrap();
    assert_eq!(
        before.annotations.len(),
        1,
        "저장 전 목록은 파일 상태(남의 주석만)입니다"
    );
    assert!(before.annotations[0].foreign);

    let outcome = engine.save(doc).unwrap();
    assert_eq!(outcome.applied_ops, 1);
    assert_eq!(outcome.mode, SaveMode::Full);
    assert_eq!(outcome.file_size, fs::metadata(&path).unwrap().len());
    assert_eq!(engine.stats(doc).unwrap().generation, 1);
    assert_eq!(pending(engine, doc), 0);
    assert!(
        !journal_path(engine, doc).exists(),
        "저장 후 저널은 비어야 합니다"
    );

    let after = engine.list_annotations(doc, 0, 1).unwrap().annotations;
    assert_eq!(after.len(), 2);
    assert!(
        after.contains(&ours("ours-1")),
        "저장한 주석이 그대로 읽혀야 합니다: {after:?}"
    );
    assert!(
        !red_at(engine, doc, 0, 100.0, 140.0),
        "mPDF 주석은 숨겨져야 합니다"
    );
    assert!(
        red_at(engine, doc, 0, 401.0, 650.0),
        "남의 주석은 그대로 그려져야 합니다"
    );
    engine.close_document(doc).unwrap();

    fake_annot::HIDE_ENABLED.store(false, Ordering::SeqCst);
    let control = engine.open_document(&path).unwrap().doc_id;
    assert!(
        red_at(engine, control, 0, 100.0, 140.0),
        "숨기지 않으면 그려져야 합니다(대조)"
    );
    engine.close_document(control).unwrap();
    fake_annot::reset();
}

/// 주석은 쪽마다 처음 한 번만(숨기기 전에) 읽고, 쪽 캐시에서 밀려났다가 다시 불러올 때는
/// 숨기기만 다시 해서 타일에 그려지지 않는지 확인합니다. 검색·목록 경로도 같은 준비를 거칩니다.
#[test]
fn annotations_are_read_once_and_rehidden_after_eviction() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("m2-evict.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(
            doc,
            vec![
                create(ours("p0")),
                create(square("p2", 2, [100.0, 150.0, 200.0, 250.0])),
            ],
        )
        .unwrap();
    engine.save(doc).unwrap();
    engine.close_document(doc).unwrap();

    let doc = engine.open_document(&path).unwrap().doc_id;
    fake_annot::take_calls();
    let render = |page: u32| {
        let mut request = tile(doc, 7_000 + page as u64);
        request.page = page;
        engine.render_tile(request).unwrap();
    };
    render(0);
    assert_eq!(
        fake_annot::take_calls(),
        ["read:0", "hide"],
        "읽기가 숨기기보다 먼저입니다"
    );
    render(0);
    assert!(
        fake_annot::take_calls().is_empty(),
        "캐시에 있는 쪽은 다시 준비하지 않습니다"
    );
    for page in 1..=3 {
        render(page);
    }
    assert_eq!(
        fake_annot::take_calls(),
        ["read:1", "hide", "read:2", "hide", "read:3", "hide"]
    );
    // 캐시 3쪽이라 0쪽은 밀려났습니다. 다시 불러오면 숨기기만 다시 합니다.
    assert!(!red_at(engine, doc, 0, 100.0, 140.0));
    assert_eq!(fake_annot::take_calls(), ["hide"]);
    for page in [1, 3, 4] {
        render(page);
    }
    fake_annot::take_calls();
    assert!(
        !red_at(engine, doc, 2, 100.0, 200.0),
        "밀려났다 돌아온 2쪽도 숨겨져야 합니다"
    );
    assert_eq!(fake_annot::take_calls(), ["hide"]);

    let listed = engine.list_annotations(doc, 0, 5).unwrap();
    assert!(
        fake_annot::take_calls().is_empty(),
        "읽어 둔 쪽은 캐시에서 답합니다"
    );
    let ids: Vec<&str> = listed.annotations.iter().map(|a| a.id.as_str()).collect();
    assert!(ids.contains(&"p0") && ids.contains(&"p2"), "{ids:?}");
    assert_eq!(
        engine.stats(doc).unwrap().annotated_pages,
        vec![0, 1, 2, 3, 4]
    );
    engine.close_document(doc).unwrap();

    let doc = engine.open_document(&path).unwrap().doc_id;
    fake_annot::take_calls();
    engine.search(doc, "fox", Default::default(), 0, 2).unwrap();
    assert_eq!(
        fake_annot::take_calls(),
        ["read:0", "read:1"],
        "검색으로 연 쪽도 주석을 읽어 두되, 그리지 않으므로 숨기지는 않습니다"
    );
    engine.close_document(doc).unwrap();
    fake_annot::reset();
}

/// 주석 목록이 묶음으로 이어 받기 되고, 읽지 않은 쪽을 열 때마다 큐에 양보해 타일이 끼어드는지 확인합니다.
#[test]
fn list_annotations_continues_and_yields_to_tiles() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.many).unwrap().doc_id;
    let pages = MANY_PAGES as u32;

    let first = engine.list_annotations(doc, 0, 2).unwrap();
    assert!(first.annotations.is_empty());
    assert_eq!(first.next_page, Some(2));
    assert_eq!(
        engine
            .list_annotations(doc, pages - 1, 5)
            .unwrap()
            .next_page,
        None
    );
    let end = engine.list_annotations(doc, pages, 1).unwrap();
    assert!(end.annotations.is_empty() && end.next_page.is_none());
    assert!(matches!(
        engine.list_annotations(doc, pages + 1, 1),
        Err(CoreError::PageOutOfRange { .. })
    ));
    engine.close_document(doc).unwrap();

    let doc = engine.open_document(&f.many).unwrap().doc_id;
    clear_log(engine);
    let listing = thread::spawn(move || fixture().engine.list_annotations(doc, 0, pages));
    wait_until("주석 목록이 시작됨", || {
        log(engine).iter().any(|l| l == "annots:0")
    });
    let pause = engine.pause();
    let read_before = log(engine)
        .iter()
        .filter(|l| l.starts_with("annots:"))
        .count();
    assert!(
        (read_before as u32) < pages,
        "목록이 끝나기 전에 끼어들어야 합니다"
    );
    let tile_handle = spawn_queued(engine, 2, move |e| {
        let mut request = tile(doc, 4_242);
        request.page = 200;
        e.render_tile(request).map(|_| ())
    });
    drop(pause);
    tile_handle.join().unwrap().unwrap();
    let chunk = listing.join().unwrap().unwrap();
    assert!(chunk.annotations.is_empty());
    assert_eq!(chunk.next_page, None);
    let order = log(engine);
    let tile_at = order.iter().position(|l| l == "tile:4242").unwrap();
    let last_list = order
        .iter()
        .rposition(|l| l.starts_with("annots:"))
        .unwrap();
    assert!(
        tile_at < last_list,
        "타일이 목록 도중에 처리돼야 합니다: {order:?}"
    );
    engine.close_document(doc).unwrap();
}

/// 연산 검증: 남의 주석 변경, 잘못된 값은 묶음 전체를 거절하고 저널에도 남기지 않는지 확인합니다.
#[test]
fn apply_validates_and_rejects_foreign_ops() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("m2-validate.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    let theirs = engine.list_annotations(doc, 0, 1).unwrap().annotations[0].clone();
    assert!(theirs.foreign);

    let invalid = |ops: Vec<AnnotOp>| {
        matches!(
            engine.apply_annotation_ops(doc, ops),
            Err(CoreError::InvalidArgument(_))
        )
    };
    assert!(invalid(vec![AnnotOp::Delete {
        id: theirs.id.clone(),
        page: 0,
    }]));
    let mut changed = theirs.clone();
    changed.foreign = false;
    assert!(invalid(vec![AnnotOp::Update {
        annotation: changed,
    }]));
    let mut nan = ours("nan");
    nan.rect.top = f32::NAN;
    assert!(invalid(vec![create(ours("fine")), create(nan)]));
    assert!(invalid(vec![create(square(
        "far",
        5,
        [0.0, 0.0, 1.0, 1.0]
    ))]));
    assert!(
        !journal_path(engine, doc).exists(),
        "거절한 묶음은 저널에 남지 않습니다"
    );
    assert_eq!(pending(engine, doc), 0);

    engine.apply_annotation_ops(doc, Vec::new()).unwrap();
    engine
        .apply_annotation_ops(doc, vec![create(ours("fine"))])
        .unwrap();
    assert_eq!(engine.journal.load(&file_key(&path)).len(), 1);
    assert!(matches!(
        engine.apply_annotation_ops(doc + 10_000, vec![create(ours("x"))]),
        Err(CoreError::UnknownDocument(_))
    ));
    engine.close_document(doc).unwrap();
    assert!(
        !engine.journal.path(&file_key(&path)).exists(),
        "정상 닫기는 저널을 지웁니다"
    );
}

/// 지난 실행의 저널(깨진 줄 포함)을 열 때 알리고, 되살리기·저장으로 이어지는지 확인합니다.
#[test]
fn journal_from_previous_run_is_recovered_then_saved() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("m2-recover.pdf");
    let key = file_key(&path);
    engine
        .journal
        .append(
            &key,
            &[
                EditOp::Annot(create(ours("r1"))),
                EditOp::Annot(create(square("r2", 1, [50.0, 50.0, 90.0, 90.0]))),
            ],
        )
        .unwrap();
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(engine.journal.path(&key))
        .unwrap();
    std::io::Write::write_all(&mut file, b"{broken line\n").unwrap();
    drop(file);
    engine
        .journal
        .append(
            &key,
            &[
                EditOp::Annot(AnnotOp::Delete {
                    id: "r2".into(),
                    page: 1,
                }),
                EditOp::Annot(create(square("bad-page", 99, [0.0, 0.0, 1.0, 1.0]))),
            ],
        )
        .unwrap();

    let info = engine.open_document(&path).unwrap();
    assert_eq!(
        info.recoverable_ops, 3,
        "깨진 줄과 쪽 범위 밖 연산은 빼고 셉니다"
    );
    let doc = info.doc_id;
    assert_eq!(pending(engine, doc), 0, "되살리기 전에는 미저장이 아닙니다");
    let recovered = engine.take_recovered_ops(doc).unwrap().ops;
    assert_eq!(recovered.len(), 3);
    assert_eq!(recovered[0], create(ours("r1")));
    assert!(engine.take_recovered_ops(doc).unwrap() == RecoveredEdits::default());
    assert_eq!(pending(engine, doc), 3);

    let outcome = engine.save(doc).unwrap();
    assert_eq!(outcome.applied_ops, 3);
    let ids: Vec<String> = engine
        .list_annotations(doc, 0, 2)
        .unwrap()
        .annotations
        .into_iter()
        .filter(|a| !a.foreign)
        .map(|a| a.id)
        .collect();
    assert_eq!(ids, ["r1"], "r2 는 만든 뒤 지웠습니다");
    assert!(
        !engine.journal.path(&key).exists(),
        "옛 파일의 저널은 지워져야 합니다"
    );
    assert!(!journal_path(engine, doc).exists());
    engine.close_document(doc).unwrap();
}

/// 버리기는 지난 실행의 연산만 지우고 그사이 적용한 연산은 저널에 남기며,
/// 파일이 바뀌면 옛 저널은 적용되지 않는지 확인합니다.
#[test]
fn journal_discard_keeps_new_ops_and_changed_file_ignores_old_journal() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("m2-discard.pdf");
    let key = file_key(&path);
    engine
        .journal
        .append(
            &key,
            &[
                EditOp::Annot(create(ours("old-1"))),
                EditOp::Annot(create(ours("old-2"))),
            ],
        )
        .unwrap();
    let doc = engine.open_document(&path).unwrap();
    assert_eq!(doc.recoverable_ops, 2);
    let doc = doc.doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("new"))])
        .unwrap();
    assert_eq!(engine.journal.load(&key).len(), 3);
    engine.discard_recovered_ops(doc).unwrap();
    assert_eq!(
        engine.journal.load(&key),
        vec![EditOp::Annot(create(ours("new")))]
    );
    assert!(engine.take_recovered_ops(doc).unwrap() == RecoveredEdits::default());
    assert_eq!(pending(engine, doc), 1);
    engine.close_document(doc).unwrap();
    assert!(!engine.journal.path(&key).exists());

    let changed = copy_sample("m2-changed.pdf");
    let old_key = file_key(&changed);
    engine
        .journal
        .append(&old_key, &[EditOp::Annot(create(ours("stale")))])
        .unwrap();
    fs::File::options()
        .write(true)
        .open(&changed)
        .unwrap()
        .set_modified(SystemTime::now() + Duration::from_secs(5))
        .unwrap();
    let info = engine.open_document(&changed).unwrap();
    assert_eq!(
        info.recoverable_ops, 0,
        "수정 시각이 바뀐 파일에는 옛 저널을 적용하지 않습니다"
    );
    engine.close_document(info.doc_id).unwrap();
    let _ = engine.journal.remove(&old_key);
}

/// 저장이 실패하면 파일·미저장 연산·저널·보기용 핸들이 그대로이고, 다시 저장하면 성공하는지 확인합니다.
#[test]
fn save_failure_keeps_everything() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("m2-fail.pdf");
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("keep"))])
        .unwrap();

    fake_annot::FAIL_NEXT_SAVE.store(true, Ordering::SeqCst);
    assert!(matches!(engine.save(doc), Err(CoreError::Io(_))));
    assert_eq!(
        fs::read(&path).unwrap(),
        original,
        "실패한 저장은 파일을 바꾸지 않습니다"
    );
    assert_eq!(
        engine.stats(doc).unwrap().generation,
        0,
        "보기용 핸들을 그대로 둡니다"
    );
    assert_eq!(pending(engine, doc), 1);
    assert_eq!(engine.journal.load(&file_key(&path)).len(), 1);
    assert!(engine.render_tile(tile(doc, 1)).is_ok());

    assert_eq!(engine.save(doc).unwrap().applied_ops, 1);
    assert_eq!(pending(engine, doc), 0);
    engine.close_document(doc).unwrap();
}

/// 열린 파일을 교체하지 못하는 플랫폼처럼 보기용 핸들을 먼저 닫는 경로: 성공하면 새로 열고,
/// 실패하면 원래 파일을 다시 열어 계속 쓸 수 있는지 확인합니다.
#[test]
fn exclusive_save_closes_view_first_and_reopens_on_failure() {
    let _serial = serial();
    fake_annot::reset();
    fake_annot::EXCLUSIVE.store(true, Ordering::SeqCst);
    let engine = &fixture().engine;
    let path = copy_sample("m2-exclusive.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine.render_tile(tile(doc, 1)).unwrap();
    engine
        .apply_annotation_ops(doc, vec![create(ours("ex-1"))])
        .unwrap();
    assert_eq!(engine.save(doc).unwrap().applied_ops, 1);
    assert_eq!(engine.stats(doc).unwrap().generation, 1);
    assert!(engine.render_tile(tile(doc, 2)).is_ok());

    engine
        .apply_annotation_ops(
            doc,
            vec![create(square("ex-2", 1, [10.0, 10.0, 60.0, 60.0]))],
        )
        .unwrap();
    fake_annot::FAIL_NEXT_SAVE.store(true, Ordering::SeqCst);
    assert!(engine.save(doc).is_err());
    assert_eq!(
        engine.stats(doc).unwrap().generation,
        2,
        "원래 파일을 다시 열었습니다"
    );
    assert!(engine.render_tile(tile(doc, 3)).is_ok());
    let ids: Vec<String> = engine
        .list_annotations(doc, 0, 2)
        .unwrap()
        .annotations
        .into_iter()
        .map(|a| a.id)
        .collect();
    assert!(ids.contains(&"ex-1".to_owned()) && !ids.contains(&"ex-2".to_owned()));
    assert_eq!(engine.save(doc).unwrap().applied_ops, 1);
    engine.close_document(doc).unwrap();
    fake_annot::reset();
}

/// 다른 이름으로 저장하면 원본은 그대로이고 세션(같은 docId)이 새 파일을 가리키며,
/// 저널도 새 파일 기준으로 옮겨 가는지 확인합니다.
#[test]
fn save_as_switches_session_and_keeps_original() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let path = copy_sample("m2-orig.pdf");
    let dest = f.dir.join("m2-copy.pdf");
    let _ = fs::remove_file(&dest);
    let original = fs::read(&path).unwrap();
    let original_key = file_key(&path);
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("as-1"))])
        .unwrap();

    let info = engine.save_as(doc, &dest).unwrap();
    assert_eq!(info.doc_id, doc);
    assert_eq!(PathBuf::from(&info.path), dest);
    assert_eq!(info.page_count, 5);
    assert_eq!(info.file_size, fs::metadata(&dest).unwrap().len());
    assert_eq!(info.recoverable_ops, 0);
    assert_eq!(fs::read(&path).unwrap(), original, "원본은 바뀌지 않습니다");
    assert_eq!(engine.stats(doc).unwrap().path, dest);
    assert!(
        !engine.journal.path(&original_key).exists(),
        "원본 쪽 저널은 지웁니다"
    );
    let listed = engine.list_annotations(doc, 0, 1).unwrap().annotations;
    assert!(listed.contains(&ours("as-1")));

    engine
        .apply_annotation_ops(
            doc,
            vec![AnnotOp::Delete {
                id: "as-1".into(),
                page: 0,
            }],
        )
        .unwrap();
    assert_eq!(
        engine.journal.load(&file_key(&dest)).len(),
        1,
        "새 파일 기준 저널입니다"
    );
    assert_eq!(engine.save(doc).unwrap().applied_ops, 1);
    assert_eq!(fs::read(&path).unwrap(), original);
    assert!(
        engine
            .list_annotations(doc, 0, 1)
            .unwrap()
            .annotations
            .iter()
            .all(|a| a.foreign)
    );

    // 미저장 연산이 없어도 다른 이름으로 저장하면 사본을 씁니다.
    let second = f.dir.join("m2-copy-2.pdf");
    let _ = fs::remove_file(&second);
    let info = engine.save_as(doc, &second).unwrap();
    assert!(second.is_file());
    assert_eq!(PathBuf::from(info.path), second);
    engine.close_document(doc).unwrap();
}

/// 저장하는 동안 들어온 같은 문서의 타일은 저장 뒤 새 보기용 핸들로 처리되고,
/// 저장 중 적용한 연산은 기다리지 않고 받아들여 미저장으로 남는지 확인합니다.
#[test]
fn requests_during_save_wait_and_ops_during_save_stay_pending() {
    let _serial = serial();
    fake_annot::reset();
    fake_annot::SAVE_DELAY_MS.store(300, Ordering::SeqCst);
    let engine = &fixture().engine;
    let path = copy_sample("m2-concurrent.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("a"))])
        .unwrap();
    clear_log(engine);

    let saving = thread::spawn(move || fixture().engine.save(doc));
    wait_until("저장 시작", || log(engine).iter().any(|l| l == "save"));
    let tile_handle = thread::spawn(move || fixture().engine.render_tile(tile(doc, 555)));
    let started = Instant::now();
    engine
        .apply_annotation_ops(doc, vec![create(square("b", 1, [20.0, 20.0, 80.0, 80.0]))])
        .unwrap();
    assert!(
        started.elapsed() < Duration::from_millis(150),
        "연산 기록은 저장을 기다리지 않습니다"
    );

    assert_eq!(saving.join().unwrap().unwrap().applied_ops, 1);
    assert!(tile_handle.join().unwrap().is_ok());
    let order = log(engine);
    let save_at = order.iter().position(|l| l == "save").unwrap();
    let tile_at = order.iter().position(|l| l == "tile:555").unwrap();
    assert!(save_at < tile_at, "{order:?}");
    assert_eq!(
        pending(engine, doc),
        1,
        "저장 중 들어온 연산은 미저장으로 남습니다"
    );
    let journal = engine.journal.load(&file_key(&path));
    assert_eq!(journal.len(), 1, "남은 연산은 새 파일의 저널로 옮겨집니다");

    fake_annot::SAVE_DELAY_MS.store(0, Ordering::SeqCst);
    assert_eq!(engine.save(doc).unwrap().applied_ops, 1);
    let ids: Vec<String> = engine
        .list_annotations(doc, 0, 2)
        .unwrap()
        .annotations
        .into_iter()
        .filter(|a| !a.foreign)
        .map(|a| a.id)
        .collect();
    assert_eq!(ids, ["a", "b"]);
    engine.close_document(doc).unwrap();
    fake_annot::reset();
}

/// 주석 목록 묶음 도중에 저장으로 보기용 핸들이 바뀌면 묶음의 처음부터 새 핸들로 다시 읽어,
/// 저장 전·후 상태가 섞이지 않는지 확인합니다.
#[test]
fn list_restarts_when_view_reopens_mid_chunk() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("m2-many.pdf");
    fs::copy(&f.many, &path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(
            doc,
            vec![create(square("first", 0, [10.0, 10.0, 50.0, 50.0]))],
        )
        .unwrap();
    clear_log(engine);

    let pages = MANY_PAGES as u32;
    let listing = thread::spawn(move || fixture().engine.list_annotations(doc, 0, pages));
    wait_until("주석 목록이 시작됨", || {
        log(engine).iter().any(|l| l == "annots:0")
    });
    let pause = engine.pause();
    let saving = spawn_queued(engine, 2, move |e| e.save(doc).map(|o| o.applied_ops));
    drop(pause);
    assert_eq!(saving.join().unwrap().unwrap(), 1);
    let chunk = listing.join().unwrap().unwrap();
    let ids: Vec<&str> = chunk.annotations.iter().map(|a| a.id.as_str()).collect();
    assert_eq!(
        ids,
        ["first"],
        "저장 뒤 파일 기준으로 처음부터 다시 읽어야 합니다"
    );
    let order = log(engine);
    let reads_of_first = order.iter().filter(|l| *l == "annots:0").count();
    assert_eq!(reads_of_first, 2, "{order:?}");
    engine.close_document(doc).unwrap();
}

/// 미저장 연산이 없을 때 저장은 파일을 건드리지 않고, 글꼴 정보는 주석 모듈에서 오며,
/// 저장 중 닫힌 문서는 저널을 되살리지 않는지 확인합니다.
#[test]
fn noop_save_font_and_close_during_save() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("m2-noop.pdf");
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let outcome = engine.save(doc).unwrap();
    assert_eq!(outcome.applied_ops, 0);
    assert_eq!(outcome.file_size, original.len() as u64);
    assert_eq!(fs::read(&path).unwrap(), original);
    assert!(!fake_annot::take_calls().iter().any(|c| c == "save"));
    assert_eq!(engine.text_box_font().unwrap().family, "FakeSans");

    fake_annot::SAVE_DELAY_MS.store(200, Ordering::SeqCst);
    engine
        .apply_annotation_ops(doc, vec![create(ours("c"))])
        .unwrap();
    let old_key = file_key(&path);
    clear_log(engine);
    let saving = thread::spawn(move || fixture().engine.save(doc));
    wait_until("저장 시작", || log(engine).iter().any(|l| l == "save"));
    engine
        .apply_annotation_ops(doc, vec![create(ours("d"))])
        .unwrap();
    engine.close_document(doc).unwrap();
    assert_eq!(saving.join().unwrap().unwrap().applied_ops, 1);
    assert!(
        !engine.journal.path(&old_key).exists(),
        "닫기는 저널을 지웁니다"
    );
    assert!(
        !engine.journal.path(&file_key(&path)).exists(),
        "닫은 문서의 저널은 저장 뒤에 다시 만들지 않습니다"
    );
    assert!(matches!(
        engine.save(doc),
        Err(CoreError::UnknownDocument(_))
    ));
    fake_annot::reset();
}

/// 미저장 연산이 있는 열린 문서와, 지난 실행의 저널만 남은(열지 않은) 파일의 표지를 그려도 저널이
/// 그대로 남아 복구할 수 있는지 확인합니다.
#[test]
fn cover_thumbnail_keeps_journals() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;

    let path = copy_sample("cover-open.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("cover-1"))])
        .unwrap();
    let journal = journal_path(engine, doc);
    let written = fs::read(&journal).unwrap();
    clear_log(engine);
    engine.cover_thumbnail(&path, 90).unwrap();
    assert!(log(engine).iter().any(|label| label == "cover"));
    assert_eq!(fs::read(&journal).unwrap(), written);
    assert_eq!(pending(engine, doc), 1);

    // 앱이 갑자기 끝난 뒤처럼, 열지 않은 파일에 같은 내용의 저널만 남겨 둡니다.
    let crashed = copy_sample("cover-crashed.pdf");
    fs::write(engine.journal.path(&file_key(&crashed)), &written).unwrap();
    engine.cover_thumbnail(&crashed, 90).unwrap();
    let info = engine.open_document(&crashed).unwrap();
    assert_eq!(info.recoverable_ops, 1);
    assert_eq!(
        engine.take_recovered_ops(info.doc_id).unwrap().ops,
        vec![create(ours("cover-1"))]
    );
    engine.close_document(info.doc_id).unwrap();
    engine.close_document(doc).unwrap();
}

/// 저널은 `data_dir/journal` 에 생기고 `cache_dir` 에는 생기지 않으며, 미저장 연산이 남은 채
/// 닫으면(사용자가 버리기로 함) 저널 파일이 사라져 다시 열어도 복구할 연산이 없는지 확인합니다.
#[test]
fn journal_lives_in_data_dir_and_close_discards_pending_ops() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let path = copy_sample("m2-data-dir.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("dd-1")), create(ours("dd-2"))])
        .unwrap();

    let journal = journal_path(engine, doc);
    let data_journal = f.dir.join("data").join("journal");
    assert_eq!(engine.journal.dir(), data_journal);
    assert!(
        journal.is_file() && journal.starts_with(&data_journal),
        "{journal:?}"
    );
    assert!(
        !f.dir.join("cache").join("journal").exists(),
        "캐시 폴더에는 저널을 두지 않습니다"
    );
    assert_eq!(pending(engine, doc), 2);

    engine.close_document(doc).unwrap();
    assert!(
        !journal.exists(),
        "미저장 연산이 있는 채 닫으면 저널을 지웁니다"
    );
    let reopened = engine.open_document(&path).unwrap();
    assert_eq!(reopened.recoverable_ops, 0);
    assert_eq!(
        engine.take_recovered_ops(reopened.doc_id).unwrap(),
        RecoveredEdits::default()
    );
    engine.close_document(reopened.doc_id).unwrap();
}

/// 연 뒤 다른 프로그램이 파일을 바꿨으면(크기·수정 시각·같은 경로의 다른 파일·삭제) 제자리 저장을
/// 하지 않고 `FileChanged` 를 돌려주며, 파일·미저장 연산·저널·보기용 핸들을 그대로 두는지 확인합니다.
#[test]
fn save_refuses_when_file_changed_after_open() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;

    /// 문서를 열고 연산 하나를 적용한 뒤 `change` 로 파일을 바꾸고 저장을 시도합니다.
    fn refused(engine: &Engine, path: &std::path::Path, change: impl FnOnce(&std::path::Path)) {
        let doc = engine.open_document(path).unwrap().doc_id;
        engine
            .apply_annotation_ops(doc, vec![create(ours("ext"))])
            .unwrap();
        let journal = journal_path(engine, doc);
        change(path);
        let after_change = fs::read(path).ok();
        fake_annot::take_calls();
        let result = engine.save(doc);
        assert!(matches!(result, Err(CoreError::FileChanged)), "{result:?}");
        assert!(
            !fake_annot::take_calls().iter().any(|c| c == "save"),
            "저장 모듈을 부르지 않아야 합니다"
        );
        assert_eq!(fs::read(path).ok(), after_change, "파일을 바꾸지 않습니다");
        assert_eq!(pending(engine, doc), 1, "미저장 연산을 그대로 둡니다");
        assert_eq!(
            engine.journal.load_path(&journal).len(),
            1,
            "저널을 그대로 둡니다"
        );
        assert_eq!(engine.stats(doc).unwrap().generation, 0);
        assert!(
            engine.render_tile(tile(doc, 1)).is_ok(),
            "보기용 핸들은 계속 씁니다"
        );
        engine.close_document(doc).unwrap();
    }

    refused(engine, &copy_sample("m2-ext-size.pdf"), |path| {
        let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
        std::io::Write::write_all(&mut file, b"%external edit\n").unwrap();
    });
    refused(engine, &copy_sample("m2-ext-mtime.pdf"), |path| {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(SystemTime::now() + Duration::from_secs(10))
            .unwrap();
    });
    #[cfg(unix)]
    refused(engine, &copy_sample("m2-ext-replaced.pdf"), |path| {
        // 크기·수정 시각이 같은 다른 파일로 이름을 바꿔 덮습니다(동기화 도구가 흔히 하는 방식).
        let meta = fs::metadata(path).unwrap();
        let replacement = path.with_extension("replacement");
        fs::copy(path, &replacement).unwrap();
        fs::File::options()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_modified(meta.modified().unwrap())
            .unwrap();
        fs::rename(&replacement, path).unwrap();
        let now = fs::metadata(path).unwrap();
        assert_eq!(
            (now.len(), now.modified().unwrap()),
            (meta.len(), meta.modified().unwrap())
        );
    });
    refused(engine, &copy_sample("m2-ext-deleted.pdf"), |path| {
        fs::remove_file(path).unwrap();
    });
}

/// 원본이 바뀐 뒤 다른 이름으로 저장은 지금 원본의 쪽 구성이 편집한 것과 같을 때만 허용하고,
/// 다르거나 원본이 없어졌으면 `FileStructureChanged` 로 막는지 확인합니다.
#[test]
fn save_as_after_external_change_requires_same_layout() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;

    let path = copy_sample("m2-ext-as-ok.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("kept"))])
        .unwrap();
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() + Duration::from_secs(10))
        .unwrap();
    let original = fs::read(&path).unwrap();
    assert!(matches!(engine.save(doc), Err(CoreError::FileChanged)));
    let dest = f.dir.join("m2-ext-as-ok-copy.pdf");
    let _ = fs::remove_file(&dest);
    let info = engine.save_as(doc, &dest).unwrap();
    assert_eq!(PathBuf::from(info.path), dest);
    assert_eq!(fs::read(&path).unwrap(), original, "원본은 바뀌지 않습니다");
    assert!(
        engine
            .list_annotations(doc, 0, 1)
            .unwrap()
            .annotations
            .contains(&ours("kept"))
    );
    engine
        .apply_annotation_ops(
            doc,
            vec![AnnotOp::Delete {
                id: "kept".into(),
                page: 0,
            }],
        )
        .unwrap();
    assert_eq!(
        engine.save(doc).unwrap().applied_ops,
        1,
        "새 파일 기준으로 다시 제자리 저장됩니다"
    );
    engine.close_document(doc).unwrap();

    for (name, change) in [
        ("m2-ext-as-layout.pdf", true),
        ("m2-ext-as-gone.pdf", false),
    ] {
        let path = copy_sample(name);
        let doc = engine.open_document(&path).unwrap().doc_id;
        engine
            .apply_annotation_ops(doc, vec![create(ours("blocked"))])
            .unwrap();
        if change {
            fs::write(&path, crate::test_pdf::many_pages_pdf(2)).unwrap();
        } else {
            fs::remove_file(&path).unwrap();
        }
        let dest = f.dir.join(format!("{name}.copy.pdf"));
        let _ = fs::remove_file(&dest);
        let result = engine.save_as(doc, &dest);
        assert!(
            matches!(result, Err(CoreError::FileStructureChanged)),
            "{name}: {result:?}"
        );
        assert!(!dest.exists(), "{name}: 사본을 만들지 않습니다");
        assert_eq!(pending(engine, doc), 1);
        engine.close_document(doc).unwrap();
    }
}

/// 같은 파일을 가리키는 다른 경로들입니다(심볼릭 링크, `./` 가 섞인 경로, 대소문자 구분 없는
/// 볼륨이면 대소문자만 다른 경로).
fn aliases(path: &std::path::Path) -> Vec<PathBuf> {
    let dir = path.parent().unwrap();
    let name = path.file_name().unwrap().to_string_lossy().into_owned();
    let mut list = vec![dir.join(".").join(&name)];
    #[cfg(unix)]
    {
        let link = dir.join(format!("link-{name}"));
        let _ = fs::remove_file(&link);
        std::os::unix::fs::symlink(path, &link).unwrap();
        list.push(link);
    }
    let upper = dir.join(name.to_uppercase());
    if upper != path && upper.exists() {
        list.push(upper);
    }
    list
}

/// 다른 이름으로 저장에서 지금 파일과 같은 파일을 고르면 제자리 저장과 같고(세션 경로 유지,
/// 미저장이 없으면 아무것도 하지 않음), 외부 변경 검사도 제자리 저장 규칙(`FileChanged`)을 따르는지 확인합니다.
#[test]
fn save_as_to_the_same_file_behaves_like_save() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("m2-same-file.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    let aliases = aliases(&path);
    assert!(aliases.len() >= 2, "{aliases:?}");

    for (round, alias) in aliases.iter().enumerate() {
        let before = fs::read(&path).unwrap();
        let generation = engine.stats(doc).unwrap().generation;
        fake_annot::take_calls();
        let info = engine.save_as(doc, alias).unwrap();
        assert_eq!(
            PathBuf::from(&info.path),
            path,
            "{alias:?}: 세션 경로는 그대로입니다"
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            before,
            "{alias:?}: 미저장이 없으면 쓰지 않습니다"
        );
        assert!(!fake_annot::take_calls().iter().any(|c| c == "save"));
        assert_eq!(engine.stats(doc).unwrap().generation, generation);

        let id = format!("same-{round}");
        engine
            .apply_annotation_ops(doc, vec![create(ours(&id))])
            .unwrap();
        let info = engine.save_as(doc, alias).unwrap();
        assert_eq!(PathBuf::from(&info.path), path);
        assert_eq!(engine.stats(doc).unwrap().path, path);
        assert_eq!(engine.stats(doc).unwrap().generation, generation + 1);
        assert_eq!(pending(engine, doc), 0);
        assert_eq!(info.file_size, fs::metadata(&path).unwrap().len());
        let listed = engine.list_annotations(doc, 0, 1).unwrap().annotations;
        assert!(
            listed.iter().any(|a| a.id == id),
            "{alias:?}: 원본에 저장돼야 합니다"
        );
    }

    engine
        .apply_annotation_ops(doc, vec![create(ours("after-change"))])
        .unwrap();
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() + Duration::from_secs(10))
        .unwrap();
    let changed = fs::read(&path).unwrap();
    for alias in &aliases {
        let result = engine.save_as(doc, alias);
        assert!(
            matches!(result, Err(CoreError::FileChanged)),
            "{alias:?}: {result:?}"
        );
    }
    assert_eq!(fs::read(&path).unwrap(), changed);
    assert_eq!(pending(engine, doc), 1);
    engine.close_document(doc).unwrap();
}

/// 다른 탭(다른 세션)에서 열려 있는 파일을 다른 이름으로 저장 대상으로 고르면(별칭 경로 포함)
/// `TargetOpenElsewhere` 로 거절하고 두 파일·미저장을 그대로 두며, 그 탭을 닫은 뒤에는 저장되는지 확인합니다.
#[test]
fn save_as_refuses_file_open_in_another_session() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let source = copy_sample("m2-tab-a.pdf");
    let other = copy_sample("m2-tab-b.pdf");
    let doc = engine.open_document(&source).unwrap().doc_id;
    let other_doc = engine.open_document(&other).unwrap().doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("tab"))])
        .unwrap();
    let (source_bytes, other_bytes) = (fs::read(&source).unwrap(), fs::read(&other).unwrap());

    let mut targets = vec![other.clone()];
    targets.extend(aliases(&other));
    for target in &targets {
        let result = engine.save_as(doc, target);
        assert!(
            matches!(result, Err(CoreError::TargetOpenElsewhere)),
            "{target:?}: {result:?}"
        );
    }
    assert_eq!(
        CoreError::TargetOpenElsewhere.to_string(),
        "다른 탭에서 열려 있는 파일에는 저장할 수 없습니다."
    );
    assert_eq!(fs::read(&source).unwrap(), source_bytes);
    assert_eq!(fs::read(&other).unwrap(), other_bytes);
    assert_eq!(pending(engine, doc), 1);
    assert_eq!(engine.stats(doc).unwrap().path, source);
    assert!(
        engine.render_tile(tile(other_doc, 1)).is_ok(),
        "다른 탭은 그대로 씁니다"
    );

    engine.close_document(other_doc).unwrap();
    let info = engine.save_as(doc, &other).unwrap();
    assert_eq!(PathBuf::from(info.path), other);
    assert_eq!(
        fs::read(&source).unwrap(),
        source_bytes,
        "원본은 그대로입니다"
    );
    engine.close_document(doc).unwrap();
}

/// 열린 파일은 경로 표기가 달라도(별칭) 찾고, 열지 않은 파일·없는 파일·닫은 파일은 찾지 않으며, 다른 이름으로
/// 저장한 뒤에는 새 경로로 찾는지 확인합니다. 두 번 연 파일은 나중 세션입니다.
#[test]
fn find_open_document_matches_the_same_file() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("find-open.pdf");
    let other = copy_sample("find-other.pdf");
    let copy = other.with_file_name("find-copy.pdf");
    let _ = fs::remove_file(&copy);
    assert_eq!(engine.find_open_document(&path), None);

    let doc = engine.open_document(&path).unwrap().doc_id;
    assert_eq!(engine.find_open_document(&path), Some(doc));
    for alias in aliases(&path) {
        assert_eq!(engine.find_open_document(&alias), Some(doc), "{alias:?}");
    }
    assert_eq!(engine.find_open_document(&other), None);
    assert_eq!(engine.find_open_document(&copy), None);

    let again = engine.open_document(&path).unwrap().doc_id;
    assert_eq!(engine.find_open_document(&path), Some(again));
    engine.close_document(again).unwrap();
    assert_eq!(engine.find_open_document(&path), Some(doc));

    assert_eq!(engine.save_as(doc, &copy).unwrap().doc_id, doc);
    assert_eq!(engine.find_open_document(&copy), Some(doc));
    assert_eq!(engine.find_open_document(&path), None);

    engine.close_document(doc).unwrap();
    assert_eq!(engine.find_open_document(&copy), None);
}

/// 쪽 하나의 좌상단 128×128 타일을 1배로 그립니다.
fn render_page(engine: &Engine, doc: DocId, page: u32, id: u64) -> Vec<u8> {
    let mut request = tile(doc, id);
    request.page = page;
    request.with_annotations = true;
    engine.render_tile(request).unwrap().rgba
}

/// 보기용 핸들이 기준(시험값 4쪽)만큼 쪽을 불러오면 새 핸들로 갈아 끼우되, 캐시에 남은 옛 핸들의
/// 쪽은 다시 불러오지 않고 쓰고, 새 핸들로 다시 연 쪽은 주석을 다시 읽지 않고 숨기기만 하며,
/// 옛 핸들은 그 쪽이 모두 밀려나면 닫히는지 확인합니다.
#[test]
fn view_handle_rotates_without_dropping_cached_pages() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let path = copy_sample("m2-rotate-view.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(doc, vec![create(ours("rot-0"))])
        .unwrap();
    engine.save(doc).unwrap();
    engine.close_document(doc).unwrap();

    let doc = engine.open_document(&path).unwrap().doc_id;
    clear_log(engine);
    let first = render_page(engine, doc, 0, 1);
    for page in 1..4 {
        render_page(engine, doc, page, 10 + page as u64);
    }
    let stats = engine.stats(doc).unwrap();
    assert!(
        log(engine).iter().any(|l| l == "rotate-view"),
        "{:?}",
        log(engine)
    );
    assert_eq!(
        stats.view_loaded, 0,
        "새 핸들은 아직 쪽을 불러오지 않았습니다"
    );
    assert_eq!(
        stats.retired_views, 1,
        "캐시에 쪽이 남은 옛 핸들은 아직 닫지 않습니다"
    );

    fake_annot::take_calls();
    render_page(engine, doc, 2, 20);
    assert!(
        fake_annot::take_calls().is_empty(),
        "옛 핸들의 캐시 쪽을 그대로 씁니다"
    );
    assert_eq!(
        render_page(engine, doc, 0, 21),
        first,
        "새 핸들로 다시 그려도 같아야 합니다"
    );
    assert_eq!(
        fake_annot::take_calls(),
        ["hide"],
        "주석은 다시 읽지 않고 숨기기만 합니다"
    );
    assert!(
        !red_at(engine, doc, 0, 100.0, 140.0),
        "새 핸들에서도 우리 주석은 숨겨집니다"
    );
    render_page(engine, doc, 4, 22);
    render_page(engine, doc, 1, 23);
    let stats = engine.stats(doc).unwrap();
    assert_eq!(stats.cached_pages, 3);
    assert_eq!(
        stats.retired_views, 0,
        "옛 핸들의 쪽이 모두 밀려나면 닫습니다"
    );
    engine.close_document(doc).unwrap();
}

/// 열어 둔 사이 다른 프로그램이 파일을 이름 바꾸기로 바꿔치기해도, 갈아 끼운 보기용·훑기용 핸들은
/// 처음 연 파일 내용을 그대로 보고, 제자리 저장은 여전히 `FileChanged` 로 막히는지 확인합니다.
#[test]
fn rotated_handles_keep_reading_the_originally_opened_file() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let path = copy_sample("m2-rotate-fd.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    // 0쪽 빨간 사각형(72,450)-(192,530) 가운데입니다.
    let red_square = |engine: &Engine| red_at(engine, doc, 0, 132.0, 490.0);
    assert!(red_square(engine));
    engine
        .apply_annotation_ops(doc, vec![create(ours("fd"))])
        .unwrap();

    let replacement = path.with_extension("replacement");
    fs::write(&replacement, crate::test_pdf::many_pages_pdf(2)).unwrap();
    fs::rename(&replacement, &path).unwrap();
    clear_log(engine);
    for page in 1..=4 {
        render_page(engine, doc, page, 30 + page as u64);
    }
    assert!(log(engine).iter().any(|l| l == "rotate-view"));
    assert_eq!(engine.page_sizes(doc).unwrap().len(), 5);
    assert!(red_square(engine), "갈아 끼운 핸들도 처음 연 파일을 봅니다");
    let hits = engine
        .search(doc, "fox", Default::default(), 0, 5)
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 1, "훑기용 핸들도 처음 연 파일을 봅니다");
    assert!(matches!(engine.save(doc), Err(CoreError::FileChanged)));
    engine.close_document(doc).unwrap();
}

/// 훑기용 핸들이 기준(시험값 3쪽)마다 닫히고, 할 일이 없으면 기준과 상관없이 닫히며,
/// 검색·주석 목록·썸네일이 보기용 쪽 캐시와 보기용 핸들에 쪽을 쌓지 않는지 확인합니다.
#[test]
fn scan_handle_rotates_and_leaves_view_alone() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.many).unwrap().doc_id;
    clear_log(engine);
    engine.list_annotations(doc, 0, 20).unwrap();
    let rotations = log(engine).iter().filter(|l| *l == "rotate-scan").count();
    assert_eq!(rotations, 6, "한 작업 안에서 20쪽을 3쪽마다 닫습니다");
    let stats = engine.stats(doc).unwrap();
    assert_eq!((stats.cached_pages, stats.view_loaded), (0, 0));
    // 요청을 보내지 않고 쉬는 시간(1초)보다 오래 기다린 뒤 한 번만 봅니다(상태 조회도 요청이라
    // 계속 물으면 워커가 쉬지 못합니다).
    thread::sleep(Duration::from_millis(1_500));
    assert!(
        !engine.stats(doc).unwrap().scan_open,
        "한동안 할 일이 없으면 훑기용 핸들을 닫습니다"
    );

    let hits = engine
        .search(doc, "JavaScript", Default::default(), 20, 9)
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 9);
    engine.render_thumbnail(doc, 40, 64).unwrap();
    let stats = engine.stats(doc).unwrap();
    assert_eq!((stats.cached_pages, stats.view_loaded), (0, 0));
    assert!(stats.scan_loads < 3);
    engine.close_document(doc).unwrap();
}

/// `page` 쪽에 이름이 `label` 인 책갈피 하나와 읽던 자리가 있는 묶음입니다.
fn state(page: u32, label: &str) -> DocState {
    DocState {
        bookmarks: vec![Bookmark {
            page,
            label: label.into(),
            created_at: 1_766_600_000_000,
        }],
        book_page_start: Some(1),
        view: Some(StateView {
            page,
            page_offset: 0.25,
            saved_at: 1_766_600_000_001,
        }),
    }
}

/// 대역이 묶음을 쓴 기록(`state:<책갈피 이름>`)만 꺼냅니다.
fn state_writes() -> Vec<String> {
    fake_annot::take_calls()
        .into_iter()
        .filter(|call| call.starts_with("state:"))
        .collect()
}

/// 묶음 값 검사(쪽 범위·쪽 안 위치)와 저널 기록: 거절한 값과 저널에 쓰지 못한 값은 미저장으로 쌓지 않고,
/// 받아들인 값은 저널에 남되 파일은 바꾸지 않는지 확인합니다.
#[test]
fn set_doc_state_validates_and_journals() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("state-validate.pdf");
    let original = fs::read(&path).unwrap();
    let info = engine.open_document(&path).unwrap();
    assert_eq!(info.doc_state, None);
    let doc = info.doc_id;

    let mut start = state(0, "a");
    start.book_page_start = Some(5);
    let mut view = state(0, "a");
    view.view.as_mut().unwrap().page = 5;
    let mut offset = state(0, "a");
    offset.view.as_mut().unwrap().page_offset = f64::NAN;
    for bad in [state(5, "a"), start, view, offset] {
        let result = engine.set_doc_state(doc, bad.clone());
        assert!(
            matches!(result, Err(CoreError::InvalidArgument(_))),
            "{bad:?}: {result:?}"
        );
    }
    assert!(!journal_path(engine, doc).exists());
    assert_eq!(pending(engine, doc), 0);

    // 저널 자리에 폴더가 있어 쓰지 못하면 받아들이지 않습니다.
    let journal = journal_path(engine, doc);
    fs::create_dir_all(&journal).unwrap();
    assert!(matches!(
        engine.set_doc_state(doc, state(0, "a")),
        Err(CoreError::Io(_))
    ));
    assert_eq!(pending(engine, doc), 0);
    fs::remove_dir(&journal).unwrap();

    engine.set_doc_state(doc, state(4, "끝")).unwrap();
    assert_eq!(pending(engine, doc), 1);
    assert_eq!(
        engine.journal.load(&file_key(&path)),
        vec![EditOp::State(state(4, "끝"))]
    );
    assert_eq!(
        fs::read(&path).unwrap(),
        original,
        "저장 전에는 파일을 바꾸지 않습니다"
    );
    engine.close_document(doc).unwrap();
    assert!(!journal.exists(), "버리고 닫으면 저널도 지웁니다");
    assert!(matches!(
        engine.set_doc_state(doc, state(0, "a")),
        Err(CoreError::UnknownDocument(_))
    ));
}

/// 지난 실행의 저널에 남은 묶음: 주석 연산과 함께 세고, 되살리면 마지막 묶음만 돌려주며, 이어서 저장하면
/// 파일에 들어갑니다. 쪽 범위를 벗어난 묶음은 버립니다.
#[test]
fn doc_states_from_previous_run_are_recovered_then_saved() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("state-recover.pdf");
    let key = file_key(&path);
    engine
        .journal
        .append(
            &key,
            &[
                EditOp::State(state(0, "처음")),
                EditOp::Annot(create(ours("r1"))),
                EditOp::State(state(1, "나중")),
                EditOp::State(state(99, "범위 밖")),
            ],
        )
        .unwrap();

    let info = engine.open_document(&path).unwrap();
    let doc = info.doc_id;
    assert_eq!(info.recoverable_ops, 3, "주석 연산 1 + 묶음 2");
    assert_eq!(info.doc_state, None, "파일에는 아직 묶음이 없습니다");
    assert_eq!(
        engine.take_recovered_ops(doc).unwrap(),
        RecoveredEdits {
            ops: vec![create(ours("r1"))],
            doc_state: Some(state(1, "나중")),
        }
    );
    assert_eq!(
        engine.take_recovered_ops(doc).unwrap(),
        RecoveredEdits::default()
    );
    assert_eq!(pending(engine, doc), 3);

    fake_annot::take_calls();
    assert_eq!(engine.save(doc).unwrap().applied_ops, 1);
    assert_eq!(state_writes(), ["state:나중"]);
    assert!(!engine.journal.path(&key).exists());
    engine.close_document(doc).unwrap();
    let again = engine.open_document(&path).unwrap();
    assert_eq!(again.recoverable_ops, 0);
    assert_eq!(again.doc_state, Some(state(1, "나중")));
    engine.close_document(again.doc_id).unwrap();
}

/// 버리기는 복구 대기 묶음만 버리고 그사이 새로 쌓은 묶음은 남기며, 되살리기 전에 새로 쌓은 묶음은
/// 되살린 뒤에도 마지막 값인지 확인합니다.
#[test]
fn discard_drops_recovered_state_and_new_state_wins() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    for discard in [true, false] {
        let path = copy_sample("state-discard.pdf");
        let key = file_key(&path);
        engine
            .journal
            .append(&key, &[EditOp::State(state(0, "옛것"))])
            .unwrap();
        let info = engine.open_document(&path).unwrap();
        assert_eq!(info.recoverable_ops, 1);
        let doc = info.doc_id;
        engine.set_doc_state(doc, state(2, "새것")).unwrap();
        if discard {
            engine.discard_recovered_ops(doc).unwrap();
            assert_eq!(
                engine.journal.load(&key),
                vec![EditOp::State(state(2, "새것"))]
            );
            assert_eq!(
                engine.take_recovered_ops(doc).unwrap(),
                RecoveredEdits::default()
            );
        } else {
            let recovered = engine.take_recovered_ops(doc).unwrap();
            assert_eq!(recovered.doc_state, Some(state(0, "옛것")));
        }
        fake_annot::take_calls();
        engine.save(doc).unwrap();
        assert_eq!(state_writes(), ["state:새것"], "버리기 {discard}");
        engine.close_document(doc).unwrap();
    }
}

/// 묶음이 여러 개 쌓여도 마지막 하나만, 주석 연산을 적용한 같은 저장에서 쓰고, 주석 없이 묶음만 있어도
/// 파일에 쓰며(`applied_ops` 는 0), 묶음 없이 저장하면 파일의 묶음을 그대로 두는지 확인합니다.
#[test]
fn save_writes_only_the_last_doc_state() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_sample("state-save.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine.set_doc_state(doc, state(0, "하나")).unwrap();
    engine
        .apply_annotation_ops(doc, vec![create(ours("with-state"))])
        .unwrap();
    engine.set_doc_state(doc, state(1, "둘")).unwrap();
    fake_annot::take_calls();
    assert_eq!(engine.save(doc).unwrap().applied_ops, 1);
    let calls: Vec<String> = fake_annot::take_calls();
    assert_eq!(calls, ["save", "apply:1", "state:둘"]);
    assert_eq!(pending(engine, doc), 0);
    assert!(!journal_path(engine, doc).exists());

    let before = fs::read(&path).unwrap();
    engine.set_doc_state(doc, state(3, "묶음만")).unwrap();
    let outcome = engine.save(doc).unwrap();
    assert_eq!(outcome.applied_ops, 0);
    assert_eq!(state_writes(), ["state:묶음만"]);
    assert_ne!(fs::read(&path).unwrap(), before);
    assert_eq!(outcome.file_size, fs::metadata(&path).unwrap().len());

    // 이제 미저장 변경이 없으므로 저장 모듈을 부르지 않습니다.
    engine.save(doc).unwrap();
    assert!(fake_annot::take_calls().is_empty());

    engine
        .apply_annotation_ops(doc, vec![create(square("later", 1, [5.0, 5.0, 9.0, 9.0]))])
        .unwrap();
    engine.save(doc).unwrap();
    assert!(state_writes().is_empty());
    engine.close_document(doc).unwrap();
    let again = engine.open_document(&path).unwrap();
    assert_eq!(again.doc_state, Some(state(3, "묶음만")));
    engine.close_document(again.doc_id).unwrap();
}

/// 저장에 실패하면 묶음과 저널이 미저장으로 남고, 다른 이름으로 저장하면 새 파일에만 묶음이 들어가
/// 응답에 실리는지 확인합니다. 같은 파일로의 다른 이름 저장(쓸 것 없음)도 파일의 묶음을 돌려줍니다.
#[test]
fn doc_state_survives_failed_save_and_follows_save_as() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let path = copy_sample("state-as.pdf");
    let dest = f.dir.join("state-as-copy.pdf");
    let _ = fs::remove_file(&dest);
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine.set_doc_state(doc, state(2, "표")).unwrap();

    fake_annot::FAIL_NEXT_SAVE.store(true, Ordering::SeqCst);
    assert!(engine.save(doc).is_err());
    assert_eq!(pending(engine, doc), 1);
    assert_eq!(engine.journal.load(&file_key(&path)).len(), 1);

    let info = engine.save_as(doc, &dest).unwrap();
    assert_eq!(info.doc_state, Some(state(2, "표")));
    assert_eq!(pending(engine, doc), 0);
    assert_eq!(fs::read(&path).unwrap(), original, "원본은 그대로입니다");
    assert_eq!(
        engine.save_as(doc, &dest).unwrap().doc_state,
        Some(state(2, "표"))
    );
    engine.close_document(doc).unwrap();
    let source = engine.open_document(&path).unwrap();
    assert_eq!(source.doc_state, None);
    engine.close_document(source.doc_id).unwrap();
}

/// 저장하는 동안 들어온 묶음은 그 저장에 들어가지 않고 미저장으로 남아 새 파일의 저널로 옮겨지는지 확인합니다.
#[test]
fn doc_state_set_during_save_stays_pending() {
    let _serial = serial();
    fake_annot::reset();
    fake_annot::SAVE_DELAY_MS.store(300, Ordering::SeqCst);
    let engine = &fixture().engine;
    let path = copy_sample("state-concurrent.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine.set_doc_state(doc, state(0, "먼저")).unwrap();
    clear_log(engine);
    fake_annot::take_calls();

    let saving = thread::spawn(move || fixture().engine.save(doc));
    wait_until("저장 시작", || log(engine).iter().any(|l| l == "save"));
    engine.set_doc_state(doc, state(1, "도중")).unwrap();
    saving.join().unwrap().unwrap();
    assert_eq!(state_writes(), ["state:먼저"]);
    assert_eq!(pending(engine, doc), 1);
    assert_eq!(
        engine.journal.load(&file_key(&path)),
        vec![EditOp::State(state(1, "도중"))]
    );

    fake_annot::SAVE_DELAY_MS.store(0, Ordering::SeqCst);
    engine.save(doc).unwrap();
    assert_eq!(state_writes(), ["state:도중"]);
    engine.close_document(doc).unwrap();
    fake_annot::reset();
}
