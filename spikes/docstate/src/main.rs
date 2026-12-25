//! PDF 첨부 파일로 문서 상태를 담는 방식이 앱의 저장 경로와 맞는지 확인하는 실험입니다.
//!
//! `docstate all` 은 항목 1~5·7 을, `docstate big <pdf> <첨부 붙인 사본>` 은 항목 6 을 잽니다.
//! 저장은 모두 앱의 `save::save_document_with`(기록이 붙는 본체)로 합니다.

mod attach;
mod fixtures;
mod raw;
#[path = "../../../crates/mpdf-core/src/save/mod.rs"]
#[allow(dead_code, clippy::all)]
mod save;
#[path = "../../../crates/mpdf-core/tests/save_support/mod.rs"]
mod save_support;
#[path = "../../../crates/mpdf-core/src/test_pdf.rs"]
#[allow(dead_code)]
mod test_pdf;

// 포함한 저장 모듈의 `crate::CoreError`·`crate::types` 경로를 맞춥니다.
use mpdf_core::{CoreError, types};

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use pdfium_render::prelude::*;
use serde_json::{Value, json};

use attach::{read_attachment, write_attachment};
use fixtures::{Tree, foreign, kinds, with_attachments};
use save_support::*;
use types::SaveMode;

const NAME: &str = "mpdf-state.json";
const MAX: usize = 1 << 20;

/// 책갈피 `count` 개짜리 현실적인 상태 JSON 입니다. `round` 마다 내용이 다릅니다.
fn state(round: usize, count: usize) -> Vec<u8> {
    let marks: Vec<Value> = (0..count)
        .map(|i| json!({"page": i * 7 + round, "label": format!("{i}장 회차 {round}"), "createdAt": 1766600000000_u64 + (i * 977 + round) as u64}))
        .collect();
    serde_json::to_vec(&json!({"v": 1, "bookmarks": marks, "bookPageStart": 14,
        "view": {"page": round, "pageOffset": 0.25, "savedAt": 1766600000000_u64 + round as u64}}))
    .unwrap()
}

type Files = BTreeMap<String, Vec<u8>>;
type Change<'a> = &'a mut dyn FnMut(&dyn PdfiumLibraryBindings, FPDF_DOCUMENT) -> Result<(), CoreError>;

/// 앱의 저장 경로로 제자리 저장합니다.
fn save_with(path: &Path, change: Change<'_>) -> Result<(save::SaveReport, save::SaveTrace), String> {
    save::save_document_with(pdfium(), path, path, change, &save::Faults::default()).map_err(|e| e.to_string())
}

/// 첨부만 갱신하는 저장입니다.
fn save_state(path: &Path, bytes: &[u8]) -> Result<(save::SaveReport, save::SaveTrace), String> {
    save_with(path, &mut |b, doc| write_attachment(b, doc, NAME, bytes).map_err(CoreError::InvalidArgument))
}

/// 저장 뒤 있어야 할 첨부 목록입니다.
fn expected(existing: &[(String, Vec<u8>)], bytes: &[u8]) -> Files {
    let mut files: Files = existing.iter().cloned().collect();
    files.insert(NAME.into(), bytes.to_vec());
    files
}

/// 헤드리스 PDFKit 도구입니다.
struct Kit(PathBuf);

impl Kit {
    /// swift 도구를 작업 폴더에 빌드합니다.
    fn build() -> Self {
        let dir = work_dir("swift");
        let exe = dir.join("pdfkit-attach");
        let ok = Command::new("swiftc")
            .env("TMPDIR", &dir)
            .arg("-O").arg("-module-cache-path").arg(dir.join("cache")).arg("-o").arg(&exe)
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("swift/pdfkit-attach.swift"))
            .status().unwrap().success();
        assert!(ok, "swiftc 실패");
        Kit(exe)
    }

    /// PDFKit 으로 열어 (첨부 목록, 전체 결과)를 읽습니다.
    fn check(&self, path: &Path) -> (Files, Value) {
        let out = Command::new(&self.0).arg("check").arg(path).output().unwrap();
        let mut value: Value = serde_json::from_slice(&out.stdout).unwrap_or(json!({"open": false}));
        let mut files = Files::new();
        for item in value["attachments"].as_array().cloned().unwrap_or_default() {
            let name = item["UF"].as_str().or(item["F"].as_str()).unwrap_or("?").to_string();
            files.insert(name, raw::base64(item["data"].as_str().unwrap_or("")));
        }
        value["attachments"] = json!(files.keys().collect::<Vec<_>>());
        (files, value)
    }

    /// PDFKit 으로 주석을 달아 새 파일로 저장합니다.
    fn annotate(&self, from: &Path, to: &Path) -> bool {
        Command::new(&self.0).arg("annotate").arg(from).arg(to).status().unwrap().success()
    }
}

