//! 쪽 작업(M3) 엔진 테스트입니다. 주석·저장 대역(`fake_annot`)과 작은 단계 기준(`TEST_TUNING`: 쪽 편집
//! 2쪽씩, 내보내기 쪽마다)을 써서 단계 나누기·실패 정리·동시 요청을 확인합니다. 실제 주석 모듈까지 거치는
//! 보존 확인은 `tests/pages.rs` 가 합니다.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::thread;
use std::time::Duration;

use pdfium_render::prelude::{FPDF_DOCUMENT, FPDF_LINK, FPDF_PAGE, PdfiumLibraryBindings};

use crate::engine_tests::{clear_log, fixture, log, serial, spawn_queued};
use crate::types::{
    AnnotKind, AnnotOp, AnnotStyle, Annotation, BlankPage, Bookmark, DocId, DocState, OutlineNode,
    PageEdit, PageEditEntry, PageRange, PageSize, PdfRect, StateView,
};
use crate::{CoreError, Engine, fake_annot, test_pdf};

/// 쪽 작업 시험 폴더(없으면 만듭니다) 아래 경로입니다.
fn work(name: &str) -> PathBuf {
    let dir = fixture().dir.join("pages");
    fs::create_dir_all(&dir).unwrap();
    dir.join(name)
}

/// 시험 문서를 새로 씁니다.
fn copy_of(name: &str, bytes: &[u8]) -> PathBuf {
    let path = work(name);
    fs::write(&path, bytes).unwrap();
    path
}

/// 편집 항목 목록입니다.
fn edit(order: &[(u32, u16)]) -> PageEdit {
    PageEdit {
        pages: order
            .iter()
            .map(|&(source, rotate_by)| PageEditEntry { source, rotate_by })
            .collect(),
        blanks: Vec::new(),
    }
}

/// 빈 쪽을 더한 편집입니다. 빈 쪽은 (자리, 너비, 높이) 입니다.
fn edit_with(order: &[(u32, u16)], blanks: &[(u32, f32, f32)]) -> PageEdit {
    PageEdit {
        blanks: blanks
            .iter()
            .map(|&(index, width, height)| BlankPage {
                index,
                width,
                height,
            })
            .collect(),
        ..edit(order)
    }
}

/// 쪽의 페이지 객체 수입니다(빈 쪽은 0).
fn object_count(engine: &Engine, doc: DocId, page: u32) -> i32 {
    engine.with_page(doc, page, |b, _, handle| unsafe {
        b.FPDFPage_CountObjects(handle)
    })
}

/// 쪽의 텍스트 전체입니다.
fn page_text(engine: &Engine, doc: DocId, page: u32) -> String {
    engine.with_text_page(doc, page, |b, text| {
        let count = unsafe { b.FPDFText_CountChars(text) };
        let mut units = vec![0_u16; count.max(0) as usize + 1];
        unsafe { b.FPDFText_GetText(text, 0, count, units.as_mut_ptr()) };
        let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
        String::from_utf16_lossy(&units[..end])
    })
}

/// 쪽마다 알아볼 수 있는 표지 글자를 찾습니다(sample_pdf 기준, 없으면 "-").
fn markers(engine: &Engine, doc: DocId) -> Vec<&'static str> {
    let count = engine.page_sizes(doc).unwrap().len() as u32;
    (0..count)
        .map(|page| {
            let text = page_text(engine, doc, page);
            [
                ("quick brown", "p0"),
                ("Rotated page", "p1"),
                ("Cropped page", "p2"),
                ("Inherited media", "p3"),
                ("Nested page 0", "n0"),
                ("Nested page 1", "n1"),
                ("Nested page 2", "n2"),
                ("Nested page 3", "n3"),
            ]
            .into_iter()
            .find(|(needle, _)| text.contains(needle))
            .map_or("-", |(_, label)| label)
        })
        .collect()
}

/// 쪽별 회전 각도입니다.
fn rotations(engine: &Engine, doc: DocId) -> Vec<u16> {
    let count = engine.page_sizes(doc).unwrap().len() as u32;
    (0..count)
        .map(|page| engine.page_info(doc, page).unwrap().rotation)
        .collect()
}

/// (너비, 높이) 목록입니다.
fn dims(sizes: &[PageSize]) -> Vec<(f32, f32)> {
    sizes.iter().map(|s| (s.width, s.height)).collect()
}

/// 책갈피를 (제목, 쪽) 목록으로 펼칩니다(깊이 우선).
fn outline_pages(nodes: &[OutlineNode]) -> Vec<(String, Option<u32>)> {
    let mut out = Vec::new();
    for node in nodes {
        out.push((node.title.clone(), node.page));
        out.extend(outline_pages(&node.children));
    }
    out
}

/// 쪽의 링크마다 (URI 링크인지, 대상 쪽 번호) 입니다. 대상이 없으면 `None` 입니다.
fn links(engine: &Engine, doc: DocId, page: u32) -> Vec<(bool, Option<u32>)> {
    engine.with_page(
        doc,
        page,
        |b: &dyn PdfiumLibraryBindings, raw: FPDF_DOCUMENT, handle: FPDF_PAGE| {
            let mut found = Vec::new();
            let mut start = 0;
            let mut link: FPDF_LINK = std::ptr::null_mut();
            while unsafe { b.FPDFLink_Enumerate(handle, &mut start, &mut link) } != 0 {
                let mut dest = unsafe { b.FPDFLink_GetDest(raw, link) };
                let action = unsafe { b.FPDFLink_GetAction(link) };
                let mut uri = false;
                if dest.is_null() && !action.is_null() {
                    match unsafe { b.FPDFAction_GetType(action) } {
                        1 => dest = unsafe { b.FPDFAction_GetDest(raw, action) },
                        3 => uri = true,
                        _ => {}
                    }
                }
                let target = (!dest.is_null())
                    .then(|| unsafe { b.FPDFDest_GetDestPageIndex(raw, dest) })
                    .and_then(|index| u32::try_from(index).ok());
                found.push((uri, target));
            }
            found
        },
    )
}

/// 폴더에 남은 숨은 임시 파일 이름들입니다.
fn leftovers(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.contains(".mpdf-") || name.contains("fake-tmp"))
        .collect()
}

/// 대역이 저장한 횟수입니다.
fn save_calls() -> usize {
    fake_annot::take_calls()
        .iter()
        .filter(|call| *call == "save")
        .count()
}

