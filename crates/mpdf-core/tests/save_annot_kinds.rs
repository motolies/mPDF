//! 주석 연산(`annot::apply_ops`) 11종을 문서 종류별로 증분 저장하는 통합 시험입니다(저장 트랙 소유).
//!
//! `tests/annot_save.rs`(주석 트랙 소유)는 고전 xref 문서에서 11종 생성·재편집을 확인합니다. 이 파일은
//! 같은 연산을 xref 스트림·객체 스트림, 압축 xref 스트림, 선형화, 다중 증분, 암호화 문서에 적용해
//! 다음을 확인합니다.
//! - 증분으로 저장되고 원본 바이트가 그대로 앞에 있으며 덧붙인 구간의 교차 참조가 올바릅니다.
//! - 텍스트 박스의 글꼴 사슬(Type0 → CIDFontType2 → FontDescriptor → FontFile2, ToUnicode, CIDToGIDMap)과
//!   우리 주석의 외형 스트림이 모두 덧붙인 구간에 있고 lopdf 로 풀립니다(증분 축소가 새 객체를 빼지 않음).
//! - 다시 열면 11종이 원래 값으로 읽히고, 재편집·삭제를 다시 증분 저장할 수 있습니다.
//!
//! PDFium 바인딩은 `annot_support::library()` 하나만 씁니다(`save_support::pdfium()` 은 부르지 않습니다).

#[path = "../src/annot/mod.rs"]
#[allow(dead_code)]
mod annot;
mod annot_support;
#[path = "../src/save/mod.rs"]
#[allow(dead_code)]
mod save;
mod save_support;
#[path = "../src/test_pdf.rs"]
mod test_pdf;

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Command;

// 포함한 모듈의 `crate::CoreError`, `crate::types` 경로를 맞춥니다.
use mpdf_core::CoreError;
use mpdf_core::types;

use annot_support::{RawDoc, assert_same, eleven, library, ours, read, sorted};
use lopdf::xref::XrefEntry;
use lopdf::{Document, Object, ObjectId};
use save::{Faults, SaveReport, SaveTrace};
use save_support::{
    Cipher, add_lopdf_increment, compress_last_xref_stream, encrypt, image_pdf, linearized_pdf,
    resave,
};
use types::{AnnotKind, AnnotOp, Annotation, SaveMode};

/// 연산을 `path` 에 제자리 저장합니다.
fn save_ops(path: &Path, ops: &[AnnotOp]) -> Result<(SaveReport, SaveTrace), CoreError> {
    let mut mutate = |b: &dyn pdfium_render::prelude::PdfiumLibraryBindings, doc| {
        annot::apply_ops(b, doc, ops).map(|_| ())
    };
    save::save_document_with(
        library().pdfium(),
        path,
        path,
        &mut mutate,
        &Faults::default(),
    )
}

/// 시험할 문서 종류입니다(모두 0쪽이 612×792).
fn kinds() -> Vec<(&'static str, Vec<u8>)> {
    let classic = test_pdf::sample_pdf();
    let xref_objstm = resave(&classic, true, true);
    vec![
        ("classic", classic.clone()),
        ("xrefstm-objstm", xref_objstm.clone()),
        (
            "xrefstm-flate-predictor",
            compress_last_xref_stream(&xref_objstm),
        ),
        ("linearized", linearized_pdf()),
        (
            "multi-increment-xrefstm",
            add_lopdf_increment(add_lopdf_increment(xref_objstm, "inc1"), "inc2"),
        ),
        ("encrypted-rc4", encrypt(&classic, Cipher::Rc4_128)),
        ("encrypted-aes128", encrypt(&classic, Cipher::Aes128)),
        ("encrypted-aes256", encrypt(&classic, Cipher::Aes256)),
        // 0쪽 JPEG 이미지가 있어 증분 축소가 실제로 일어나는 문서(새 객체와 함께)
        ("image-jpeg", image_pdf()),
        (
            "image-xrefstm-flate",
            compress_last_xref_stream(&resave(&image_pdf(), true, true)),
        ),
    ]
}

/// 파일 끝 startxref 값입니다.
fn startxref(bytes: &[u8]) -> u64 {
    let tail = String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(64)..]).to_string();
    tail.rsplit("startxref")
        .next()
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap()
}

/// 참조를 따라갑니다(간접 참조면 대상, 아니면 그대로).
fn deref<'a>(doc: &'a Document, o: &'a Object) -> &'a Object {
    match o {
        Object::Reference(id) => doc.get_object(*id).unwrap(),
        other => other,
    }
}