/// 저장 결과를 공통으로 검사해 어긋난 점을 모읍니다.
///
/// 구조 검사(`save::check_last_section`), 증분이면 원본 앞부분 불변과 `/Prev`, PDFium·PDFKit·lopdf 재열기,
/// 두 엔진에서 첨부 전체 목록과 내용이 `want` 와 같은지 봅니다.
fn verify(kit: Option<&Kit>, before: &[u8], path: &Path, report: &save::SaveReport, want: &Files) -> Vec<String> {
    let mut bad = Vec::new();
    let after = fs::read(path).unwrap();
    let mut prev = None;
    if report.mode == SaveMode::Incremental {
        if !after.starts_with(before) {
            bad.push("원본 앞부분이 바뀜".into());
        }
        let copy = path.with_extension("before");
        fs::write(&copy, before).unwrap();
        prev = Some(save::inspect(&copy).unwrap().startxref);
        fs::remove_file(&copy).unwrap();
    }
    if let Err(e) = save::check_last_section(path, prev) {
        bad.push(format!("구조 검사: {e}"));
    }
    match raw::Doc::open(&after) {
        Ok(doc) => {
            if &doc.attachments() != want {
                bad.push(format!("PDFium 첨부가 다름: {:?}", doc.attachments().keys()));
            }
            let bytes = read_attachment(pdfium().bindings(), doc.raw, NAME, MAX);
            if bytes.as_ref() != want.get(NAME) {
                bad.push("read_attachment 결과가 다름".into());
            }
        }
        Err(e) => bad.push(e),
    }
    if let Err(e) = lopdf::Document::load_mem(&after) {
        bad.push(format!("lopdf: {e}"));
    }
    if let Some(kit) = kit {
        let (files, value) = kit.check(path);
        if value["open"] != true {
            bad.push("PDFKit 이 열지 못함".into());
        } else if &files != want {
            bad.push(format!("PDFKit 첨부가 다름: {value}"));
        }
    }
    bad
}

/// 증분 구간에 새로 쓰인 객체를 (번호, 설명)으로 모읍니다. 스트림이면 푼 내용도 줍니다.
fn new_objects(path: &Path, before_len: usize) -> Vec<(u32, String, Option<Vec<u8>>)> {
    let doc = lopdf::Document::load(path).unwrap();
    let mut out = Vec::new();
    for (num, entry) in &doc.reference_table.entries {
        let lopdf::xref::XrefEntry::Normal { offset, generation } = entry else { continue };
        if (*offset as usize) < before_len {
            continue;
        }
        let Ok(object) = doc.get_object((*num, *generation)) else { continue };
        let (label, data) = match object {
            lopdf::Object::Stream(s) => {
                let data = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
                (format!("stream {}B", s.content.len()), Some(data))
            }
            lopdf::Object::Dictionary(d) => {
                let keys: Vec<String> = d.iter().map(|(k, _)| String::from_utf8_lossy(k).into_owned()).collect();
                (format!("dict[{}]", keys.join(",")), None)
            }
            other => (other.enum_variant().to_string(), None),
        };
        out.push((*num, label, data));
    }
    out
}

