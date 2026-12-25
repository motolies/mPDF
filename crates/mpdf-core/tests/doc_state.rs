//! 문서 상태 묶음(책갈피·책 쪽 번호 맞춤·마지막 읽던 자리)을 실제 PDF 에 쓰고 읽는 통합 테스트입니다(공개 API).
//!
//! 확인하는 것: 다시 열었을 때 같은 값, 증분 저장과 덧붙인 구간의 구조, 다른 첨부 보존, 주석·쪽 편집과 한 번의
//! 쓰기로 기록, 저널 복구, 읽지 못하는 묶음이 든 파일도 열리고 저장되는지, 쓰지 못할 때의 저장 실패.
//! 첨부는 PDFium 과 무관하게 lopdf 로도 읽어 대조합니다.
//!
//! "다음 실행"은 이 테스트 바이너리를 자식 프로세스로 다시 실행해 `child_step` 만 돌리는 방식입니다(PDFium
//! 바인딩은 프로세스당 한 번). 구조 검사는 `save` 모듈의 검사 함수를 쓰려고 `#[path]` 로 포함합니다
//! (`tests/save.rs` 와 같은 방식, PDFium 은 부르지 않음).
//! PDFKit 대조(`pdfkit_reads_and_keeps_doc_state`)는 swiftc 가 필요해 `#[ignore]` 입니다.

mod doc_state_support;
mod kinds_support;
#[path = "../src/save/mod.rs"]
#[allow(dead_code)]
mod save;
mod save_support;
#[path = "../src/test_pdf.rs"]
mod test_pdf;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, MutexGuard, OnceLock};

// 포함한 save 모듈의 `crate::CoreError`, `crate::types` 경로를 맞춥니다.
use mpdf_core::CoreError;
use mpdf_core::types;
use mpdf_core::{Engine, dev_library_path};
use serde::{Deserialize, Serialize};
use types::{
    AnnotKind, AnnotOp, Annotation, Bookmark, DocId, DocState, DocumentInfo, PageEdit,
    PageEditEntry, PageRange, SaveMode, StateView,
};

use doc_state_support::*;
use kinds_support::{all_kinds, annotation, assert_same, list_all};
use save_support::{Cipher, encrypt, resave};

/// 자식 프로세스 단계 이름을 넘기는 환경 변수입니다.
const STEP: &str = "MPDF_STATE_CHILD_STEP";

/// 함께 쓰는 엔진과 작업 폴더입니다.
struct Fixture {
    engine: Engine,
    dir: PathBuf,
}

/// 엔진을 처음 한 번 띄웁니다. 자식 프로세스는 부모가 만든 폴더를 지우지 않습니다.
fn fixture() -> &'static Fixture {
    static FIXTURE: OnceLock<Fixture> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("mpdf-core-doc-state");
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

/// 테스트를 하나씩 돌립니다(자식 프로세스가 같은 데이터 폴더를 씁니다).
fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// 시험마다 비운 폴더에 문서를 씁니다.
fn write_doc(test: &str, name: &str, bytes: &[u8]) -> PathBuf {
    let dir = fixture().dir.join(test);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{name}.pdf"));
    fs::write(&path, bytes).unwrap();
    path
}

/// 책갈피가 `pages` 에 있고 `view_page` 를 읽던 묶음입니다.
fn state(label: &str, pages: &[u32], view_page: u32) -> DocState {
    DocState {
        bookmarks: pages
            .iter()
            .map(|&page| Bookmark {
                page,
                label: format!("{label} {page}"),
                created_at: 1_766_600_000_000 + u64::from(page),
            })
            .collect(),
        book_page_start: pages.first().copied(),
        view: Some(StateView {
            page: view_page,
            page_offset: 0.25,
            saved_at: 1_766_600_000_999,
        }),
    }
}

/// 묶음이 파일 안에서 가져야 할 JSON 값입니다.
fn json_of(state: &DocState) -> serde_json::Value {
    let mut json = serde_json::to_value(state).unwrap();
    json["v"] = 1.into();
    json
}

/// 문서를 새로 열어 정보를 읽고 닫습니다.
fn reopen(path: &Path) -> DocumentInfo {
    let engine = &fixture().engine;
    let info = engine.open_document(path).unwrap();
    engine.close_document(info.doc_id).unwrap();
    info
}

