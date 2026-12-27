//! 쪽 작업(M3)이 실제 `annot`·`save` 모듈까지 거쳐 주석을 보존하는지 확인하는 통합 테스트입니다(공개 API).
//!
//! 스펙 7절 위험: 쪽 편집·나누기·합치기 뒤에도 mPDF 주석 12종(id·`/MPDFSeal` 포함)과 남의 주석이 그대로
//! 다시 읽혀야 하고, 회전한 쪽에서도 위치가 맞아야 합니다. "새 엔진으로 다시 읽기"는 이 테스트 바이너리를
//! 자식 프로세스로 다시 실행해 `child_step` 만 돌리는 방식입니다(PDFium 바인딩은 프로세스당 한 번).
//! PDFKit 렌더 비교(`pdfkit_renders_edited_and_exported_pages`)는 swiftc 가 필요해 `#[ignore]` 입니다.

mod kinds_support;
#[path = "../src/test_pdf.rs"]
mod test_pdf;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, MutexGuard, OnceLock};

use kinds_support::{all_kinds, assert_same, list_all};
use mpdf_core::types::{
    AnnotOp, Annotation, BlankPage, PageEdit, PageEditEntry, PageRange, PdfRect,
};
use mpdf_core::{Engine, dev_library_path};
use serde::{Deserialize, Serialize};

/// 자식 프로세스 단계 이름을 넘기는 환경 변수입니다.
const STEP: &str = "MPDF_PAGES_CHILD_STEP";

/// 함께 쓰는 엔진과 작업 폴더입니다.
struct Fixture {
    engine: Engine,
    dir: PathBuf,
}

/// 엔진을 처음 한 번 띄웁니다. 자식 프로세스는 부모가 만든 폴더를 지우지 않습니다.
fn fixture() -> &'static Fixture {
    static FIXTURE: OnceLock<Fixture> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("mpdf-core-pages");
        if std::env::var_os(STEP).is_none() {
            let _ = fs::remove_dir_all(&dir);
        }
        fs::create_dir_all(&dir).unwrap();
        let libs = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs");
        let engine = Engine::start(
            dev_library_path(libs).unwrap(),
            dir.join("cache"),
            dir.join("data"),
        )
        .expect("엔진을 시작할 수 있어야 합니다");
        Fixture { engine, dir }
    })
}

/// 부모 쪽 테스트를 하나씩 돌립니다.
fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// 자식 프로세스가 돌려주는 결과입니다.
#[derive(Debug, Default, Serialize, Deserialize)]
struct ChildReport {
    page_count: u32,
    rotations: Vec<u16>,
    annotations: Vec<Annotation>,
}

/// 자식 프로세스로 파일을 새 엔진에서 열어 쪽 회전과 모든 주석을 읽습니다.
fn reopen(pdf: &Path) -> ChildReport {
    let out = pdf.with_extension("child.json");
    let _ = fs::remove_file(&out);
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "child_step",
            "--exact",
            "--ignored",
            "--nocapture",
            "--test-threads",
            "1",
        ])
        .env(STEP, "list")
        .env("MPDF_PAGES_CHILD_PDF", pdf)
        .env("MPDF_PAGES_CHILD_OUT", &out)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "자식 단계 실패:\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&fs::read(&out).unwrap()).unwrap()
}