/// 항목 1: 추가·덮어쓰기와 갱신 방법(덮어쓰기 vs 지우고 다시 추가) 비교입니다.
fn item1(kit: &Kit) -> Value {
    let dir = work_dir("item1");
    let mut rows = Vec::new();
    for method in ["overwrite", "delete-add", "read-then-overwrite"] {
        let path = dir.join(format!("{method}.pdf"));
        let first = state(1, 30);
        let second = state(2, 30);
        let original = with_attachments(Tree::Flat, &foreign());
        fs::write(&path, &original).unwrap();
        let (r1, _) = save_state(&path, &first).unwrap();
        let bad1 = verify(Some(kit), &original, &path, &r1, &expected(&foreign(), &first));
        let middle = fs::read(&path).unwrap();
        let (r2, trace) = save_with(&path, &mut |b, doc| {
            if method == "delete-add" {
                raw::delete(b, doc, NAME);
            }
            if method == "read-then-overwrite" {
                read_attachment(b, doc, NAME, MAX);
            }
            write_attachment(b, doc, NAME, &second).map_err(CoreError::InvalidArgument)
        })
        .unwrap();
        let bad2 = verify(Some(kit), &middle, &path, &r2, &expected(&foreign(), &second));
        let objects = new_objects(&path, middle.len());
        let old_again = objects.iter().any(|(_, _, d)| d.as_deref() == Some(&first[..]));
        let listing: Vec<String> = objects.iter().map(|(n, l, _)| format!("{n}: {l}")).collect();
        rows.push(json!({"method": method, "pass": bad1.is_empty() && bad2.is_empty(), "problems": [bad1, bad2],
            "payload": second.len(), "addAppended": r1.appended, "updateAppended": r2.appended, "mode": format!("{:?}", r2.mode),
            "fullReason": trace.full_reason, "oldStreamRewritten": old_again, "newObjects": listing}));
    }
    // 덮어쓰기에서 같은 이름이 둘이 되지 않는지, 이름은 있는데 트리 키가 다른 문서, 크기 제한, 빈 내용도 봅니다.
    let mut edge = serde_json::Map::new();
    let b = pdfium().bindings();
    let path = dir.join("overwrite.pdf");
    let doc = raw::Doc::open(&fs::read(&path).unwrap()).unwrap();
    edge.insert("attachmentCountAfterUpdate".into(), json!(unsafe { b.FPDFDoc_GetAttachmentCount(doc.raw) }));
    edge.insert("maxLenExceededIsNone".into(), json!(read_attachment(b, doc.raw, NAME, 100).is_none()));
    edge.insert("missingNameIsNone".into(), json!(read_attachment(b, doc.raw, "none.json", MAX).is_none()));
    edge.insert("emptyWriteRejected".into(), json!(write_attachment(b, doc.raw, NAME, b"").is_err()));
    // 트리 키는 우리 이름인데 파일 이름이 다른 문서(다른 프로그램이 이름만 바꾼 경우)입니다.
    let odd = with_attachments(Tree::Flat, &[(NAME.to_string(), b"{}".to_vec())]);
    let text = raw::replace(&odd, format!("/F ({NAME}) /UF ({NAME})").as_bytes(), b"/F (mpdf-stat2.json) /UF (mpdf-stat2.json)");
    let odd_doc = raw::Doc::open(&text).unwrap();
    edge.insert("treeKeyTakenByOtherFileName".into(), json!(format!("{:?}", write_attachment(b, odd_doc.raw, NAME, b"{}"))));
    drop(odd_doc);
    // 반대: 파일 이름은 우리 것인데 트리 키가 다릅니다.
    let odd = raw::replace(&odd, format!("[({NAME}) ").as_bytes(), b"[(Untitled Object) ");
    let odd_path = dir.join("odd-key.pdf");
    fs::write(&odd_path, &odd).unwrap();
    let payload = state(3, 3);
    let result = save_state(&odd_path, &payload).map(|(r, _)| r);
    edge.insert("otherTreeKeySameFileName".into(), match result {
        Ok(r) => {
            let count = raw::Doc::open(&fs::read(&odd_path).unwrap()).unwrap().count();
            json!({"mode": format!("{:?}", r.mode), "count": count, "problems": verify(Some(kit), &odd, &odd_path, &r, &expected(&[], &payload))})
        }
        Err(e) => json!(e),
    });
    edge.insert("limits".into(), limits(kit, &dir));
    json!({"rows": rows, "edge": edge, "negativeControl": negative_control(kit, &dir)})
}