/// 파일의 첨부가 `existing` 과 우리 묶음뿐이고 내용이 맞는지 lopdf 로 확인합니다.
fn assert_attached(label: &str, path: &Path, existing: &Files, want: &DocState) {
    let mut found = attachments(path);
    let ours = found
        .remove(STATE_NAME)
        .unwrap_or_else(|| panic!("{label}: 묶음 첨부가 없습니다"));
    let ours: serde_json::Value = serde_json::from_slice(&ours).unwrap();
    assert_eq!(ours, json_of(want), "{label}: 첨부 내용");
    assert!(found == *existing, "{label}: 다른 첨부가 달라졌습니다");
}

/// `before` 뒤에 증분 구간이 **하나만** 붙었고 그 구간이 저장 모듈의 구조 검사를 통과하는지 확인합니다.
/// 덧붙은 바이트 수를 돌려줍니다.
fn assert_one_increment(label: &str, before: &[u8], path: &Path) -> usize {
    let after = fs::read(path).unwrap();
    assert!(
        after.len() > before.len() && after.starts_with(before),
        "{label}: 원본 앞부분이 바뀌었습니다"
    );
    let probe = path.with_extension("before");
    fs::write(&probe, before).unwrap();
    let previous = save::inspect(&probe).expect("원본 진단").startxref;
    fs::remove_file(&probe).unwrap();
    save::check_last_section(path, Some(previous)).unwrap_or_else(|e| panic!("{label}: {e}"));
    after.len() - before.len()
}

/// 자식 프로세스가 부모에게 돌려주는 결과입니다.
#[derive(Debug, Default, Serialize, Deserialize)]
struct ChildReport {
    doc_state: Option<DocState>,
    recoverable: u32,
    recovered_ops: Vec<AnnotOp>,
    recovered_state: Option<DocState>,
    annotations: Vec<Annotation>,
}

/// 자식 프로세스(다음 실행)로 파일을 열어 한 단계를 돌립니다.
fn run_child(step: &str, pdf: &Path) -> ChildReport {
    let out = pdf.with_extension(format!("{step}.json"));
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
        .env(STEP, step)
        .env("MPDF_STATE_CHILD_PDF", pdf)
        .env("MPDF_STATE_CHILD_OUT", &out)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "자식 단계 {step} 실패:\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&fs::read(&out).unwrap()).unwrap()
}

/// 자식 프로세스 단계입니다. 부모 테스트가 환경 변수와 함께 실행할 때만 동작합니다.
///
/// - `read`: 열어서 묶음·주석과 복구 대기 변경을 읽기만 합니다. 저널이 남도록 문서를 닫지 않습니다.
/// - `recover`: 복구할 변경을 받아 저장하고 닫습니다.
#[test]
#[ignore = "doc_state 통합 테스트가 자식 프로세스로 실행합니다"]
fn child_step() {
    let Ok(step) = std::env::var(STEP) else {
        return;
    };
    let pdf = PathBuf::from(std::env::var("MPDF_STATE_CHILD_PDF").unwrap());
    let engine = &fixture().engine;
    let info = engine.open_document(&pdf).unwrap();
    let doc = info.doc_id;
    let recovered = engine.take_recovered_ops(doc).unwrap();
    if step == "recover" {
        engine.save(doc).unwrap();
    }
    let report = ChildReport {
        doc_state: info.doc_state,
        recoverable: info.recoverable_ops,
        recovered_ops: recovered.ops,
        recovered_state: recovered.doc_state,
        annotations: list_all(engine, doc),
    };
    if step == "recover" {
        engine.close_document(doc).unwrap();
    }
    fs::write(
        std::env::var("MPDF_STATE_CHILD_OUT").unwrap(),
        serde_json::to_vec(&report).unwrap(),
    )
    .unwrap();
}