/// 자식 프로세스 단계입니다. 부모 테스트가 환경 변수와 함께 실행할 때만 동작합니다.
#[test]
#[ignore = "pages 통합 테스트가 자식 프로세스로 실행합니다"]
fn child_step() {
    if std::env::var(STEP).is_err() {
        return;
    }
    let pdf = PathBuf::from(std::env::var("MPDF_PAGES_CHILD_PDF").unwrap());
    let engine = &fixture().engine;
    let info = engine.open_document(&pdf).unwrap();
    let doc = info.doc_id;
    let report = ChildReport {
        page_count: info.page_count,
        rotations: (0..info.page_count)
            .map(|page| engine.page_info(doc, page).unwrap().rotation)
            .collect(),
        annotations: list_all(engine, doc),
    };
    engine.close_document(doc).unwrap();
    fs::write(
        std::env::var("MPDF_PAGES_CHILD_OUT").unwrap(),
        serde_json::to_vec(&report).unwrap(),
    )
    .unwrap();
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

/// 시험 문서(sample_pdf)에 주석 12종을 저장한 파일을 만들고 (경로, 저장한 주석)을 돌려줍니다.
fn annotated(name: &str) -> (PathBuf, Vec<Annotation>) {
    let engine = &fixture().engine;
    let path = fixture().dir.join(name);
    fs::write(&path, test_pdf::sample_pdf()).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let created = all_kinds();
    let ops = created
        .iter()
        .cloned()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    engine.apply_annotation_ops(doc, ops).unwrap();
    assert_eq!(
        engine.save(doc).unwrap().applied_ops as usize,
        created.len()
    );
    engine.close_document(doc).unwrap();
    (path, created)
}

/// 주석의 쪽 번호를 `(옛 쪽, 새 쪽)` 대응으로 바꿉니다. 대응에 없는 쪽의 주석은 뺍니다.
fn remap(list: &[Annotation], map: &[(u32, u32)]) -> Vec<Annotation> {
    list.iter()
        .filter_map(|a| {
            let (_, new) = map.iter().find(|(old, _)| *old == a.page)?;
            let mut moved = a.clone();
            moved.page = *new;
            Some(moved)
        })
        .collect()
}

/// 남의 주석의 (쪽, 사각형) 목록입니다.
fn foreign(list: &[Annotation]) -> Vec<(u32, PdfRect)> {
    list.iter()
        .filter(|a| a.foreign)
        .map(|a| (a.page, a.rect))
        .collect()
}

/// PDF 문자열 값을 글자로 바꿉니다(UTF-16BE 표지가 있으면 UTF-16, 아니면 바이트 그대로).
fn pdf_text(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_be_bytes(*pair))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        bytes.iter().map(|&b| b as char).collect()
    }
}

/// 파일 안 우리 주석(`/MPDFKind`)을 lopdf 로 읽어 `/NM` → (쪽 번호, `/MPDFSeal` 이 있는지) 로 모읍니다.
fn sealed_ids(path: &Path) -> BTreeMap<String, (u32, bool)> {
    let doc = lopdf::Document::load(path).unwrap();
    let mut found = BTreeMap::new();
    for (number, page) in doc.get_pages() {
        for annot in doc.get_page_annotations(page).unwrap_or_default() {
            if !annot.has(b"MPDFKind") {
                continue;
            }
            let id = pdf_text(annot.get(b"NM").unwrap().as_str().unwrap());
            found.insert(id, (number - 1, annot.has(b"MPDFSeal")));
        }
    }
    found
}

/// 기대 주석의 id → (쪽, 봉인 있음) 입니다.
fn expected_seals(list: &[Annotation]) -> BTreeMap<String, (u32, bool)> {
    list.iter()
        .filter(|a| !a.foreign)
        .map(|a| (a.id.clone(), (a.page, true)))
        .collect()
}

