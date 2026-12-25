//! 검토 질문 3: 선·화살표(Line) 기록 방식 비교.
//!  (a) FPDFPage_CreateAnnot(FPDF_ANNOT_LINE)
//!  (b) Ink(두 점 직선 + 화살촉 획) + 사용자 정의 키(/MPDFKind, /MPDFGeom)
//!  (c) lopdf 로 /Subtype /Line(/L, /LE, /AP) 을 직접 기록한 뒤 PDFium 으로 다시 열어 읽기·수정

use crate::common::*;
use crate::inspect;
use crate::raw::{self, Raw};
use lopdf::{dictionary, Object, Stream};
use serde_json::{json, Map, Value};

const M0: &str = "D:20261224100000+09'00'";

/// 직선 끝점에서 화살촉 양 날개 점을 계산합니다(길이 len, 반각 25도).
fn wings(x1: f32, y1: f32, x2: f32, y2: f32, len: f32) -> [(f32, f32); 2] {
    let ang = (y2 - y1).atan2(x2 - x1);
    let a = 25f32.to_radians();
    [
        (x2 - len * (ang - a).cos(), y2 - len * (ang - a).sin()),
        (x2 - len * (ang + a).cos(), y2 - len * (ang + a).sin()),
    ]
}

/// (b) 방식: Ink 획 목록을 만듭니다. 첫 획이 본선, 화살표면 두 번째 획이 화살촉(날개-끝-날개)입니다.
fn ink_strokes(p: [f32; 4], arrow: bool) -> Vec<Vec<(f32, f32)>> {
    let [x1, y1, x2, y2] = p;
    let mut v = vec![vec![(x1, y1), (x2, y2)]];
    if arrow {
        let [w1, w2] = wings(x1, y1, x2, y2, 12.0);
        v.push(vec![w1, (x2, y2), w2]);
    }
    v
}

/// 끝점을 감싸는 /Rect 를 여백과 함께 계산합니다.
fn bbox(p: [f32; 4], pad: f32) -> [f32; 4] {
    [p[0].min(p[2]) - pad, p[1].min(p[3]) - pad, p[0].max(p[2]) + pad, p[1].max(p[3]) + pad]
}

/// (b) 기존 Ink 주석의 경로를 새 끝점으로 교체합니다(AP 제거 → InkList 교체 → Rect·키 갱신).
fn redraw_ink(r: &Raw, a: pdfium_render::prelude::FPDF_ANNOTATION, p: [f32; 4], arrow: bool, rgba: [u32; 4]) -> Value {
    json!({
        "clearAP": r.set_ap(a, None),
        "removeInk": r.has_key(a, "InkList") && r.remove_ink(a),
        "addStrokes": ink_strokes(p, arrow).iter().map(|s| r.add_ink(a, s)).collect::<Vec<_>>(),
        "setRect": r.set_rect(a, bbox(p, 14.0)),
        "setColor": r.set_color(a, raw::COLOR_STROKE, rgba),
        "setBorder": r.set_border(a, 2.0),
        "setGeom": r.set_str(a, "MPDFGeom", &format!("{} {} {} {}", p[0], p[1], p[2], p[3])),
    })
}

/// (c) lopdf 로 Line 주석을 직접 기록합니다. with_ap 가 참이면 /AP /N 도 함께 씁니다.
fn add_line_lopdf(src: &str, dst: &str, p: [f32; 4], with_ap: bool, nm: &str) -> Value {
    let mut doc = lopdf::Document::load(src).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    let rect = bbox(p, 14.0);
    let reals = |v: &[f32]| v.iter().map(|x| Object::Real(*x as f64)).collect::<Vec<_>>();
    let mut annot = dictionary! {
        "Type" => "Annot",
        "Subtype" => "Line",
        "Rect" => reals(&rect),
        "L" => reals(&p),
        "LE" => vec![Object::Name(b"None".to_vec()), Object::Name(b"OpenArrow".to_vec())],
        "C" => reals(&[0.0, 0.0, 1.0]),
        "BS" => dictionary! { "W" => 2, "S" => "S" },
        "CA" => Object::Real(1.0),
        "F" => 4,
        "NM" => Object::string_literal(nm),
        "MPDFKind" => Object::string_literal("arrow"),
        "Contents" => lopdf::text_string("화살표 (lopdf Line)"),
        "M" => Object::string_literal(M0),
        "T" => Object::string_literal("mPDF"),
        "P" => page_id,
    };
    if with_ap {
        let [w1, w2] = wings(p[0], p[1], p[2], p[3], 12.0);
        let content = format!(
            "0 0 1 RG 2 w 1 J 1 j {} {} m {} {} l S {} {} m {} {} l {} {} l S",
            p[0], p[1], p[2], p[3], w1.0, w1.1, p[2], p[3], w2.0, w2.1
        );
        let stream = Stream::new(
            dictionary! { "Type" => "XObject", "Subtype" => "Form", "BBox" => reals(&rect), "Resources" => dictionary! {} },
            content.into_bytes(),
        );
        let ap_id = doc.add_object(stream);
        annot.set("AP", dictionary! { "N" => ap_id });
    }
    let annot_id = doc.add_object(annot);
    // 쪽의 /Annots 에 덧붙입니다(없으면 새 배열).
    let page = doc.get_object_mut(page_id).unwrap().as_dict_mut().unwrap();
    match page.get_mut(b"Annots") {
        Ok(Object::Array(a)) => a.push(Object::Reference(annot_id)),
        _ => page.set("Annots", vec![Object::Reference(annot_id)]),
    }
    doc.save(dst).unwrap();
    json!({ "written": dst, "withAP": with_ap, "annotObj": format!("{} {} R", annot_id.0, annot_id.1) })
}

