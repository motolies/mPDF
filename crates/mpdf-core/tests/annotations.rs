//! 실제 `annot`·`save` 모듈까지 거치는 주석 전 구간 통합 테스트입니다(공개 API 만 씁니다).
//!
//! "엔진을 새로 띄워 다시 열기"는 이 테스트 바이너리를 자식 프로세스로 다시 실행해 `child_step` 만
//! 돌리는 방식으로 합니다(PDFium 바인딩은 프로세스당 한 번). 부모와 자식은 같은 캐시 폴더를 써서
//! 저널도 함께 봅니다.

mod kinds_support;
#[path = "../src/test_pdf.rs"]
mod test_pdf;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, MutexGuard, OnceLock};

use kinds_support::{all_kinds, annotation, assert_same, list_all};
use mpdf_core::types::{AnnotKind, AnnotOp, Annotation, DocId, PdfRect, TileRequest};
use mpdf_core::{CoreError, Engine, dev_library_path};
use serde::{Deserialize, Serialize};

/// 자식 프로세스 단계 이름을 넘기는 환경 변수입니다.
const STEP: &str = "MPDF_ANNOT_CHILD_STEP";

/// 함께 쓰는 엔진과 작업 폴더입니다.
struct Fixture {
    engine: Engine,
    dir: PathBuf,
    sample: PathBuf,
}

/// 엔진을 처음 한 번 띄웁니다. 자식 프로세스는 부모가 만든 폴더를 지우지 않습니다.
fn fixture() -> &'static Fixture {
    static FIXTURE: OnceLock<Fixture> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("mpdf-core-annotations");
        if std::env::var_os(STEP).is_none() {
            let _ = fs::remove_dir_all(&dir);
        }
        fs::create_dir_all(&dir).unwrap();
        let sample = dir.join("sample.pdf");
        if !sample.exists() {
            fs::write(&sample, test_pdf::sample_pdf()).unwrap();
        }
        let libs = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs");
        let engine = Engine::start(
            dev_library_path(libs).unwrap(),
            dir.join("cache"),
            dir.join("data"),
        )
        .expect("엔진을 시작할 수 있어야 합니다");
        Fixture {
            engine,
            dir,
            sample,
        }
    })
}

/// 부모 쪽 테스트를 하나씩 돌립니다(자식 프로세스가 같은 캐시 폴더를 씁니다).
fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// 자식 프로세스가 부모에게 돌려주는 결과입니다.
#[derive(Debug, Default, Serialize, Deserialize)]
struct ChildReport {
    recoverable: u32,
    recovered: Vec<AnnotOp>,
    annotations: Vec<Annotation>,
    applied: u32,
}

/// 쪽 전체를 1배로 주석 포함해 그립니다.
fn render_page(engine: &Engine, doc: DocId, page: u32) -> Vec<u8> {
    let size = engine.page_sizes(doc).unwrap()[page as usize];
    engine
        .render_tile(TileRequest {
            doc_id: doc,
            page,
            scale: 1.0,
            x: 0,
            y: 0,
            width: size.width as u32,
            height: size.height as u32,
            request_id: 1,
            with_annotations: true,
            rotate: 0,
        })
        .unwrap()
        .rgba
}

/// 자식 프로세스로 한 단계를 돌리고 결과를 받습니다.
fn run_child(step: &str, pdf: &Path, ops: &[AnnotOp]) -> ChildReport {
    let dir = &fixture().dir;
    let ops_path = dir.join(format!("child-{step}-ops.json"));
    let out_path = dir.join(format!("child-{step}-out.json"));
    fs::write(&ops_path, serde_json::to_vec(ops).unwrap()).unwrap();
    let _ = fs::remove_file(&out_path);
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "child_step",
            "--exact",
            "--ignored",
            "--nocapture",
            "--test-threads",
            "1",
        ])
        .env(STEP, step)
        .env("MPDF_ANNOT_CHILD_PDF", pdf)
        .env("MPDF_ANNOT_CHILD_OPS", &ops_path)
        .env("MPDF_ANNOT_CHILD_OUT", &out_path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "자식 단계 {step} 실패:\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&fs::read(&out_path).unwrap()).unwrap()
}