/// 제자리 쪽 편집(순서·회전·그대로) → 추출 → 나누기 → 합치기를 거쳐도, 새 엔진에서 다시 읽은 우리 주석
/// 12종이 쪽 번호만 바뀌고 모든 값(id 포함)이 그대로이며 `/MPDFSeal` 이 남고, 남의 주석과 쪽 회전도
/// 맞는지 확인합니다.
#[test]
fn annotations_survive_edit_extract_split_merge() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let (path, created) = annotated("survive.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    let original_foreign = foreign(&list_all(engine, doc));
    assert_eq!(original_foreign.len(), 1);

    // 결과: 2쪽, 1쪽(+90 → 180), 0쪽(+270), 4쪽, 3쪽
    engine
        .apply_page_edits(
            doc,
            edit(&[(2, 0), (1, 90), (0, 270), (4, 0), (3, 0)]),
            None,
            None,
        )
        .unwrap();
    let after = remap(&created, &[(2, 0), (1, 1), (0, 2), (4, 3), (3, 4)]);
    assert_same("쪽 편집 직후", &after, &list_all(engine, doc));
    let rotations = vec![0, 180, 270, 0, 0];
    let edited = reopen(&path);
    assert_same("쪽 편집 후 새 엔진", &after, &edited.annotations);
    assert_eq!(edited.rotations, rotations);
    assert_eq!(
        foreign(&edited.annotations),
        vec![(2, original_foreign[0].1)]
    );
    assert_eq!(sealed_ids(&path), expected_seals(&after));

    // 추출: 편집한 문서의 2쪽(원래 0쪽, 270도), 1쪽(원래 1쪽, 180도)
    let extracted = f.dir.join("survive-extract.pdf");
    let written = engine
        .extract_pages(
            doc,
            vec![
                PageRange { first: 2, last: 2 },
                PageRange { first: 1, last: 1 },
            ],
            &extracted,
        )
        .unwrap();
    assert_eq!(written, 2);
    let expected = remap(&after, &[(2, 0), (1, 1)]);
    let report = reopen(&extracted);
    assert_same("추출", &expected, &report.annotations);
    assert_eq!(report.rotations, vec![270, 180]);
    assert_eq!(
        foreign(&report.annotations),
        vec![(0, original_foreign[0].1)]
    );
    assert_eq!(sealed_ids(&extracted), expected_seals(&expected));

    // 나누기: 2쪽씩(0-1, 2-3, 4)
    let split_dir = f.dir.join("survive-split");
    fs::create_dir_all(&split_dir).unwrap();
    let parts = engine.split_every(doc, 2, &split_dir, "part").unwrap();
    assert_eq!(parts.len(), 3);
    let part_maps: [&[(u32, u32)]; 3] = [&[(0, 0), (1, 1)], &[(2, 0), (3, 1)], &[(4, 0)]];
    let part_rotations = [vec![0, 180], vec![270, 0], vec![0]];
    for ((part, map), rotations) in parts.iter().zip(part_maps).zip(part_rotations) {
        let expected = remap(&after, map);
        let report = reopen(part);
        assert_same(
            &format!("나누기 {}", part.display()),
            &expected,
            &report.annotations,
        );
        assert_eq!(report.rotations, rotations);
        assert_eq!(sealed_ids(part), expected_seals(&expected));
    }

    // 합치기: 나눈 파일을 다시 이으면 편집한 문서와 같습니다.
    let merged = f.dir.join("survive-merged.pdf");
    assert_eq!(engine.merge_files(parts.clone(), &merged).unwrap(), 5);
    let report = reopen(&merged);
    assert_same("합치기", &after, &report.annotations);
    assert_eq!(report.rotations, rotations);
    assert_eq!(
        foreign(&report.annotations),
        vec![(2, original_foreign[0].1)]
    );
    assert_eq!(sealed_ids(&merged), expected_seals(&after));
    engine.close_document(doc).unwrap();
}

/// 빈 쪽을 맨 앞·가운데·맨 끝에 끼우며 순서·회전도 바꾸면, 새 엔진에서 다시 읽은 우리 주석 12종이 밀린 쪽
/// 번호로 모든 값이 그대로이고 `/MPDFSeal` 과 남의 주석·쪽 회전도 맞는지 확인합니다.
#[test]
fn annotations_survive_blank_page_insertion() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let (path, created) = annotated("blanks.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    let original_foreign = foreign(&list_all(engine, doc));

    // 결과: 빈 쪽, 2쪽, 1쪽(+90 → 180), 빈 쪽, 0쪽(+270), 4쪽, 3쪽, 빈 쪽
    let mut change = edit(&[(2, 0), (1, 90), (0, 270), (4, 0), (3, 0)]);
    change.blanks = [(0, 612.0, 792.0), (3, 300.0, 400.0), (7, 100.0, 100.0)]
        .into_iter()
        .map(|(index, width, height)| BlankPage {
            index,
            width,
            height,
        })
        .collect();
    let info = engine.apply_page_edits(doc, change, None, None).unwrap();
    assert_eq!(info.page_count, 8);
    let after = remap(&created, &[(2, 1), (1, 2), (0, 4), (4, 5), (3, 6)]);
    assert_same("빈 쪽 끼운 직후", &after, &list_all(engine, doc));
    let reopened = reopen(&path);
    assert_eq!(reopened.page_count, 8);
    assert_same("빈 쪽 끼운 뒤 새 엔진", &after, &reopened.annotations);
    assert_eq!(reopened.rotations, vec![0, 0, 180, 0, 270, 0, 0, 0]);
    assert_eq!(
        foreign(&reopened.annotations),
        vec![(4, original_foreign[0].1)]
    );
    assert_eq!(sealed_ids(&path), expected_seals(&after));
    engine.close_document(doc).unwrap();
}