/// 시험용 mPDF 주석입니다(대역은 Square 로 기록합니다).
fn square(id: &str, page: u32) -> Annotation {
    Annotation {
        id: id.into(),
        page,
        kind: AnnotKind::Square,
        rect: PdfRect {
            left: 50.0,
            bottom: 50.0,
            right: 150.0,
            top: 120.0,
        },
        quads: Vec::new(),
        points: Vec::new(),
        style: AnnotStyle {
            color: "#ff0000".into(),
            fill_color: None,
            opacity: 1.0,
            stroke_width: 2.0,
            font_size: 12.0,
        },
        contents: String::new(),
        text_lines: Vec::new(),
        modified: "2026-12-24T00:00:00Z".into(),
        foreign: false,
    }
}

/// 제자리 쪽 편집: 순서 변경·삭제·회전이 파일에 들어가고, 같은 DocId 로 새 쪽 구성·책갈피·주석을 보며,
/// 불러올 쪽이 단계 기준(2쪽)을 넘으면 저장을 나눠 하는지 확인합니다.
#[test]
fn edit_in_place_reorders_deletes_and_rotates() {
    let _serial = serial();
    fake_annot::reset();
    let f = fixture();
    let engine = &f.engine;
    let path = copy_of("edit.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    let foreign = engine.list_annotations(doc, 0, 5).unwrap().annotations;
    assert_eq!(foreign.len(), 1);
    let before = fs::read(&path).unwrap();
    let generation = engine.stats(doc).unwrap().generation;
    clear_log(engine);
    fake_annot::take_calls();

    // 결과: 2쪽(그대로), 0쪽(+90), 1쪽(+270 → 0), 4쪽. 3쪽은 지웁니다.
    let info = engine
        .apply_page_edits(doc, edit(&[(2, 0), (0, 90), (1, 270), (4, 0)]), None, None)
        .unwrap();
    assert_eq!(info.doc_id, doc);
    assert_eq!(info.page_count, 4);
    assert_eq!(info.path, path.to_string_lossy());
    assert_eq!(info.file_size, fs::metadata(&path).unwrap().len());
    assert_ne!(fs::read(&path).unwrap(), before, "파일이 바뀌어야 합니다");
    assert_eq!(
        save_calls(),
        2,
        "불러올 쪽 3개(회전 2·옮김 1)를 2쪽씩 나눠 저장합니다"
    );
    assert!(log(engine).contains(&"edit-pages".to_string()));
    assert_eq!(engine.stats(doc).unwrap().generation, generation + 1);
    assert!(leftovers(path.parent().unwrap()).is_empty());

    let check = |engine: &Engine, doc: DocId| {
        assert_eq!(
            dims(&engine.page_sizes(doc).unwrap()),
            vec![
                (400.0, 500.0),
                (792.0, 612.0),
                (612.0, 792.0),
                (300.0, 400.0)
            ]
        );
        assert_eq!(rotations(engine, doc), vec![0, 90, 0, 0]);
        assert_eq!(markers(engine, doc), vec!["p2", "p0", "p1", "-"]);
        // 책갈피는 쪽 객체를 가리키므로 옮긴 쪽을 따라갑니다.
        assert_eq!(
            outline_pages(&engine.outline(doc).unwrap()),
            vec![
                ("Chapter 1".to_string(), Some(1)),
                ("1.1 회전 쪽".to_string(), Some(2)),
                ("No target".to_string(), None),
                ("Crop".to_string(), Some(0)),
            ]
        );
        let moved = engine.list_annotations(doc, 0, 4).unwrap().annotations;
        assert_eq!(moved.len(), 1);
        assert_eq!(moved[0].page, 1, "남의 주석도 쪽과 함께 옮겨집니다");
        assert_eq!(moved[0].rect, foreign[0].rect);
    };
    check(engine, doc);
    engine.close_document(doc).unwrap();
    let again = engine.open_document(&path).unwrap().doc_id;
    check(engine, again);
    engine.close_document(again).unwrap();
}

/// 다른 경로로 쪽 편집하면 원본은 그대로이고 세션이 새 파일을 가리키며, 이어서 하는 제자리 편집은
/// 새 파일만 바꾸는지 확인합니다.
#[test]
fn edit_to_target_moves_session_and_keeps_original() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("edit-source.pdf", &test_pdf::sample_pdf());
    let target = work("edit-target.pdf");
    let _ = fs::remove_file(&target);
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;

    let info = engine
        .apply_page_edits(doc, edit(&[(1, 0), (0, 0)]), Some(&target), None)
        .unwrap();
    assert_eq!(info.path, target.to_string_lossy());
    assert_eq!(info.page_count, 2);
    assert_eq!(fs::read(&path).unwrap(), original, "원본은 그대로입니다");
    assert_eq!(engine.stats(doc).unwrap().path, target);
    assert_eq!(markers(engine, doc), vec!["p1", "p0"]);

    let after_first = fs::read(&target).unwrap();
    engine
        .apply_page_edits(doc, edit(&[(0, 180), (1, 0)]), None, None)
        .unwrap();
    assert_ne!(fs::read(&target).unwrap(), after_first);
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(rotations(engine, doc), vec![270, 0]);
    engine.close_document(doc).unwrap();
}

/// 잘못된 편집 값과 미저장 주석 연산이 있는 문서는 `InvalidArgument` 로 거절하고 파일을 바꾸지 않으며,
/// 순서 그대로인 편집은 파일을 쓰지 않는지 확인합니다.
#[test]
fn edit_rejects_bad_input_and_unsaved_ops() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("edit-reject.pdf", &test_pdf::sample_pdf());
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    for bad in [
        edit(&[]),
        edit(&[(5, 0)]),
        edit(&[(0, 0), (0, 0)]),
        edit(&[(0, 45)]),
    ] {
        let error = engine
            .apply_page_edits(doc, bad.clone(), None, None)
            .unwrap_err();
        assert!(
            matches!(error, CoreError::InvalidArgument(_)),
            "{bad:?}: {error:?}"
        );
    }
    fake_annot::take_calls();
    engine
        .apply_page_edits(
            doc,
            edit(&[(0, 0), (1, 0), (2, 0), (3, 0), (4, 0)]),
            None,
            None,
        )
        .unwrap();
    assert_eq!(save_calls(), 0, "바꿀 것이 없으면 쓰지 않습니다");

    engine
        .apply_annotation_ops(
            doc,
            vec![AnnotOp::Create {
                annotation: square("mine", 0),
            }],
        )
        .unwrap();
    let error = engine
        .apply_page_edits(doc, edit(&[(1, 0), (0, 0)]), None, None)
        .unwrap_err();
    assert!(matches!(error, CoreError::InvalidArgument(_)), "{error:?}");
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(engine.page_sizes(doc).unwrap().len(), 5);
    engine.close_document(doc).unwrap();
}