/// 자식 프로세스 단계입니다. 부모 테스트가 환경 변수와 함께 실행할 때만 동작합니다.
///
/// - `list`: 열어서 모든 주석을 읽고 닫습니다.
/// - `modify`: 열어서 연산을 적용하고 저장한 뒤 다시 읽고 닫습니다.
/// - `recover`: 열어서 복구할 연산을 받아 저장한 뒤 다시 읽고 닫습니다.
#[test]
#[ignore = "annotations 통합 테스트가 자식 프로세스로 실행합니다"]
fn child_step() {
    let Ok(step) = std::env::var(STEP) else {
        return;
    };
    let pdf = PathBuf::from(std::env::var("MPDF_ANNOT_CHILD_PDF").unwrap());
    let ops: Vec<AnnotOp> =
        serde_json::from_slice(&fs::read(std::env::var("MPDF_ANNOT_CHILD_OPS").unwrap()).unwrap())
            .unwrap();
    let engine = &fixture().engine;
    let info = engine.open_document(&pdf).unwrap();
    let doc = info.doc_id;
    let mut report = ChildReport {
        recoverable: info.recoverable_ops,
        ..Default::default()
    };
    match step.as_str() {
        "list" => {}
        "modify" => {
            engine.apply_annotation_ops(doc, ops).unwrap();
            report.applied = engine.save(doc).unwrap().applied_ops;
        }
        "recover" => {
            report.recovered = engine.take_recovered_ops(doc).unwrap().ops;
            report.applied = engine.save(doc).unwrap().applied_ops;
        }
        other => panic!("모르는 단계 {other}"),
    }
    report.annotations = list_all(engine, doc);
    engine.close_document(doc).unwrap();
    fs::write(
        std::env::var("MPDF_ANNOT_CHILD_OUT").unwrap(),
        serde_json::to_vec(&report).unwrap(),
    )
    .unwrap();
}

/// 종류별 주석 생성 → 저장 → 새 엔진에서 다시 열어 같은 주석 확인 → 수정·삭제 → 저장 → 재확인.
/// 저장 뒤 보기용 핸들에서는 우리 주석이 숨겨져 쪽 그림이 저장 전과 같아야 합니다.
#[test]
fn round_trip_all_kinds_across_restarts() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("kinds.pdf");
    fs::copy(&f.sample, &path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let foreign: Vec<Annotation> = list_all(engine, doc)
        .into_iter()
        .filter(|a| a.foreign)
        .collect();
    assert_eq!(foreign.len(), 1, "시험 문서의 남의 주석(0쪽 Square)");
    let before = [render_page(engine, doc, 0), render_page(engine, doc, 1)];

    let created = all_kinds();
    let ops: Vec<AnnotOp> = created
        .iter()
        .cloned()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    engine.apply_annotation_ops(doc, ops).unwrap();
    let outcome = engine.save(doc).unwrap();
    assert_eq!(outcome.applied_ops as usize, created.len());
    assert_eq!(outcome.file_size, fs::metadata(&path).unwrap().len());
    println!("[annotations] 저장: {:?}", outcome);

    let listed = list_all(engine, doc);
    assert_same("저장 직후 같은 엔진", &created, &listed);
    assert_eq!(listed.iter().filter(|a| a.foreign).count(), 1);
    assert!(
        render_page(engine, doc, 0) == before[0] && render_page(engine, doc, 1) == before[1],
        "우리 주석은 숨겨져 쪽 그림이 저장 전과 같아야 합니다"
    );
    engine.close_document(doc).unwrap();

    let reopened = run_child("list", &path, &[]);
    assert_eq!(reopened.recoverable, 0);
    assert_same("새 엔진에서 다시 열기", &created, &reopened.annotations);
    let foreign_after: Vec<_> = reopened.annotations.iter().filter(|a| a.foreign).collect();
    assert_eq!(foreign_after.len(), 1);
    assert_eq!(
        foreign_after[0].rect, foreign[0].rect,
        "남의 주석은 그대로입니다"
    );

    // 수정·삭제·추가
    let mut expected = created.clone();
    let mut changes = Vec::new();
    let highlight = expected
        .iter_mut()
        .find(|a| a.kind == AnnotKind::Highlight)
        .unwrap();
    highlight.style.color = "#43a047".into();
    highlight.modified = "2026-12-24T13:00:00Z".into();
    changes.push(AnnotOp::Update {
        annotation: highlight.clone(),
    });
    let square = expected
        .iter_mut()
        .find(|a| a.kind == AnnotKind::Square)
        .unwrap();
    square.rect = PdfRect {
        left: 120.0,
        bottom: 120.0,
        right: 290.0,
        top: 200.0,
    };
    changes.push(AnnotOp::Update {
        annotation: square.clone(),
    });
    let free_text = expected
        .iter_mut()
        .find(|a| a.kind == AnnotKind::FreeText)
        .unwrap();
    free_text.contents = "고친 글".into();
    free_text.text_lines = vec!["고친 글".into()];
    changes.push(AnnotOp::Update {
        annotation: free_text.clone(),
    });
    let circle_id = expected
        .iter()
        .find(|a| a.kind == AnnotKind::Circle)
        .unwrap()
        .id
        .clone();
    expected.retain(|a| a.id != circle_id);
    changes.push(AnnotOp::Delete {
        id: circle_id,
        page: 1,
    });
    let mut note = annotation(AnnotKind::Note, 1);
    note.id = "it-note-added".into();
    expected.push(note.clone());
    changes.push(AnnotOp::Create { annotation: note });

    let modified = run_child("modify", &path, &changes);
    assert_eq!(modified.applied as usize, changes.len());
    assert_same("수정 저장 직후", &expected, &modified.annotations);
    let again = run_child("list", &path, &[]);
    assert_same("수정 후 다시 열기", &expected, &again.annotations);
    assert_eq!(again.annotations.iter().filter(|a| a.foreign).count(), 1);
}