/// 다른 경로로 쪽 편집(지우기 포함)하면 원본 파일은 바이트 그대로이고, 새 파일에서 지운 쪽의 주석만
/// 빠지는지 확인합니다. 저장 모듈의 증분 저장 경로(원본 복제 + 덧붙임)를 거칩니다.
#[test]
fn edit_to_new_file_keeps_original_bytes() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let (path, created) = annotated("to-target.pdf");
    let original = fs::read(&path).unwrap();
    let target = f.dir.join("to-target-out.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    let info = engine
        .apply_page_edits(
            doc,
            edit(&[(1, 0), (2, 0), (3, 0), (4, 0)]),
            Some(&target),
            None,
        )
        .unwrap();
    assert_eq!(info.page_count, 4);
    assert_eq!(fs::read(&path).unwrap(), original);
    let target_bytes = fs::read(&target).unwrap();
    assert!(
        target_bytes.starts_with(&original),
        "증분 저장이면 새 파일 앞부분이 원본과 같습니다"
    );
    let expected = remap(&created, &[(1, 0)]);
    assert_same("지운 뒤", &expected, &list_all(engine, doc));
    assert_same("지운 뒤 새 엔진", &expected, &reopen(&target).annotations);
    engine.close_document(doc).unwrap();
}

/// lopdf 로 읽은 링크 주석의 대상 쪽 번호(0부터)입니다. 대상이 없으면 `None` 입니다.
fn link_targets(path: &Path) -> Vec<Vec<Option<u32>>> {
    let doc = lopdf::Document::load(path).unwrap();
    let pages = doc.get_pages();
    let number_of = |id: lopdf::ObjectId| pages.iter().find(|(_, p)| **p == id).map(|(n, _)| n - 1);
    pages
        .values()
        .map(|&page| {
            doc.get_page_annotations(page)
                .unwrap_or_default()
                .into_iter()
                .filter(|a| a.get(b"Subtype").ok().and_then(|s| s.as_name().ok()) == Some(b"Link"))
                .filter(|a| {
                    // URI 링크는 빼고 봅니다.
                    a.get(b"A")
                        .ok()
                        .and_then(|action| action.as_dict().ok())
                        .is_none_or(|action| !action.has(b"URI"))
                })
                .map(|a| {
                    let dest = a.get(b"Dest").ok().or_else(|| {
                        a.get(b"A")
                            .ok()
                            .and_then(|action| action.as_dict().ok())
                            .and_then(|action| action.get(b"D").ok())
                    })?;
                    let target = dest.as_array().ok()?.first()?.as_reference().ok()?;
                    number_of(target)
                })
                .collect()
        })
        .collect()
}

/// 실제 묶음 기준(한 번에 가져오기)으로 추출하면 이미 가져온 쪽으로 가는(뒤로 가는) 링크는 새 쪽을
/// 가리키고, 아직 가져오지 않았거나 넣지 않은 쪽으로 가는 링크는 대상이 지워지는지(다른 문서의 객체를
/// 가리키지 않음) 확인합니다.
#[test]
fn extract_keeps_backward_links_within_one_import() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("links.pdf");
    fs::write(&path, test_pdf::linked_pdf()).unwrap();
    assert_eq!(
        link_targets(&path),
        vec![vec![Some(2)], vec![], vec![Some(0)], vec![Some(1)]]
    );
    let doc = engine.open_document(&path).unwrap().doc_id;
    let all = f.dir.join("links-all.pdf");
    engine
        .extract_pages(doc, vec![PageRange { first: 0, last: 3 }], &all)
        .unwrap();
    assert_eq!(
        link_targets(&all),
        vec![vec![None], vec![], vec![Some(0)], vec![Some(1)]],
        "앞으로 가는 0→2 링크만 대상을 잃습니다"
    );
    let some = f.dir.join("links-some.pdf");
    engine
        .extract_pages(
            doc,
            vec![
                PageRange { first: 1, last: 1 },
                PageRange { first: 3, last: 3 },
            ],
            &some,
        )
        .unwrap();
    assert_eq!(link_targets(&some), vec![vec![], vec![Some(0)]]);
    engine.close_document(doc).unwrap();
}