/// 한 저장에 두 번 쓰기, 첨부 200개인 문서, 1MiB 에 가까운 내용을 재어 봅니다.
fn limits(kit: &Kit, dir: &Path) -> Value {
    let original = test_pdf::sample_pdf();
    let path = dir.join("twice.pdf");
    fs::write(&path, &original).unwrap();
    let (first, second) = (state(1, 30), state(2, 30));
    let (report, _) = save_with(&path, &mut |b, doc| {
        write_attachment(b, doc, NAME, &first).map_err(CoreError::InvalidArgument)?;
        write_attachment(b, doc, NAME, &second).map_err(CoreError::InvalidArgument)
    })
    .unwrap();
    let left = new_objects(&path, original.len()).iter().any(|(_, _, d)| d.as_deref() == Some(&first[..]));
    let twice = json!({"appended": report.appended, "abandonedStreamInFile": left,
        "problems": verify(Some(kit), &original, &path, &report, &expected(&[], &second))});

    let many: Vec<(String, Vec<u8>)> = (0..200).map(|i| (format!("file-{i:03}.txt"), vec![b'x'; 100])).collect();
    let original = with_attachments(Tree::Flat, &many);
    let path = dir.join("many.pdf");
    fs::write(&path, &original).unwrap();
    let (report, trace) = save_state(&path, &second).unwrap();
    let many = json!({"existing": 200, "appended": report.appended, "mutateMs": trace.timings.iter().find(|t| t.0 == "mutate").unwrap().1,
        "problems": verify(Some(kit), &original, &path, &report, &expected(&many, &second))});

    let original = test_pdf::sample_pdf();
    let path = dir.join("large.pdf");
    fs::write(&path, &original).unwrap();
    let large = vec![b'7'; MAX];
    let (report, _) = save_state(&path, &large).unwrap();
    let large = json!({"payload": MAX, "appended": report.appended,
        "problems": verify(Some(kit), &original, &path, &report, &expected(&[], &large))});
    json!({"writeTwiceInOneSave": twice, "manyAttachments": many, "atMaxLen": large})
}

/// 검사가 어긋남을 실제로 잡는지 확인합니다. 셋 다 비어 있지 않아야 합니다.
fn negative_control(kit: &Kit, dir: &Path) -> Value {
    let original = with_attachments(Tree::Flat, &foreign());
    let path = dir.join("negative.pdf");
    fs::write(&path, &original).unwrap();
    let bytes = state(1, 30);
    let (report, _) = save_state(&path, &bytes).unwrap();
    let wrong_content = verify(Some(kit), &original, &path, &report, &expected(&foreign(), &state(9, 30)));
    let missing_other = verify(Some(kit), &original, &path, &report, &expected(&foreign()[..1], &bytes));
    // startxref 를 망가뜨리면 구조 검사가 실패해야 합니다.
    fs::write(&path, break_startxref(&fs::read(&path).unwrap(), 5)).unwrap();
    let broken = verify(None, &original, &path, &report, &expected(&foreign(), &bytes));
    assert!(wrong_content.len() >= 3 && missing_other.len() >= 2 && broken.iter().any(|b| b.contains("구조 검사")));
    json!({"wrongContent": wrong_content, "missingOther": missing_other, "brokenStartxref": broken})
}

