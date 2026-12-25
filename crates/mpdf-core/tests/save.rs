//! 저장 모듈(`src/save`) 통합 시험입니다.
//!
//! `save_document` 는 크레이트 내부(`pub(crate)`) 계약이라 통합 시험에서 바로 부를 수 없고, lib 단위
//! 시험 바이너리는 `engine_tests` 가 이미 엔진으로 PDFium 을 바인딩해(프로세스당 1회) 따로 바인딩할 수
//! 없습니다. 그래서 이 시험 크레이트(별도 프로세스)가 모듈 소스를 `#[path]` 로 직접 포함하고, 크레이트
//! 루트에 `CoreError`·`types` 를 들여와 모듈 안의 `crate::` 경로를 맞춥니다(`test_pdf.rs` 와 같은 방식).
//!
//! 측정(`#[ignore]`):
//! ```text
//! cargo test --release -p mpdf-core --test save measure_large -- --ignored --nocapture
//! ```
//! 환경 변수(선택): `MPDF_SAVE_DOCS`(`이름=경로;…`), `MPDF_SAVE_REPS`(기본 5), `MPDF_SAVE_WORK`(사본 폴더).

#[path = "../src/save/mod.rs"]
#[allow(dead_code)]
mod save;
mod save_support;
#[path = "../src/test_pdf.rs"]
mod test_pdf;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

// 포함한 save 모듈의 `crate::CoreError`, `crate::types::SaveMode` 경로를 맞춥니다.
use mpdf_core::CoreError;
use mpdf_core::types;
use mpdf_core::types::SaveMode;

use save::{Faults, SaveReport, SaveTrace, TEMP_MARKER, XrefKind};
use save_support::*;

/// `source` 0쪽에 Square 하나를 더해 `target` 에 저장합니다.
fn save_square(
    source: &Path,
    target: &Path,
    text: &str,
    faults: &Faults,
) -> Result<(SaveReport, SaveTrace), CoreError> {
    let mut mutate =
        |b: &dyn pdfium_render::prelude::PdfiumLibraryBindings, doc| add_square(b, doc, 0, text);
    save::save_document_with(pdfium(), source, target, &mut mutate, faults)
}

/// 시험 문서를 작업 폴더에 씁니다.
fn write_doc(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
    let path = dir.join(name);
    fs::write(&path, bytes).unwrap();
    path
}

/// 증분 저장 결과를 공통으로 검사합니다: 원본 앞부분 불변, 마지막 구간 구조, `/Prev`, 주석.
fn assert_incremental(before: &[u8], path: &Path, report: &SaveReport, text: &str) {
    let after = fs::read(path).unwrap();
    assert_eq!(report.mode, SaveMode::Incremental);
    assert_eq!(after.len() as u64, report.file_size);
    assert_eq!(report.appended, (after.len() - before.len()) as u64);
    assert_eq!(
        &after[..before.len()],
        before,
        "원본 앞부분이 바뀌면 안 됩니다"
    );
    let before_info = info_of(before);
    save::check_last_section(path, Some(before_info.startxref)).expect("마지막 구간 구조");
    let annots = annotations(path, 0).unwrap();
    assert!(
        annots.iter().any(|(_, c)| c == text),
        "주석 {text:?} 이 없습니다: {annots:?}"
    );
}

/// 바이트로 받은 파일의 끝 구조를 진단합니다(임시 파일에 써서 읽습니다).
fn info_of(bytes: &[u8]) -> save::SourceInfo {
    static N: AtomicU64 = AtomicU64::new(0);
    let path = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "mpdf-save-info-{}.pdf",
        N.fetch_add(1, Ordering::Relaxed)
    ));
    fs::write(&path, bytes).unwrap();
    let info = save::inspect(&path).expect("원본 진단");
    let _ = fs::remove_file(&path);
    info
}

/// 저장이 실패한 뒤 원본이 그대로이고 임시 파일이 남지 않았는지 확인합니다.
fn assert_untouched(path: &Path, before: &[u8]) {
    assert_eq!(
        fs::read(path).unwrap(),
        before,
        "실패해도 target 은 그대로여야 합니다"
    );
    let dir = path.parent().unwrap();
    assert!(
        leftovers(dir, TEMP_MARKER).is_empty(),
        "임시 파일이 남았습니다: {:?}",
        leftovers(dir, TEMP_MARKER)
    );
}