/// 위 행부터인 RGBA 그림을 시계 방향으로 90도 돌립니다.
fn rotate_cw(rgba: &[u8], width: usize, height: usize) -> Vec<u8> {
    let mut out = vec![0_u8; rgba.len()];
    // 결과는 너비 height, 높이 width 입니다. 결과 (x, y) ← 원본 (y, height - 1 - x)
    for y in 0..width {
        for x in 0..height {
            let from = ((height - 1 - x) * width + y) * 4;
            let to = (y * height + x) * 4;
            out[to..to + 4].copy_from_slice(&rgba[from..from + 4]);
        }
    }
    out
}

/// 두 그림에서 한 채널이라도 48 넘게 다른 픽셀의 비율입니다.
fn differing(a: &[u8], b: &[u8]) -> f64 {
    assert_eq!(a.len(), b.len(), "그림 크기가 같아야 합니다");
    let pixels = a.len() / 4;
    let bad = a
        .as_chunks::<4>()
        .0
        .iter()
        .zip(b.as_chunks::<4>().0)
        .filter(|(p, q)| (0..3).any(|c| p[c].abs_diff(q[c]) > 48))
        .count();
    bad as f64 / pixels as f64
}

/// PDFKit 으로 그린 쪽 하나입니다.
struct Rendered {
    width: usize,
    height: usize,
    /// 위 행부터인 RGBA
    rgba: Vec<u8>,
    /// PDFKit 이 본 주석 수
    annots: usize,
}

/// PDFKit 으로 쪽들을 그려 쪽마다 돌려줍니다.
fn pdfkit_render(tool: &Path, pdf: &Path, pages: &[u32]) -> Vec<Rendered> {
    let out = pdf.with_extension("pdfkit");
    let _ = fs::remove_dir_all(&out);
    fs::create_dir_all(&out).unwrap();
    let output = Command::new(tool)
        .arg(pdf)
        .arg(&out)
        .args(pages.iter().map(|p| p.to_string()))
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    assert!(output.status.success(), "PDFKit 렌더 실패: {stdout}");
    let json: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    json["pages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|page| {
            let index = page["page"].as_u64().unwrap();
            let width = page["width"].as_u64().unwrap() as usize;
            let height = page["height"].as_u64().unwrap() as usize;
            let rgba = fs::read(out.join(format!("p{index}.rgba"))).unwrap();
            let annots = page["annotations"].as_array().unwrap().len();
            Rendered {
                width,
                height,
                rgba,
                annots,
            }
        })
        .collect()
}