/// 선 실험 전체를 실행합니다.
pub fn run(ctx: &Ctx) -> Value {
    let r = ctx.raw();
    let mut res = Map::new();

    // (a) 생성 지원 여부와 실제 생성 시도.
    {
        let pdf = fixture_copy("text.pdf", "line_a.pdf");
        let (_doc, h) = ctx.open(&pdf);
        let page = r.page(h, 0);
        let created = r.create(page, raw::ANNOT_LINE);
        if let Some(a) = created {
            r.close(a);
        }
        r.close_page(page);
        res.insert(
            "a_createLineDirect".into(),
            json!({ "IsSupportedSubtype(LINE)": r.is_supported_subtype(raw::ANNOT_LINE), "CreateAnnot(LINE) returned": created.is_some(),
                    "IsSupportedSubtype(INK)": r.is_supported_subtype(raw::ANNOT_INK), "IsObjectSupportedSubtype 참고": "헤더상 ink, stamp 만" }),
        );
    }

    // (b) Ink 기반 선·화살표: 생성 → 작은 렌더로 AP → 저장 → 재열기 읽기 → 끝점 수정 → 저장 → 재확인.
    {
        let pdf = fixture_copy("text.pdf", "line_b0.pdf");
        let (doc, h) = ctx.open(&pdf);
        let page = r.page(h, 0);
        let mut made = Map::new();
        for (nm, kind, p, rgba) in [
            ("mpdf-arrow-b", "arrow", [100.0f32, 250.0, 300.0, 330.0], [0u32, 0, 255, 255]),
            ("mpdf-line-b", "line", [100.0, 200.0, 300.0, 200.0], [200, 0, 0, 255]),
        ] {
            let a = r.create(page, raw::ANNOT_INK).unwrap();
            let mut v = redraw_ink(&r, a, p, kind == "arrow", rgba);
            v["setNM"] = json!(r.set_str(a, "NM", nm));
            v["setKind"] = json!(r.set_str(a, "MPDFKind", kind));
            v["setM"] = json!(r.set_str(a, "M", M0));
            r.set_flags(a, raw::FLAG_PRINT);
            r.close(a);
            made.insert(nm.into(), v);
        }
        r.close_page(page);
        ctx.render_page(&doc, 0, None); // AP 강제 생성
        ctx.save(&doc, &out("line_b1.pdf"));
        drop(doc);

        let (doc, h) = ctx.open(&out("line_b1.pdf"));
        let read1 = list_raw(&r, h, 0);
        // 화살표 끝점을 옮기고 색을 바꿉니다.
        let page = r.page(h, 0);
        let i = r.find_by_nm(page, "mpdf-arrow-b").unwrap();
        let a = r.get(page, i);
        let modified = redraw_ink(&r, a, [120.0, 380.0, 420.0, 300.0], true, [0, 160, 0, 255]);
        r.close(a);
        r.close_page(page);
        ctx.render_page(&doc, 0, None);
        ctx.save(&doc, &out("line_b2.pdf"));
        drop(doc);
        let (doc, h) = ctx.open(&out("line_b2.pdf"));
        let read2 = list_raw(&r, h, 0);
        drop(doc);
        res.insert(
            "b_inkBased".into(),
            json!({ "create": made, "reopen1": read1, "modifyArrow": modified, "reopen2": read2,
                    "inspect2": inspect::inspect(&out("line_b2.pdf")), "pdfkit2": dump_pdfkit(&out("line_b2.pdf")) }),
        );
    }

    // (c) lopdf 로 Line 직접 기록 → PDFium 으로 열기·읽기·수정.
    {
        let src = format!("{SCRATCH}/fixtures/text.pdf");
        let w1 = add_line_lopdf(&src, &out("line_c1.pdf"), [100.0, 250.0, 300.0, 330.0], true, "mpdf-line-c");
        let w2 = add_line_lopdf(&src, &out("line_c1_noap.pdf"), [100.0, 250.0, 300.0, 330.0], false, "mpdf-line-c-noap");
        let mut c = Map::new();
        c.insert("write".into(), json!([w1, w2]));
        for name in ["line_c1.pdf", "line_c1_noap.pdf"] {
            let (doc, h) = ctx.open(&out(name));
            let before = list_raw(&r, h, 0);
            ctx.render_page(&doc, 0, None);
            let after_render = list_raw(&r, h, 0);
            drop(doc);
            c.insert(format!("read_{name}"), json!({ "beforeRender": before, "afterRender(AP 생성 여부)": after_render }));
        }
        // PDFium 으로 수정: Rect 이동 + 우리가 만든 AP 로 교체 + 색. /L 은 PDFium API 로 바꿀 수 없음.
        let (doc, h) = ctx.open(&out("line_c1.pdf"));
        let page = r.page(h, 0);
        let a = r.get(page, 0);
        let np = [120.0f32, 380.0, 420.0, 300.0];
        let [wa, wb] = wings(np[0], np[1], np[2], np[3], 12.0);
        let ap = format!(
            "0 .627 0 RG 2 w 1 J 1 j {} {} m {} {} l S {} {} m {} {} l {} {} l S",
            np[0], np[1], np[2], np[3], wa.0, wa.1, np[2], np[3], wb.0, wb.1
        );
        let m = json!({
            "getColor(AP 있음)": r.get_color(a, raw::COLOR_STROKE),
            "setColor(AP 있음)": r.set_color(a, raw::COLOR_STROKE, [0, 160, 0, 255]),
            "setRect": r.set_rect(a, bbox(np, 14.0)),
            "setAP(직접 생성)": r.set_ap(a, Some(&ap)),
            "setColor(AP 교체 후)": r.set_color(a, raw::COLOR_STROKE, [0, 160, 0, 255]),
            "setContents": r.set_str(a, "Contents", "PDFium 으로 수정한 화살표"),
            "L 수정 API": "없음(FPDFAnnot_SetLine 미제공, SetStringValue 는 문자열만 기록)",
            "getLineAfter": r.get_line(a),
        });
        r.close(a);
        r.close_page(page);
        ctx.render_page(&doc, 0, None);
        ctx.save(&doc, &out("line_c2.pdf"));
        drop(doc);
        c.insert("modifyViaPdfium".into(), m);
        let (doc, h) = ctx.open(&out("line_c2.pdf"));
        c.insert("reopen_c2".into(), json!(list_raw(&r, h, 0)));
        drop(doc);
        c.insert("inspect_c2".into(), inspect::inspect(&out("line_c2.pdf")));
        c.insert("pdfkit_c1".into(), dump_pdfkit(&out("line_c1.pdf")));
        c.insert("pdfkit_c2".into(), dump_pdfkit(&out("line_c2.pdf")));
        res.insert("c_lopdfLine".into(), Value::Object(c));
    }

    // PNG.
    let mut pngs = vec![];
    for name in ["line_b1.pdf", "line_b2.pdf", "line_c1.pdf", "line_c1_noap.pdf", "line_c2.pdf"] {
        let p = out(name);
        let tag = name.trim_end_matches(".pdf");
        pngs.push(json!({ "file": name, "pdfium": ctx.render_file_pdfium(&p, tag).first(), "pdfkit": render_pdfkit(&p).first(), "quicklook": render_quicklook(&p) }));
    }
    res.insert("png".into(), json!(pngs));
    Value::Object(res)
}

/// lopdf 로 대용량 원본(526MB 스캔 책)을 여는 데 걸리는 시간을 잽니다. 원본은 읽기만 합니다.
pub fn lopdf_load_book() -> Value {
    let t = std::time::Instant::now();
    let r = lopdf::Document::load(BOOK);
    json!({ "ok": r.is_ok(), "err": r.as_ref().err().map(|e| e.to_string()), "objects": r.as_ref().ok().map(|d| d.objects.len()), "seconds": t.elapsed().as_secs_f64() })
}