/// 제자리 저장: 증분으로 덧붙고, 원본 바이트가 보존되고, 다시 열면 주석이 보입니다.
#[test]
fn in_place_incremental_save() {
    let _guard = serial();
    let dir = work_dir("in_place");
    let original = test_pdf::sample_pdf();
    let path = write_doc(&dir, "doc.pdf", &original);
    let (report, trace) = save_square(&path, &path, "제자리 저장", &Faults::default()).unwrap();
    assert_incremental(&original, &path, &report, "제자리 저장");
    assert_eq!(
        annotations(&path, 0).unwrap().len(),
        2,
        "기존 주석 1개 + 새 주석 1개"
    );
    assert!(trace.full_reason.is_none());
    assert!(leftovers(&dir, TEMP_MARKER).is_empty());
}

/// 다른 이름으로 저장: 원본은 바이트 단위로 그대로이고, 새 파일은 원본 + 증분입니다.
#[test]
fn save_as_keeps_source() {
    let _guard = serial();
    let dir = work_dir("save_as");
    let original = test_pdf::sample_pdf();
    let source = write_doc(&dir, "source.pdf", &original);
    let other = dir.join("other");
    fs::create_dir_all(&other).unwrap();
    let target = other.join("copy.pdf");
    let (report, _) = save_square(&source, &target, "다른 이름", &Faults::default()).unwrap();
    assert_eq!(fs::read(&source).unwrap(), original);
    assert_incremental(&original, &target, &report, "다른 이름");
    // 이미 있는 다른 파일 위에 다른 이름으로 저장
    fs::write(&target, b"old content").unwrap();
    let (report, _) = save_square(&source, &target, "덮어쓰기", &Faults::default()).unwrap();
    assert_incremental(&original, &target, &report, "덮어쓰기");
    assert!(leftovers(&dir, TEMP_MARKER).is_empty() && leftovers(&other, TEMP_MARKER).is_empty());
}

/// 연속 3회 제자리 저장: 회차마다 앞 판 전체가 보존되고 `/Prev` 가 앞 판의 startxref 를 가리킵니다.
#[test]
fn three_consecutive_saves() {
    let _guard = serial();
    let dir = work_dir("consecutive");
    for (name, bytes) in [
        ("classic.pdf", test_pdf::sample_pdf()),
        ("xrefstm.pdf", resave(&test_pdf::sample_pdf(), true, true)),
    ] {
        let path = write_doc(&dir, name, &bytes);
        let mut previous = bytes;
        for round in 1..=3 {
            let text = format!("회차 {round}");
            let (report, _) = save_square(&path, &path, &text, &Faults::default()).unwrap();
            assert_incremental(&previous, &path, &report, &text);
            let annots = annotations(&path, 0).unwrap();
            assert_eq!(annots.len(), 1 + round, "{name} {round}회차 주석 수");
            previous = fs::read(&path).unwrap();
        }
        assert_eq!(save::inspect(&path).unwrap().kind, info_of(&previous).kind);
    }
}

/// 문서 종류 하나의 기대 결과입니다.
struct Kind {
    name: &'static str,
    bytes: Vec<u8>,
    expected: SaveMode,
    kind: Option<XrefKind>,
}