/// 0쪽의 우리 주석(`/MPDFKind`)이 쓰는 외형 스트림과 글꼴 사슬의 객체 번호를 (전체, 글꼴 사슬)로 모읍니다.
fn new_object_ids(doc: &Document) -> (BTreeSet<ObjectId>, BTreeSet<ObjectId>) {
    let page = *doc.get_pages().get(&1).unwrap();
    let mut ids = BTreeSet::new();
    let mut font_chain = BTreeSet::new();
    for annot in doc.get_page_annotations(page).unwrap() {
        if !annot.has(b"MPDFKind") {
            continue;
        }
        let ap = annot
            .get(b"AP")
            .expect("우리 주석은 외형이 있어야 합니다")
            .as_dict()
            .unwrap();
        let normal = ap.get(b"N").unwrap().as_reference().unwrap();
        ids.insert(normal);
        let stream = doc.get_object(normal).unwrap().as_stream().unwrap();
        let Ok(resources) = stream.dict.get(b"Resources") else {
            continue;
        };
        let Ok(fonts) = deref(doc, resources).as_dict().and_then(|r| r.get(b"Font")) else {
            continue;
        };
        for (_, font) in deref(doc, fonts).as_dict().unwrap().iter() {
            let type0_id = font.as_reference().unwrap();
            let type0 = doc.get_dictionary(type0_id).unwrap();
            let cid_id = type0.get(b"DescendantFonts").unwrap().as_array().unwrap()[0]
                .as_reference()
                .unwrap();
            let cid = doc.get_dictionary(cid_id).unwrap();
            let desc_id = cid.get(b"FontDescriptor").unwrap().as_reference().unwrap();
            let file = doc
                .get_dictionary(desc_id)
                .unwrap()
                .get(b"FontFile2")
                .unwrap()
                .as_reference()
                .unwrap();
            let chain = [
                type0_id,
                type0.get(b"ToUnicode").unwrap().as_reference().unwrap(),
                cid_id,
                cid.get(b"CIDToGIDMap").unwrap().as_reference().unwrap(),
                desc_id,
                file,
            ];
            font_chain.extend(chain);
            ids.extend(chain);
        }
    }
    (ids, font_chain)
}

/// 객체들이 덧붙인 구간(원본 길이 이후)에 있고 그 위치가 `N G obj` 이며, 스트림은 풀리는지 확인합니다.
fn assert_appended(
    name: &str,
    path: &Path,
    doc: &Document,
    ids: &BTreeSet<ObjectId>,
    original_len: usize,
) {
    let bytes = fs::read(path).unwrap();
    for id in ids {
        let Some(XrefEntry::Normal { offset, .. }) = doc.reference_table.get(id.0) else {
            panic!("{name}: 객체 {id:?} 가 일반 항목이 아닙니다");
        };
        let offset = *offset as usize;
        assert!(
            offset >= original_len,
            "{name}: 객체 {id:?} 가 원본 안({offset})에 있습니다"
        );
        let head =
            String::from_utf8_lossy(&bytes[offset..(offset + 24).min(bytes.len())]).to_string();
        assert!(
            head.starts_with(&format!("{} {} obj", id.0, id.1)),
            "{name}: 객체 {id:?} 위치 {head:?}"
        );
        if let Object::Stream(s) = doc.get_object(*id).unwrap()
            && s.dict.has(b"Filter")
        {
            assert!(
                s.decompressed_content().is_ok(),
                "{name}: 객체 {id:?} 스트림을 풀지 못했습니다"
            );
        }
    }
}

/// 0쪽 우리 주석을 다시 읽어 기대값과 비교합니다.
fn assert_annotations(name: &str, path: &Path, want: &[Annotation]) {
    let doc = RawDoc::open(path);
    let got = ours(&read(&doc, 0));
    drop(doc);
    let want = sorted(want.to_vec());
    assert_eq!(got.len(), want.len(), "{name}: 우리 주석 수");
    for (g, w) in got.iter().zip(&want) {
        assert_same(g, w);
    }
}

