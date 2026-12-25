//! 검토 질문 6: 다른 프로그램(PDFKit)이 만든 주석이 있는 PDF 에 우리 주석만 추가·저장했을 때 기존 주석이 그대로인지.
//!  A: 렌더 없이 추가 → 저장
//!  B: 렌더(표시) → 추가 → 작은 렌더(AP 강제) → 저장   ← 본 앱의 실제 흐름
//!  C: B 와 같되 저장 직전, 열 때 AP 가 없던 외부 주석의 AP·Rect 를 원래대로 되돌림

use crate::common::*;
use crate::inspect;
use crate::raw::{self, Raw};
use pdfium_render::prelude::*;
use serde_json::{json, Map, Value};

/// lopdf 로 1쪽 주석의 지문 목록을 만듭니다.
fn fingerprints(path: &str) -> Vec<Value> {
    let doc = lopdf::Document::load(path).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    inspect::page_annots(&doc, page_id).iter().map(|(_, d)| inspect::fingerprint(&doc, d)).collect()
}

/// 앞쪽 n 개(외부 주석)의 지문을 비교해 바뀐 키를 모읍니다.
fn diff(before: &[Value], after: &[Value]) -> Value {
    let mut out = vec![];
    for (i, b) in before.iter().enumerate() {
        let Some(a) = after.get(i) else {
            out.push(json!({ "index": i, "missing": true }));
            continue;
        };
        let (bo, ao) = (b.as_object().unwrap(), a.as_object().unwrap());
        let mut changed = vec![];
        for k in bo.keys().chain(ao.keys()) {
            if bo.get(k) != ao.get(k) && !changed.contains(k) {
                changed.push(k.clone());
            }
        }
        out.push(json!({ "index": i, "subtype": b["Subtype"], "identical": changed.is_empty(), "changedKeys": changed,
                         "detail": changed.iter().map(|k| json!({ "key": k, "before": bo.get(k), "after": ao.get(k) })).collect::<Vec<_>>() }));
    }
    json!(out)
}

/// 우리 주석 2개(Square, Highlight)를 추가합니다.
fn add_ours(r: &Raw, h: FPDF_DOCUMENT) {
    let page = r.page(h, 0);
    let a = r.create(page, raw::ANNOT_SQUARE).unwrap();
    r.set_rect(a, [100.0, 150.0, 250.0, 250.0]);
    r.set_color(a, raw::COLOR_STROKE, [255, 0, 0, 255]);
    r.set_border(a, 2.0);
    r.set_str(a, "NM", "mpdf-sq-ours");
    r.set_str(a, "MPDFKind", "square");
    r.close(a);
    let a = r.create(page, raw::ANNOT_HIGHLIGHT).unwrap();
    r.append_quad(a, [60.0, 598.0, 268.0, 613.0]);
    r.set_rect(a, [60.0, 598.0, 268.0, 613.0]);
    r.set_color(a, raw::COLOR_STROKE, [255, 213, 0, 128]);
    r.set_str(a, "NM", "mpdf-hl-ours");
    r.set_str(a, "MPDFKind", "highlight");
    r.close(a);
    r.close_page(page);
}

/// 열 때의 외부 주석 상태(AP 유무, Rect)를 기록합니다.
fn snapshot(r: &Raw, h: FPDF_DOCUMENT) -> Vec<(bool, Option<[f32; 4]>)> {
    let page = r.page(h, 0);
    let v = (0..r.count(page))
        .map(|i| {
            let a = r.get(page, i);
            let s = (r.has_key(a, "AP"), r.get_rect(a));
            r.close(a);
            s
        })
        .collect();
    r.close_page(page);
    v
}