/// 쓰는 도중(첫 단계·둘째 단계) 실패하면 원본·세션이 그대로이고 임시 파일이 남지 않는지 확인합니다.
#[test]
fn edit_failure_keeps_file_and_session() {
    let _serial = serial();
    let engine = &fixture().engine;
    let path = copy_of("edit-fail.pdf", &test_pdf::sample_pdf());
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let sizes = engine.page_sizes(doc).unwrap();
    for at in [1, 2] {
        fake_annot::reset();
        fake_annot::FAIL_SAVE_AT.store(at, Ordering::SeqCst);
        let error = engine
            .apply_page_edits(doc, edit(&[(4, 0), (3, 90), (2, 90), (1, 0)]), None, None)
            .unwrap_err();
        assert!(matches!(error, CoreError::Io(_)), "{at}: {error:?}");
        assert_eq!(fs::read(&path).unwrap(), original, "{at}");
        assert_eq!(engine.page_sizes(doc).unwrap(), sizes);
        assert_eq!(markers(engine, doc), vec!["p0", "p1", "p2", "p3", "-"]);
        assert!(leftovers(path.parent().unwrap()).is_empty(), "{at}");
    }
    fake_annot::reset();
    engine.close_document(doc).unwrap();
}

/// 중간 노드가 회전·상자·자원을 물려주는 쪽 트리에서 쪽을 옮겨도 옮긴 쪽의 모양이 그대로인지
/// (`FPDF_MovePages` 만 쓰면 잃는 속성을 쪽에 적어 둠) 확인합니다.
#[test]
fn moving_pages_keeps_inherited_attributes() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("nested.pdf", &test_pdf::nested_tree_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    assert_eq!(
        dims(&engine.page_sizes(doc).unwrap()),
        vec![
            (800.0, 600.0),
            (800.0, 600.0),
            (300.0, 400.0),
            (350.0, 450.0)
        ]
    );
    engine
        .apply_page_edits(doc, edit(&[(2, 0), (0, 0), (1, 0), (3, 0)]), None, None)
        .unwrap();
    assert_eq!(markers(engine, doc), vec!["n2", "n0", "n1", "n3"]);
    assert_eq!(
        dims(&engine.page_sizes(doc).unwrap()),
        vec![
            (300.0, 400.0),
            (800.0, 600.0),
            (800.0, 600.0),
            (350.0, 450.0)
        ]
    );
    assert_eq!(rotations(engine, doc), vec![0, 90, 90, 0]);
    for page in 0..4 {
        let images = engine.with_page(doc, page, |b, _, handle| {
            let count = unsafe { b.FPDFPage_CountObjects(handle) };
            (0..count)
                .filter(|&i| unsafe { b.FPDFPageObj_GetType(b.FPDFPage_GetObject(handle, i)) } == 3)
                .count()
        });
        assert_eq!(images, 1, "{page}쪽 이미지(자원)가 남아야 합니다");
    }
    engine.close_document(doc).unwrap();
}

/// 옮기면 물려받던 자원을 잃는 쪽 트리(자원은 쪽에 적을 API 가 없음)는 지문 비교로 알아채고, 파일과
/// 세션을 바꾸지 않고 실패하는지 확인합니다.
#[test]
fn moving_pages_that_would_lose_resources_is_refused() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("nested-unshared.pdf", &test_pdf::nested_tree_unshared_pdf());
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let error = engine
        .apply_page_edits(doc, edit(&[(2, 0), (0, 0), (1, 0), (3, 0)]), None, None)
        .unwrap_err();
    assert!(error.to_string().contains("쪽 트리 구조"), "{error}");
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(markers(engine, doc), vec!["n0", "n1", "n2", "n3"]);
    assert!(leftovers(path.parent().unwrap()).is_empty());
    // 옮기지 않는 편집(삭제·회전)은 됩니다.
    engine
        .apply_page_edits(doc, edit(&[(0, 0), (2, 90), (3, 0)]), None, None)
        .unwrap();
    assert_eq!(markers(engine, doc), vec!["n0", "n2", "n3"]);
    assert_eq!(rotations(engine, doc), vec![90, 90, 0]);
    engine.close_document(doc).unwrap();
}

/// 추출·나누기·합치기: 쪽마다 끊어 쓰고(덧붙이기 저장) 결과 쪽 구성·남의 주석이 맞고, 원본과 열린
/// 문서는 그대로이며, 나눈 파일을 다시 합치면 원래 쪽 구성이 되는지 확인합니다.
#[test]
fn extract_split_merge_round_trip() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("export.pdf", &test_pdf::sample_pdf());
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let sizes = engine.page_sizes(doc).unwrap();
    let foreign = engine.list_annotations(doc, 0, 5).unwrap().annotations;
    clear_log(engine);

    let extracted = work("export-extract.pdf");
    let _ = fs::remove_file(&extracted);
    let written = engine
        .extract_pages(
            doc,
            vec![
                PageRange { first: 3, last: 4 },
                PageRange { first: 0, last: 0 },
            ],
            &extracted,
        )
        .unwrap();
    assert_eq!(written, 3);
    let steps = log(engine)
        .iter()
        .filter(|l| l.starts_with("export:"))
        .count();
    assert_eq!(steps, 3, "쪽마다 끊어 묶음 셋으로(둘은 덧붙이기) 씁니다");
    let out = engine.open_document(&extracted).unwrap().doc_id;
    assert_eq!(
        dims(&engine.page_sizes(out).unwrap()),
        vec![(595.0, 842.0), (300.0, 400.0), (612.0, 792.0)],
        "물려받은 MediaBox 도 쪽에 적힙니다"
    );
    assert_eq!(markers(engine, out), vec!["p3", "-", "p0"]);
    let moved = engine.list_annotations(out, 0, 3).unwrap().annotations;
    assert_eq!(moved.len(), 1);
    assert_eq!((moved[0].page, moved[0].rect), (2, foreign[0].rect));
    assert!(
        engine.outline(out).unwrap().is_empty(),
        "책갈피는 옮기지 않습니다"
    );
    engine.close_document(out).unwrap();

    let split_dir = work("export-split");
    let _ = fs::remove_dir_all(&split_dir);
    fs::create_dir_all(&split_dir).unwrap();
    let parts = engine.split_every(doc, 2, &split_dir, "부분").unwrap();
    let names: Vec<String> = parts
        .iter()
        .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, vec!["부분-001.pdf", "부분-002.pdf", "부분-003.pdf"]);
    assert!(leftovers(&split_dir).is_empty());

    let merged = work("export-merged.pdf");
    let _ = fs::remove_file(&merged);
    assert_eq!(engine.merge_files(parts.clone(), &merged).unwrap(), 5);
    let back = engine.open_document(&merged).unwrap().doc_id;
    assert_eq!(engine.page_sizes(back).unwrap(), sizes);
    assert_eq!(markers(engine, back), vec!["p0", "p1", "p2", "p3", "-"]);
    assert_eq!(rotations(engine, back), vec![0, 90, 0, 0, 0]);
    let again = engine.list_annotations(back, 0, 5).unwrap().annotations;
    assert_eq!(again.len(), 1);
    assert_eq!((again[0].page, again[0].rect), (0, foreign[0].rect));
    engine.close_document(back).unwrap();

    assert_eq!(fs::read(&path).unwrap(), original, "원본은 그대로입니다");
    assert_eq!(engine.page_sizes(doc).unwrap(), sizes);
    engine.close_document(doc).unwrap();
}