/// 문서 종류별 시험 문서와 기대 저장 방식입니다.
fn kinds() -> Vec<Kind> {
    let classic = test_pdf::sample_pdf();
    let xref_objstm = resave(&classic, true, true);
    let mut no_eol = classic.clone();
    while no_eol.last() == Some(&b'\n') {
        no_eol.pop();
    }
    let inc = |kind| Some(kind);
    vec![
        Kind {
            name: "classic",
            bytes: classic.clone(),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Table),
        },
        Kind {
            name: "xrefstm-objstm",
            bytes: xref_objstm.clone(),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Stream),
        },
        Kind {
            name: "xrefstm-only",
            bytes: resave(&classic, false, true),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Stream),
        },
        Kind {
            name: "xrefstm-flate-predictor",
            bytes: compress_last_xref_stream(&xref_objstm),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Stream),
        },
        Kind {
            name: "linearized",
            bytes: linearized_pdf(),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Table),
        },
        Kind {
            name: "multi-increment-classic",
            bytes: add_lopdf_increment(add_lopdf_increment(classic.clone(), "inc1"), "inc2"),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Table),
        },
        Kind {
            name: "multi-increment-xrefstm",
            bytes: add_lopdf_increment(add_lopdf_increment(xref_objstm.clone(), "inc1"), "inc2"),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Stream),
        },
        Kind {
            name: "encrypted-rc4",
            bytes: encrypt(&classic, Cipher::Rc4_128),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Table),
        },
        Kind {
            name: "encrypted-aes128",
            bytes: encrypt(&classic, Cipher::Aes128),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Table),
        },
        Kind {
            name: "encrypted-aes256",
            bytes: encrypt(&classic, Cipher::Aes256),
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Table),
        },
        Kind {
            name: "no-trailing-eol",
            bytes: no_eol,
            expected: SaveMode::Incremental,
            kind: inc(XrefKind::Table),
        },
        Kind {
            name: "hybrid-xrefstm",
            bytes: hybrid_pdf(&classic),
            expected: SaveMode::Full,
            kind: None,
        },
        Kind {
            name: "broken-startxref",
            bytes: break_startxref(&classic, 7),
            expected: SaveMode::Full,
            kind: None,
        },
        Kind {
            name: "shifted-offsets",
            bytes: shift_offsets(&classic),
            expected: SaveMode::Full,
            kind: None,
        },
        // startxref 는 맞지만 항목 오프셋이 모두 밀린 문서: 진단은 통과하고 PDFium 이 복구해 엽니다.
        Kind {
            name: "stale-xref-entries",
            bytes: break_startxref(&shift_offsets(&classic), 17),
            expected: SaveMode::Full,
            kind: None,
        },
    ]
}

/// 문서 종류별로 증분 가능 여부와 전체 저장 전환을 확인합니다.
///
/// 증분이면: 원본 앞부분 불변, 마지막 구간 구조와 `/Prev`, PDFium 재열기 주석, lopdf 로도 열림,
/// 저장 결과를 다시 증분 저장할 수 있음(PDFium 이 복구 없이 결과를 읽었다는 뜻), 본문 렌더 불변.
/// 전체 저장이면: 결과 구조 검사와 PDFium 재열기 주석, lopdf 로도 열림.
#[test]
fn document_kinds() {
    let _guard = serial();
    let dir = work_dir("kinds");
    let mut table = Vec::new();
    for kind in kinds() {
        let path = write_doc(&dir, &format!("{}.pdf", kind.name), &kind.bytes);
        let before_render = page_content_hash(&path, 0);
        let text = format!("{} 주석", kind.name);
        let (report, trace) = save_square(&path, &path, &text, &Faults::default())
            .unwrap_or_else(|e| panic!("{} 저장 실패: {e}", kind.name));
        assert_eq!(
            report.mode, kind.expected,
            "{}: {:?}",
            kind.name, trace.full_reason
        );
        match report.mode {
            SaveMode::Incremental => {
                assert_incremental(&kind.bytes, &path, &report, &text);
                assert_eq!(
                    save::inspect(&path).unwrap().kind,
                    kind.kind.unwrap(),
                    "{}",
                    kind.name
                );
                // 결과를 다시 증분 저장할 수 있어야 합니다(복구가 필요했다면 /Prev 검사로 전체 저장이 됩니다).
                let again = fs::read(&path).unwrap();
                let (report2, trace2) =
                    save_square(&path, &path, "두 번째", &Faults::default()).unwrap();
                assert_eq!(
                    report2.mode,
                    SaveMode::Incremental,
                    "{} 재저장: {:?}",
                    kind.name,
                    trace2.full_reason
                );
                assert_incremental(&again, &path, &report2, "두 번째");
            }
            SaveMode::Full => {
                save::check_last_section(&path, None).expect("전체 저장 구조");
                assert!(
                    annotations(&path, 0)
                        .unwrap()
                        .iter()
                        .any(|(_, c)| c == &text)
                );
            }
        }
        assert_eq!(
            page_content_hash(&path, 0),
            before_render,
            "{}: 쪽 본문 렌더가 바뀌었습니다",
            kind.name
        );
        let reloaded = lopdf::Document::load(&path);
        assert!(
            reloaded.is_ok(),
            "{}: lopdf 가 열지 못함 {:?}",
            kind.name,
            reloaded.err()
        );
        table.push(format!(
            "{:<26} {:?} appended={} pdfium_increment={} reason={:?}",
            kind.name, report.mode, report.appended, trace.pdfium_increment, trace.full_reason
        ));
    }
    println!("{}", table.join("\n"));
    assert!(leftovers(&dir, TEMP_MARKER).is_empty());
}