/// 열 때 AP 가 없던 외부 주석의 AP 를 지우고 Rect 를 되돌립니다.
fn restore_foreign(r: &Raw, h: FPDF_DOCUMENT, snap: &[(bool, Option<[f32; 4]>)]) -> Value {
    let page = r.page(h, 0);
    let mut v = vec![];
    for (i, (had_ap, rect)) in snap.iter().enumerate() {
        let a = r.get(page, i as i32);
        let mut m = Map::new();
        if !had_ap {
            m.insert("clearAP".into(), json!(r.set_ap(a, None)));
            m.insert("hasAPKeyAfterClear".into(), json!(r.has_key(a, "AP")));
        }
        if let Some(rc) = rect {
            if r.get_rect(a).as_ref() != Some(rc) {
                m.insert("restoreRect".into(), json!(r.set_rect(a, *rc)));
            }
        }
        v.push(Value::Object(m));
        r.close(a);
    }
    r.close_page(page);
    json!(v)
}

/// 외부 주석의 /AP 를 모두 지운 사본을 만듭니다(AP 를 쓰지 않는 다른 프로그램을 흉내 냅니다).
fn strip_ap(src: &str, dst: &str) {
    let mut doc = lopdf::Document::load(src).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    let ids: Vec<_> = inspect::page_annots(&doc, page_id).into_iter().filter_map(|(id, _)| id).collect();
    for id in ids {
        doc.get_object_mut(id).unwrap().as_dict_mut().unwrap().remove(b"AP");
    }
    doc.save(dst).unwrap();
}

/// 원본 하나에 대해 A·B·C 변형을 실행하고 외부 주석 지문을 비교합니다.
fn run_for(ctx: &Ctx, src: &str, tag: &str) -> Value {
    let r = ctx.raw();
    let before = fingerprints(src);
    let mut res = Map::new();
    res.insert("sourceInspect".into(), inspect::inspect(src));
    let name = |v: &str| format!("preserve_{tag}_{v}.pdf");

    // A: 렌더 없음.
    let (doc, h) = ctx.open(src);
    add_ours(&r, h);
    ctx.save(&doc, &out(&name("A_norender")));
    drop(doc);

    // B: 표시용 렌더 → 추가 → AP 강제 → 저장(본 앱의 기본 흐름).
    let (doc, h) = ctx.open(src);
    ctx.render_page(&doc, 0, None);
    add_ours(&r, h);
    ctx.render_page(&doc, 0, None);
    ctx.save(&doc, &out(&name("B_render")));
    drop(doc);

    // C: B + 열 때 AP 가 없던 외부 주석 되돌림.
    let (doc, h) = ctx.open(src);
    let snap = snapshot(&r, h);
    ctx.render_page(&doc, 0, None);
    add_ours(&r, h);
    ctx.render_page(&doc, 0, None);
    let restore = restore_foreign(&r, h, &snap);
    ctx.save(&doc, &out(&name("C_restore")));
    drop(doc);
    res.insert("C_restoreLog".into(), restore);

    for v in ["A_norender", "B_render", "C_restore"] {
        let p = out(&name(v));
        let after = fingerprints(&p);
        let ours: Vec<Value> = after.iter().skip(before.len()).map(|f| json!({ "Subtype": f["Subtype"], "NM": f["NM"], "hasAP": f.get("AP").is_some() })).collect();
        res.insert(
            v.into(),
            json!({ "file": name(v), "foreignCountBefore": before.len(), "countAfter": after.len(), "foreignDiff": diff(&before, &after), "ours": ours,
                    "pdfkit": dump_pdfkit(&p), "png": { "pdfium": ctx.render_file_pdfium(&p, &name(v).replace(".pdf", "")).first(), "pdfkit": render_pdfkit(&p).first(), "quicklook": render_quicklook(&p) } }),
        );
    }
    Value::Object(res)
}

/// 보존 실험 전체를 실행합니다. PDFKit 이 AP 와 함께 저장한 원본, 그리고 AP 를 지운 원본 두 가지로 시험합니다.
pub fn run(ctx: &Ctx) -> Value {
    let src = format!("{SCRATCH}/fixtures/foreign.pdf");
    let noap = format!("{SCRATCH}/fixtures/foreign_noap.pdf");
    strip_ap(&src, &noap);
    json!({
        "foreignWithAP": run_for(ctx, &src, "withap"),
        "foreignWithoutAP": run_for(ctx, &noap, "noap"),
        "png_foreign_original": { "pdfium": ctx.render_file_pdfium(&src, "foreign_original").first(), "quicklook": render_quicklook(&src) },
    })
}
