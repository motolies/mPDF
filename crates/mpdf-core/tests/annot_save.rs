//! 주석 연산(`annot::apply_ops`)을 저장 모듈(`save::save_document`)로 증분 저장하는 통합 테스트입니다.
//!
//! M2 최우선 위험: 저장 모듈은 PDFium 증분 출력에서 바뀌지 않은 객체를 빼는 "증분 축소"를 합니다.
//! 텍스트 박스(Stamp)의 서브셋 글꼴(Type0 → CIDFontType2 → FontDescriptor → FontFile2, ToUnicode,
//! CIDToGIDMap)과 각 주석의 외형 스트림처럼 새로 만든 객체가 덧붙인 구간에 빠짐없이 들어가는지,
//! 다시 열었을 때 원래 값으로 읽히는지, 원본 바이트와 남의 주석이 그대로인지 확인합니다.
//!
//! 두 모듈을 `#[path]` 로 포함하는 이유는 `tests/annot.rs` 와 같습니다(PDFium 바인딩은 프로세스당 한 번).

#[path = "../src/annot/mod.rs"]
#[allow(dead_code)]
mod annot;
mod annot_support;
#[path = "../src/save/mod.rs"]
#[allow(dead_code)]
mod save;
#[path = "../src/test_pdf.rs"]
mod test_pdf;

// 포함한 모듈의 `crate::CoreError`, `crate::types` 경로를 맞춥니다.
use mpdf_core::CoreError;
use mpdf_core::types;

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use annot_support::*;
use lopdf::xref::XrefEntry;
use lopdf::{Document, Object, ObjectId};
use types::{AnnotKind, AnnotOp, Annotation, SaveMode};

/// `path` 를 그 자리에 저장합니다(앱의 "저장"과 같은 제자리 저장).
fn save_in_place(path: &Path, ops: &[AnnotOp]) -> Result<save::SaveReport, CoreError> {
    let mut mutate = |b: &dyn pdfium_render::prelude::PdfiumLibraryBindings, doc| {
        annot::apply_ops(b, doc, ops).map(|_| ())
    };
    save::save_document(library().pdfium(), path, path, &mut mutate)
}

/// 파일 끝의 `startxref` 값을 읽습니다.
fn startxref(bytes: &[u8]) -> u64 {
    let tail = &bytes[bytes.len().saturating_sub(64)..];
    let text = String::from_utf8_lossy(tail);
    let after = text.rsplit("startxref").next().unwrap();
    after.split_whitespace().next().unwrap().parse().unwrap()
}

/// 우리 주석 사전에서 참조를 따라가 닿는 모든 객체 번호를 모읍니다(`/P` 쪽 참조는 제외).
fn reachable_from_ours(doc: &Document) -> BTreeSet<ObjectId> {
    let mut seen = BTreeSet::new();
    let mut stack: Vec<ObjectId> = Vec::new();
    for (_, page) in doc.get_pages() {
        let page_dict = doc.get_dictionary(page).unwrap();
        let annots = match page_dict.get(b"Annots") {
            Ok(Object::Array(a)) => a.clone(),
            Ok(Object::Reference(id)) => doc.get_object(*id).unwrap().as_array().unwrap().clone(),
            _ => vec![],
        };
        for o in annots {
            let id = o.as_reference().unwrap();
            if doc.get_dictionary(id).unwrap().has(b"MPDFKind") {
                stack.push(id);
            }
        }
    }
    while let Some(id) = stack.pop() {
        if !seen.insert(id) {
            continue;
        }
        let mut refs = Vec::new();
        collect_refs(doc.get_object(id).unwrap(), &mut refs);
        stack.extend(refs);
    }
    seen
}

/// 객체 안의 참조를 모읍니다(쪽·부모로 거슬러 올라가는 키는 따라가지 않습니다).
fn collect_refs(o: &Object, out: &mut Vec<ObjectId>) {
    match o {
        Object::Reference(id) => out.push(*id),
        Object::Array(a) => a.iter().for_each(|x| collect_refs(x, out)),
        Object::Dictionary(d) => d
            .iter()
            .filter(|(k, _)| !matches!(k.as_slice(), b"P" | b"Parent"))
            .for_each(|(_, v)| collect_refs(v, out)),
        Object::Stream(s) => collect_refs(&Object::Dictionary(s.dict.clone()), out),
        _ => {}
    }
}