/// 실패 주입: 어느 단계에서 실패해도 target 은 그대로이고 임시 파일이 남지 않습니다.
#[test]
fn failures_leave_target_untouched() {
    let _guard = serial();
    let dir = work_dir("failures");
    let original = test_pdf::sample_pdf();
    let path = write_doc(&dir, "doc.pdf", &original);

    // mutate 오류
    let mut failing =
        |_: &dyn pdfium_render::prelude::PdfiumLibraryBindings, _| -> Result<(), CoreError> {
            Err(CoreError::InvalidArgument("시험용 mutate 실패".into()))
        };
    let result = save::save_document(pdfium(), &path, &path, &mut failing);
    assert!(matches!(result, Err(CoreError::InvalidArgument(_))));
    assert_untouched(&path, &original);

    // 덧붙이기(쓰기) 실패
    let faults = Faults {
        append_fails: true,
        ..Faults::default()
    };
    assert!(save_square(&path, &path, "x", &faults).is_err());
    assert_untouched(&path, &original);

    // 교체(rename) 실패
    let faults = Faults {
        rename_fails: true,
        ..Faults::default()
    };
    assert!(save_square(&path, &path, "x", &faults).is_err());
    assert_untouched(&path, &original);

    // 전체 저장 쓰기 실패(복구가 필요한 문서라 전체 저장 경로로 갑니다)
    let broken = break_startxref(&original, 7);
    let broken_path = write_doc(&dir, "broken.pdf", &broken);
    let faults = Faults {
        full_write_fails_after: Some(4000),
        ..Faults::default()
    };
    assert!(save_square(&broken_path, &broken_path, "x", &faults).is_err());
    assert_untouched(&broken_path, &broken);

    // 증분 구조 검사 실패 → 전체 저장으로 전환
    let faults = Faults {
        corrupt_increment: true,
        ..Faults::default()
    };
    let (report, trace) = save_square(&path, &path, "전환", &faults).unwrap();
    assert_eq!(report.mode, SaveMode::Full);
    assert!(
        trace
            .full_reason
            .as_deref()
            .unwrap_or("")
            .contains("구조 검사"),
        "{:?}",
        trace.full_reason
    );
    save::check_last_section(&path, None).unwrap();
    assert!(
        annotations(&path, 0)
            .unwrap()
            .iter()
            .any(|(_, c)| c == "전환")
    );
    assert!(leftovers(&dir, TEMP_MARKER).is_empty());

    // 증분 검사 실패 + 전체 저장 검사 실패 → 오류, target 그대로
    let current = fs::read(&path).unwrap();
    let faults = Faults {
        corrupt_increment: true,
        full_check_fails: true,
        ..Faults::default()
    };
    assert!(save_square(&path, &path, "x", &faults).is_err());
    assert_untouched(&path, &current);

    // 증분 구조 검사 실패를 xref 스트림 문서에서도 확인
    let xs = resave(&original, true, true);
    let xs_path = write_doc(&dir, "xs.pdf", &xs);
    let faults = Faults {
        corrupt_increment: true,
        ..Faults::default()
    };
    let (report, _) = save_square(&xs_path, &xs_path, "전환", &faults).unwrap();
    assert_eq!(report.mode, SaveMode::Full);

    // 없는 폴더로 다른 이름 저장, 읽기 전용 target
    let missing = dir.join("no-such-dir").join("x.pdf");
    assert!(save_square(&path, &missing, "x", &Faults::default()).is_err());
    let readonly = write_doc(&dir, "readonly.pdf", &original);
    let mut perms = fs::metadata(&readonly).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&readonly, perms).unwrap();
    let error = save_square(&readonly, &readonly, "x", &Faults::default()).unwrap_err();
    assert!(
        matches!(error, CoreError::Io(ref e) if e.kind() == std::io::ErrorKind::PermissionDenied),
        "{error}"
    );
    assert_untouched(&readonly, &original);
}

