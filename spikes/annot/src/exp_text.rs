//! 검토 질문 7: 텍스트 레이어에서 글자 범위와 사각형 목록을 얻는 API 를 확인합니다.

use crate::common::*;
use pdfium_render::prelude::*;
use serde_json::{json, Value};

/// 쪽 텍스트에서 문구를 찾아 (시작 글자 순번, 글자 수, 줄 단위 사각형 [l,b,r,t] 목록)을 돌려줍니다.
/// 글자 순번은 PDFium 텍스트 페이지 순번(생성된 공백·줄바꿈 포함)과 같습니다.
pub fn find_rects(doc: &PdfDocument, page_index: i32, needle: &str) -> Option<(i32, i32, Vec<[f32; 4]>)> {
    let page = doc.pages().get(page_index as PdfPageIndex).ok()?;
    let text = page.text().ok()?;
    let chars: Vec<(i32, char)> = text
        .chars()
        .iter()
        .map(|c| (c.index() as i32, c.unicode_char().unwrap_or('\u{fffd}')))
        .collect();
    let hay: Vec<char> = chars.iter().map(|c| c.1).collect();
    let nee: Vec<char> = needle.chars().collect();
    let pos = hay.windows(nee.len()).position(|w| w == nee.as_slice())?;
    let start = chars[pos].0;
    let count = nee.len() as i32;
    let rects = text
        .segments_subset(start as PdfPageTextCharIndex, count as PdfPageTextCharIndex)
        .iter()
        .map(|s| {
            let b = s.bounds();
            [b.left().value, b.bottom().value, b.right().value, b.top().value]
        })
        .collect();
    Some((start, count, rects))
}

/// 두 점(드래그 시작·끝)을 글자 순번으로 바꾼 뒤 그 범위의 줄 사각형을 얻습니다.
fn drag_rects(doc: &PdfDocument, page_index: i32, p0: (f32, f32), p1: (f32, f32)) -> Value {
    let page = doc.pages().get(page_index as PdfPageIndex).unwrap();
    let text = page.text().unwrap();
    let chars = text.chars();
    let a = chars.get_char_near_point(PdfPoints::new(p0.0), PdfPoints::new(4.0), PdfPoints::new(p0.1), PdfPoints::new(4.0));
    let b = chars.get_char_near_point(PdfPoints::new(p1.0), PdfPoints::new(4.0), PdfPoints::new(p1.1), PdfPoints::new(4.0));
    match (a, b) {
        (Some(a), Some(b)) => {
            let (s, e) = (a.index().min(b.index()), a.index().max(b.index()));
            let segs: Vec<Value> = text
                .segments_subset(s, e - s + 1)
                .iter()
                .map(|g| {
                    let r = g.bounds();
                    json!({ "rect": [r.left().value, r.bottom().value, r.right().value, r.top().value], "text": g.text() })
                })
                .collect();
            json!({ "startIndex": s, "endIndex": e, "segments": segs })
        }
        other => json!({ "error": format!("글자를 찾지 못함: {:?}", (other.0.is_some(), other.1.is_some())) }),
    }
}

/// 텍스트 레이어 실험을 실행합니다.
pub fn run(ctx: &Ctx) -> Value {
    let pdf = fixture_copy("text.pdf", "text_rects.pdf");
    let (doc, _) = ctx.open(&pdf);
    let page = doc.pages().get(0).unwrap();
    let text = page.text().unwrap();
    let total = text.len();
    let all = text.all();

    let needles = ["형광펜은 이 문장 위에 칠합니다.", "Highlight target line.", "The quick brown fox"];
    let found: Vec<Value> = needles
        .iter()
        .map(|n| match find_rects(&doc, 0, n) {
            Some((s, c, r)) => json!({ "needle": n, "start": s, "count": c, "rects": r }),
            None => json!({ "needle": n, "error": "not found" }),
        })
        .collect();

    // 글자 하나의 tight/loose 경계를 비교합니다(첫 한글 글자).
    let first = find_rects(&doc, 0, "형").map(|(s, _, _)| s).unwrap_or(0);
    let ch = text.chars().get(first as PdfPageTextCharIndex).unwrap();
    let tb = ch.tight_bounds().ok().map(|b| [b.left().value, b.bottom().value, b.right().value, b.top().value]);
    let lb = ch.loose_bounds().ok().map(|b| [b.left().value, b.bottom().value, b.right().value, b.top().value]);

    // 두 줄에 걸친 드래그: 3번째 줄 시작 근처 → 4번째 줄 중간.
    let drag = drag_rects(&doc, 0, (62.0, 686.0), (200.0, 646.0));

    // 사각 영역 → 글자 범위(chars_inside_rect).
    let region = PdfRect::new_from_values(675.0, 55.0, 700.0, 250.0);
    let inside = text
        .chars_inside_rect(region)
        .map(|cs| {
            let s: String = cs.iter().filter_map(|c| c.unicode_char()).collect();
            json!({ "len": cs.len(), "text": s })
        })
        .unwrap_or_else(|e| json!({ "error": format!("{e:?}") }));
    drop(text);
    drop(page);

    // 이미지뿐인 문서와 실제 스캔 책 앞쪽의 텍스트 레이어 유무.
    let img = ctx.pdfium.load_pdf_from_file(&format!("{SCRATCH}/fixtures/image.pdf"), None).unwrap();
    let img_chars = img.pages().get(0).unwrap().text().unwrap().len();
    let book = std::path::Path::new(&format!("{SCRATCH}/fixtures/book3.pdf")).exists().then(|| {
        let b = ctx.pdfium.load_pdf_from_file(&format!("{SCRATCH}/fixtures/book3.pdf"), None).unwrap();
        (0..b.pages().len()).map(|i| b.pages().get(i).unwrap().text().unwrap().len()).collect::<Vec<_>>()
    });

    json!({
        "textPdf": { "charCount": total, "allTextHead": all.chars().take(120).collect::<String>(), "found": found,
                      "charBounds": { "char": "형", "tight": tb, "loose": lb }, "drag2Lines": drag, "charsInsideRect": inside },
        "imagePdfCharCount": img_chars,
        "book3CharCounts": book,
    })
}
