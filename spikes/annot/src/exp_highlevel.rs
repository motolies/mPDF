//! 검토 질문 1 보조: pdfium-render 0.9.8 고수준 API 만으로 어디까지 읽고 쓸 수 있는지 확인합니다.
//! AP 가 있는 주석에서 색 함수가 타는 폴백(주석 핸들을 페이지 객체로 캐스팅)은 하위 프로세스에서 따로 시험합니다.

use crate::common::*;
use pdfium_render::prelude::*;
use serde_json::{json, Map, Value};
use std::io::Write;

/// Result 를 JSON 으로 요약합니다.
fn ok<T: std::fmt::Debug>(r: Result<T, PdfiumError>) -> Value {
    match r {
        Ok(v) => json!({ "ok": true, "value": format!("{v:?}") }),
        Err(e) => json!({ "ok": false, "err": format!("{e:?}") }),
    }
}

/// 사각형을 PdfRect 로 바꿉니다([l,b,r,t]).
fn rect(r: [f32; 4]) -> PdfRect {
    PdfRect::new_from_values(r[1], r[0], r[3], r[2])
}

/// 공통 속성 쓰기·읽기를 시험합니다.
fn common_rw<A: PdfPageAnnotationCommon>(a: &mut A, r: [f32; 4], c: PdfColor, fill: Option<PdfColor>) -> Value {
    let mut m = Map::new();
    m.insert("set_bounds".into(), ok(a.set_bounds(rect(r))));
    m.insert("set_contents".into(), ok(a.set_contents("고수준 내용 ABC")));
    m.insert("set_stroke_color".into(), ok(a.set_stroke_color(c)));
    if let Some(f) = fill {
        m.insert("set_fill_color".into(), ok(a.set_fill_color(f)));
    }
    m.insert("set_creator".into(), ok(a.set_creator("mPDF-HL")));
    m.insert("set_modification_date".into(), ok(a.set_modification_date(PdfDate::now())));
    m.insert("read name(NM)".into(), json!(a.name()));
    m.insert("read bounds".into(), ok(a.bounds().map(|b| [b.left().value, b.bottom().value, b.right().value, b.top().value])));
    m.insert("read contents".into(), json!(a.contents()));
    m.insert("read stroke_color (AP 없음)".into(), ok(a.stroke_color()));
    m.insert("read modification_date".into(), json!(a.modification_date()));
    Value::Object(m)
}