/// 객체들이 모두 원본 길이 뒤(덧붙인 구간)에 있고, 그 위치가 실제로 `N G obj` 로 시작하는지 확인합니다.
fn assert_in_appended_section(
    path: &Path,
    doc: &Document,
    ids: &BTreeSet<ObjectId>,
    original_len: u64,
) {
    let bytes = fs::read(path).unwrap();
    for id in ids {
        match doc.reference_table.get(id.0) {
            Some(XrefEntry::Normal { offset, .. }) => {
                let offset = *offset as usize;
                assert!(
                    offset as u64 >= original_len,
                    "객체 {id:?} 가 덧붙인 구간이 아니라 원본({original_len}B) 안 {offset} 에 있습니다"
                );
                let head = String::from_utf8_lossy(&bytes[offset..(offset + 24).min(bytes.len())]);
                assert!(
                    head.starts_with(&format!("{} {} obj", id.0, id.1)),
                    "객체 {id:?} 위치가 틀립니다: {head:?}"
                );
            }
            other => panic!("객체 {id:?} 의 교차 참조가 일반 항목이 아닙니다: {other:?}"),
        }
        // 스트림은 풀 수 있어야 합니다(글꼴 프로그램, ToUnicode, CIDToGIDMap, 외형).
        if let Object::Stream(s) = doc.get_object(*id).unwrap() {
            let has_filter = s.dict.has(b"Filter");
            let data = if has_filter {
                s.decompressed_content().unwrap()
            } else {
                s.content.clone()
            };
            assert!(
                !data.is_empty() || !has_filter,
                "객체 {id:?} 스트림을 풀지 못했습니다"
            );
        }
    }
}

/// 텍스트 박스 외형의 글꼴 사슬(Type0 → CIDFontType2 → FontFile2, ToUnicode, CIDToGIDMap)을 찾아 돌려줍니다.
fn font_chain(doc: &Document, nm: &str) -> Vec<ObjectId> {
    let page = *doc.get_pages().get(&1).unwrap();
    let annot = doc
        .get_page_annotations(page)
        .unwrap()
        .into_iter()
        .find(|d| {
            d.get(b"NM")
                .ok()
                .and_then(|o| lopdf::decode_text_string(o).ok())
                .as_deref()
                == Some(nm)
        })
        .expect("텍스트 박스를 찾아야 합니다");
    let ap = annot
        .get(b"AP")
        .unwrap()
        .as_dict()
        .unwrap()
        .get(b"N")
        .unwrap()
        .as_reference()
        .unwrap();
    let res = doc
        .get_object(ap)
        .unwrap()
        .as_stream()
        .unwrap()
        .dict
        .get(b"Resources")
        .unwrap();
    let res = match res {
        Object::Reference(id) => doc.get_dictionary(*id).unwrap(),
        Object::Dictionary(d) => d,
        _ => panic!(),
    };
    let fonts = match res.get(b"Font").unwrap() {
        Object::Reference(id) => doc.get_dictionary(*id).unwrap(),
        Object::Dictionary(d) => d,
        _ => panic!(),
    };
    let (_, type0) = fonts.iter().next().expect("글꼴 하나");
    let type0_id = type0.as_reference().unwrap();
    let type0 = doc.get_dictionary(type0_id).unwrap();
    assert_eq!(type0.get(b"Subtype").unwrap().as_name().unwrap(), b"Type0");
    let to_unicode = type0.get(b"ToUnicode").unwrap().as_reference().unwrap();
    let cid_id = type0.get(b"DescendantFonts").unwrap().as_array().unwrap()[0]
        .as_reference()
        .unwrap();
    let cid = doc.get_dictionary(cid_id).unwrap();
    assert_eq!(
        cid.get(b"Subtype").unwrap().as_name().unwrap(),
        b"CIDFontType2"
    );
    let map = cid.get(b"CIDToGIDMap").unwrap().as_reference().unwrap();
    let desc_id = cid.get(b"FontDescriptor").unwrap().as_reference().unwrap();
    let file = doc
        .get_dictionary(desc_id)
        .unwrap()
        .get(b"FontFile2")
        .unwrap()
        .as_reference()
        .unwrap();
    vec![type0_id, to_unicode, cid_id, map, desc_id, file]
}

