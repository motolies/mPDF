//! 문서 상태 묶음 통합 시험(`tests/doc_state.rs`)의 고정물과, PDFium 을 거치지 않고 첨부를 확인하는 도우미입니다.
//!
//! 첨부가 있는 문서만 여기서 만들고 나머지 종류는 `save_support`·`test_pdf` 의 것을 다시 씁니다.

use std::collections::BTreeMap;
use std::path::Path;

use lopdf::{Dictionary, Document, Object};

use crate::save_support::*;
use crate::test_pdf;

/// 묶음을 담는 첨부의 이름입니다(`src/doc_state.rs` 와 같은 값이어야 합니다).
pub const STATE_NAME: &str = "mpdf-state.json";

/// 첨부 이름 → 내용입니다.
pub type Files = BTreeMap<String, Vec<u8>>;

/// 이미 있는 첨부를 담는 모양입니다.
#[derive(Clone, Copy, PartialEq)]
pub enum Tree {
    /// `/Names` 배열 하나
    Flat,
    /// `/Kids` 로 나뉜 이름 트리(`/Limits` 있음)
    Kids,
    /// 파일 사양이 간접 참조가 아니라 배열 안에 바로 있음
    Inline,
}

/// 고정물에 넣을 첨부 하나입니다.
pub struct Attached {
    /// 이름 트리의 키
    key: String,
    /// 파일 사양의 이름(`/F`, `/UF`)
    file: String,
    data: Vec<u8>,
}

/// 키와 파일 이름이 같은 보통 첨부입니다.
pub fn file(name: &str, data: impl Into<Vec<u8>>) -> Attached {
    keyed(name, name, data)
}

/// 키와 파일 이름이 다른 첨부입니다.
pub fn keyed(key: &str, file: &str, data: impl Into<Vec<u8>>) -> Attached {
    Attached {
        key: key.into(),
        file: file.into(),
        data: data.into(),
    }
}

/// 다른 프로그램이 넣은 첨부입니다. 이름 순서가 우리 첨부의 앞과 뒤입니다.
pub fn foreign() -> Vec<Attached> {
    let big: Vec<u8> = (0..60_000_u32)
        .map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8)
        .collect();
    vec![
        file("a-report.bin", big),
        file("z-memo.txt", *b"other attachment"),
    ]
}

/// 첨부 목록을 비교하기 좋은 모양으로 바꿉니다.
pub fn files_of(list: &[Attached]) -> Files {
    list.iter()
        .map(|a| (a.file.clone(), a.data.clone()))
        .collect()
}

/// 첨부가 있는 3쪽 문서(고전 xref)를 만듭니다. 첨부는 키 순서로 넘겨야 합니다.
///
/// 내용은 `/EF` 의 `/F` 와 `/UF` 양쪽에 둡니다(여러 PDF 도구가 쓰는 모양).
pub fn with_attachments(tree: Tree, files: &[Attached]) -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let font = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
    let mut kids = Vec::new();
    for index in 0..3 {
        let text = format!("BT /F1 24 Tf 72 700 Td (Attached page {index}) Tj ET\n");
        let content = b.add_stream("", text.as_bytes());
        let page = b.add(format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 612 792] \
             /Resources << /Font << /F1 {font} 0 R >> >> /Contents {content} 0 R >>"
        ));
        kids.push(format!("{page} 0 R"));
    }
    b.set(
        pages,
        format!("<< /Type /Pages /Kids [{}] /Count 3 >>", kids.join(" ")),
    );
    let mut pairs = Vec::new();
    for Attached { key, file, data } in files {
        let stream = b.add_stream("/Type /EmbeddedFile", data);
        let spec = format!(
            "<< /Type /Filespec /F ({file}) /UF ({file}) /EF << /F {stream} 0 R /UF {stream} 0 R >> >>"
        );
        let value = match tree {
            Tree::Inline => spec,
            Tree::Flat | Tree::Kids => format!("{} 0 R", b.add(spec)),
        };
        pairs.push(format!("({key}) {value}"));
    }
    let names = match tree {
        Tree::Flat | Tree::Inline => {
            format!("<< /EmbeddedFiles << /Names [{}] >> >>", pairs.join(" "))
        }
        Tree::Kids => {
            let leaves: Vec<String> = files
                .iter()
                .zip(&pairs)
                .map(|(Attached { key, .. }, pair)| {
                    let leaf = format!("<< /Limits [({key}) ({key})] /Names [{pair}] >>");
                    format!("{} 0 R", b.add(leaf))
                })
                .collect();
            format!("<< /EmbeddedFiles << /Kids [{}] >> >>", leaves.join(" "))
        }
    };
    let names = b.add(names);
    b.set(
        catalog,
        format!("<< /Type /Catalog /Pages {pages} 0 R /Names {names} 0 R >>"),
    );
    b.finish(catalog)
}

/// 문서 종류 하나입니다.
pub struct Kind {
    pub name: &'static str,
    pub bytes: Vec<u8>,
    /// 증분 저장을 기대하면 참, 저장 모듈이 원래 전체 저장으로 넘기는 문서면 거짓입니다.
    pub incremental: bool,
    /// 원래 있던 첨부입니다.
    pub existing: Files,
}