/// 항목 2: 문서 종류별로 추가 → 갱신을 하고, 다른 첨부와 쪽 렌더가 그대로인지 봅니다.
fn item2(kit: &Kit) -> Value {
    let dir = work_dir("item2");
    let mut rows = Vec::new();
    for kind in kinds() {
        let path = dir.join(format!("{}.pdf", kind.name));
        fs::write(&path, &kind.bytes).unwrap();
        let render = page_content_hash(&path, 0);
        let mut before = kind.bytes.clone();
        let mut bad = Vec::new();
        let mut steps = Vec::new();
        for round in 1..=2 {
            let bytes = state(round, 30);
            match save_state(&path, &bytes) {
                Ok((report, trace)) => {
                    // 전체 저장으로 정리된 뒤의 두 번째 저장은 언제나 증분이어야 합니다.
                    let want = if kind.incremental || round == 2 { SaveMode::Incremental } else { SaveMode::Full };
                    if report.mode != want {
                        bad.push(format!("{round}회차 저장 방식 {:?}", report.mode));
                    }
                    bad.extend(verify(Some(kit), &before, &path, &report, &expected(&kind.existing, &bytes)));
                    let foreign_rewritten = new_objects(&path, before.len()).iter().any(|(_, _, d)| {
                        report.mode == SaveMode::Incremental && kind.existing.iter().any(|(_, f)| d.as_deref() == Some(&f[..]))
                    });
                    steps.push(json!({"mode": format!("{:?}", report.mode), "appended": report.appended,
                        "fullReason": trace.full_reason, "foreignStreamRewritten": foreign_rewritten}));
                }
                Err(e) => bad.push(format!("{round}회차 저장 실패: {e}")),
            }
            before = fs::read(&path).unwrap();
        }
        if page_content_hash(&path, 0) != render {
            bad.push("0쪽 렌더가 바뀜".into());
        }
        rows.push(json!({"kind": kind.name, "pass": bad.is_empty(), "problems": bad, "size": kind.bytes.len(),
            "existing": kind.existing.len(), "steps": steps}));
    }
    json!({"rows": rows})
}

/// 항목 3: 같은 문서를 20회 갱신하며 회당 증가량과 옛 스트림이 다시 쓰이는지를 봅니다.
fn item3(kit: &Kit) -> Value {
    let dir = work_dir("item3");
    let docs = [
        ("classic", test_pdf::sample_pdf(), vec![]),
        ("xrefstm-objstm", resave(&test_pdf::sample_pdf(), true, true), vec![]),
        ("aes-256", encrypt(&test_pdf::sample_pdf(), Cipher::Aes256), vec![]),
        ("attached-flat", with_attachments(Tree::Flat, &foreign()), foreign()),
    ];
    let mut rows = Vec::new();
    for (name, bytes, existing) in docs {
        for marks in [0, 30, 300] {
            let path = dir.join(format!("{name}-{marks}.pdf"));
            fs::write(&path, &bytes).unwrap();
            let mut before = bytes.clone();
            let (mut appended, mut bad, mut history) = (Vec::new(), Vec::new(), Vec::<Vec<u8>>::new());
            for round in 1..=20 {
                let payload = state(round, marks);
                let (report, _) = save_state(&path, &payload).unwrap();
                if report.mode != SaveMode::Incremental {
                    bad.push(format!("{round}회차 전체 저장"));
                }
                // PDFKit 대조는 첫 회·마지막 회만 합니다.
                let kit = (round == 1 || round == 20).then_some(kit);
                bad.extend(verify(kit, &before, &path, &report, &expected(&existing, &payload)));
                let objects = new_objects(&path, before.len());
                let count = |want: &[u8]| objects.iter().filter(|(_, _, d)| d.as_deref() == Some(want)).count();
                if count(&payload) != 1 {
                    bad.push(format!("{round}회차 새 스트림 {}개", count(&payload)));
                }
                if history.iter().chain(existing.iter().map(|(_, d)| d)).any(|old| count(old) > 0) {
                    bad.push(format!("{round}회차에 옛 스트림이나 다른 첨부가 다시 쓰임"));
                }
                history.push(payload);
                appended.push(report.appended);
                before = fs::read(&path).unwrap();
            }
            let last = history.last().unwrap();
            rows.push(json!({"doc": name, "bookmarks": marks, "pass": bad.is_empty(), "problems": bad, "payload": last.len(),
                "appended": appended, "total": appended.iter().sum::<u64>(),
                "flatePayload": miniz_oxide::deflate::compress_to_vec_zlib(last, 6).len()}));
        }
    }
    json!({"rows": rows})
}