/// 나누기: 이미 있는 이름이 있으면 아무것도 쓰지 않고, 쓰는 도중 다른 프로그램이 이름을 차지하면
/// 이번에 만든 파일만 지우고 남의 파일은 그대로 두는지 확인합니다.
#[test]
fn split_refuses_existing_names_and_cleans_up() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("split.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    let dir = work("split-out");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();

    fs::write(dir.join("x-002.pdf"), b"theirs").unwrap();
    let error = engine.split_every(doc, 2, &dir, "x").unwrap_err();
    assert!(
        matches!(&error, CoreError::Io(e) if e.kind() == std::io::ErrorKind::AlreadyExists),
        "{error:?}"
    );
    assert!(!dir.join("x-001.pdf").exists());
    fs::remove_file(dir.join("x-002.pdf")).unwrap();

    let pause = engine.pause();
    let splitting = spawn_queued(engine, 1, move |e| {
        e.split_every(doc, 2, &dir_of("split-out"), "x")
    });
    fs::write(dir.join("x-003.pdf"), b"theirs").unwrap();
    drop(pause);
    let error = splitting.join().unwrap().unwrap_err();
    assert!(
        matches!(&error, CoreError::Io(e) if e.kind() == std::io::ErrorKind::AlreadyExists),
        "{error:?}"
    );
    assert!(
        !dir.join("x-001.pdf").exists(),
        "이번에 만든 파일은 지웁니다"
    );
    assert!(!dir.join("x-002.pdf").exists());
    assert_eq!(fs::read(dir.join("x-003.pdf")).unwrap(), b"theirs");
    assert!(leftovers(&dir).is_empty());

    for bad in ["", "a/b"] {
        assert!(matches!(
            engine.split_every(doc, 2, &dir, bad),
            Err(CoreError::InvalidArgument(_))
        ));
    }
    assert!(matches!(
        engine.split_every(doc, 0, &dir, "y"),
        Err(CoreError::InvalidArgument(_))
    ));
    engine.close_document(doc).unwrap();
}

/// 시험 폴더 아래 경로입니다(다른 스레드에서 부를 때).
fn dir_of(name: &str) -> PathBuf {
    fixture().dir.join("pages").join(name)
}

/// 내보내기를 기다리는 동안 문서를 닫으면 `Cancelled` 로 끝나고 임시 파일이 남지 않는지 확인합니다.
#[test]
fn export_is_cancelled_when_document_closes() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("cancel.pdf", &test_pdf::sample_pdf());
    let target = work("cancel-out.pdf");
    let _ = fs::remove_file(&target);
    let doc = engine.open_document(&path).unwrap().doc_id;
    let pause = engine.pause();
    let extracting = spawn_queued(engine, 1, move |e| {
        e.extract_pages(
            doc,
            vec![PageRange { first: 0, last: 4 }],
            &dir_of("cancel-out.pdf"),
        )
    });
    let closer = thread::spawn(move || fixture().engine.close_document(doc));
    let result = extracting.join().unwrap();
    assert!(matches!(result, Err(CoreError::Cancelled)), "{result:?}");
    drop(pause);
    closer.join().unwrap().unwrap();
    assert!(!target.exists());
    assert!(leftovers(target.parent().unwrap()).is_empty());
}

/// 쓸 곳이 원본이거나 열린 문서의 파일이면 거절하는지 확인합니다.
#[test]
fn export_refuses_sources_and_open_documents() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let a = copy_of("refuse-a.pdf", &test_pdf::sample_pdf());
    let b = copy_of("refuse-b.pdf", &test_pdf::sample_pdf());
    let open = copy_of("refuse-open.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&open).unwrap().doc_id;
    assert!(matches!(
        engine.merge_files(vec![a.clone(), b.clone()], &a),
        Err(CoreError::InvalidArgument(_))
    ));
    assert!(matches!(
        engine.merge_files(Vec::new(), &work("refuse-none.pdf")),
        Err(CoreError::InvalidArgument(_))
    ));
    assert!(matches!(
        engine.merge_files(vec![a.clone()], &open),
        Err(CoreError::TargetOpenElsewhere)
    ));
    let range = vec![PageRange { first: 0, last: 0 }];
    assert!(matches!(
        engine.extract_pages(doc, range.clone(), &open),
        Err(CoreError::TargetOpenElsewhere)
    ));
    for bad in [
        vec![],
        vec![PageRange { first: 1, last: 0 }],
        vec![PageRange { first: 0, last: 5 }],
        vec![
            PageRange { first: 0, last: 1 },
            PageRange { first: 1, last: 2 },
        ],
    ] {
        assert!(matches!(
            engine.extract_pages(doc, bad, &work("refuse-out.pdf")),
            Err(CoreError::InvalidArgument(_))
        ));
    }
    engine.close_document(doc).unwrap();
}

