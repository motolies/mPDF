//! 검토 질문 5 보조: 외형 스트림(AP) 동작을 세부 확인합니다.
//! - AP 가 있을 때 색을 안전하게 읽는 경로(외형 안 페이지 객체의 색)
//! - AP 를 지우지 않고 /Rect 만 바꾸면 어떻게 그려지는지
//! - PDFium 생성 AP 가 무시하는 속성(메모 색)을 FPDFAnnot_SetAP 로 직접 넣을 수 있는지
//! - 아주 작은 렌더로 저장 전 AP 를 강제로 만들 수 있는지

use crate::common::*;
use crate::inspect;
use crate::raw::{self, Raw};
use pdfium_render::prelude::*;
use serde_json::{json, Map, Value};

/// AP 가 있는 파일에서 외형 객체로 색을 읽습니다(고수준 objects() 경로, 위험한 폴백을 타지 않음).
fn colors_from_ap_objects(ctx: &Ctx, pdf: &str) -> Value {
    let doc = ctx.pdfium.load_pdf_from_file(pdf, None).unwrap();
    let page = doc.pages().get(0).unwrap();
    let v: Vec<Value> = page
        .annotations()
        .iter()
        .map(|a| {
            let objs: Vec<Value> = a
                .objects()
                .iter()
                .map(|o| {
                    json!({
                        "type": format!("{:?}", o.object_type()),
                        "fill": o.fill_color().ok().map(|c| [c.red(), c.green(), c.blue(), c.alpha()]),
                        "stroke": o.stroke_color().ok().map(|c| [c.red(), c.green(), c.blue(), c.alpha()]),
                        "strokeWidth": o.stroke_width().ok().map(|w| w.value),
                    })
                })
                .collect();
            json!({ "type": format!("{:?}", a.annotation_type()), "nm": a.name(), "apObjects": objs })
        })
        .collect();
    json!(v)
}

/// 한 주석을 새 문서에 만들고 콜백을 실행한 뒤 PNG 를 남기는 작은 도우미입니다.
fn square_case(ctx: &Ctx, name: &str, f: impl Fn(&Raw, &PdfDocument, FPDF_DOCUMENT) -> Value) -> Value {
    let pdf = fixture_copy("text.pdf", &format!("{name}.pdf"));
    let (doc, h) = ctx.open(&pdf);
    let v = f(&ctx.raw(), &doc, h);
    let png = format!("{SCRATCH}/png/{name}-p0-pdfium.png");
    ctx.render_page(&doc, 0, Some(&png));
    json!({ "result": v, "png": png })
}

/// AP 실험 전체를 실행합니다.
pub fn run(ctx: &Ctx) -> Value {
    let mut res = Map::new();
    res.insert("colorsFromApObjects_rt1_rendered".into(), colors_from_ap_objects(ctx, &out("rt1_rendered.pdf")));

    // AP 를 남긴 채 /Rect 만 두 배로 키움 → 기존 AP 가 늘어나 그려지는지 확인.
    res.insert(
        "staleApAfterSetRect".into(),
        square_case(ctx, "ap_stale_rect", |r, doc, h| {
            let page = r.page(h, 0);
            let a = r.create(page, raw::ANNOT_SQUARE).unwrap();
            r.set_rect(a, [100.0, 300.0, 200.0, 350.0]);
            r.set_color(a, raw::COLOR_STROKE, [255, 0, 0, 255]);
            r.set_border(a, 2.0);
            r.close(a);
            r.close_page(page);
            ctx.render_page(doc, 0, None);
            let page = r.page(h, 0);
            let a = r.get(page, 0);
            let before = r.get_ap(a);
            let set = r.set_rect(a, [100.0, 200.0, 400.0, 350.0]);
            let after = r.get_ap(a);
            r.close(a);
            r.close_page(page);
            json!({ "apBefore": before, "setRect": set, "apAfterSetRect(그대로인지)": after })
        }),
    );

    // 메모(Text) 색: PDFium 생성 AP 는 /C 를 무시하므로 직접 만든 AP 를 넣어 봅니다(글꼴 없는 도형 내용 스트림).
    res.insert(
        "noteCustomAp".into(),
        square_case(ctx, "ap_note_custom", |r, doc, h| {
            let page = r.page(h, 0);
            let a = r.create(page, raw::ANNOT_TEXT).unwrap();
            r.set_rect(a, [100.0, 300.0, 124.0, 324.0]);
            r.set_color(a, raw::COLOR_STROKE, [0, 200, 255, 255]);
            r.set_str(a, "Contents", "하늘색 메모");
            r.set_str(a, "NM", "mpdf-note-custom");
            // 직접 만든 말풍선 아이콘: 하늘색 채움 + 검은 테두리.
            let ap = "0 .784 1 rg 0 0 0 RG 1 w 100.5 304.5 23 19 re B 104 316 m 120 316 l 104 311 m 116 311 l S";
            let set = r.set_ap(a, Some(ap));
            let read = r.get_ap(a);
            let get_color = r.get_color(a, raw::COLOR_STROKE);
            r.close(a);
            r.close_page(page);
            let p = out("ap_note_custom_saved.pdf");
            ctx.save(doc, &p);
            json!({ "setAP": set, "apRead": read, "getColorAfterSetAP": get_color, "inspect": inspect::inspect(&p) })
        }),
    );

    // 저장 전 AP 강제 생성: 8x8 픽셀 렌더만으로 AP 가 생기는지 확인.
    {
        let pdf = fixture_copy("text.pdf", "ap_force.pdf");
        let (doc, h) = ctx.open(&pdf);
        let r = ctx.raw();
        let page = r.page(h, 0);
        for (t, rect) in [(raw::ANNOT_SQUARE, [100.0, 300.0, 200.0, 350.0]), (raw::ANNOT_INK, [100.0, 200.0, 200.0, 250.0])] {
            let a = r.create(page, t).unwrap();
            r.set_rect(a, rect);
            if t == raw::ANNOT_INK {
                r.add_ink(a, &[(100.0, 200.0), (200.0, 250.0)]);
            }
            r.set_color(a, raw::COLOR_STROKE, [255, 0, 0, 255]);
            r.close(a);
        }
        r.close_page(page);
        // 고수준 쪽 다시 열기만으로 AP 가 생기는지(렌더 없음).
        let p = doc.pages().get(0).unwrap();
        drop(p);
        let page = r.page(h, 0);
        let after_load: Vec<usize> = (0..r.count(page)).map(|i| { let a = r.get(page, i); let n = r.get_ap(a).len(); r.close(a); n }).collect();
        r.close_page(page);
        let t0 = std::time::Instant::now();
        let p = doc.pages().get(0).unwrap();
        let bmp = p.render_with_config(&PdfRenderConfig::new().set_target_size(8, 8).render_annotations(true)).unwrap();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        drop(bmp);
        drop(p);
        let page = r.page(h, 0);
        let after_tiny: Vec<usize> = (0..r.count(page)).map(|i| { let a = r.get(page, i); let n = r.get_ap(a).len(); r.close(a); n }).collect();
        r.close_page(page);
        let saved = out("ap_force_saved.pdf");
        ctx.save(&doc, &saved);
        res.insert(
            "forceApByTinyRender".into(),
            json!({ "apLenAfterPageLoadOnly": after_load, "apLenAfter8x8Render": after_tiny, "renderMs": ms, "inspectSaved": inspect::inspect(&saved) }),
        );
    }
    Value::Object(res)
}