/// 문서 종류마다 묶음을 저장하고 고쳐 저장해도 다시 열면 같은 값이고, 저장 방식과 다른 첨부가 맞는지
/// 확인합니다. 원래 전체 저장으로 넘어가는 문서도 묶음과 다른 첨부를 보존하고 다음부터는 증분입니다.
#[test]
fn round_trips_in_every_document_kind() {
    let _serial = serial();
    let engine = &fixture().engine;
    for kind in kinds() {
        let name = kind.name;
        let path = write_doc("kinds", name, &kind.bytes);
        let info = engine.open_document(&path).unwrap();
        let (doc, last) = (info.doc_id, info.page_count - 1);
        assert_eq!(info.doc_state, None, "{name}: 처음에는 묶음이 없습니다");

        let first = state("처음", &[0, last], 1);
        engine.set_doc_state(doc, first.clone()).unwrap();
        assert_eq!(fs::read(&path).unwrap(), kind.bytes, "{name}: 저장 전");
        let outcome = engine.save(doc).unwrap();
        assert_eq!(outcome.applied_ops, 0, "{name}: 주석 수만 셉니다");
        assert_eq!(
            outcome.mode,
            if kind.incremental {
                SaveMode::Incremental
            } else {
                SaveMode::Full
            },
            "{name}"
        );
        if kind.incremental {
            assert_one_increment(name, &kind.bytes, &path);
        } else {
            save::check_last_section(&path, None).unwrap_or_else(|e| panic!("{name}: {e}"));
        }
        assert_attached(name, &path, &kind.existing, &first);
        let again = reopen_elsewhere(&path);
        assert_eq!(again.doc_state, Some(first), "{name}: 다시 열기");
        assert_eq!(again.page_count, info.page_count, "{name}: 쪽 수");

        let before = fs::read(&path).unwrap();
        let second = state("고침", &[1], last);
        engine.set_doc_state(doc, second.clone()).unwrap();
        assert_eq!(
            engine.save(doc).unwrap().mode,
            SaveMode::Incremental,
            "{name}: 두 번째 저장"
        );
        engine.close_document(doc).unwrap();
        assert_one_increment(name, &before, &path);
        assert_attached(name, &path, &kind.existing, &second);
        assert_eq!(reopen(&path).doc_state, Some(second), "{name}: 고친 값");
    }
}

/// 열려 있는 문서의 사본을 만들어 새로 엽니다. 다른 경로이므로 앱에 기록이 없는 파일(다른 PC)과 같습니다.
fn reopen_elsewhere(path: &Path) -> DocumentInfo {
    let copy = path.with_extension("copy.pdf");
    fs::copy(path, &copy).unwrap();
    reopen(&copy)
}

/// 주석 12종과 묶음을 한 번의 증분으로 저장하면 다음 실행에서 둘 다 읽히는지 확인합니다.
#[test]
fn annotations_and_state_share_one_save() {
    let _serial = serial();
    let engine = &fixture().engine;
    let original = test_pdf::sample_pdf();
    let path = write_doc("together", "doc", &original);
    let doc = engine.open_document(&path).unwrap().doc_id;
    let created = all_kinds();
    let ops = created
        .iter()
        .cloned()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    let want = state("함께", &[0, 3], 2);
    engine.set_doc_state(doc, want.clone()).unwrap();
    engine.apply_annotation_ops(doc, ops).unwrap();
    let outcome = engine.save(doc).unwrap();
    assert_eq!(outcome.applied_ops as usize, created.len());
    assert_eq!(outcome.mode, SaveMode::Incremental);
    engine.close_document(doc).unwrap();
    assert_one_increment("주석과 함께", &original, &path);

    let next = run_child("read", &path);
    assert_eq!(next.recoverable, 0);
    assert_eq!(next.doc_state, Some(want.clone()));
    assert_same("묶음과 함께 저장한 주석", &created, &next.annotations);

    // 주석만 고쳐 저장하면 묶음은 그대로입니다.
    let doc = engine.open_document(&path).unwrap().doc_id;
    let note = AnnotOp::Create {
        annotation: annotation(AnnotKind::Note, 2),
    };
    engine.apply_annotation_ops(doc, vec![note]).unwrap();
    engine.save(doc).unwrap();
    engine.close_document(doc).unwrap();
    assert_eq!(state_streams(&path), 1, "묶음을 다시 쓰지 않습니다");
    assert_eq!(reopen(&path).doc_state, Some(want));
}

