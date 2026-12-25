//! 통합 테스트가 함께 쓰는 주석 12종 시험 값과 비교 도우미입니다(`tests/annotations.rs`, `tests/pages.rs`).
#![allow(dead_code)]

use std::collections::BTreeMap;

use mpdf_core::Engine;
use mpdf_core::types::{AnnotKind, AnnotStyle, Annotation, DocId, PdfPoint, PdfRect};

/// 종류별 시험 주석을 만듭니다. 좌표는 PDF 숫자로 오가도 값이 그대로인 정수·반 정수만 씁니다.
pub fn annotation(kind: AnnotKind, page: u32) -> Annotation {
    let rect = |l: f32, b: f32, r: f32, t: f32| PdfRect {
        left: l,
        bottom: b,
        right: r,
        top: t,
    };
    let p = |x: f32, y: f32| PdfPoint { x, y };
    let mut a = Annotation {
        id: format!("it-{kind:?}-{page}").to_lowercase(),
        page,
        kind,
        rect: rect(100.0, 100.0, 250.0, 180.0),
        quads: Vec::new(),
        points: Vec::new(),
        style: AnnotStyle {
            color: "#e53935".into(),
            fill_color: None,
            opacity: 1.0,
            stroke_width: 2.0,
            font_size: 14.0,
        },
        contents: String::new(),
        text_lines: Vec::new(),
        modified: "2026-12-24T12:00:00Z".into(),
        foreign: false,
    };
    match kind {
        AnnotKind::Highlight | AnnotKind::Underline | AnnotKind::Strikeout => {
            let y = match kind {
                AnnotKind::Highlight => 695.0,
                AnnotKind::Underline => 665.0,
                _ => 585.0,
            };
            a.quads = vec![
                rect(72.0, y, 140.5, y + 24.0),
                rect(150.0, y, 200.0, y + 24.0),
            ];
            a.rect = rect(72.0, y, 200.0, y + 24.0);
            a.style.color = "#fbc02d".into();
            a.style.opacity = 0.5;
        }
        AnnotKind::AreaHighlight => {
            a.rect = rect(330.0, 280.0, 450.0, 370.0);
            a.quads = vec![a.rect];
            a.style.opacity = 0.4;
        }
        AnnotKind::FreeText => {
            a.rect = rect(300.0, 100.0, 560.0, 180.0);
            a.contents = "한글 텍스트 박스 둘째 줄".into();
            a.text_lines = vec!["한글 텍스트 박스".into(), "둘째 줄".into()];
            a.style.color = "#1565c0".into();
        }
        AnnotKind::Square => a.style.fill_color = Some("#e3f2fd".into()),
        AnnotKind::Circle => a.rect = rect(100.0, 400.0, 200.0, 480.0),
        AnnotKind::Line | AnnotKind::Arrow => {
            a.points = vec![vec![p(80.0, 350.0), p(250.0, 420.0)]];
            a.rect = rect(80.0, 350.0, 250.0, 420.0);
        }
        AnnotKind::Ink => {
            a.points = vec![
                vec![p(400.0, 400.0), p(420.0, 430.0), p(440.0, 410.0)],
                vec![p(450.0, 400.0), p(470.0, 420.0)],
            ];
            a.rect = rect(400.0, 400.0, 470.0, 430.0);
        }
        AnnotKind::Marker => {
            a.points = vec![
                vec![p(420.0, 300.0), p(480.0, 304.0), p(560.0, 298.0)],
                vec![p(430.0, 330.0), p(550.0, 330.0)],
            ];
            a.rect = rect(420.0, 298.0, 560.0, 330.0);
            a.style.color = "#ffd500".into();
            a.style.opacity = 0.4;
            a.style.stroke_width = 12.0;
        }
        AnnotKind::Note => {
            a.rect = rect(560.0, 740.0, 580.0, 760.0);
            a.contents = "메모 내용".into();
            a.style.color = "#ffeb3b".into();
        }
    }
    a
}

/// 시험에 쓰는 주석 전체입니다. 0쪽에 모든 종류, 회전된 1쪽에 원·화살표를 둡니다.
pub fn all_kinds() -> Vec<Annotation> {
    use AnnotKind::*;
    let mut list: Vec<Annotation> = [
        Highlight,
        Underline,
        Strikeout,
        AreaHighlight,
        FreeText,
        Square,
        Line,
        Ink,
        Marker,
        Note,
    ]
    .into_iter()
    .map(|kind| annotation(kind, 0))
    .collect();
    list.push(annotation(Circle, 1));
    list.push(annotation(Arrow, 1));
    list
}

/// 우리 주석만 id 순으로 모읍니다.
pub fn ours(list: &[Annotation]) -> BTreeMap<String, Annotation> {
    list.iter()
        .filter(|a| !a.foreign)
        .map(|a| (a.id.clone(), a.clone()))
        .collect()
}

/// 기대한 주석과 읽은 주석이 id 마다 같은지 확인합니다.
pub fn assert_same(label: &str, expected: &[Annotation], actual: &[Annotation]) {
    let (expected, actual) = (ours(expected), ours(actual));
    assert_eq!(
        expected.keys().collect::<Vec<_>>(),
        actual.keys().collect::<Vec<_>>(),
        "{label}: id 목록"
    );
    for (id, want) in &expected {
        assert_eq!(&actual[id], want, "{label}: {id}");
    }
}

/// 문서의 모든 쪽 주석을 읽습니다.
pub fn list_all(engine: &Engine, doc: DocId) -> Vec<Annotation> {
    let mut all = Vec::new();
    let mut next = Some(0);
    while let Some(page) = next {
        let chunk = engine.list_annotations(doc, page, 2).unwrap();
        all.extend(chunk.annotations);
        next = chunk.next_page;
    }
    all
}