/// 문서 종류마다 11종 생성 → 증분 저장 → 확인 → 재편집·삭제 → 증분 저장 → 확인.
#[test]
fn eleven_kinds_incremental_across_documents() {
    let _guard = annot_support::serial();
    let dir = annot_support::workdir("save-kinds");
    let mut lines = Vec::new();
    for (name, original) in kinds() {
        let path = dir.join(format!("{name}.pdf"));
        fs::write(&path, &original).unwrap();
        let created = eleven();
        let ops: Vec<AnnotOp> = created
            .iter()
            .cloned()
            .map(|annotation| AnnotOp::Create { annotation })
            .collect();
        let (report, trace) = save_ops(&path, &ops).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(
            report.mode,
            SaveMode::Incremental,
            "{name}: {:?}",
            trace.full_reason
        );
        let first = fs::read(&path).unwrap();
        assert!(
            first.starts_with(&original),
            "{name}: 원본 바이트가 앞에 그대로 있어야 합니다"
        );
        save::check_last_section(&path, Some(startxref(&original)))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        let ldoc = Document::load(&path).unwrap_or_else(|e| panic!("{name}: lopdf {e}"));
        let (ids, chain) = new_object_ids(&ldoc);
        assert_eq!(chain.len(), 6, "{name}: 텍스트 박스 글꼴 사슬 6개");
        assert_appended(name, &path, &ldoc, &ids, original.len());
        assert_annotations(name, &path, &created);

        // 재편집(텍스트 박스 한글 변경, 사각형 색) + 메모 삭제
        let mut text = created
            .iter()
            .find(|a| a.kind == AnnotKind::FreeText)
            .unwrap()
            .clone();
        text.text_lines = vec!["두 번째 저장 ㄱㄴㄷ".into(), "Second".into()];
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
        let (report2, trace2) = save_ops(&path, &ops).unwrap();
        assert_eq!(
            report2.mode,
            SaveMode::Incremental,
            "{name} 2차: {:?}",
            trace2.full_reason
        );
        let second = fs::read(&path).unwrap();
        assert!(
            second.starts_with(&first),
            "{name}: 1차 바이트가 앞에 그대로 있어야 합니다"
        );
        save::check_last_section(&path, Some(startxref(&first))).unwrap();
        let ldoc = Document::load(&path).unwrap();
        // 다시 만든 텍스트 박스의 글꼴 사슬은 2차 구간에 있어야 합니다.
        let (_, chain) = new_object_ids(&ldoc);
        assert_eq!(chain.len(), 6, "{name} 2차: 글꼴 사슬 6개");
        assert_appended(name, &path, &ldoc, &chain, first.len());
        let want: Vec<Annotation> = created
            .into_iter()
            .filter(|a| a.id != "mpdf-note-1")
            .map(|a| match a.kind {
                AnnotKind::FreeText => text.clone(),
                AnnotKind::Square => square.clone(),
                _ => a,
            })
            .collect();
        assert_annotations(name, &path, &want);
        lines.push(format!(
            "{name:<26} 1차 {:>6}B(PDFium {:>6}B, 축소 {}개) 2차 {:>6}B",
            report.appended, trace.pdfium_increment, trace.shrunk_objects, report2.appended
        ));
    }
    println!("{}", lines.join("\n"));
}