/// 확인할 문서 종류를 모두 만듭니다.
pub fn kinds() -> Vec<Kind> {
    let classic = test_pdf::sample_pdf();
    let objstm = resave(&classic, true, true);
    let flat = with_attachments(Tree::Flat, &foreign());
    let kind = |name, bytes, incremental| Kind {
        name,
        bytes,
        incremental,
        existing: Files::new(),
    };
    let attached = |name, bytes, incremental| Kind {
        existing: files_of(&foreign()),
        ..kind(name, bytes, incremental)
    };
    let twice = add_lopdf_increment(add_lopdf_increment(classic.clone(), "1"), "2");
    vec![
        kind("classic", classic.clone(), true),
        kind("xrefstm-only", resave(&classic, false, true), true),
        kind("xrefstm-objstm", objstm.clone(), true),
        kind(
            "xrefstm-flate-predictor",
            compress_last_xref_stream(&objstm),
            true,
        ),
        kind("linearized", linearized_pdf(), true),
        kind("multi-increment", twice, true),
        kind("rc4-128", encrypt(&classic, Cipher::Rc4_128), true),
        kind("aes-128", encrypt(&classic, Cipher::Aes128), true),
        kind("aes-256", encrypt(&classic, Cipher::Aes256), true),
        attached("attached-flat", flat.clone(), true),
        attached(
            "attached-kids",
            with_attachments(Tree::Kids, &foreign()),
            true,
        ),
        attached(
            "attached-inline",
            with_attachments(Tree::Inline, &foreign()),
            true,
        ),
        attached("attached-objstm", resave(&flat, true, true), true),
        attached("attached-aes-256", encrypt(&flat, Cipher::Aes256), true),
        // 아래는 저장 모듈이 원래 전체 저장으로 넘기는 문서입니다(주석 저장도 같음).
        kind("hybrid-xrefstm", hybrid_pdf(&classic), false),
        kind("broken-startxref", break_startxref(&classic, 7), false),
        attached("attached-broken", break_startxref(&flat, 7), false),
    ]
}

/// 파일의 첨부를 lopdf 로 읽습니다(PDFium 과 무관한 확인). 파일 이름이 겹치면 실패합니다.
pub fn attachments(path: &Path) -> Files {
    let doc = Document::load(path).expect("lopdf 로 열기");
    let mut found = Files::new();
    let tree = doc
        .catalog()
        .ok()
        .and_then(|catalog| child(&doc, catalog, b"Names"))
        .and_then(|names| child(&doc, names, b"EmbeddedFiles"));
    if let Some(tree) = tree {
        collect(&doc, tree, &mut found);
    }
    found
}

/// 사전의 값을 참조를 따라가 사전으로 읽습니다.
fn child<'a>(doc: &'a Document, dict: &'a Dictionary, key: &[u8]) -> Option<&'a Dictionary> {
    doc.dereference(dict.get(key).ok()?).ok()?.1.as_dict().ok()
}

/// 이름 트리 마디 아래의 첨부를 모읍니다.
fn collect(doc: &Document, node: &Dictionary, found: &mut Files) {
    let list = |key: &[u8]| -> Vec<Object> {
        node.get(key)
            .and_then(|value| doc.dereference(value))
            .and_then(|(_, value)| value.as_array())
            .cloned()
            .unwrap_or_default()
    };
    for kid in list(b"Kids") {
        collect(
            doc,
            doc.dereference(&kid).unwrap().1.as_dict().unwrap(),
            found,
        );
    }
    for pair in list(b"Names").chunks(2) {
        let spec = doc.dereference(&pair[1]).unwrap().1.as_dict().unwrap();
        let name = spec.get(b"UF").or_else(|_| spec.get(b"F")).unwrap();
        let name = lopdf::decode_text_string(doc.dereference(name).unwrap().1).unwrap();
        let stream = child(doc, spec, b"EF").unwrap().get(b"F").unwrap();
        let stream = doc.dereference(stream).unwrap().1.as_stream().unwrap();
        let data = stream
            .decompressed_content()
            .unwrap_or_else(|_| stream.content.clone());
        assert!(
            found.insert(name.clone(), data).is_none(),
            "첨부 이름 {name} 이 겹칩니다"
        );
    }
}

/// 묶음 JSON 이 든 스트림의 수입니다. 이름 트리에서 빠졌지만 파일에 남은 옛 묶음도 셉니다.
pub fn state_streams(path: &Path) -> usize {
    let doc = Document::load(path).expect("lopdf 로 열기");
    doc.objects
        .values()
        .filter_map(|object| object.as_stream().ok())
        .filter(|stream| {
            let data = stream
                .decompressed_content()
                .unwrap_or_else(|_| stream.content.clone());
            data.starts_with(br#"{"v":"#)
        })
        .count()
}

/// 표준 base64 를 풉니다(swift 도구 출력용).
pub fn base64(text: &str) -> Vec<u8> {
    let (mut acc, mut bits, mut out) = (0_u32, 0, Vec::new());
    for c in text.bytes() {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => break,
        };
        acc = (acc << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}
