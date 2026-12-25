//! 보조 실험입니다.
//! - 검토 질문 2 보조: PDFKit(미리보기 엔진)으로 다시 저장했을 때 NM·사용자 정의 키가 남는지
//! - 4.2 영역 형광펜: 실제 스캔 책 쪽에 사각 영역 Highlight 를 넣고, 저장 전 AP 강제(작은 렌더) 비용을 잽니다

use crate::common::*;
use crate::inspect;
use crate::raw;
use pdfium_render::prelude::*;
use serde_json::{json, Value};
use std::process::Command;

/// PDFKit 으로 다시 저장한 파일에서 우리 키가 남는지 PDFium·lopdf 로 확인합니다.
fn pdfkit_resave(ctx: &Ctx, name: &str) -> Value {
    let src = out(name);
    let dst = out(&format!("{}_pdfkit_resave.pdf", name.trim_end_matches(".pdf")));
    let o = Command::new(format!("{SCRATCH}/pdfkit_tool")).args(["resave", &src, &dst]).output().unwrap();
    let (doc, h) = ctx.open(&dst);
    let mut v = vec![];
    for p in 0..doc.pages().len() as i32 {
        for a in list_raw(&ctx.raw(), h, p) {
            v.push(json!({ "page": p, "subtype": a["subtype"], "NM": a["NM"], "MPDFKind": a["MPDFKind"], "MPDFGeom": a["MPDFGeom"], "Contents": a["Contents"], "M": a["M"], "apLen": a["apLen"] }));
        }
    }
    drop(doc);
    let raw_keys: Vec<Value> = inspect::inspect(&dst)["pages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|p| p["annotations"].as_array().unwrap().iter().map(|a| json!({ "Subtype": a["Subtype"], "keys": a["keys"] })).collect::<Vec<_>>())
        .collect();
    json!({ "writeOk": String::from_utf8_lossy(&o.stdout).trim(), "file": dst, "pdfiumRead": v, "rawKeys": raw_keys })
}

/// 실제 스캔 책 앞쪽(복사본)에 영역 형광펜과 사각형을 넣고 렌더 비용을 잽니다.
fn scan_page(ctx: &Ctx) -> Value {
    let pdf = fixture_copy("book3.pdf", "scan_src.pdf");
    let (doc, h) = ctx.open(&pdf);
    let r = ctx.raw();
    let (w, hgt) = {
        let p = doc.pages().get(0).unwrap();
        (p.width().value, p.height().value)
    };
    let chars = doc.pages().get(0).unwrap().text().unwrap().len();
    // 쪽 중앙 부근에 사각 영역 형광펜 + 사각형.
    let region = [w * 0.15, hgt * 0.55, w * 0.85, hgt * 0.60];
    let page = r.page(h, 0);
    let a = r.create(page, raw::ANNOT_HIGHLIGHT).unwrap();
    r.append_quad(a, region);
    r.set_rect(a, region);
    r.set_color(a, raw::COLOR_STROKE, [255, 213, 0, 128]);
    r.set_str(a, "NM", "mpdf-area-hl");
    r.set_str(a, "MPDFKind", "areaHighlight");
    r.close(a);
    let a = r.create(page, raw::ANNOT_SQUARE).unwrap();
    r.set_rect(a, [w * 0.1, hgt * 0.2, w * 0.5, hgt * 0.3]);
    r.set_color(a, raw::COLOR_STROKE, [230, 0, 0, 255]);
    r.set_border(a, 3.0);
    r.set_str(a, "NM", "mpdf-scan-sq");
    r.close(a);
    r.close_page(page);
    // 저장 전 AP 강제: 8x8 렌더 시간(이미지 디코딩 포함 여부 확인용) 과 화면용 1배 렌더 시간.
    let t = std::time::Instant::now();
    {
        let p = doc.pages().get(0).unwrap();
        let _b = p.render_with_config(&PdfRenderConfig::new().set_target_size(8, 8).render_annotations(true)).unwrap();
    }
    let tiny_ms = t.elapsed().as_secs_f64() * 1000.0;
    let t = std::time::Instant::now();
    ctx.render_page(&doc, 0, None);
    let full_ms = t.elapsed().as_secs_f64() * 1000.0;
    ctx.save(&doc, &out("scan_annot.pdf"));
    drop(doc);
    let p = out("scan_annot.pdf");
    json!({
        "pageSize": [w, hgt], "textChars": chars, "tinyRenderMs": tiny_ms, "fullRender1xMs": full_ms,
        "inspect": inspect::inspect(&p)["pages"][0].clone(),
        "png": { "pdfium": ctx.render_file_pdfium(&p, "scan_annot").first(), "pdfkit": render_pdfkit(&p).first(), "quicklook": render_quicklook(&p) },
    })
}

/// 보조 실험을 실행합니다.
pub fn run(ctx: &Ctx) -> Value {
    json!({
        "pdfkitResave_rt2_rendered": pdfkit_resave(ctx, "rt2_rendered.pdf"),
        "pdfkitResave_ft_subset_edit": pdfkit_resave(ctx, "ft_subset_edit.pdf"),
        "pdfkitResave_line_b2": pdfkit_resave(ctx, "line_b2.pdf"),
        "scanAreaHighlight": scan_page(ctx),
    })
}