/// 위 시험의 결과 파일을 PDFKit 으로 열어 우리 주석이 보이는지 확인합니다(macOS, swiftc 필요).
#[cfg(target_os = "macos")]
#[test]
#[ignore]
fn eleven_kinds_pdfkit() {
    let _guard = annot_support::serial();
    let dir = annot_support::workdir("save-kinds-pdfkit");
    let checker = dir.join("pdfkit-check");
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/save_support/pdfkit-check.swift");
    assert!(
        Command::new("swiftc")
            .args(["-O", "-o"])
            .arg(&checker)
            .arg(&script)
            .status()
            .unwrap()
            .success()
    );
    let mut failures = Vec::new();
    for (name, original) in kinds() {
        let path = dir.join(format!("{name}.pdf"));
        fs::write(&path, &original).unwrap();
        // PDFKit 이 원본에서 보던 주석 수(원본 Square 등)를 먼저 셉니다.
        let pdfkit_count = |png: &str| {
            let out = Command::new(&checker)
                .arg(&path)
                .arg(dir.join(png))
                .arg("0")
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            (
                stdout.contains("\"pdfkit_open\":true"),
                stdout.matches("\"type\"").count(),
                stdout,
            )
        };
        let (_, baseline, _) = pdfkit_count(&format!("{name}-before.png"));
        let ops: Vec<AnnotOp> = eleven()
            .into_iter()
            .map(|annotation| AnnotOp::Create { annotation })
            .collect();
        let (report, _) = save_ops(&path, &ops).unwrap();
        let (opened, count, stdout) = pdfkit_count(&format!("{name}.png"));
        // 주석 11개가 늘고, 형광펜의 한글 /Contents 가 PDFKit 에서도 읽혀야 합니다.
        let ok = opened && count == baseline + 11 && stdout.contains("형광펜 메모");
        println!(
            "{name:<26} {:?} PDFKit 주석 {baseline} → {count}개 {}",
            report.mode,
            if ok { "OK" } else { "FAIL" }
        );
        if !ok {
            failures.push(format!("{name}: {stdout}"));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// 형광펜이 있는 쪽 수에 따른 대용량 문서 저장 시간·덧붙임·피크 메모리를 잽니다(#[ignore]).
///
/// 형광펜 곱하기 혼합 때문에 `apply_ops` 가 형광펜이 있는 쪽을 저장 핸들에서 렌더하므로, 스캔 책에서는
/// 쪽마다 큰 이미지 디코딩이 저장 시간에 더해집니다. 쪽 수 × 3회를 각각 자식 프로세스로 잽니다.
/// ```text
/// cargo test --release -p mpdf-core --test save_annot_kinds measure_highlight_pages -- --ignored --nocapture
/// ```
/// 환경 변수: `MPDF_SAVE_HL_DOC`(실제 스캔 책, 없으면 건너뜀), `MPDF_SAVE_HL_COUNTS`(기본 `1,3,10`),
/// `MPDF_SAVE_WORK`(사본 폴더, 기본 `target/tmp/measure/m2-save-hl`).
/// 원본은 읽기만 하고, 한 번 복사한 기준 사본은 끝나면 지웁니다.
#[test]
#[ignore]
fn measure_highlight_pages() {
    if std::env::var("MPDF_SAVE_HL_CHILD").is_ok() {
        return;
    }
    let Ok(doc) = std::env::var("MPDF_SAVE_HL_DOC") else {
        println!("[measure] 건너뜀: MPDF_SAVE_HL_DOC 없음");
        return;
    };
    let counts = std::env::var("MPDF_SAVE_HL_COUNTS").unwrap_or_else(|_| "1,3,10".into());
    let work = std::env::var("MPDF_SAVE_WORK").map_or_else(
        |_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp/measure/m2-save-hl"),
        std::path::PathBuf::from,
    );
    fs::create_dir_all(&work).unwrap();
    let base = work.join("base.pdf");
    std::io::copy(
        &mut fs::File::open(&doc).unwrap(),
        &mut fs::File::create(&base).unwrap(),
    )
    .unwrap();
    let exe = std::env::current_exe().unwrap();
    for count in counts.split(',') {
        for rep in 0..3 {
            let out = Command::new(&exe)
                .args([
                    "--exact",
                    "measure_highlight_child",
                    "--ignored",
                    "--nocapture",
                ])
                .env("MPDF_SAVE_HL_CHILD", "1")
                .env("MPDF_SAVE_HL_BASE", &base)
                .env(
                    "MPDF_SAVE_HL_COPY",
                    work.join(format!("copy-{count}-{rep}.pdf")),
                )
                .env("MPDF_SAVE_HL_N", count)
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&out.stdout);
            let line = stdout
                .lines()
                .find_map(|l| l.find("{\"pages\"").map(|at| l[at..].to_string()))
                .unwrap_or_default();
            assert!(
                out.status.success() && !line.is_empty(),
                "{count}/{rep}: {stdout}"
            );
            println!("형광펜 {count}쪽 #{rep}: {line}");
        }
    }
    let _ = fs::remove_file(&base);
}

/// 측정 자식: 기준 사본을 복제해 형광펜 N쪽(고르게 분산)을 제자리 저장하고 JSON 한 줄을 출력합니다.
#[test]
#[ignore]
fn measure_highlight_child() {
    let Ok(base) = std::env::var("MPDF_SAVE_HL_BASE") else {
        return;
    };
    let copy = std::path::PathBuf::from(std::env::var("MPDF_SAVE_HL_COPY").unwrap());
    let n: u32 = std::env::var("MPDF_SAVE_HL_N").unwrap().parse().unwrap();
    let _ = fs::remove_file(&copy);
    fs::copy(&base, &copy).unwrap();
    let page_count = {
        let doc = RawDoc::open(&copy);
        let count = unsafe { annot_support::b().FPDF_GetPageCount(doc.0) } as u32;
        drop(doc);
        count
    };
    let ops: Vec<AnnotOp> = (0..n)
        .map(|i| {
            let quads = vec![annot_support::r(72.0, 400.0, 300.0, 420.0)];
            let mut a = annot_support::base(
                &format!("mpdf-hl-{i}"),
                AnnotKind::Highlight,
                annot_support::union(&quads),
                annot_support::style("#ffd500", None, 0.4, 0.0, 0.0),
            );
            a.quads = quads;
            a.page = i * page_count / n;
            AnnotOp::Create { annotation: a }
        })
        .collect();
    let started = std::time::Instant::now();
    let (report, trace) = save_ops(&copy, &ops).unwrap();
    let total_ms = started.elapsed().as_secs_f64() * 1000.0;
    let peak_mb = unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_SELF, &mut usage);
        usage.ru_maxrss as f64 / 1048576.0
    };
    let timings: Vec<String> = trace
        .timings
        .iter()
        .map(|(k, v)| format!("\"{k}\":{v:.1}"))
        .collect();
    println!(
        "{{\"pages\":{n},\"mode\":\"{:?}\",\"total_ms\":{total_ms:.1},\"appended\":{},\"pdfium_increment\":{},\
         \"shrunk_objects\":{},\"peak_rss_mb\":{peak_mb:.1},\"timings\":{{{}}}}}",
        report.mode,
        report.appended,
        trace.pdfium_increment,
        trace.shrunk_objects,
        timings.join(",")
    );
    let _ = fs::remove_file(&copy);
}