/// 쪽 편집이 끝나기를 기다린 주석 연산은 새 쪽 구성으로 검사되는지 확인합니다(지운 쪽 번호는 거절).
#[test]
fn annotation_ops_during_page_edit_use_new_layout() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("edit-race.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    let pause = engine.pause();
    let editing = spawn_queued(engine, 1, move |e| {
        e.apply_page_edits(doc, edit(&[(0, 0), (1, 0), (2, 0), (3, 0)]), None, None)
    });
    let annotating = thread::spawn(move || {
        fixture().engine.apply_annotation_ops(
            doc,
            vec![AnnotOp::Create {
                annotation: square("late", 4),
            }],
        )
    });
    thread::sleep(Duration::from_millis(100));
    drop(pause);
    assert_eq!(editing.join().unwrap().unwrap().page_count, 4);
    let result = annotating.join().unwrap();
    assert!(
        matches!(result, Err(CoreError::InvalidArgument(_))),
        "{result:?}"
    );
    engine.close_document(doc).unwrap();
}

/// 썸네일 캐시 크기·비우기: 비우면 크기가 0 이 되고 지운 바이트 수를 돌려주며, 썸네일을 계속 그리는
/// 동안 여러 번 비워도 썸네일 요청이 모두 성공하는지 확인합니다. 제자리 쪽 편집은 옛 키의 썸네일을 지웁니다.
#[test]
fn thumbnail_cache_info_and_clear_are_safe_with_requests() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("thumbs.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine.clear_thumbnail_cache().unwrap();
    assert_eq!(engine.cache_info().unwrap().thumbnail_bytes, 0);
    for page in 0..5 {
        engine.render_thumbnail(doc, page, 64).unwrap();
    }
    let size = engine.cache_info().unwrap().thumbnail_bytes;
    assert!(size > 0);
    assert_eq!(engine.clear_thumbnail_cache().unwrap(), size);
    assert_eq!(engine.cache_info().unwrap().thumbnail_bytes, 0);

    let drawing: Vec<_> = (0..3)
        .map(|worker| {
            thread::spawn(move || {
                let engine = &fixture().engine;
                for round in 0..40_u32 {
                    let page = (round + worker) % 5;
                    let side = 48 + (round % 4) * 8;
                    engine.render_thumbnail(doc, page, side).unwrap();
                }
            })
        })
        .collect();
    for _ in 0..20 {
        engine.clear_thumbnail_cache().unwrap();
        engine.cache_info().unwrap();
        thread::sleep(Duration::from_millis(2));
    }
    for handle in drawing {
        handle.join().unwrap();
    }
    engine.clear_thumbnail_cache().unwrap();

    engine.render_thumbnail(doc, 0, 64).unwrap();
    let old_key = engine.entry(doc).unwrap().thumb_key.clone();
    let thumbs = fixture().dir.join("cache").join("thumbnails");
    assert!(thumbs.join(&old_key).exists());
    engine
        .apply_page_edits(
            doc,
            edit(&[(1, 0), (0, 0), (2, 0), (3, 0), (4, 0)]),
            None,
            None,
        )
        .unwrap();
    assert!(!thumbs.join(&old_key).exists(), "옛 키의 썸네일은 지웁니다");
    engine.render_thumbnail(doc, 0, 64).unwrap();
    let new_key = engine.entry(doc).unwrap().thumb_key.clone();
    assert!(thumbs.join(&new_key).join("0-64.jpg").exists());
    engine.close_document(doc).unwrap();
}

/// 링크: 제자리 쪽 편집은 링크·책갈피 대상이 옮긴 쪽을 따라가고 지운 쪽 대상은 없어지며, 새 파일 만들기
/// (가져오기)는 이미 가져온 쪽으로 가는 링크만 남고 나머지는 대상이 없어지는지(엉뚱한 쪽으로 가지 않음) 확인합니다.
#[test]
fn links_follow_pages_or_lose_their_target() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("links.pdf", &test_pdf::linked_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    assert_eq!(links(engine, doc, 0), vec![(false, Some(2)), (true, None)]);
    assert_eq!(links(engine, doc, 2), vec![(false, Some(0))]);
    assert_eq!(links(engine, doc, 3), vec![(false, Some(1))]);

    // 추출: 3쪽(→1쪽), 0쪽(→2쪽), 1쪽 순서. 3쪽의 링크는 아직 가져오지 않은 1쪽을 가리켜 대상이 없어지고,
    // 0쪽의 링크는 넣지 않은 2쪽을 가리켜 대상이 없어집니다. URI 링크는 남습니다.
    let extracted = work("links-extract.pdf");
    let _ = fs::remove_file(&extracted);
    engine
        .extract_pages(
            doc,
            vec![
                PageRange { first: 3, last: 3 },
                PageRange { first: 0, last: 1 },
            ],
            &extracted,
        )
        .unwrap();
    let out = engine.open_document(&extracted).unwrap().doc_id;
    assert_eq!(links(engine, out, 0), vec![(false, None)]);
    assert_eq!(links(engine, out, 1), vec![(false, None), (true, None)]);
    engine.close_document(out).unwrap();

    // 합치기(한 번에 가져오는 범위 안의 뒤쪽 링크는 새 쪽으로 바뀜): 내보내기 묶음 기준을 쪽마다로 잡은
    // 이 시험 바이너리에서는 묶음이 갈려 대상이 없어지므로 실제 기준(tests/pages.rs)에서 확인합니다.

    // 제자리 편집: 1쪽을 지우고 3쪽을 맨 앞으로.
    engine
        .apply_page_edits(doc, edit(&[(3, 0), (0, 0), (2, 0)]), None, None)
        .unwrap();
    assert_eq!(
        links(engine, doc, 0),
        vec![(false, None)],
        "지운 1쪽으로 가던 링크"
    );
    assert_eq!(links(engine, doc, 1), vec![(false, Some(2)), (true, None)]);
    assert_eq!(links(engine, doc, 2), vec![(false, Some(1))]);
    assert_eq!(
        outline_pages(&engine.outline(doc).unwrap()),
        vec![
            ("P0".to_string(), Some(1)),
            ("P1".to_string(), None),
            ("P2".to_string(), Some(2)),
            ("P3".to_string(), Some(0)),
        ]
    );
    engine.close_document(doc).unwrap();
}