/// 항목 4: 한 번의 저장에 주석 추가 또는 쪽 삭제·이동을 첨부 갱신과 함께 합니다.
fn item4(kit: &Kit) -> Value {
    let dir = work_dir("item4");
    let classic = test_pdf::sample_pdf();
    let docs = [
        ("classic", classic.clone(), vec![]),
        ("xrefstm-objstm", resave(&classic, true, true), vec![]),
        ("linearized", linearized_pdf(), vec![]),
        ("aes-256", encrypt(&classic, Cipher::Aes256), vec![]),
        ("linked", test_pdf::linked_pdf(), vec![]),
        ("attached-flat", with_attachments(Tree::Flat, &foreign()), foreign()),
        ("attached-kids", with_attachments(Tree::Kids, &foreign()), foreign()),
    ];
    let mut rows = Vec::new();
    for (name, bytes, existing) in docs {
        for case in ["annot", "pages"] {
            // 두 번 돌려 첨부가 없을 때와 있을 때를 모두 봅니다.
            let path = dir.join(format!("{name}-{case}.pdf"));
            fs::write(&path, &bytes).unwrap();
            let mut before = bytes.clone();
            let (mut bad, mut steps) = (Vec::new(), Vec::new());
            for round in 1..=2 {
                let payload = state(round, 30);
                let count = raw::Doc::open(&before).unwrap().pages();
                let hashes: Vec<u64> = (0..count).map(|p| page_content_hash(&path, p as u16)).collect();
                let text = format!("함께 {round}");
                let result = save_with(&path, &mut |b, doc| {
                    if case == "annot" {
                        add_square(b, doc, 0, &text)?;
                    } else {
                        // 1회차: 1쪽 삭제 뒤 0쪽을 끝으로 이동, 2회차: 마지막 쪽을 처음으로 이동
                        let (from, to) = if round == 1 {
                            unsafe { b.FPDFPage_Delete(doc, 1) };
                            (0, count - 2)
                        } else {
                            (count - 1, 0)
                        };
                        if unsafe { b.FPDF_MovePages(doc, [from].as_ptr(), 1, to) } == 0 {
                            return Err(CoreError::InvalidArgument("쪽 이동 실패".into()));
                        }
                    }
                    write_attachment(b, doc, NAME, &payload).map_err(CoreError::InvalidArgument)
                });
                let (report, trace) = match result {
                    Ok(done) => done,
                    Err(e) => {
                        bad.push(format!("{round}회차 저장 실패: {e}"));
                        break;
                    }
                };
                if report.mode != SaveMode::Incremental {
                    bad.push(format!("{round}회차 전체 저장: {:?}", trace.full_reason));
                }
                bad.extend(verify(Some(kit), &before, &path, &report, &expected(&existing, &payload)));
                let mut want = hashes.clone();
                if case == "pages" {
                    if round == 1 {
                        want.remove(1);
                        want.rotate_left(1);
                    } else {
                        want.rotate_right(1);
                    }
                }
                let now = fs::read(&path).unwrap();
                let got: Vec<u64> = (0..raw::Doc::open(&now).unwrap().pages()).map(|p| page_content_hash(&path, p as u16)).collect();
                if got != want {
                    bad.push(format!("{round}회차 쪽 순서·렌더가 다름"));
                }
                let (_, seen) = kit.check(&path);
                if seen["pages"] != json!(want.len()) {
                    bad.push(format!("{round}회차 PDFKit 쪽 수 {}", seen["pages"]));
                }
                if case == "annot" {
                    if !annotations(&path, 0).unwrap().iter().any(|(_, c)| *c == text) {
                        bad.push(format!("{round}회차 PDFium 주석 없음"));
                    }
                    if !seen["annotations"].as_array().unwrap().iter().any(|c| c == text.as_str()) {
                        bad.push(format!("{round}회차 PDFKit 주석 없음"));
                    }
                }
                steps.push(json!({"mode": format!("{:?}", report.mode), "appended": report.appended, "pages": got.len()}));
                before = now;
            }
            rows.push(json!({"doc": name, "case": case, "pass": bad.is_empty(), "problems": bad, "steps": steps}));
        }
    }
    json!({"rows": rows})
}