/// 저장하지 않고 끝난 세션의 연산을 다음 실행(새 프로세스)이 저널에서 되살려 저장할 수 있는지 확인합니다.
#[test]
fn unsaved_ops_are_recovered_by_next_process() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("recover.pdf");
    fs::copy(&f.sample, &path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let pending: Vec<AnnotOp> = [AnnotKind::Square, AnnotKind::Ink, AnnotKind::Note]
        .into_iter()
        .map(|kind| AnnotOp::Create {
            annotation: annotation(kind, 0),
        })
        .collect();
    engine.apply_annotation_ops(doc, pending.clone()).unwrap();
    // 이 세션은 닫지 않은 채(비정상 종료와 같음) 다음 실행이 같은 파일을 엽니다.
    let next = run_child("recover", &path, &[]);
    assert_eq!(next.recoverable, 3);
    assert_eq!(next.recovered, pending);
    assert_eq!(next.applied, 3);
    let expected: Vec<Annotation> = pending
        .iter()
        .map(|op| match op {
            AnnotOp::Create { annotation } => annotation.clone(),
            _ => unreachable!(),
        })
        .collect();
    assert_same("복구 후 저장", &expected, &next.annotations);
    let after = run_child("list", &path, &[]);
    assert_eq!(after.recoverable, 0, "저장한 뒤에는 복구할 연산이 없습니다");
    engine.close_document(doc).unwrap();
}

/// 저널 폴더(`data_dir/journal`)의 저널 파일 목록입니다.
fn journal_files() -> Vec<PathBuf> {
    let dir = fixture().dir.join("data").join("journal");
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect();
    files.sort();
    files
}

/// 미저장 연산은 `data_dir/journal` 에만 남고, 그 연산이 남은 채 닫으면 저널이 지워져
/// 다음 실행(새 프로세스)이 복구할 연산이 없는지 확인합니다.
#[test]
fn closing_with_unsaved_ops_discards_journal() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("discard.pdf");
    fs::copy(&f.sample, &path).unwrap();
    let before = journal_files();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let ops: Vec<AnnotOp> = [AnnotKind::Square, AnnotKind::Note]
        .into_iter()
        .map(|kind| AnnotOp::Create {
            annotation: annotation(kind, 0),
        })
        .collect();
    engine.apply_annotation_ops(doc, ops).unwrap();
    let during = journal_files();
    assert_eq!(
        during.len(),
        before.len() + 1,
        "저널이 data_dir/journal 에 생겨야 합니다"
    );
    assert!(!f.dir.join("cache").join("journal").exists());

    engine.close_document(doc).unwrap();
    assert_eq!(
        journal_files(),
        before,
        "미저장 연산이 있는 채 닫으면 저널을 지웁니다"
    );
    let next = run_child("list", &path, &[]);
    assert_eq!(next.recoverable, 0);
    assert!(
        next.annotations.iter().all(|a| a.foreign),
        "파일은 바뀌지 않았습니다"
    );
}