/// 묶음을 여러 번 쌓고 저장하면 마지막 값만 파일에 있고, 바뀐 것이 없으면 파일을 건드리지 않습니다.
#[test]
fn only_the_last_stacked_state_reaches_the_file() {
    let _serial = serial();
    let engine = &fixture().engine;
    let path = write_doc("last", "doc", &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    for page in 0..4 {
        engine
            .set_doc_state(doc, state("쌓기", &[page], page))
            .unwrap();
    }
    engine.save(doc).unwrap();
    assert_eq!(state_streams(&path), 1, "앞의 묶음은 파일에 남지 않습니다");
    let saved = fs::read(&path).unwrap();
    engine.save(doc).unwrap();
    assert_eq!(fs::read(&path).unwrap(), saved);
    // 비운 묶음도 값입니다(책갈피를 모두 지운 경우).
    engine.set_doc_state(doc, DocState::default()).unwrap();
    engine.save(doc).unwrap();
    engine.close_document(doc).unwrap();
    assert_eq!(state_streams(&path), 2, "옛 묶음 하나와 새 묶음 하나");
    assert_eq!(reopen(&path).doc_state, Some(DocState::default()));
}

/// 압축되지 않는 이름을 가진 책갈피 200개의 묶음입니다. 옛 스트림이 다시 쓰이면 회당 크기가 두 배가 됩니다.
fn heavy_state(round: u32) -> DocState {
    let mut seed = round.wrapping_mul(7919) + 1;
    let mut random = || {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        seed >> 8
    };
    let mut heavy = state("회차", &[round % 3], round % 3);
    heavy.bookmarks = (0..200)
        .map(|_| Bookmark {
            page: random() % 3,
            label: format!("{:06x}{:06x}{:06x}", random(), random(), random()),
            created_at: 1_766_600_000_000 + u64::from(random()),
        })
        .collect();
    heavy
}

/// 같은 문서에 12회 고쳐 저장: 매번 증분이고, 회당 덧붙는 크기가 늘지 않으며(옛 묶음·다른 첨부를 다시 쓰지
/// 않음), 끝까지 다시 열립니다.
#[test]
fn twelve_updates_stay_incremental_and_do_not_rewrite_old_streams() {
    let _serial = serial();
    let engine = &fixture().engine;
    let classic = test_pdf::sample_pdf();
    let attached = with_attachments(Tree::Flat, &foreign());
    let docs = [
        ("classic", classic.clone(), Files::new()),
        ("objstm", resave(&classic, true, true), Files::new()),
        ("aes-256", encrypt(&classic, Cipher::Aes256), Files::new()),
        ("attached", attached, files_of(&foreign())),
    ];
    for (name, bytes, existing) in docs {
        let path = write_doc("repeat", name, &bytes);
        let doc = engine.open_document(&path).unwrap().doc_id;
        let mut sizes = Vec::new();
        for round in 0..12 {
            let before = fs::read(&path).unwrap();
            let want = heavy_state(round);
            engine.set_doc_state(doc, want.clone()).unwrap();
            let outcome = engine.save(doc).unwrap();
            assert_eq!(outcome.mode, SaveMode::Incremental, "{name} {round}회차");
            sizes.push(assert_one_increment(name, &before, &path));
            assert_eq!(state_streams(&path), round as usize + 1, "{name} {round}");
            assert_attached(name, &path, &existing, &want);
        }
        engine.close_document(doc).unwrap();
        println!("[doc_state] {name}: 회당 덧붙음 {sizes:?}");
        let (low, high) = (*sizes.iter().min().unwrap(), *sizes.iter().max().unwrap());
        assert!(
            high < low + low / 5,
            "{name}: 회당 크기가 늘었습니다 {sizes:?}"
        );
        let info = reopen(&path);
        assert_eq!(info.doc_state, Some(heavy_state(11)), "{name}");
    }
}

/// 원래 쪽 번호의 순서로 만든 쪽 편집입니다(회전·빈 쪽 없음).
fn edit(order: &[u32]) -> PageEdit {
    PageEdit {
        pages: order
            .iter()
            .map(|&source| PageEditEntry {
                source,
                rotate_by: 0,
            })
            .collect(),
        blanks: Vec::new(),
    }
}

/// `old` 를 저장해 둔 5쪽 문서를 만들어 열고 (경로, 문서, 그때의 바이트)를 돌려줍니다.
fn opened_with(test: &str, name: &str, old: &DocState) -> (PathBuf, DocId, Vec<u8>) {
    let engine = &fixture().engine;
    let path = write_doc(test, name, &test_pdf::sample_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    engine.set_doc_state(doc, old.clone()).unwrap();
    engine.save(doc).unwrap();
    let bytes = fs::read(&path).unwrap();
    (path, doc, bytes)
}

/// 쪽 삭제·이동과 새 쪽 번호의 묶음을 증분 하나로 기록하고, 응답과 다시 연 결과에 실리는지 확인합니다.
/// 묶음을 넘기지 않은 편집은 파일의 묶음을 지금 쪽 수에 맞춰 돌려줍니다.
#[test]
fn page_edit_and_state_are_one_write() {
    let _serial = serial();
    let engine = &fixture().engine;
    let (path, doc, before) = opened_with("edit", "in-place", &state("옛", &[1, 4], 4));
    // 1쪽을 지우고 4쪽을 맨 앞으로 옮깁니다.
    let new = state("새", &[0], 0);
    let info = engine
        .apply_page_edits(doc, edit(&[4, 0, 2, 3]), None, Some(new.clone()))
        .unwrap();
    assert_eq!((info.page_count, info.doc_state), (4, Some(new.clone())));
    assert_one_increment("쪽 편집", &before, &path);
    assert_attached("쪽 편집", &path, &Files::new(), &new);
    let again = reopen_elsewhere(&path);
    assert_eq!((again.page_count, again.doc_state), (4, Some(new)));

    let kept = state("남김", &[0, 3], 3);
    engine.set_doc_state(doc, kept.clone()).unwrap();
    engine.save(doc).unwrap();
    let info = engine
        .apply_page_edits(doc, edit(&[0, 1]), None, None)
        .unwrap();
    engine.close_document(doc).unwrap();
    let fitted = info.doc_state.unwrap();
    assert_eq!(
        fitted.bookmarks,
        kept.bookmarks[..1],
        "없어진 쪽은 버립니다"
    );
    assert_eq!(fitted.view.unwrap().page, 1, "마지막 쪽으로 당깁니다");
    assert_attached("묶음 없이 편집", &path, &Files::new(), &kept);
}

/// 쪽 편집을 다른 이름으로 적용하면 새 묶음은 새 파일에만 있고 원본은 바이트까지 그대로입니다.
#[test]
fn page_edit_to_new_file_leaves_source_state() {
    let _serial = serial();
    let engine = &fixture().engine;
    let old = state("옛", &[1, 4], 4);
    let (path, doc, before) = opened_with("edit", "source", &old);
    let target = path.with_file_name("edited.pdf");
    let new = state("새", &[2], 1);
    let info = engine
        .apply_page_edits(doc, edit(&[4, 3, 2]), Some(&target), Some(new.clone()))
        .unwrap();
    engine.close_document(doc).unwrap();
    assert_eq!((info.page_count, info.doc_state), (3, Some(new.clone())));
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(reopen(&path).doc_state, Some(old));
    assert_eq!(reopen(&target).doc_state, Some(new));
}

/// 다른 이름으로 저장하면 묶음은 새 파일에 들어가고 원본은 그대로입니다. 이어서 저장하면 새 파일에 씁니다.
#[test]
fn save_as_puts_state_in_the_new_file_only() {
    let _serial = serial();
    let engine = &fixture().engine;
    let original = test_pdf::sample_pdf();
    let path = write_doc("save-as", "source", &original);
    let target = path.with_file_name("target.pdf");
    let doc = engine.open_document(&path).unwrap().doc_id;
    let first = state("사본", &[2], 3);
    engine.set_doc_state(doc, first.clone()).unwrap();
    let info = engine.save_as(doc, &target).unwrap();
    assert_eq!(info.doc_state, Some(first.clone()));
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(reopen(&path).doc_state, None);
    assert_one_increment("다른 이름으로 저장", &original, &target);
    assert_attached("다른 이름으로 저장", &target, &Files::new(), &first);

    let second = state("이어서", &[4], 4);
    engine.set_doc_state(doc, second.clone()).unwrap();
    engine.save(doc).unwrap();
    engine.close_document(doc).unwrap();
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(reopen(&target).doc_state, Some(second));
}

/// 추출·나누기·합치기로 만든 새 파일에는 묶음이 없고(스트림으로도 남지 않음), 묶음을 새로 저장할 수 있습니다.
#[test]
fn exported_files_have_no_state() {
    let _serial = serial();
    let engine = &fixture().engine;
    let (path, doc, before) = opened_with("export", "source", &state("원본", &[0, 1], 1));
    let dir = path.parent().unwrap();
    let extracted = dir.join("extracted.pdf");
    engine
        .extract_pages(doc, vec![PageRange { first: 0, last: 1 }], &extracted)
        .unwrap();
    let parts = engine.split_every(doc, 3, dir, "part").unwrap();
    engine.close_document(doc).unwrap();
    let merged = dir.join("merged.pdf");
    engine
        .merge_files(vec![path.clone(), extracted.clone()], &merged)
        .unwrap();
    for made in parts.iter().chain([&extracted, &merged]) {
        let label = made.display();
        assert_eq!(reopen(made).doc_state, None, "{label}");
        assert!(attachments(made).is_empty(), "{label}");
        assert_eq!(state_streams(made), 0, "{label}");
    }
    assert_eq!(fs::read(&path).unwrap(), before);

    let doc = engine.open_document(&merged).unwrap().doc_id;
    let want = state("합본", &[6], 6);
    engine.set_doc_state(doc, want.clone()).unwrap();
    engine.save(doc).unwrap();
    engine.close_document(doc).unwrap();
    assert_eq!(reopen(&merged).doc_state, Some(want));
}

/// 저장하지 않고 끝난 세션의 묶음을 다음 실행이 저널에서 되살리고, 저장하면 파일에 들어가는지 확인합니다.
#[test]
fn unsaved_state_is_recovered_by_next_process() {
    let _serial = serial();
    let engine = &fixture().engine;
    let saved = state("저장됨", &[0], 0);
    let (path, doc, before) = opened_with("recover", "doc", &saved);
    let square = AnnotOp::Create {
        annotation: annotation(AnnotKind::Square, 0),
    };
    let last = state("나중", &[2, 4], 4);
    engine.set_doc_state(doc, state("먼저", &[1], 1)).unwrap();
    engine
        .apply_annotation_ops(doc, vec![square.clone()])
        .unwrap();
    engine.set_doc_state(doc, last.clone()).unwrap();
    // 이 세션은 닫지 않은 채(비정상 종료와 같음) 다음 실행이 같은 파일을 엽니다.
    let next = run_child("recover", &path);
    assert_eq!(next.recoverable, 3);
    assert_eq!(next.doc_state, Some(saved), "열 때는 파일의 값입니다");
    assert_eq!(next.recovered_ops, vec![square]);
    assert_eq!(next.recovered_state, Some(last.clone()));
    assert_one_increment("복구 저장", &before, &path);

    let after = run_child("read", &path);
    assert_eq!(after.recoverable, 0);
    assert_eq!(after.doc_state, Some(last));
    assert!(after.annotations.iter().any(|a| a.id == "it-square-0"));
    engine.close_document(doc).unwrap();
}

/// 읽지 못하는 묶음이나 쪽 수를 넘는 묶음이 든 파일도 열리고, 그 뒤 저장하면 새 묶음으로 바뀝니다.
#[test]
fn unreadable_or_out_of_range_states_do_not_block_opening() {
    let _serial = serial();
    let engine = &fixture().engine;
    let beyond = r#"{"v":1,"bookmarks":[{"page":1,"label":"안","createdAt":1},{"page":90,"label":"밖","createdAt":2}],"bookPageStart":50,"view":{"page":80,"pageOffset":7.5,"savedAt":3}}"#;
    let fitted = DocState {
        bookmarks: vec![Bookmark {
            page: 1,
            label: "안".into(),
            created_at: 1,
        }],
        book_page_start: None,
        view: Some(StateView {
            page: 2,
            page_offset: 1.0,
            saved_at: 3,
        }),
    };
    let valid = r#"{"v":1,"bookPageStart":2}"#;
    let start = DocState {
        book_page_start: Some(2),
        ..DocState::default()
    };
    let padded = |total: usize| format!("{valid}{}", " ".repeat(total - valid.len()));
    let cases = [
        ("unknown-version", r#"{"v":2,"bookmarks":[]}"#.into(), None),
        ("broken-json", r#"{"v":1,"bookmarks":[{"#.into(), None),
        ("not-json", "\u{0}\u{1}binary".into(), None),
        ("empty", String::new(), None),
        ("at-limit", padded(1024 * 1024), Some(start)),
        ("over-limit", padded(1024 * 1024 + 1), None),
        ("beyond-pages", beyond.to_string(), Some(fitted)),
    ];
    for (name, content, want) in cases {
        let files = [file(STATE_NAME, content), file("z-memo.txt", *b"memo")];
        let bytes = with_attachments(Tree::Flat, &files);
        let path = write_doc("lenient", name, &bytes);
        let info = engine.open_document(&path).unwrap();
        assert_eq!(info.doc_state, want, "{name}");

        // 묶음을 건드리지 않는 저장도 되고, 새 묶음도 기록됩니다.
        let note = AnnotOp::Create {
            annotation: annotation(AnnotKind::Note, 0),
        };
        engine
            .apply_annotation_ops(info.doc_id, vec![note])
            .unwrap();
        engine.save(info.doc_id).unwrap();
        let new = state("새로", &[0, 2], 1);
        engine.set_doc_state(info.doc_id, new.clone()).unwrap();
        assert_eq!(
            engine.save(info.doc_id).unwrap().mode,
            SaveMode::Incremental
        );
        engine.close_document(info.doc_id).unwrap();
        assert_attached(name, &path, &files_of(&files[1..]), &new);
        assert_eq!(reopen(&path).doc_state, Some(new), "{name}: 새 묶음");
    }
}

/// 폴더 안의 파일 이름 목록입니다(임시 파일이 남지 않았는지 볼 때 씁니다).
fn names_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

/// 이름 트리의 키만 우리 것과 같은 남의 첨부가 있으면 저장·다른 이름으로 저장·쪽 편집이 원인을 알리는 오류로
/// 실패하고, 파일·미저장 변경·저널이 그대로 남는지 확인합니다. 묶음이 없는 저장은 됩니다.
#[test]
fn name_conflict_fails_the_save_and_keeps_everything() {
    let _serial = serial();
    let engine = &fixture().engine;
    let bytes = with_attachments(
        Tree::Flat,
        &[keyed(STATE_NAME, "someone-else.json", *b"{}")],
    );
    let path = write_doc("conflict", "doc", &bytes);
    let dir = path.parent().unwrap();
    let doc = engine.open_document(&path).unwrap().doc_id;
    let square = AnnotOp::Create {
        annotation: annotation(AnnotKind::Square, 0),
    };
    let want = state("막힘", &[1], 1);
    engine
        .apply_annotation_ops(doc, vec![square.clone()])
        .unwrap();
    engine.set_doc_state(doc, want.clone()).unwrap();
    let before = names_in(dir);

    let blocked = |error: CoreError| {
        let message = error.to_string();
        assert!(
            message.contains(STATE_NAME) && message.contains("다른 첨부"),
            "원인이 드러나야 합니다: {message}"
        );
    };
    blocked(engine.save(doc).unwrap_err());
    blocked(engine.save_as(doc, &dir.join("copy.pdf")).unwrap_err());
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(names_in(dir), before, "새 파일·임시 파일이 없어야 합니다");
    let next = run_child("read", &path);
    assert_eq!(next.recoverable, 2);
    assert_eq!(next.recovered_ops, vec![square.clone()]);
    assert_eq!(next.recovered_state, Some(want.clone()));
    engine.close_document(doc).unwrap();

    let doc = engine.open_document(&path).unwrap().doc_id;
    blocked(
        engine
            .apply_page_edits(doc, edit(&[1, 0]), None, Some(want))
            .unwrap_err(),
    );
    assert_eq!(fs::read(&path).unwrap(), bytes);
    engine.apply_annotation_ops(doc, vec![square]).unwrap();
    engine.save(doc).unwrap();
    engine.close_document(doc).unwrap();
    assert_eq!(
        attachments(&path),
        Files::from([("someone-else.json".into(), b"{}".to_vec())])
    );
}

/// 다시 읽지 못할 만큼 큰 묶음은 저장이 실패하고 파일이 그대로이며, 줄이면 저장됩니다.
#[test]
fn oversized_state_fails_instead_of_vanishing() {
    let _serial = serial();
    let engine = &fixture().engine;
    let original = test_pdf::sample_pdf();
    let path = write_doc("oversized", "doc", &original);
    let doc = engine.open_document(&path).unwrap().doc_id;
    let mut big = state("큼", &[0], 0);
    big.bookmarks[0].label = "x".repeat(1024 * 1024);
    engine.set_doc_state(doc, big).unwrap();
    let error = engine.save(doc).unwrap_err();
    assert!(matches!(error, CoreError::InvalidArgument(_)), "{error}");
    assert_eq!(fs::read(&path).unwrap(), original);
    let small = state("작음", &[0], 0);
    engine.set_doc_state(doc, small.clone()).unwrap();
    engine.save(doc).unwrap();
    engine.close_document(doc).unwrap();
    assert_eq!(reopen(&path).doc_state, Some(small));
}

/// PDFKit 대조(macOS, swiftc 필요): 묶음을 두 번 저장한 모든 종류의 파일이 PDFKit 으로 열려 첨부 내용이 같고,
/// PDFKit 이 주석을 달아 다시 쓴 파일에서도 묶음이 읽히고 다시 저장되는지 확인합니다.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "swiftc 로 PDFKit 검증기를 빌드합니다"]
fn pdfkit_reads_and_keeps_doc_state() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let tool = f.dir.join("pdfkit-attach");
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/doc_state_support/pdfkit-attach.swift");
    assert!(
        Command::new("swiftc")
            .args(["-O", "-o"])
            .arg(&tool)
            .arg(&script)
            .status()
            .unwrap()
            .success()
    );
    for kind in kinds() {
        let name = kind.name;
        let path = write_doc("pdfkit", name, &kind.bytes);
        let info = engine.open_document(&path).unwrap();
        let want = state("둘째", &[0, 2], 2);
        for next in [state("첫째", &[1], 0), want.clone()] {
            engine.set_doc_state(info.doc_id, next).unwrap();
            engine.save(info.doc_id).unwrap();
        }
        engine.close_document(info.doc_id).unwrap();

        let out = Command::new(&tool)
            .arg("check")
            .arg(&path)
            .output()
            .unwrap();
        let seen: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(seen["open"], true, "{name}");
        assert_eq!(seen["pages"], info.page_count, "{name}");
        let mut files: Files = seen["attachments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                let name = item["UF"].as_str().or(item["F"].as_str()).unwrap();
                (name.into(), base64(item["data"].as_str().unwrap()))
            })
            .collect();
        let ours: serde_json::Value =
            serde_json::from_slice(&files.remove(STATE_NAME).unwrap()).unwrap();
        assert_eq!(ours, json_of(&want), "{name}");
        assert!(files == kind.existing, "{name}: 다른 첨부");

        let rewritten = path.with_extension("pdfkit.pdf");
        let status = Command::new(&tool)
            .arg("annotate")
            .args([&path, &rewritten])
            .status()
            .unwrap();
        assert!(status.success(), "{name}: PDFKit 저장");
        let info = engine.open_document(&rewritten).unwrap();
        assert_eq!(info.doc_state, Some(want), "{name}: PDFKit 이 다시 쓴 파일");
        let after = state("다시", &[1], 1);
        engine.set_doc_state(info.doc_id, after.clone()).unwrap();
        engine.save(info.doc_id).unwrap();
        engine.close_document(info.doc_id).unwrap();
        assert_eq!(reopen(&rewritten).doc_state, Some(after), "{name}");
        println!("[doc_state] PDFKit {name}: 통과");
    }
}