/// 항목 5: 쪽을 가져와 만든 새 문서에 원본 첨부가 들어가지 않는지 봅니다.
fn item5(kit: &Kit) -> Value {
    let dir = work_dir("item5");
    let b = pdfium().bindings();
    let payload = state(1, 30);
    let mut rows = Vec::new();
    for (name, bytes) in [
        ("classic", test_pdf::sample_pdf()),
        ("xrefstm-objstm", resave(&test_pdf::sample_pdf(), true, true)),
        ("attached-flat", with_attachments(Tree::Flat, &foreign())),
    ] {
        let path = dir.join(format!("{name}.pdf"));
        fs::write(&path, &bytes).unwrap();
        save_state(&path, &payload).unwrap();
        let source = raw::Doc::open(&fs::read(&path).unwrap()).unwrap();
        // 앱이 여는 보기용 핸들처럼 첨부를 먼저 읽은 원본에서 가져옵니다.
        assert!(read_attachment(b, source.raw, NAME, MAX).is_some());
        let made = raw::Doc::new();
        let pages: Vec<i32> = (0..source.pages()).collect();
        let ok = unsafe { b.FPDF_ImportPagesByIndex(made.raw, source.raw, pages.as_ptr(), pages.len() as _, 0) };
        let out = dir.join(format!("{name}-imported.pdf"));
        fs::write(&out, made.save(0)).unwrap();
        let count = raw::Doc::open(&fs::read(&out).unwrap()).unwrap().count();
        let leaked = new_objects(&out, 0).iter().any(|(_, l, d)| d.as_deref() == Some(&payload[..]) || l.contains("EF"));
        let (files, seen) = kit.check(&out);
        rows.push(json!({"doc": name, "pass": ok != 0 && made.count() == 0 && count == 0 && !leaked && files.is_empty() && seen["pages"] == json!(pages.len()),
            "countInMemory": made.count(), "countAfterSave": count, "dataLeaked": leaked, "pdfkit": seen}));
    }
    json!({"rows": rows})
}

/// 항목 7: PDFKit 이 주석을 달고 다시 쓴 파일에 첨부가 남는지, 그 파일을 다시 갱신할 수 있는지 봅니다.
fn item7(kit: &Kit) -> Value {
    let dir = work_dir("item7");
    let mut rows = Vec::new();
    for kind in kinds() {
        let path = dir.join(format!("{}.pdf", kind.name));
        fs::write(&path, &kind.bytes).unwrap();
        let payload = state(1, 30);
        save_state(&path, &payload).unwrap();
        let out = dir.join(format!("{}-pdfkit.pdf", kind.name));
        let wrote = kit.annotate(&path, &out);
        if !wrote {
            rows.push(json!({"kind": kind.name, "written": false}));
            continue;
        }
        let bytes = fs::read(&out).unwrap();
        let incremental = bytes.starts_with(&fs::read(&path).unwrap());
        let doc = raw::Doc::open(&bytes).unwrap();
        let kept = doc.attachments();
        let ours = read_attachment(pdfium().bindings(), doc.raw, NAME, MAX).as_deref() == Some(&payload[..]);
        drop(doc);
        let (kit_files, seen) = kit.check(&out);
        let next = state(2, 30);
        let again = match save_state(&out, &next) {
            Ok((r, t)) => json!({"mode": format!("{:?}", r.mode), "fullReason": t.full_reason,
                "problems": verify(Some(kit), &bytes, &out, &r, &expected(&if kept.len() > 1 { kind.existing.clone() } else { vec![] }, &next))}),
            Err(e) => json!(e),
        };
        rows.push(json!({"kind": kind.name, "written": true, "appendOnly": incremental, "ourStateKept": ours,
            "keptPdfium": kept.keys().collect::<Vec<_>>(), "keptPdfkit": kit_files.keys().collect::<Vec<_>>(),
            "annotations": seen["annotations"], "saveAgain": again}));
    }
    json!({"rows": rows, "previewApp": "미확인(화면 조작을 하지 않음)"})
}