/// 11종을 증분 저장 → 다시 열어 확인 → 텍스트 박스 재편집·삭제를 다시 증분 저장 → 확인.
#[test]
fn incremental_save_keeps_all_new_objects() {
    let _guard = serial();
    let dir = workdir("incremental");
    let doc_path = dir.join("doc.pdf");
    fs::write(&doc_path, foreign_fixture()).unwrap();
    let original = fs::read(&doc_path).unwrap();
    let foreign_before: Vec<String> = page0_dicts(&doc_path)
        .into_iter()
        .filter(|(o, _)| !o)
        .map(|(_, s)| s)
        .collect();

    // 1차: 11종 생성.
    let created = eleven();
    let ops: Vec<AnnotOp> = created
        .iter()
        .cloned()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    let report = save_in_place(&doc_path, &ops).unwrap();
    assert_eq!(
        report.mode,
        SaveMode::Incremental,
        "증분으로 저장돼야 합니다"
    );
    let first = fs::read(&doc_path).unwrap();
    assert!(
        first.starts_with(&original),
        "원본 바이트가 그대로 앞에 있어야 합니다"
    );
    assert_eq!(report.appended, (first.len() - original.len()) as u64);
    save::check_last_section(&doc_path, Some(startxref(&original)))
        .expect("덧붙인 구간 교차 참조 검사");

    let ldoc = Document::load(&doc_path).unwrap();
    let ids = reachable_from_ours(&ldoc);
    let chain = font_chain(&ldoc, "mpdf-text-1");
    assert!(chain.iter().all(|id| ids.contains(id)));
    assert_in_appended_section(&doc_path, &ldoc, &ids, original.len() as u64);
    eprintln!(
        "1차 증분: {}B 덧붙임, 우리 주석에서 닿는 객체 {}개(글꼴 사슬 {}개) 모두 덧붙인 구간에 있음",
        report.appended,
        ids.len(),
        chain.len()
    );

    let doc = RawDoc::open(&doc_path);
    let got = ours(&read(&doc, 0));
    drop(doc);
    let want = sorted(created.clone());
    assert_eq!(got.len(), 11);
    for (g, w) in got.iter().zip(&want) {
        assert_same(g, w);
    }
    assert_ours_have_ap(&doc_path);
    assert_no_pdfium_generated_ap(&doc_path);
    assert_no_external_changes(&doc_path, 0);

    // 2차: 텍스트 박스 한글 재편집 + 메모 삭제 + 사각형 수정.
    let mut text = created
        .iter()
        .find(|a| a.kind == AnnotKind::FreeText)
        .unwrap()
        .clone();
    text.text_lines = vec!["두 번째 저장 한글 ㄱㄴㄷ".into(), "Second save".into()];
    text.contents = text.text_lines.join("\n");
    let mut square = created
        .iter()
        .find(|a| a.kind == AnnotKind::Square)
        .unwrap()
        .clone();
    square.style.color = "#00aa00".into();
    let ops = vec![
        AnnotOp::Update {
            annotation: text.clone(),
        },
        AnnotOp::Update {
            annotation: square.clone(),
        },
        AnnotOp::Delete {
            id: "mpdf-note-1".into(),
            page: 0,
        },
    ];
    let report = save_in_place(&doc_path, &ops).unwrap();
    assert_eq!(report.mode, SaveMode::Incremental);
    let second = fs::read(&doc_path).unwrap();
    assert!(
        second.starts_with(&first),
        "1차 저장 바이트가 그대로 앞에 있어야 합니다"
    );
    save::check_last_section(&doc_path, Some(startxref(&first))).expect("2차 구간 교차 참조 검사");

    let ldoc = Document::load(&doc_path).unwrap();
    let chain = font_chain(&ldoc, "mpdf-text-1");
    assert_in_appended_section(
        &doc_path,
        &ldoc,
        &chain.iter().copied().collect(),
        first.len() as u64,
    );
    eprintln!(
        "2차 증분: {}B 덧붙임(텍스트 박스 새 글꼴 사슬 포함)",
        report.appended
    );

    let doc = RawDoc::open(&doc_path);
    let got = ours(&read(&doc, 0));
    drop(doc);
    let want: Vec<Annotation> = sorted(
        created
            .into_iter()
            .filter(|a| a.id != "mpdf-note-1")
            .map(|a| match a.kind {
                AnnotKind::FreeText => text.clone(),
                AnnotKind::Square => square.clone(),
                _ => a,
            })
            .collect(),
    );
    assert_eq!(got.len(), 10);
    assert_no_external_changes(&doc_path, 0);
    for (g, w) in got.iter().zip(&want) {
        assert_same(g, w);
    }

    // 남의 주석은 두 번의 증분 저장 뒤에도 그대로입니다.
    let foreign_after: Vec<String> = page0_dicts(&doc_path)
        .into_iter()
        .filter(|(o, _)| !o)
        .map(|(_, s)| s)
        .collect();
    assert_eq!(foreign_after, foreign_before);

    // 다른 뷰어 확인용 사본(MPDF_ANNOT_OUT 이 있으면 그 폴더에 남깁니다).
    if let Some(out) = std::env::var_os("MPDF_ANNOT_OUT") {
        let out = Path::new(&out);
        fs::create_dir_all(out).unwrap();
        fs::write(out.join("m2_incremental_1.pdf"), &first).unwrap();
        fs::write(out.join("m2_incremental_2.pdf"), &second).unwrap();
    }
}