/// 심볼릭 링크 target 은 링크를 유지한 채 가리키는 파일을 갱신합니다.
#[cfg(unix)]
#[test]
fn symlink_target_updates_real_file() {
    let _guard = serial();
    let dir = work_dir("symlink");
    let original = test_pdf::sample_pdf();
    let real = write_doc(&dir, "real.pdf", &original);
    let link = dir.join("link.pdf");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let (report, _) = save_square(&link, &link, "링크", &Faults::default()).unwrap();
    assert!(
        fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_incremental(&original, &real, &report, "링크");
}

/// 증분 축소: 원본에 있던 이미지 XObject 가 바뀌지 않았으면 증분에서 빠지고, 결과는 그대로 보입니다.
#[test]
fn shrink_drops_unchanged_images() {
    let _guard = serial();
    let dir = work_dir("shrink");
    let classic = image_pdf();
    let compressed_xref = compress_last_xref_stream(&resave(&classic, true, true));
    for (name, bytes) in [("classic", classic), ("xrefstm-flate", compressed_xref)] {
        let path = write_doc(&dir, &format!("{name}.pdf"), &bytes);
        let plain = write_doc(&dir, &format!("{name}-noshrink.pdf"), &bytes);
        let renders: Vec<u64> = (0..3).map(|p| page_content_hash(&path, p)).collect();
        let (report, trace) = save_square(&path, &path, "축소", &Faults::default()).unwrap();
        let no_shrink = Faults {
            no_shrink: true,
            ..Faults::default()
        };
        let (plain_report, _) = save_square(&plain, &plain, "축소", &no_shrink).unwrap();
        assert_incremental(&bytes, &path, &report, "축소");
        assert_eq!(
            trace.shrunk_objects, 1,
            "{name}: 0쪽 JPEG 이미지 하나가 빠져야 합니다 ({:?})",
            trace.shrink_skipped
        );
        // 뺀 객체 본문만큼(+ xref 항목·줄바꿈) 작아집니다.
        assert!(
            plain_report.appended - report.appended >= trace.shrunk_bytes,
            "{name}"
        );
        assert!(
            report.appended < plain_report.appended,
            "{name}: 축소해도 작아지지 않았습니다"
        );
        for (p, before) in renders.iter().enumerate() {
            assert_eq!(
                page_content_hash(&path, p as u16),
                *before,
                "{name}: {p}쪽 렌더가 바뀌었습니다"
            );
        }
        println!(
            "{name}: appended {} (축소 전 {}), 뺀 객체 {} 개 {} 바이트",
            report.appended, plain_report.appended, trace.shrunk_objects, trace.shrunk_bytes
        );
    }
}

// ---------------------------------------------------------------------------------------------
// PDFKit 확인과 대용량 측정(#[ignore])
// ---------------------------------------------------------------------------------------------

/// 문서 종류별 저장 결과를 PDFKit(PDFDocument)으로 열어 주석이 보이는지 확인합니다(macOS, swiftc 필요).
#[cfg(target_os = "macos")]
#[test]
#[ignore]
fn pdfkit_reads_saved_kinds() {
    let _guard = serial();
    let dir = work_dir("pdfkit");
    let checker = dir.join("pdfkit-check");
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/save_support/pdfkit-check.swift");
    let status = Command::new("swiftc")
        .args(["-O", "-o"])
        .arg(&checker)
        .arg(&script)
        .status()
        .unwrap();
    assert!(status.success(), "swiftc 실패");
    let mut failures = Vec::new();
    for kind in kinds() {
        let path = write_doc(&dir, &format!("{}.pdf", kind.name), &kind.bytes);
        let text = format!("{} PDFKit", kind.name);
        let (report, _) = save_square(&path, &path, &text, &Faults::default()).unwrap();
        // 두 번째 저장까지 한 결과를 확인합니다(연속 증분 구간을 PDFKit 이 따라가는지).
        let (second, _) = save_square(&path, &path, "PDFKit 두 번째", &Faults::default()).unwrap();
        // 전체 저장으로 한 번 정리된 파일도 다음부터는 증분으로 저장됩니다.
        assert_eq!(second.mode, SaveMode::Incremental, "{}", kind.name);
        let out = Command::new(&checker)
            .arg(&path)
            .arg(dir.join(format!("{}.png", kind.name)))
            .arg("0")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let ok = stdout.contains("\"pdfkit_open\":true")
            && stdout.contains(&text)
            && stdout.contains("PDFKit 두 번째");
        println!(
            "{:<26} {:?} PDFKit {}",
            kind.name,
            report.mode,
            if ok { "OK" } else { "FAIL" }
        );
        if !ok {
            failures.push(format!("{}: {stdout}", kind.name));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// 대용량 문서 저장 측정입니다. 문서·반복마다 자식 프로세스를 띄워 피크 메모리를 분리합니다.
/// 문서는 `MPDF_SAVE_DOCS`(`이름=경로` 를 `;` 로 이은 목록, 없으면 건너뜀)로 받아 읽기만 하고, 사본은
/// `MPDF_SAVE_WORK`(기본 `target/tmp/measure/m2-save`)에 씁니다.
#[test]
#[ignore]
fn measure_large() {
    if std::env::var("MPDF_SAVE_CHILD").is_ok() {
        return;
    }
    let Ok(docs) = std::env::var("MPDF_SAVE_DOCS") else {
        println!("[measure] 건너뜀: MPDF_SAVE_DOCS 없음");
        return;
    };
    let reps: usize = std::env::var("MPDF_SAVE_REPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(5);
    let work = std::env::var("MPDF_SAVE_WORK").map_or_else(
        |_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp/measure/m2-save"),
        PathBuf::from,
    );
    fs::create_dir_all(&work).unwrap();
    let exe = std::env::current_exe().unwrap();
    let mut lines = Vec::new();
    for entry in docs.split(';').filter(|e| !e.trim().is_empty()) {
        let (name, path) = entry.split_once('=').unwrap();
        // 원본은 읽기 전용입니다. 한 번 일반 복사한 사본을 기준으로 씁니다.
        let base = work.join(format!("{name}-base.pdf"));
        if !base.exists() {
            let mut reader = fs::File::open(path).unwrap();
            let mut writer = fs::File::create(&base).unwrap();
            std::io::copy(&mut reader, &mut writer).unwrap();
        }
        for (mode, shrink) in [("shrink", true), ("noshrink", false)] {
            for rep in 0..reps {
                let output = Command::new(&exe)
                    .args([
                        "--exact",
                        "measure_child",
                        "--ignored",
                        "--nocapture",
                        "--test-threads=1",
                    ])
                    .env("MPDF_SAVE_CHILD", "1")
                    .env("MPDF_SAVE_BASE", &base)
                    .env(
                        "MPDF_SAVE_COPY",
                        work.join(format!("{name}-{mode}-{rep}.pdf")),
                    )
                    .env("MPDF_SAVE_SHRINK", if shrink { "1" } else { "0" })
                    .output()
                    .unwrap();
                let stdout = String::from_utf8_lossy(&output.stdout);
                // 자식의 JSON 은 "test measure_child ... " 뒤에 같은 줄로 나옵니다.
                let line = stdout
                    .lines()
                    .find_map(|l| l.find("{\"mode\"").map(|at| l[at..].to_string()))
                    .unwrap_or_default();
                assert!(
                    output.status.success() && !line.is_empty(),
                    "{name} {mode} {rep}: {stdout}\n{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                println!("{name} {mode} #{rep}: {line}");
                lines.push(format!(
                    "{{\"doc\":\"{name}\",\"variant\":\"{mode}\",\"rep\":{rep},\"run\":{line}}}"
                ));
            }
        }
        // 측정이 끝난 사본은 지웁니다(원본은 건드리지 않습니다).
        let _ = fs::remove_file(&base);
    }
    let out = work.join("save-measure.jsonl");
    fs::write(&out, lines.join("\n") + "\n").unwrap();
    println!("결과: {}", out.display());
}

/// 측정 자식 프로세스: 기준 사본을 복제해 제자리 저장 1회를 재고 JSON 한 줄을 출력합니다.
#[test]
#[ignore]
fn measure_child() {
    let Ok(base) = std::env::var("MPDF_SAVE_BASE") else {
        return;
    };
    let copy = PathBuf::from(std::env::var("MPDF_SAVE_COPY").unwrap());
    let shrink = std::env::var("MPDF_SAVE_SHRINK").as_deref() == Ok("1");
    // 기준 사본을 읽어 페이지 캐시를 데운 뒤 복제합니다(APFS 는 데이터 블록을 공유).
    let _ = fs::remove_file(&copy);
    fs::copy(&base, &copy).unwrap();
    let before_len = fs::metadata(&copy).unwrap().len();
    let _ = pdfium();
    let (rss0, _) = memory_now();
    let sampler = Sampler::start();
    let faults = Faults {
        no_shrink: !shrink,
        ..Faults::default()
    };
    let started = Instant::now();
    let (report, trace) = save_square(&copy, &copy, "측정 주석", &faults).unwrap();
    let total_ms = started.elapsed().as_secs_f64() * 1000.0;
    let peak = sampler.finish();
    let check_started = Instant::now();
    let structure = save::check_last_section(
        &copy,
        save::inspect(Path::new(&base)).ok().map(|i| i.startxref),
    );
    let annots = annotations(&copy, 0).unwrap_or_default();
    let check_ms = check_started.elapsed().as_secs_f64() * 1000.0;
    let timings: Vec<String> = trace
        .timings
        .iter()
        .map(|(k, v)| format!("\"{k}\":{v:.3}"))
        .collect();
    println!(
        "{{\"mode\":\"{:?}\",\"total_ms\":{total_ms:.3},\"appended\":{},\"file_size\":{},\"before_len\":{before_len},\
         \"pdfium_increment\":{},\"shrunk_bytes\":{},\"shrunk_objects\":{},\"pdfium_read\":{},\
         \"rss_before_mb\":{:.1},\"peak_rss_mb\":{:.1},\"peak_rss_delta_mb\":{:.1},\"structure_ok\":{},\
         \"annots_page0\":{},\"has_new\":{},\"check_ms\":{check_ms:.1},\"timings\":{{{}}},\"full_reason\":{:?}}}",
        report.mode,
        report.appended,
        report.file_size,
        trace.pdfium_increment,
        trace.shrunk_bytes,
        trace.shrunk_objects,
        trace.pdfium_read,
        mib(rss0),
        mib(peak),
        mib(peak.saturating_sub(rss0)),
        structure.is_ok(),
        annots.len(),
        annots.iter().any(|(_, c)| c == "측정 주석"),
        timings.join(","),
        trace.full_reason.unwrap_or_default(),
    );
    let _ = fs::remove_file(&copy);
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

/// 2ms 간격으로 RSS 최댓값을 재는 표본 추출기입니다.
struct Sampler {
    stop: Arc<AtomicBool>,
    peak: Arc<AtomicU64>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Sampler {
    /// 표본 추출을 시작합니다.
    fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let peak = Arc::new(AtomicU64::new(memory_now().0));
        let (s, p) = (stop.clone(), peak.clone());
        let handle = std::thread::spawn(move || {
            while !s.load(Ordering::Relaxed) {
                p.fetch_max(memory_now().0, Ordering::Relaxed);
                std::thread::sleep(Duration::from_millis(2));
            }
        });
        Self {
            stop,
            peak,
            handle: Some(handle),
        }
    }

    /// 멈추고 최대 RSS 를 돌려줍니다.
    fn finish(mut self) -> u64 {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        self.peak.load(Ordering::Relaxed).max(memory_now().0)
    }
}