/// PDFKit 렌더 비교(macOS, swiftc 필요): 쪽 편집·추출·합치기 결과의 쪽을 PDFKit 으로 그리면 원래 쪽을
/// 더한 각도만큼 돌린 그림과 같고(회전한 쪽에서도 주석 위치가 맞음), PDFKit 이 보는 주석 수도 같은지
/// 확인합니다. 먼저 PDFKit 이 우리 주석을 실제로 그리는지(주석 없는 쪽과 다름) 확인합니다.
///
/// 남는 차이(실측 0.1~0.4%)는 회전해 그릴 때 달라지는 글자 가장자리(쪽 글자와 텍스트 박스의 한글)뿐입니다
/// (2026-12-24, 40px 칸별 차이 위치로 확인). 주석이 엉뚱한 곳에 그려지면 주석 그림 차이(약 2%)의 두 배가 납니다.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "swiftc 로 PDFKit 검증기를 빌드합니다"]
fn pdfkit_renders_edited_and_exported_pages() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let tool = f.dir.join("pdfkit-render");
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/pages_support/pdfkit-render.swift");
    assert!(
        Command::new("swiftc")
            .args(["-O", "-o"])
            .arg(&tool)
            .arg(&script)
            .status()
            .unwrap()
            .success()
    );
    let plain = f.dir.join("pdfkit-plain.pdf");
    fs::write(&plain, test_pdf::sample_pdf()).unwrap();
    let (baseline, _) = annotated("pdfkit-base.pdf");
    let edited = f.dir.join("pdfkit-edited.pdf");
    let doc = engine.open_document(&baseline).unwrap().doc_id;
    engine
        .apply_page_edits(doc, edit(&[(2, 0), (1, 90), (0, 270)]), Some(&edited), None)
        .unwrap();
    let extracted = f.dir.join("pdfkit-extract.pdf");
    engine
        .extract_pages(doc, vec![PageRange { first: 1, last: 2 }], &extracted)
        .unwrap();
    engine.close_document(doc).unwrap();
    let merged = f.dir.join("pdfkit-merged.pdf");
    engine
        .merge_files(vec![plain.clone(), edited.clone()], &merged)
        .unwrap();

    let none = pdfkit_render(&tool, &plain, &[0]);
    let base = pdfkit_render(&tool, &baseline, &[0, 1]);
    let after = pdfkit_render(&tool, &edited, &[1, 2]);
    let out = pdfkit_render(&tool, &extracted, &[0, 1]);
    let joined = pdfkit_render(&tool, &merged, &[6, 7]);

    let drawn = differing(&none[0].rgba, &base[0].rgba);
    println!("[pages] PDFKit 우리 주석 그림 차이 {:.1}%", drawn * 100.0);
    assert!(
        drawn > 0.01,
        "PDFKit 이 우리 주석을 그려야 비교가 의미 있습니다"
    );
    assert_eq!(base[0].annots, 11, "0쪽: 우리 주석 10 + 남의 주석 1");
    assert_eq!(base[1].annots, 2);

    // 편집 1쪽 = 원래 1쪽(90도)을 90도 더 돌림, 편집 2쪽 = 원래 0쪽을 270도 돌림
    let (w1, h1) = (base[1].width, base[1].height);
    let want1 = rotate_cw(&base[1].rgba, w1, h1);
    let (w0, h0) = (base[0].width, base[0].height);
    let want2 = rotate_cw(
        &rotate_cw(&rotate_cw(&base[0].rgba, w0, h0), h0, w0),
        w0,
        h0,
    );
    let checks = [
        ("편집 1쪽", &after[0], &want1, (h1, w1), 2),
        ("편집 2쪽", &after[1], &want2, (h0, w0), 11),
        ("추출 0쪽", &out[0], &want1, (h1, w1), 2),
        ("추출 1쪽", &out[1], &want2, (h0, w0), 11),
        ("합치기 6쪽", &joined[0], &want1, (h1, w1), 2),
        ("합치기 7쪽", &joined[1], &want2, (h0, w0), 11),
    ];
    for (label, got, want, size, annots) in checks {
        assert_eq!((got.width, got.height), size, "{label} 크기");
        assert_eq!(got.annots, annots, "{label} PDFKit 주석 수");
        let diff = differing(&got.rgba, want);
        println!("[pages] PDFKit {label}: 다른 픽셀 {:.3}%", diff * 100.0);
        assert!(
            diff < 0.01,
            "{label}: 원래 쪽을 돌린 그림과 달라졌습니다({:.3}%)",
            diff * 100.0
        );
    }
}