/// 측정에 쓸 원본(`MPDF_ANNOT_BOOK`)과 사본 폴더(`MPDF_ANNOT_WORK`, 기본 `target/tmp/measure/m2-annot`)입니다.
/// 원본을 주지 않으면 건너뛴다는 안내를 찍고 `None` 을 돌려줍니다.
fn measure_paths() -> Option<(String, PathBuf)> {
    let Ok(book) = std::env::var("MPDF_ANNOT_BOOK") else {
        println!("[measure] 건너뜀: MPDF_ANNOT_BOOK 없음");
        return None;
    };
    let work = std::env::var("MPDF_ANNOT_WORK").map_or_else(
        |_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp/measure/m2-annot"),
        PathBuf::from,
    );
    fs::create_dir_all(&work).unwrap();
    Some((book, work))
}

/// [측정, `#[ignore]`] 실제 대용량 스캔 책 사본에 11종을 증분 저장하고 덧붙인 크기·시간을 잽니다.
///
/// ```text
/// MPDF_ANNOT_BOOK=<원본 경로> MPDF_ANNOT_WORK=<사본 폴더> \
///   cargo test --release -p mpdf-core --test annot_save measure_book -- --ignored --nocapture
/// ```
/// 원본은 읽기만 합니다(같은 볼륨이면 복제로 사본을 만듭니다).
#[test]
#[ignore]
fn measure_book_incremental() {
    let _guard = serial();
    let Some((book, work)) = measure_paths() else {
        return;
    };
    let copy = work.join("book-copy.pdf");
    let _ = fs::remove_file(&copy);
    fs::copy(&book, &copy).unwrap();
    let original_len = fs::metadata(&copy).unwrap().len();

    let ops: Vec<AnnotOp> = eleven()
        .into_iter()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    let t = std::time::Instant::now();
    let report = save_in_place(&copy, &ops).unwrap();
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    eprintln!(
        "책 사본 {original_len}B: 11종 저장 {:?}, {}B 덧붙임, {ms:.0}ms",
        report.mode, report.appended
    );
    let doc = RawDoc::open(&copy);
    let got = ours(&read(&doc, 0));
    drop(doc);
    assert_eq!(got.len(), 11);
    for (g, w) in got.iter().zip(&sorted(eleven())) {
        assert_same(g, w);
    }
    let _ = fs::remove_file(&copy);
}

/// [측정, `#[ignore]`] 실제 스캔 책 사본의 앞 N쪽(기본 10)에 같은 종류 주석을 하나씩 넣어 증분 저장합니다.
/// 형광펜(저장 핸들에서 쪽 렌더)과 밑줄(렌더 없음)의 시간·덧붙임 크기를 비교하는 데 씁니다.
///
/// ```text
/// MPDF_ANNOT_BOOK=<원본 경로> MPDF_ANNOT_KIND=highlight|underline MPDF_ANNOT_PAGES=10 \
///   cargo test --release -p mpdf-core --test annot_save measure_book_pages -- --ignored --nocapture
/// ```
#[test]
#[ignore]
fn measure_book_pages() {
    let _guard = serial();
    let Some((book, work)) = measure_paths() else {
        return;
    };
    let kind = match std::env::var("MPDF_ANNOT_KIND").as_deref() {
        Ok("underline") => AnnotKind::Underline,
        _ => AnnotKind::Highlight,
    };
    let pages: u32 = std::env::var("MPDF_ANNOT_PAGES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(10);
    let copy = work.join("book-copy-pages.pdf");
    let _ = fs::remove_file(&copy);
    fs::copy(&book, &copy).unwrap();
    let original_len = fs::metadata(&copy).unwrap().len();

    let template = eleven().into_iter().find(|a| a.kind == kind).unwrap();
    let quad = types::PdfRect {
        left: 72.0,
        bottom: 400.0,
        right: 300.0,
        top: 420.0,
    };
    let made: Vec<Annotation> = (0..pages)
        .map(|page| {
            let mut a = template.clone();
            a.id = format!("measure-{page}");
            a.page = page;
            a.quads = vec![quad];
            a.rect = quad;
            a
        })
        .collect();
    let ops: Vec<AnnotOp> = made
        .iter()
        .cloned()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    let t = std::time::Instant::now();
    let report = save_in_place(&copy, &ops).unwrap();
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    eprintln!(
        "책 사본 {original_len}B: {kind:?} {pages}쪽 저장 {:?}, {}B 덧붙임, {ms:.0}ms",
        report.mode, report.appended
    );
    let doc = RawDoc::open(&copy);
    for a in &made {
        let got = ours(&read(&doc, a.page));
        assert_eq!(got.len(), 1);
        assert_same(&got[0], a);
    }
    drop(doc);
    let _ = fs::remove_file(&copy);
}