/// 추출·나누기는 파일에 저장된 상태를 쓰고 미저장 주석 연산은 넣지 않으며, 그 연산은 원래 문서에
/// 미저장으로 그대로 남는지 확인합니다(화면 안내와 같은 규칙).
#[test]
fn exports_use_saved_state_without_unsaved_ops() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("unsaved-export.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_annotation_ops(
            doc,
            vec![AnnotOp::Create {
                annotation: square("pending", 0),
            }],
        )
        .unwrap();

    let extracted = work("unsaved-extract.pdf");
    let _ = fs::remove_file(&extracted);
    engine
        .extract_pages(doc, vec![PageRange { first: 0, last: 1 }], &extracted)
        .unwrap();
    let dir = work("unsaved-split");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let parts = engine.split_every(doc, 3, &dir, "s").unwrap();
    for output in [extracted.clone(), parts[0].clone()] {
        let out = engine.open_document(&output).unwrap().doc_id;
        let ids: Vec<String> = engine
            .list_annotations(out, 0, 2)
            .unwrap()
            .annotations
            .into_iter()
            .map(|a| a.id)
            .collect();
        assert!(
            !ids.iter().any(|id| id == "pending"),
            "{}: 미저장 연산이 들어가면 안 됩니다: {ids:?}",
            output.display()
        );
        assert_eq!(ids.len(), 1, "저장된 남의 주석만 있습니다");
        engine.close_document(out).unwrap();
    }
    assert_eq!(
        lock_pending(engine, doc),
        1,
        "원래 문서의 미저장 연산은 그대로입니다"
    );
    engine.close_document(doc).unwrap();
}

/// 문서의 미저장 연산 수입니다.
fn lock_pending(engine: &Engine, doc: DocId) -> usize {
    crate::engine::lock(&engine.entry(doc).unwrap().edits).pending_len()
}

/// 제자리 쪽 편집 뒤 같은 경로의 썸네일은 옛 쪽 그림이 아니라 그 번호의 새 쪽을 보여 주는지 확인합니다
/// (크기가 같은 두 쪽을 맞바꿔, 캐시 적중·새로 그리기 모두).
#[test]
fn thumbnails_after_in_place_edit_show_new_page_content() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("thumb-swap.pdf", &test_pdf::linked_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    let side = 120;
    let before: Vec<Vec<u8>> = (0..2)
        .map(|page| engine.render_thumbnail(doc, page, side).unwrap().rgba)
        .collect();
    assert!(before[0] != before[1], "두 쪽 그림이 달라야 시험이 됩니다");
    // 디스크 캐시에 들어갔는지 확인합니다(두 번째 요청은 캐시에서 읽음).
    let old_key = engine.entry(doc).unwrap().thumb_key.clone();
    let thumbs = fixture().dir.join("cache").join("thumbnails");
    assert!(thumbs.join(&old_key).join(format!("0-{side}.jpg")).exists());

    engine
        .apply_page_edits(doc, edit(&[(1, 0), (0, 0), (2, 0), (3, 0)]), None, None)
        .unwrap();
    let new_key = engine.entry(doc).unwrap().thumb_key.clone();
    assert_ne!(
        new_key, old_key,
        "파일 크기·수정 시각이 바뀌어 키가 달라집니다"
    );
    assert!(!thumbs.join(&old_key).exists(), "옛 키의 썸네일은 지웁니다");

    let drawn = engine.render_thumbnail(doc, 0, side).unwrap().rgba;
    assert!(drawn == before[1], "0쪽 썸네일은 옛 1쪽 그림이어야 합니다");
    let cached = engine.render_thumbnail(doc, 0, side).unwrap().rgba;
    // 두 쪽은 글자 하나만 달라 차이가 작으므로, 캐시(JPEG)에서 읽은 그림이 어느 쪽에 가까운지 봅니다.
    let differing = |a: &[u8], b: &[u8]| {
        a.iter()
            .zip(b)
            .filter(|(x, y)| x.abs_diff(**y) > 48)
            .count()
    };
    let (to_new, to_old) = (
        differing(&cached, &before[1]),
        differing(&cached, &before[0]),
    );
    assert!(
        to_new * 4 < to_old,
        "캐시에서 읽어도 새 0쪽(옛 1쪽) 그림이어야 합니다: 새 쪽과 {to_new}, 옛 쪽과 {to_old} 바이트 차이"
    );
    engine.close_document(doc).unwrap();
}

/// 빈 쪽을 맨 앞·가운데·맨 끝에 여러 개 끼우면 결과 쪽 수·크기가 맞고, 원래 쪽의 내용·회전·책갈피·남의
/// 주석이 빈 쪽만큼 밀린 번호로 그대로이며, 빈 쪽만 넣는 편집도 한 번에 쓰고 다시 열어도 같은지 확인합니다.
#[test]
fn blank_pages_insert_at_front_middle_end() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("blanks.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    let foreign = engine.list_annotations(doc, 0, 5).unwrap().annotations;
    fake_annot::take_calls();

    let identity = [(0, 0), (1, 0), (2, 0), (3, 0), (4, 0)];
    let info = engine
        .apply_page_edits(
            doc,
            edit_with(
                &identity,
                &[(7, 100.0, 200.0), (0, 612.0, 792.0), (3, 300.0, 300.0)],
            ),
            None,
            None,
        )
        .unwrap();
    assert_eq!(info.page_count, 8);
    assert_eq!(save_calls(), 1, "불러올 쪽이 없으면 한 번에 씁니다");
    assert!(leftovers(path.parent().unwrap()).is_empty());

    let check = |engine: &Engine, doc: DocId| {
        assert_eq!(
            dims(&engine.page_sizes(doc).unwrap()),
            vec![
                (612.0, 792.0),
                (612.0, 792.0),
                (792.0, 612.0),
                (300.0, 300.0),
                (400.0, 500.0),
                (595.0, 842.0),
                (300.0, 400.0),
                (100.0, 200.0)
            ]
        );
        assert_eq!(
            markers(engine, doc),
            vec!["-", "p0", "p1", "-", "p2", "p3", "-", "-"]
        );
        assert_eq!(rotations(engine, doc), vec![0, 0, 90, 0, 0, 0, 0, 0]);
        for blank in [0, 3, 7] {
            assert_eq!(
                object_count(engine, doc, blank),
                0,
                "{blank}쪽은 빈 쪽입니다"
            );
            let info = engine.page_info(doc, blank).unwrap();
            assert_eq!(info.crop_box, info.media_box);
            assert!(!info.has_text);
        }
        assert_eq!(
            object_count(engine, doc, 6),
            2,
            "원래 4쪽(도형 둘)은 그대로입니다"
        );
        assert_eq!(
            outline_pages(&engine.outline(doc).unwrap()),
            vec![
                ("Chapter 1".to_string(), Some(1)),
                ("1.1 회전 쪽".to_string(), Some(2)),
                ("No target".to_string(), None),
                ("Crop".to_string(), Some(4)),
            ]
        );
        let moved = engine.list_annotations(doc, 0, 8).unwrap().annotations;
        assert_eq!(moved.len(), 1);
        assert_eq!((moved[0].page, moved[0].rect), (1, foreign[0].rect));
    };
    check(engine, doc);
    engine.close_document(doc).unwrap();
    let again = engine.open_document(&path).unwrap().doc_id;
    check(engine, again);
    engine.close_document(again).unwrap();
}