/// 항목 6 준비: 큰 문서의 사본에 앱 저장 경로로 첨부를 붙입니다.
fn big_prepare(source: &Path, copy: &Path) -> Value {
    fs::copy(source, copy).unwrap();
    let mut saves = Vec::new();
    for round in 1..=3 {
        let started = Instant::now();
        let (report, trace) = save_state(copy, &state(round, 300)).unwrap();
        saves.push(json!({"ms": started.elapsed().as_secs_f64() * 1e3, "mode": format!("{:?}", report.mode), "appended": report.appended,
            "pdfiumRead": trace.pdfium_read, "timings": trace.timings.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>()}));
    }
    json!({"file": copy.file_name().unwrap().to_string_lossy(), "size": fs::metadata(copy).unwrap().len(), "saves": saves})
}

/// 항목 6 측정: 한 프로세스에서 문서를 한 번 열고 첨부를 읽는 시간을 잽니다.
fn big_read(path: &Path, cold: bool) -> Value {
    let b = pdfium().bindings();
    let resident = if cold { raw::evict(path) } else { raw::warm(path) };
    let started = Instant::now();
    let doc = raw::FileDoc::open(path);
    let pages = unsafe { b.FPDF_GetPageCount(doc.raw) };
    let open_ms = started.elapsed().as_secs_f64() * 1e3;
    let open_bytes = doc.bytes_read();
    let started = Instant::now();
    let found = read_attachment(b, doc.raw, NAME, MAX);
    let read_ms = started.elapsed().as_secs_f64() * 1e3;
    json!({"cold": cold, "residentBefore": resident, "pages": pages, "openMs": open_ms, "openBytes": open_bytes, "readMs": read_ms,
        "readBytes": doc.bytes_read() - open_bytes, "payload": found.map(|f| f.len())})
}

/// 결과를 `results/` 에 씁니다.
fn write_result(name: &str, value: &Value) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("results").join(name);
    fs::write(&path, serde_json::to_string_pretty(value).unwrap() + "\n").unwrap();
}

/// 결과의 통과 여부를 한 줄씩 출력합니다.
fn summarize(item: &str, value: &Value) {
    for row in value["rows"].as_array().unwrap() {
        let name: Vec<&str> = ["method", "kind", "doc", "case"].iter().filter_map(|k| row[k].as_str()).collect();
        println!("{item} {:<34} pass={} {}", name.join("/"), row["pass"], row["problems"]);
    }
}

/// 명령을 골라 실행합니다.
fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("all") => {
            let kit = Kit::build();
            type Item = fn(&Kit) -> Value;
            let items: [(&str, &str, Item); 6] = [
                ("1", "1-add-update.json", item1), ("2", "2-document-kinds.json", item2), ("3", "3-repeat-20.json", item3),
                ("4", "4-combined-save.json", item4), ("5", "5-import-pages.json", item5), ("7", "7-pdfkit-rewrite.json", item7),
            ];
            for (item, file, run) in items {
                let value = run(&kit);
                summarize(item, &value);
                write_result(file, &value);
            }
        }
        Some("big") => {
            let copy = PathBuf::from(&args[3]);
            let prepared = big_prepare(Path::new(&args[2]), &copy);
            let exe = std::env::current_exe().unwrap();
            let mut runs = Vec::new();
            for mode in ["cold", "warm"] {
                for _ in 0..5 {
                    let out = Command::new(&exe).args(["big-read", &args[3], mode]).output().unwrap();
                    runs.push(serde_json::from_slice::<Value>(&out.stdout).expect("측정 출력"));
                }
            }
            let value = json!({"document": prepared, "runs": runs});
            write_result("6-large-read.json", &value);
            println!("{}", serde_json::to_string_pretty(&value).unwrap());
        }
        Some("big-read") => println!("{}", big_read(Path::new(&args[2]), args[3] == "cold")),
        _ => eprintln!("사용법: docstate all | big <pdf> <사본>"),
    }
}
