//! 첨부 시험용 문서를 만듭니다. 나머지 종류는 `save_support`·`test_pdf` 의 것을 다시 씁니다.

use crate::save_support::*;
use crate::test_pdf;

/// 이미 있는 첨부를 담는 모양입니다.
#[derive(Clone, Copy, PartialEq)]
pub enum Tree {
    /// `/Names` 배열 하나
    Flat,
    /// `/Kids` 로 나뉜 이름 트리(`/Limits` 있음)
    Kids,
    /// 파일 사양이 간접 참조가 아니라 배열 안에 바로 있음
    Inline,
    /// `/Names` 는 있지만 `/EmbeddedFiles` 가 없음(이름 있는 목적지만)
    NamesOnly,
}

/// 다른 프로그램이 넣은 것처럼 만든 첨부입니다. 하나는 이름 순서가 앞, 하나는 뒤입니다.
pub fn foreign() -> Vec<(String, Vec<u8>)> {
    let big: Vec<u8> = (0..60_000_u32).map(|i| (i.wrapping_mul(2654435761) >> 24) as u8).collect();
    vec![("a-report.bin".into(), big), ("z-memo.txt".into(), b"other attachment".to_vec())]
}

/// 첨부가 있는 3쪽 문서(고전 xref)를 만듭니다. `extra` 는 더 넣을 첨부입니다.
pub fn with_attachments(tree: Tree, files: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let font = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
    let mut kids = Vec::new();
    for index in 0..3 {
        let content = b.add_stream("", format!("BT /F1 24 Tf 72 700 Td (Attached page {index}) Tj ET\n").as_bytes());
        let page = b.add(format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font} 0 R >> >> /Contents {content} 0 R >>"
        ));
        kids.push(format!("{page} 0 R"));
    }
    b.set(pages, format!("<< /Type /Pages /Kids [{}] /Count 3 >>", kids.join(" ")));
    let mut pairs = Vec::new();
    for (name, data) in files {
        let stream = b.add_stream("/Type /EmbeddedFile", data);
        let spec = format!("<< /Type /Filespec /F ({name}) /UF ({name}) /EF << /F {stream} 0 R >> >>");
        let value = if tree == Tree::Inline { spec } else { format!("{} 0 R", b.add(spec)) };
        pairs.push((name.clone(), value));
    }
    let names = match tree {
        Tree::NamesOnly => format!("<< /Dests << /Names [(top) [{} /Fit]] >> >>", kids[0]),
        Tree::Flat | Tree::Inline => {
            let list: Vec<String> = pairs.iter().map(|(n, v)| format!("({n}) {v}")).collect();
            format!("<< /EmbeddedFiles << /Names [{}] >> >>", list.join(" "))
        }
        Tree::Kids => {
            let leaves: Vec<String> = pairs
                .iter()
                .map(|(n, v)| format!("{} 0 R", b.add(format!("<< /Limits [({n}) ({n})] /Names [({n}) {v}] >>"))))
                .collect();
            format!("<< /EmbeddedFiles << /Kids [{}] >> >>", leaves.join(" "))
        }
    };
    let names = b.add(names);
    b.set(catalog, format!("<< /Type /Catalog /Pages {pages} 0 R /Names {names} 0 R >>"));
    b.finish(catalog)
}

/// 문서 종류 하나입니다.
pub struct Kind {
    pub name: &'static str,
    pub bytes: Vec<u8>,
    /// 증분 저장을 기대하면 true, 전체 저장으로 넘어가는 것이 정상이면 false 입니다.
    pub incremental: bool,
    /// 원래 있던 첨부입니다.
    pub existing: Vec<(String, Vec<u8>)>,
}

/// 확인할 문서 종류를 모두 만듭니다.
pub fn kinds() -> Vec<Kind> {
    let classic = test_pdf::sample_pdf();
    let objstm = resave(&classic, true, true);
    let flat = with_attachments(Tree::Flat, &foreign());
    let kind = |name, bytes, incremental| Kind { name, bytes, incremental, existing: Vec::new() };
    let attached = |name, bytes| Kind { name, bytes, incremental: true, existing: foreign() };
    vec![
        kind("classic-no-names", classic.clone(), true),
        kind("xrefstm-only", resave(&classic, false, true), true),
        kind("xrefstm-objstm", objstm.clone(), true),
        kind("xrefstm-flate-predictor", compress_last_xref_stream(&objstm), true),
        kind("linearized", linearized_pdf(), true),
        kind("multi-increment-classic", add_lopdf_increment(add_lopdf_increment(classic.clone(), "1"), "2"), true),
        kind("encrypted-rc4-128", encrypt(&classic, Cipher::Rc4_128), true),
        kind("encrypted-aes-128", encrypt(&classic, Cipher::Aes128), true),
        kind("encrypted-aes-256", encrypt(&classic, Cipher::Aes256), true),
        kind("names-without-embeddedfiles", with_attachments(Tree::NamesOnly, &[]), true),
        attached("attached-flat", flat.clone()),
        attached("attached-kids", with_attachments(Tree::Kids, &foreign())),
        attached("attached-inline-filespec", with_attachments(Tree::Inline, &foreign())),
        attached("attached-xrefstm-objstm", resave(&flat, true, true)),
        attached("attached-rc4-128", encrypt(&flat, Cipher::Rc4_128)),
        attached("attached-aes-128", encrypt(&flat, Cipher::Aes128)),
        attached("attached-aes-256", encrypt(&flat, Cipher::Aes256)),
        // 아래는 저장 모듈이 원래 전체 저장으로 넘기는 문서입니다(주석 저장도 같음).
        kind("hybrid-xrefstm", hybrid_pdf(&classic), false),
        kind("broken-startxref", break_startxref(&classic, 7), false),
        Kind { incremental: false, ..attached("attached-broken-startxref", break_startxref(&flat, 7)) },
    ]
}