/// 고수준 API 로 종류별 주석을 만들고 저장 후 다시 읽습니다.
pub fn run(ctx: &Ctx) -> Value {
    let pdf = fixture_copy("text.pdf", "hl_src.pdf");
    let doc = ctx.pdfium.load_pdf_from_file(&pdf, None).unwrap();
    let mut res = Map::new();
    let mut page = doc.pages().get(0).unwrap();
    let anns = page.annotations_mut();

    let mut sq = anns.create_square_annotation().unwrap();
    res.insert("square".into(), common_rw(&mut sq, [330.0, 420.0, 450.0, 490.0], PdfColor::new(230, 0, 0, 255), Some(PdfColor::new(255, 255, 170, 255))));
    // 0.9.8 PdfPageAnnotations 에는 create_circle_annotation 이 없습니다(소스 확인). 저수준 FPDFPage_CreateAnnot(6) 만 가능합니다.
    res.insert("circle".into(), json!("고수준 생성 함수 없음"));

    let mut hl = anns.create_highlight_annotation().unwrap();
    let mut v = common_rw(&mut hl, [60.0, 678.0, 259.0, 693.0], PdfColor::new(255, 213, 0, 128), None);
    v["attachment_point"] = ok(hl
        .attachment_points_mut()
        .create_attachment_point_at_end(PdfQuadPoints::from_rect(&rect([60.0, 678.0, 259.0, 693.0]))));
    res.insert("highlight".into(), v);

    let mut ul = anns.create_underline_annotation().unwrap();
    let mut v = common_rw(&mut ul, [60.0, 638.0, 259.0, 653.0], PdfColor::new(220, 0, 0, 255), None);
    v["attachment_point"] = ok(ul
        .attachment_points_mut()
        .create_attachment_point_at_end(PdfQuadPoints::from_rect(&rect([60.0, 638.0, 259.0, 653.0]))));
    res.insert("underline".into(), v);

    let mut so = anns.create_strikeout_annotation().unwrap();
    let mut v = common_rw(&mut so, [60.0, 598.0, 268.0, 613.0], PdfColor::new(0, 0, 220, 255), None);
    v["attachment_point"] = ok(so
        .attachment_points_mut()
        .create_attachment_point_at_end(PdfQuadPoints::from_rect(&rect([60.0, 598.0, 268.0, 613.0]))));
    res.insert("strikeout".into(), v);

    let mut ft = anns.create_free_text_annotation("고수준 FreeText ABC").unwrap();
    res.insert("freeText".into(), common_rw(&mut ft, [60.0, 440.0, 300.0, 480.0], PdfColor::new(0, 0, 255, 255), None));

    let mut ink = anns.create_ink_annotation().unwrap();
    let mut v = common_rw(&mut ink, [55.0, 305.0, 225.0, 385.0], PdfColor::new(255, 120, 0, 255), None);
    // 고수준 잉크는 /InkList 가 아니라 외형 객체(경로)를 추가하는 방식뿐입니다.
    v["objects_mut.create_path_object_line"] = ok(ink
        .objects_mut()
        .create_path_object_line(PdfPoints::new(60.0), PdfPoints::new(330.0), PdfPoints::new(220.0), PdfPoints::new(380.0), PdfColor::new(255, 120, 0, 255), PdfPoints::new(2.0))
        .map(|_| ()));
    res.insert("ink".into(), v);

    let mut tx = anns.create_text_annotation("고수준 메모 😀").unwrap();
    res.insert("note".into(), common_rw(&mut tx, [520.0, 340.0, 544.0, 364.0], PdfColor::new(255, 220, 0, 255), None));
    drop((sq, hl, ul, so, ft, ink, tx));
    drop(page);

    let out_pdf = out("hl_created.pdf");
    doc.save_to_file(&out_pdf).unwrap();
    drop(doc);

    // 다시 열어 고수준·저수준으로 읽습니다.
    let (doc2, h2) = ctx.open(&out_pdf);
    res.insert("reopen_highLevel".into(), json!(list_hl(&doc2, 0)));
    res.insert("reopen_raw".into(), json!(list_raw(&ctx.raw(), h2, 0)));
    drop(doc2);
    res.insert("pdfkit".into(), dump_pdfkit(&out_pdf));
    let png = ctx.render_file_pdfium(&out_pdf, "hl_created");
    res.insert("png".into(), json!({ "pdfium": png.first(), "pdfkit": render_pdfkit(&out_pdf).first() }));
    Value::Object(res)
}

/// [하위 프로세스] AP 가 있는 주석에서 고수준 색 읽기·쓰기를 호출합니다. 단계마다 출력해 충돌 지점을 남깁니다.
pub fn color_after_ap(ctx: &Ctx, pdf: &str) {
    let doc = ctx.pdfium.load_pdf_from_file(pdf, None).unwrap();
    let page = doc.pages().get(0).unwrap();
    let mut out = std::io::stdout();
    for (i, a) in page.annotations().iter().enumerate() {
        let _ = writeln!(out, "STEP read {i} {:?} stroke_color={:?}", a.annotation_type(), a.stroke_color());
        let _ = out.flush();
    }
    drop(page);
    let mut page = doc.pages().get(0).unwrap();
    for (i, mut a) in page.annotations_mut().iter().enumerate() {
        let r = a.set_stroke_color(PdfColor::new(0, 0, 0, 255));
        let _ = writeln!(out, "STEP write {i} {:?} set_stroke_color={:?}", a.annotation_type(), r);
        let _ = out.flush();
    }
    drop(page);
    doc.save_to_file(&out_path_after_ap()).unwrap();
    let _ = writeln!(out, "STEP saved");
}

/// 하위 프로세스 결과 파일 경로입니다.
pub fn out_path_after_ap() -> String {
    out("hl_color_after_ap.pdf")
}

/// 하위 프로세스를 실행해 종료 상태와 출력을 기록합니다.
pub fn run_color_after_ap_child() -> Value {
    let exe = std::env::current_exe().unwrap();
    let o = std::process::Command::new(exe).args(["hl-color-after-ap", &out("rt1_rendered.pdf")]).output().unwrap();
    use std::os::unix::process::ExitStatusExt;
    json!({
        "input": "rt1_rendered.pdf (8종 모두 AP 있음)",
        "exitCode": o.status.code(),
        "signal": o.status.signal(),
        "stdout": String::from_utf8_lossy(&o.stdout).lines().collect::<Vec<_>>(),
        "stderrTail": String::from_utf8_lossy(&o.stderr).lines().rev().take(5).collect::<Vec<_>>(),
        "savedFileInspect": std::path::Path::new(&out_path_after_ap()).exists().then(|| crate::inspect::inspect(&out_path_after_ap())),
    })
}