/// 발췌한 쪽의 다른 주석도 보존하고, 원본과 저널을 건드리지 않은 채 사본만 편집할 수 있어야 합니다.
#[test]
fn annotated_export_keeps_source_and_editable_annotations() {
    use mpdf_core::types::{AnnotKind, DocState};
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let (path, mut expected) = annotated("annotated-source.pdf");
    let original = fs::read(&path).unwrap();
    let info = engine.open_document(&path).unwrap();
    let doc = info.doc_id;
    assert!(!info.encrypted);
    let others = foreign(&list_all(engine, doc));
    let deleted = expected.remove(0);
    let note = expected
        .iter_mut()
        .find(|a| a.kind == AnnotKind::Note)
        .unwrap();
    note.contents = "바꾼 메모".into();
    let updated = note.clone();
    let new = kinds_support::annotation(AnnotKind::Note, 3);
    expected.push(new.clone());
    engine
        .apply_annotation_ops(
            doc,
            vec![
                AnnotOp::Update {
                    annotation: updated,
                },
                AnnotOp::Delete {
                    id: deleted.id,
                    page: deleted.page,
                },
                AnnotOp::Create { annotation: new },
                AnnotOp::Create {
                    annotation: kinds_support::annotation(AnnotKind::Square, 2),
                },
            ],
        )
        .unwrap();
    engine
        .set_doc_state(
            doc,
            DocState {
                book_page_start: Some(0),
                ..Default::default()
            },
        )
        .unwrap();
    let journals = || {
        fs::read_dir(f.dir.join("data/journal"))
            .unwrap()
            .map(|e| {
                let path = e.unwrap().path();
                let bytes = fs::read(&path).unwrap();
                (path, bytes)
            })
            .collect::<BTreeMap<_, _>>()
    };
    let journal = journals();
    assert!(!journal.is_empty());
    let ranges = vec![
        PageRange { first: 3, last: 3 },
        PageRange { first: 0, last: 0 },
    ];
    let target = f.dir.join("annotated-selection.pdf");
    assert!(matches!(
        engine.export_annotated_pages(doc, ranges.clone(), &path),
        Err(mpdf_core::CoreError::TargetOpenElsewhere)
    ));
    assert_eq!(
        engine
            .export_annotated_pages(doc, ranges.clone(), &target)
            .unwrap(),
        2
    );
    let copy = reopen(&target);
    assert_eq!(copy.page_count, 2);
    assert_eq!(foreign(&copy.annotations), others);
    let mut exported = remap(&expected, &[(0, 0), (3, 1)]);
    assert_same("미저장 발췌", &exported, &copy.annotations);
    assert_eq!(sealed_ids(&target), expected_seals(&exported));
    let opened = engine.open_document(&target).unwrap();
    assert!(opened.doc_state.is_none());
    assert!(matches!(
        engine.export_annotated_pages(doc, ranges, &target),
        Err(mpdf_core::CoreError::TargetOpenElsewhere)
    ));
    let last = exported.last_mut().unwrap();
    last.contents = "사본에서 고친 메모".into();
    engine
        .apply_annotation_ops(
            opened.doc_id,
            vec![AnnotOp::Update {
                annotation: last.clone(),
            }],
        )
        .unwrap();
    assert_eq!(engine.save(opened.doc_id).unwrap().applied_ops, 1);
    engine.close_document(opened.doc_id).unwrap();
    assert_same("사본 재편집", &exported, &reopen(&target).annotations);
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(journals(), journal);
    assert_eq!(engine.save(doc).unwrap().applied_ops, 4);
    engine.close_document(doc).unwrap();
}

/// 한 번에 가져올 수 있는 512쪽을 넘겨 다음 묶음의 연산과 실패 시 기존 대상 보호를 확인합니다.
#[test]
fn annotated_export_across_chunks_is_atomic() {
    use mpdf_core::types::AnnotKind;
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let source = f.dir.join("annotated-many.pdf");
    fs::write(&source, test_pdf::many_pages_pdf(518)).unwrap();
    let doc = engine.open_document(&source).unwrap().doc_id;
    let expected =
        [2, 513, 514, 517].map(|page| kinds_support::annotation(AnnotKind::Square, page));
    engine
        .apply_annotation_ops(
            doc,
            expected
                .iter()
                .cloned()
                .map(|annotation| AnnotOp::Create { annotation })
                .collect(),
        )
        .unwrap();
    let target = f.dir.join("annotated-many-selection.pdf");
    let ranges = vec![PageRange {
        first: 2,
        last: 517,
    }];
    assert_eq!(
        engine
            .export_annotated_pages(doc, ranges.clone(), &target)
            .unwrap(),
        516
    );
    let copy = reopen(&target);
    assert_eq!(copy.page_count, 516);
    assert_eq!(copy.annotations.len(), 4);
    assert_same(
        "두 묶음",
        &remap(&expected, &[(2, 0), (513, 511), (514, 512), (517, 515)]),
        &copy.annotations,
    );
    let bytes = fs::read(&target).unwrap();
    let mut invalid = kinds_support::annotation(AnnotKind::Line, 517);
    invalid.points.clear();
    engine
        .apply_annotation_ops(
            doc,
            vec![AnnotOp::Create {
                annotation: invalid,
            }],
        )
        .unwrap();
    assert!(matches!(
        engine.export_annotated_pages(doc, ranges, &target),
        Err(mpdf_core::CoreError::InvalidArgument(_))
    ));
    assert_eq!(fs::read(&target).unwrap(), bytes);
    assert!(!fs::read_dir(&f.dir).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".annotated-many-selection.pdf.mpdf-")
    }));
    engine.close_document(doc).unwrap();
}