/// 빈 쪽을 옮기기·삭제·회전과 함께 넣으면 옮긴 쪽 검사(지문)가 빈 쪽만큼 밀린 번호로 맞고, 결과가 요청과 같은지
/// 확인합니다(불러올 쪽 3개라 저장을 두 번에 나눔).
#[test]
fn blank_pages_mix_with_move_delete_rotate() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("blanks-mix.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    let foreign = engine.list_annotations(doc, 0, 5).unwrap().annotations;
    fake_annot::take_calls();

    // 결과: 빈 쪽, 2쪽(옮김), 0쪽(+90), 1쪽(+270 → 0), 빈 쪽, 4쪽. 3쪽은 지웁니다.
    let info = engine
        .apply_page_edits(
            doc,
            edit_with(
                &[(2, 0), (0, 90), (1, 270), (4, 0)],
                &[(4, 50.0, 80.0), (0, 200.0, 200.0)],
            ),
            None,
            None,
        )
        .unwrap();
    assert_eq!(info.page_count, 6);
    assert_eq!(save_calls(), 2);
    let check = |engine: &Engine, doc: DocId| {
        assert_eq!(
            dims(&engine.page_sizes(doc).unwrap()),
            vec![
                (200.0, 200.0),
                (400.0, 500.0),
                (792.0, 612.0),
                (612.0, 792.0),
                (50.0, 80.0),
                (300.0, 400.0)
            ]
        );
        assert_eq!(markers(engine, doc), vec!["-", "p2", "p0", "p1", "-", "-"]);
        assert_eq!(rotations(engine, doc), vec![0, 0, 90, 0, 0, 0]);
        assert_eq!(object_count(engine, doc, 4), 0);
        assert_eq!(
            outline_pages(&engine.outline(doc).unwrap()),
            vec![
                ("Chapter 1".to_string(), Some(2)),
                ("1.1 회전 쪽".to_string(), Some(3)),
                ("No target".to_string(), None),
                ("Crop".to_string(), Some(1)),
            ]
        );
        let moved = engine.list_annotations(doc, 0, 6).unwrap().annotations;
        assert_eq!(moved.len(), 1);
        assert_eq!((moved[0].page, moved[0].rect), (2, foreign[0].rect));
    };
    check(engine, doc);
    engine.close_document(doc).unwrap();
    let again = engine.open_document(&path).unwrap().doc_id;
    check(engine, again);
    engine.close_document(again).unwrap();
}

/// 빈 쪽이 쪽 트리 중간 노드에 들어가도 그 노드의 /Rotate·/CropBox 를 물려받지 않고 요청한 크기로 보이는지,
/// 이웃 쪽의 물려받은 속성·자원은 그대로인지 확인합니다.
#[test]
fn blank_pages_do_not_inherit_tree_attributes() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("blanks-nested.pdf", &test_pdf::nested_tree_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_page_edits(
            doc,
            edit_with(&[(2, 0), (0, 0), (1, 0), (3, 0)], &[(2, 500.0, 700.0)]),
            None,
            None,
        )
        .unwrap();
    assert_eq!(markers(engine, doc), vec!["n2", "n0", "-", "n1", "n3"]);
    assert_eq!(
        dims(&engine.page_sizes(doc).unwrap()),
        vec![
            (300.0, 400.0),
            (800.0, 600.0),
            (500.0, 700.0),
            (800.0, 600.0),
            (350.0, 450.0)
        ]
    );
    assert_eq!(rotations(engine, doc), vec![0, 90, 0, 90, 0]);
    for page in [0, 1, 3, 4] {
        let images = engine.with_page(doc, page, |b, _, handle| {
            let count = unsafe { b.FPDFPage_CountObjects(handle) };
            (0..count)
                .filter(|&i| unsafe { b.FPDFPageObj_GetType(b.FPDFPage_GetObject(handle, i)) } == 3)
                .count()
        });
        assert_eq!(images, 1, "{page}쪽 이미지(자원)가 남아야 합니다");
    }
    engine.close_document(doc).unwrap();

    // 루트가 /CropBox 를 물려주는 문서: 빈 쪽은 요청한 크기, 원래 쪽은 물려받은 100×100 그대로입니다.
    let path = copy_of("blanks-cropped.pdf", &test_pdf::cropped_tree_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine
        .apply_page_edits(
            doc,
            edit_with(&[(0, 0), (1, 0)], &[(1, 200.0, 250.0), (3, 120.0, 90.0)]),
            None,
            None,
        )
        .unwrap();
    assert_eq!(
        dims(&engine.page_sizes(doc).unwrap()),
        vec![
            (100.0, 100.0),
            (200.0, 250.0),
            (100.0, 100.0),
            (120.0, 90.0)
        ]
    );
    engine.close_document(doc).unwrap();
}

/// 빈 쪽의 잘못된 자리(범위 밖·중복)와 크기를 `InvalidArgument` 로 거절하고 파일을 바꾸지 않는지,
/// 빈 쪽이 있으면 다른 경로로도 쓸 수 있는지 확인합니다.
#[test]
fn bad_blank_pages_are_rejected_without_writing() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("blanks-bad.pdf", &test_pdf::sample_pdf());
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let identity = [(0, 0), (1, 0), (2, 0), (3, 0), (4, 0)];
    for bad in [
        edit_with(&identity, &[(6, 100.0, 100.0)]),
        edit_with(&identity, &[(2, 100.0, 100.0), (2, 50.0, 50.0)]),
        edit_with(&identity, &[(0, 0.0, 100.0)]),
        edit_with(&identity, &[(0, 100.0, 20_000.0)]),
        edit_with(&[], &[(0, 100.0, 100.0)]),
    ] {
        let error = engine
            .apply_page_edits(doc, bad.clone(), None, None)
            .unwrap_err();
        assert!(
            matches!(error, CoreError::InvalidArgument(_)),
            "{bad:?}: {error:?}"
        );
    }
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(engine.page_sizes(doc).unwrap().len(), 5);

    let target = work("blanks-bad-target.pdf");
    let _ = fs::remove_file(&target);
    let info = engine
        .apply_page_edits(
            doc,
            edit_with(&identity, &[(5, 595.276, 841.89)]),
            Some(&target),
            None,
        )
        .unwrap();
    assert_eq!(info.page_count, 6);
    assert_eq!(fs::read(&path).unwrap(), original, "원본은 그대로입니다");
    assert_eq!(markers(engine, doc), vec!["p0", "p1", "p2", "p3", "-", "-"]);
    // 소수 크기(이웃 쪽 표시 크기를 그대로 쓴 값)도 다시 연 파일에서 0.01pt 안으로 같습니다.
    let blank = engine.page_sizes(doc).unwrap()[5];
    assert!(
        (blank.width - 595.276).abs() < 0.01 && (blank.height - 841.89).abs() < 0.01,
        "{blank:?}"
    );
    engine.close_document(doc).unwrap();
}