/// 파일에 이미 있는 우리 주석 id 로 다시 Create 하면(저장 도중 워커가 죽어 미저장이 남은 경우)
/// 덮어써서 그 id 의 주석이 하나만, 새 값으로 남는지 확인합니다.
#[test]
fn create_with_existing_id_overwrites_instead_of_duplicating() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("duplicate.pdf");
    fs::copy(&f.sample, &path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let first = annotation(AnnotKind::Square, 0);
    engine
        .apply_annotation_ops(
            doc,
            vec![AnnotOp::Create {
                annotation: first.clone(),
            }],
        )
        .unwrap();
    engine.save(doc).unwrap();

    let mut second = first.clone();
    second.rect = PdfRect {
        left: 300.0,
        bottom: 300.0,
        right: 420.0,
        top: 360.0,
    };
    second.style.color = "#43a047".into();
    second.modified = "2026-12-24T14:00:00Z".into();
    engine
        .apply_annotation_ops(
            doc,
            vec![AnnotOp::Create {
                annotation: second.clone(),
            }],
        )
        .unwrap();
    engine.save(doc).unwrap();

    let same_id = |list: &[Annotation]| -> Vec<Annotation> {
        list.iter().filter(|a| a.id == first.id).cloned().collect()
    };
    assert_eq!(same_id(&list_all(engine, doc)), vec![second.clone()]);
    engine.close_document(doc).unwrap();
    let reopened = run_child("list", &path, &[]);
    assert_eq!(
        same_id(&reopened.annotations),
        vec![second],
        "새 프로세스에서도 하나만, 새 값이어야 합니다"
    );
}

/// 연 뒤 다른 프로그램이 파일을 바꾸면 제자리 저장은 정해진 문구의 `FileChanged` 로 거절되고
/// 파일·미저장 연산이 그대로이며, 다른 이름으로 저장하면 우리 주석이 새 파일에 들어가는지 확인합니다.
#[test]
fn save_refuses_after_external_change_but_save_as_keeps_work() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let path = f.dir.join("external.pdf");
    fs::copy(&f.sample, &path).unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let square = annotation(AnnotKind::Square, 0);
    engine
        .apply_annotation_ops(
            doc,
            vec![AnnotOp::Create {
                annotation: square.clone(),
            }],
        )
        .unwrap();
    let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    std::io::Write::write_all(&mut file, b"%changed by another program\n").unwrap();
    drop(file);
    let changed = fs::read(&path).unwrap();

    let error = engine.save(doc).unwrap_err();
    assert!(matches!(error, CoreError::FileChanged), "{error:?}");
    assert_eq!(
        error.to_string(),
        "파일이 다른 프로그램에서 변경되어 저장할 수 없습니다. 다른 이름으로 저장하세요."
    );
    assert_eq!(fs::read(&path).unwrap(), changed, "파일을 바꾸지 않습니다");

    let dest = f.dir.join("external-copy.pdf");
    let _ = fs::remove_file(&dest);
    engine.save_as(doc, &dest).unwrap();
    assert_eq!(fs::read(&path).unwrap(), changed, "원본은 그대로입니다");
    engine.close_document(doc).unwrap();
    let reopened = run_child("list", &dest, &[]);
    assert_same(
        "다른 이름으로 저장한 파일",
        &[square],
        &reopened.annotations,
    );
}

/// 텍스트 박스 글꼴 정보를 실제 주석 모듈에서 받는지 확인합니다.
#[test]
fn text_box_font_is_available() {
    let font = fixture().engine.text_box_font().unwrap();
    assert!(!font.family.is_empty());
    assert!(font.line_height > 0.0);
    println!("[annotations] 글꼴: {font:?}");
}