/// `page` 쪽에 책갈피와 읽던 자리가 있는 시험용 묶음입니다.
fn state(page: u32) -> DocState {
    DocState {
        bookmarks: vec![Bookmark {
            page,
            label: format!("{page}"),
            created_at: 1,
        }],
        book_page_start: Some(page),
        view: Some(StateView {
            page,
            page_offset: 0.5,
            saved_at: 2,
        }),
    }
}

/// 쪽 편집에 넘긴 묶음은 여러 단계로 나눠 저장해도 마지막 단계에서 한 번만 쓰여 응답과 다시 연 파일에
/// 실리고, 넘기지 않으면 파일의 묶음을 그대로 두되 줄어든 쪽 수에 맞춰 읽는지 확인합니다.
#[test]
fn edit_writes_doc_state_with_the_same_save() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("edit-state.pdf", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    fake_annot::take_calls();

    // 불러올 쪽이 3개라 두 단계로 저장합니다(TEST_TUNING).
    let info = engine
        .apply_page_edits(
            doc,
            edit(&[(2, 0), (0, 90), (1, 270), (4, 0)]),
            None,
            Some(state(3)),
        )
        .unwrap();
    assert_eq!(info.doc_state, Some(state(3)));
    assert_eq!(info.page_count, 4);
    assert_eq!(fake_annot::take_calls(), ["save", "save", "state:3"]);

    // 묶음 없이 마지막 쪽을 지우면 파일의 값은 그대로이고, 읽을 때 쪽 수에 맞춥니다.
    let info = engine
        .apply_page_edits(doc, edit(&[(0, 0), (1, 0), (2, 0)]), None, None)
        .unwrap();
    assert_eq!(fake_annot::take_calls(), ["save"]);
    let fitted = DocState {
        bookmarks: Vec::new(),
        book_page_start: None,
        view: Some(StateView {
            page: 2,
            page_offset: 0.5,
            saved_at: 2,
        }),
    };
    assert_eq!(info.doc_state, Some(fitted.clone()));

    // 바꿀 것이 없는 제자리 편집은 묶음을 넘겨도 쓰지 않고 파일의 묶음을 돌려줍니다.
    let before = fs::read(&path).unwrap();
    let info = engine
        .apply_page_edits(doc, edit(&[(0, 0), (1, 0), (2, 0)]), None, Some(state(0)))
        .unwrap();
    assert_eq!(info.doc_state, Some(fitted.clone()));
    assert_eq!(save_calls(), 0);
    assert_eq!(fs::read(&path).unwrap(), before);
    engine.close_document(doc).unwrap();
    let again = engine.open_document(&path).unwrap();
    assert_eq!(again.doc_state, Some(fitted));
    engine.close_document(again.doc_id).unwrap();
}

/// 묶음 값은 편집 **뒤** 쪽 수(빈 쪽 포함)로 검사하고, 다른 이름으로 적용하면 새 파일에만 쓰는지 확인합니다.
#[test]
fn edit_checks_doc_state_against_result_page_count() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("edit-state-range.pdf", &test_pdf::sample_pdf());
    let target = work("edit-state-range-target.pdf");
    let _ = fs::remove_file(&target);
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;

    let error = engine
        .apply_page_edits(doc, edit(&[(0, 0), (1, 0)]), None, Some(state(2)))
        .unwrap_err();
    assert!(matches!(error, CoreError::InvalidArgument(_)), "{error:?}");
    assert_eq!(fs::read(&path).unwrap(), original);

    let info = engine
        .apply_page_edits(
            doc,
            edit_with(
                &[(0, 0), (1, 0), (2, 0), (3, 0), (4, 0)],
                &[(5, 100.0, 100.0)],
            ),
            Some(&target),
            Some(state(5)),
        )
        .unwrap();
    assert_eq!(info.page_count, 6);
    assert_eq!(info.doc_state, Some(state(5)));
    assert_eq!(fs::read(&path).unwrap(), original);
    engine.close_document(doc).unwrap();
}

/// 미저장이거나 복구를 기다리는 묶음은 옛 쪽 번호를 가리키므로, 저장하거나 버리기 전에는 쪽 편집을
/// 거절하는지 확인합니다.
#[test]
fn edit_is_refused_while_doc_state_is_unsaved() {
    let _serial = serial();
    fake_annot::reset();
    let engine = &fixture().engine;
    let path = copy_of("edit-state-unsaved.pdf", &test_pdf::sample_pdf());
    let original = fs::read(&path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let swap = || edit(&[(1, 0), (0, 0)]);

    engine.set_doc_state(doc, state(1)).unwrap();
    let error = engine
        .apply_page_edits(doc, swap(), None, Some(state(0)))
        .unwrap_err();
    assert!(matches!(error, CoreError::InvalidArgument(_)), "{error:?}");
    assert_eq!(fs::read(&path).unwrap(), original);
    engine.save(doc).unwrap();
    let info = engine
        .apply_page_edits(doc, swap(), None, Some(state(0)))
        .unwrap();
    assert_eq!(info.doc_state, Some(state(0)));

    // 줄어든 쪽 수(2쪽)로 이후의 묶음을 검사합니다.
    assert!(matches!(
        engine.set_doc_state(doc, state(2)),
        Err(CoreError::InvalidArgument(_))
    ));
    engine.close_document(doc).unwrap();
}
