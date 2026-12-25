//! 검토 질문 1·2·5: 8종 주석의 생성 → 저장 → 다시 열기 → 읽기 → 수정 → 삭제 → 재저장 → 재확인을
//! 저수준 FPDFAnnot_* 로 수행하고, 단계마다 AP 유무와 값 일치 여부를 기록합니다.

use crate::common::*;
use crate::exp_text::find_rects;
use crate::inspect;
use crate::raw::{self, Raw};
use pdfium_render::prelude::*;
use serde_json::{json, Map, Value};

const M0: &str = "D:20261224100000+09'00'";
const M1: &str = "D:20261224113000+09'00'";

/// 실험 대상 한 건의 기대값입니다.
struct Want {
    nm: &'static str,
    kind: &'static str,
    fields: Vec<(&'static str, Value)>,
}

/// 여러 사각형을 감싸는 사각형을 구합니다.
fn union(rs: &[[f32; 4]]) -> [f32; 4] {
    rs.iter().fold([f32::MAX, f32::MAX, f32::MIN, f32::MIN], |u, r| {
        [u[0].min(r[0]), u[1].min(r[1]), u[2].max(r[2]), u[3].max(r[3])]
    })
}

/// 문구의 줄 사각형을 찾고, 못 찾으면 고정 사각형을 씁니다.
fn rects_or(doc: &PdfDocument, needle: &str, fallback: [f32; 4]) -> Vec<[f32; 4]> {
    find_rects(doc, 0, needle).map(|(_, _, r)| r).filter(|r| !r.is_empty()).unwrap_or_else(|| vec![fallback])
}

/// 모든 주석에 공통으로 쓰는 식별·메타 키를 기록합니다.
fn base(r: &Raw, a: FPDF_ANNOTATION, kind: &str, nm: &str) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("set NM".into(), json!(r.set_str(a, "NM", nm)));
    m.insert("set MPDFKind".into(), json!(r.set_str(a, "MPDFKind", kind)));
    m.insert("set M".into(), json!(r.set_str(a, "M", M0)));
    m.insert("set T".into(), json!(r.set_str(a, "T", "mPDF")));
    m.insert("set F(Print)".into(), json!(r.set_flags(a, raw::FLAG_PRINT)));
    m
}

/// 8종 주석을 만들고 쓰기 결과와 기대값을 돌려줍니다.
fn create_all(r: &Raw, doc: &PdfDocument, h: FPDF_DOCUMENT) -> (Value, Vec<Want>) {
    let hl = rects_or(doc, "형광펜은 이 문장 위에 칠합니다.", [60.0, 680.0, 300.0, 698.0]);
    let ul = rects_or(doc, "밑줄은 이 문장 아래에 긋습니다.", [60.0, 640.0, 300.0, 658.0]);
    let so = rects_or(doc, "취소선은 이 문장을 가로지릅니다.", [60.0, 600.0, 300.0, 618.0]);
    let page = r.page(h, 0);
    let mut log = Map::new();
    let mut wants = vec![];

    // 텍스트 마크업 3종: 쿼드포인트 + /Rect + 선 색(+불투명도).
    for (kind, st, nm, rects, rgba, contents) in [
        ("highlight", raw::ANNOT_HIGHLIGHT, "mpdf-hl-0001", &hl, [255u32, 213, 0, 128], "형광펜 메모"),
        ("underline", raw::ANNOT_UNDERLINE, "mpdf-ul-0001", &ul, [220, 0, 0, 255], "밑줄 메모"),
        ("strikeout", raw::ANNOT_STRIKEOUT, "mpdf-so-0001", &so, [0, 0, 220, 255], "취소선 메모"),
    ] {
        let a = r.create(page, st).expect("생성 실패");
        let mut m = base(r, a, kind, nm);
        m.insert("append quads".into(), json!(rects.iter().map(|q| r.append_quad(a, *q)).collect::<Vec<_>>()));
        m.insert("set rect".into(), json!(r.set_rect(a, union(rects))));
        m.insert("set C+CA".into(), json!(r.set_color(a, raw::COLOR_STROKE, rgba)));
        m.insert("set Contents".into(), json!(r.set_str(a, "Contents", contents)));
        m.insert("apLenAfterCreate".into(), json!(r.get_ap(a).len()));
        r.close(a);
        log.insert(kind.into(), Value::Object(m));
        wants.push(Want {
            nm,
            kind,
            fields: vec![
                ("rect", json!(union(rects))),
                ("C_getColor", json!(rgba)),
                ("CA", json!(rgba[3] as f32 / 255.0)),
                ("Contents", json!(contents)),
                ("quadCount", json!(rects.len())),
            ],
        });
    }

    // FreeText: /Rect + /DA(글꼴·크기·글자색) + Contents + 테두리.
    {
        let a = r.create(page, raw::ANNOT_FREETEXT).expect("생성 실패");
        let mut m = base(r, a, "freeText", "mpdf-ft-0001");
        let rect = [60.0, 440.0, 300.0, 480.0];
        m.insert("set rect".into(), json!(r.set_rect(a, rect)));
        m.insert("set Contents".into(), json!(r.set_str(a, "Contents", "FreeText ABC 123")));
        m.insert("set DA".into(), json!(r.set_str(a, "DA", "/Helv 14 Tf 0 0 1 rg")));
        m.insert("set border".into(), json!(r.set_border(a, 1.0)));
        m.insert("set C(배경)".into(), json!(r.set_color(a, raw::COLOR_STROKE, [255, 255, 204, 255])));
        m.insert("apLenAfterCreate".into(), json!(r.get_ap(a).len()));
        r.close(a);
        log.insert("freeText".into(), Value::Object(m));
        wants.push(Want {
            nm: "mpdf-ft-0001",
            kind: "freeText",
            fields: vec![("rect", json!(rect)), ("Contents", json!("FreeText ABC 123")), ("DA", json!("/Helv 14 Tf 0 0 1 rg")), ("border", json!(1.0))],
        });
    }

    // Square·Circle: /Rect + 선 색 + 채움 색 + 테두리 + 불투명도.
    for (kind, st, nm, rect, c, ic, w) in [
        ("square", raw::ANNOT_SQUARE, "mpdf-sq-0001", [330.0f32, 420.0, 450.0, 490.0], [230u32, 0, 0, 204], [255u32, 255, 170, 204], 3.0f32),
        ("circle", raw::ANNOT_CIRCLE, "mpdf-ci-0001", [470.0, 420.0, 560.0, 490.0], [0, 150, 0, 255], [200, 230, 255, 255], 2.0),
    ] {
        let a = r.create(page, st).expect("생성 실패");
        let mut m = base(r, a, kind, nm);
        m.insert("set rect".into(), json!(r.set_rect(a, rect)));
        m.insert("set C".into(), json!(r.set_color(a, raw::COLOR_STROKE, c)));
        m.insert("set IC".into(), json!(r.set_color(a, raw::COLOR_INTERIOR, ic)));
        m.insert("set border".into(), json!(r.set_border(a, w)));
        m.insert("set Contents".into(), json!(r.set_str(a, "Contents", "도형 메모")));
        m.insert("apLenAfterCreate".into(), json!(r.get_ap(a).len()));
        r.close(a);
        log.insert(kind.into(), Value::Object(m));
        wants.push(Want {
            nm,
            kind,
            fields: vec![("rect", json!(rect)), ("C_getColor", json!(c)), ("IC_getColor", json!(ic)), ("CA", json!(ic[3] as f32 / 255.0)), ("border", json!(w))],
        });
    }

    // Ink: 획 2개 + 선 색 + 테두리(선 굵기).
    {
        let a = r.create(page, raw::ANNOT_INK).expect("생성 실패");
        let mut m = base(r, a, "ink", "mpdf-ink-0001");
        let s1 = [(60.0, 330.0), (100.0, 380.0), (140.0, 330.0), (180.0, 380.0), (220.0, 330.0)];
        let s2 = [(60.0, 310.0), (220.0, 310.0)];
        m.insert("add stroke1".into(), json!(r.add_ink(a, &s1)));
        m.insert("add stroke2".into(), json!(r.add_ink(a, &s2)));
        m.insert("set rect".into(), json!(r.set_rect(a, [55.0, 305.0, 225.0, 385.0])));
        m.insert("set C".into(), json!(r.set_color(a, raw::COLOR_STROKE, [255, 120, 0, 255])));
        m.insert("set border".into(), json!(r.set_border(a, 2.0)));
        m.insert("apLenAfterCreate".into(), json!(r.get_ap(a).len()));
        r.close(a);
        log.insert("ink".into(), Value::Object(m));
        wants.push(Want {
            nm: "mpdf-ink-0001",
            kind: "ink",
            fields: vec![("rect", json!([55.0, 305.0, 225.0, 385.0])), ("C_getColor", json!([255, 120, 0, 255])), ("border", json!(2.0)), ("inkCount", json!(2))],
        });
    }

    // Text(메모): 아이콘 위치 + 색 + 한글·이모지 Contents(UTF-16 왕복 확인).
    {
        let a = r.create(page, raw::ANNOT_TEXT).expect("생성 실패");
        let mut m = base(r, a, "note", "mpdf-note-0001");
        let txt = "메모: 한글 UTF-16 왕복 확인 😀 ✓";
        m.insert("set rect".into(), json!(r.set_rect(a, [520.0, 340.0, 544.0, 364.0])));
        m.insert("set C".into(), json!(r.set_color(a, raw::COLOR_STROKE, [255, 220, 0, 255])));
        m.insert("set Contents".into(), json!(r.set_str(a, "Contents", txt)));
        m.insert("apLenAfterCreate".into(), json!(r.get_ap(a).len()));
        r.close(a);
        log.insert("note".into(), Value::Object(m));
        wants.push(Want {
            nm: "mpdf-note-0001",
            kind: "note",
            fields: vec![("rect", json!([520.0, 340.0, 544.0, 364.0])), ("Contents", json!(txt)), ("C_getColor", json!([255, 220, 0, 255]))],
        });
    }
    r.close_page(page);
    for w in &mut wants {
        w.fields.push(("NM", json!(w.nm)));
        w.fields.push(("MPDFKind", json!(w.kind)));
        w.fields.push(("M", json!(M0)));
    }
    (Value::Object(log), wants)
}

/// 목록에서 NM 이 같은 항목을 찾아 기대값과 비교합니다.
fn verify(list: &[Value], wants: &[Want]) -> Value {
    let mut out = Map::new();
    for w in wants {
        let Some(a) = list.iter().find(|x| x["NM"] == json!(w.nm)) else {
            out.insert(w.nm.into(), json!({ "found": false }));
            continue;
        };
        let mut m = Map::new();
        for (k, exp) in &w.fields {
            let act = match *k {
                "quadCount" => json!(a["quads"].as_array().map(|q| q.len()).unwrap_or(0)),
                "inkCount" => json!(a["ink"].as_array().map(|q| q.len()).unwrap_or(0)),
                _ => a[*k].clone(),
            };
            m.insert(k.to_string(), json!({ "ok": approx(exp, &act), "expected": exp, "actual": act }));
        }
        m.insert("apLen".into(), a["apLen"].clone());
        out.insert(w.nm.into(), Value::Object(m));
    }
    Value::Object(out)
}

/// 숫자는 허용 오차(0.02, 색은 1)로, 나머지는 같음으로 비교합니다.
fn approx(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => (x.as_f64().unwrap() - y.as_f64().unwrap()).abs() <= 1.01,
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| approx(p, q)),
        _ => a == b,
    }
}

/// 열려 있는 문서에서 NM 으로 주석을 찾아 함수를 적용합니다.
fn with_nm<T>(r: &Raw, h: FPDF_DOCUMENT, nm: &str, f: impl FnOnce(FPDF_ANNOTATION) -> T) -> Option<T> {
    let page = r.page(h, 0);
    let res = r.find_by_nm(page, nm).map(|i| {
        let a = r.get(page, i);
        let v = f(a);
        r.close(a);
        v
    });
    r.close_page(page);
    res
}

/// AP 가 있는 상태(렌더 후 저장된 파일)에서 각 속성을 수정합니다.
fn modify_all(r: &Raw, doc: &PdfDocument, h: FPDF_DOCUMENT) -> (Value, Vec<Want>) {
    let mut log = Map::new();
    let mut wants = vec![];
    let line2 = rects_or(doc, "The quick brown fox", [60.0, 716.0, 200.0, 734.0]);

    for (nm, kind, rgba) in [
        ("mpdf-hl-0001", "highlight", [120u32, 255, 120, 160]),
        ("mpdf-ul-0001", "underline", [0, 160, 0, 255]),
        ("mpdf-so-0001", "strikeout", [160, 0, 160, 255]),
    ] {
        let m = with_nm(r, h, nm, |a| {
            let mut m = Map::new();
            m.insert("setColor with AP".into(), json!(r.set_color(a, raw::COLOR_STROKE, rgba)));
            m.insert("clear AP".into(), json!(r.set_ap(a, None)));
            m.insert("setColor after clear".into(), json!(r.set_color(a, raw::COLOR_STROKE, rgba)));
            // 형광펜만 다른 줄로 옮깁니다(쿼드포인트 교체).
            if kind == "highlight" {
                m.insert("set quad[0]".into(), json!(r.set_quad(a, 0, line2[0])));
                m.insert("set rect".into(), json!(r.set_rect(a, line2[0])));
            }
            m.insert("set Contents".into(), json!(r.set_str(a, "Contents", "수정됨")));
            m.insert("set M".into(), json!(r.set_str(a, "M", M1)));
            m
        });
        log.insert(kind.into(), json!(m));
        let mut f = vec![("C_getColor", json!(rgba)), ("CA", json!(rgba[3] as f32 / 255.0)), ("Contents", json!("수정됨")), ("M", json!(M1))];
        if kind == "highlight" {
            f.push(("rect", json!(line2[0])));
        }
        wants.push(Want { nm, kind, fields: f });
    }

    let ft = with_nm(r, h, "mpdf-ft-0001", |a| {
        json!({
            "set rect(이동·확대)": r.set_rect(a, [80.0, 400.0, 360.0, 460.0]),
            "set Contents": r.set_str(a, "Contents", "FreeText 수정 XYZ 789"),
            "set DA(글꼴 크기 20, 빨강)": r.set_str(a, "DA", "/Helv 20 Tf 1 0 0 rg"),
            "set border": r.set_border(a, 2.5),
            "set M": r.set_str(a, "M", M1),
        })
    });
    log.insert("freeText".into(), json!(ft));
    wants.push(Want {
        nm: "mpdf-ft-0001",
        kind: "freeText",
        fields: vec![("rect", json!([80.0, 400.0, 360.0, 460.0])), ("Contents", json!("FreeText 수정 XYZ 789")), ("DA", json!("/Helv 20 Tf 1 0 0 rg")), ("border", json!(2.5)), ("M", json!(M1))],
    });

    for (nm, kind, rect, c, ic, w) in [
        ("mpdf-sq-0001", "square", [300.0f32, 380.0, 460.0, 470.0], [0u32, 0, 230, 128], [255u32, 200, 200, 128], 6.0f32),
        ("mpdf-ci-0001", "circle", [480.0, 380.0, 570.0, 500.0], [120, 0, 120, 255], [255, 255, 255, 255], 1.0),
    ] {
        let m = with_nm(r, h, nm, |a| {
            json!({
                "setColor with AP": r.set_color(a, raw::COLOR_STROKE, c),
                "set border (AP 자동 제거)": r.set_border(a, w),
                "apLenAfterSetBorder": r.get_ap(a).len(),
                "setColor after border": r.set_color(a, raw::COLOR_STROKE, c),
                "setIC": r.set_color(a, raw::COLOR_INTERIOR, ic),
                "set rect": r.set_rect(a, rect),
                "set M": r.set_str(a, "M", M1),
            })
        });
        log.insert(kind.into(), json!(m));
        wants.push(Want {
            nm,
            kind,
            fields: vec![("rect", json!(rect)), ("C_getColor", json!(c)), ("IC_getColor", json!(ic)), ("CA", json!(ic[3] as f32 / 255.0)), ("border", json!(w)), ("M", json!(M1))],
        });
    }

    let ink = with_nm(r, h, "mpdf-ink-0001", |a| {
        json!({
            "clear AP": r.set_ap(a, None),
            "remove InkList": r.remove_ink(a),
            "add new stroke": r.add_ink(a, &[(70.0, 250.0), (150.0, 300.0), (230.0, 250.0)]),
            "set rect": r.set_rect(a, [65.0, 245.0, 235.0, 305.0]),
            "setColor": r.set_color(a, raw::COLOR_STROKE, [0, 120, 255, 255]),
            "set border": r.set_border(a, 4.0),
            "set M": r.set_str(a, "M", M1),
        })
    });
    log.insert("ink".into(), json!(ink));
    wants.push(Want {
        nm: "mpdf-ink-0001",
        kind: "ink",
        fields: vec![("rect", json!([65.0, 245.0, 235.0, 305.0])), ("C_getColor", json!([0, 120, 255, 255])), ("border", json!(4.0)), ("inkCount", json!(1)), ("M", json!(M1))],
    });

    let note = with_nm(r, h, "mpdf-note-0001", |a| {
        json!({
            "clear AP": r.set_ap(a, None),
            "setColor": r.set_color(a, raw::COLOR_STROKE, [0, 200, 255, 255]),
            "set rect(이동)": r.set_rect(a, [500.0, 300.0, 524.0, 324.0]),
            "set Contents": r.set_str(a, "Contents", "메모 수정: 두 번째 줄\n줄바꿈 포함"),
            "set M": r.set_str(a, "M", M1),
        })
    });
    log.insert("note".into(), json!(note));
    wants.push(Want {
        nm: "mpdf-note-0001",
        kind: "note",
        fields: vec![("rect", json!([500.0, 300.0, 524.0, 324.0])), ("C_getColor", json!([0, 200, 255, 255])), ("Contents", json!("메모 수정: 두 번째 줄\n줄바꿈 포함")), ("M", json!(M1))],
    });
    (Value::Object(log), wants)
}

/// 렌더 후 각 주석의 AP 길이를 NM 별로 모읍니다.
fn ap_lengths(r: &Raw, h: FPDF_DOCUMENT) -> Value {
    let page = r.page(h, 0);
    let mut m = Map::new();
    for i in 0..r.count(page) {
        let a = r.get(page, i);
        m.insert(r.get_str(a, "NM").unwrap_or_else(|| format!("#{i}")), json!(r.get_ap(a).len()));
        r.close(a);
    }
    r.close_page(page);
    Value::Object(m)
}

/// 왕복 실험 전체를 실행합니다.
pub fn run(ctx: &Ctx) -> Value {
    let r = ctx.raw();
    let mut res = Map::new();

    // 1) 생성 → 렌더 없이 저장 / 렌더 후 저장.
    let src = fixture_copy("text.pdf", "rt0_src.pdf");
    let (doc, h) = ctx.open(&src);
    let (create_log, wants) = create_all(&r, &doc, h);
    res.insert("1_create".into(), create_log);
    ctx.save(&doc, &out("rt1_norender.pdf"));
    ctx.render_page(&doc, 0, None);
    res.insert("1_apLenAfterRenderInSession".into(), ap_lengths(&r, h));
    ctx.save(&doc, &out("rt1_rendered.pdf"));
    drop(doc);

    // 2) 다시 열어 읽기(저수준·고수준) + 원시 딕셔너리 + PDFKit.
    for name in ["rt1_norender.pdf", "rt1_rendered.pdf"] {
        let (doc, h) = ctx.open(&out(name));
        let list = list_raw(&r, h, 0);
        res.insert(
            format!("2_reopen_{name}"),
            json!({ "verify": verify(&list, &wants), "rawList": list, "highLevelList": list_hl(&doc, 0) }),
        );
        drop(doc);
        res.insert(format!("2_inspect_{name}"), inspect::inspect(&out(name)));
        res.insert(format!("2_pdfkit_{name}"), dump_pdfkit(&out(name)));
    }

    // 3) AP 가 있는 파일(rt1_rendered)을 열어 수정 → 렌더 없이 저장 / 렌더 후 저장.
    let (doc, h) = ctx.open(&out("rt1_rendered.pdf"));
    let (mod_log, mod_wants) = modify_all(&r, &doc, h);
    res.insert("3_modify".into(), mod_log);
    ctx.save(&doc, &out("rt2_norender.pdf"));
    ctx.render_page(&doc, 0, None);
    res.insert("3_apLenAfterRenderInSession".into(), ap_lengths(&r, h));
    ctx.save(&doc, &out("rt2_rendered.pdf"));
    drop(doc);
    for name in ["rt2_norender.pdf", "rt2_rendered.pdf"] {
        let (doc, h) = ctx.open(&out(name));
        let list = list_raw(&r, h, 0);
        res.insert(format!("4_reopen_{name}"), json!({ "verify": verify(&list, &mod_wants), "rawList": list }));
        drop(doc);
        res.insert(format!("4_inspect_{name}"), inspect::inspect(&out(name)));
    }
    res.insert("4_pdfkit_rt2_rendered.pdf".into(), dump_pdfkit(&out("rt2_rendered.pdf")));

    // 5) 삭제(Square, Text) → 저장 → 다시 열어 확인.
    let (doc, h) = ctx.open(&out("rt2_rendered.pdf"));
    let page = r.page(h, 0);
    let before = r.count(page);
    let del_sq = r.find_by_nm(page, "mpdf-sq-0001").map(|i| r.remove(page, i));
    let del_note = r.find_by_nm(page, "mpdf-note-0001").map(|i| r.remove(page, i));
    let after = r.count(page);
    r.close_page(page);
    ctx.save(&doc, &out("rt3_deleted.pdf"));
    drop(doc);
    let (doc, h) = ctx.open(&out("rt3_deleted.pdf"));
    let list = list_raw(&r, h, 0);
    drop(doc);
    res.insert(
        "5_delete".into(),
        json!({
            "countBefore": before, "removeSquare": del_sq, "removeNote": del_note, "countAfter": after,
            "reopenNMs": list.iter().map(|a| a["NM"].clone()).collect::<Vec<_>>(),
            "inspect": inspect::inspect(&out("rt3_deleted.pdf")),
            "pdfkit": dump_pdfkit(&out("rt3_deleted.pdf")),
        }),
    );

    // 6) 시각 확인용 PNG.
    let mut pngs = vec![];
    for name in ["rt1_norender.pdf", "rt1_rendered.pdf", "rt2_norender.pdf", "rt2_rendered.pdf", "rt3_deleted.pdf"] {
        let p = out(name);
        let tag = name.trim_end_matches(".pdf");
        pngs.push(json!({ "file": name, "pdfium": ctx.render_file_pdfium(&p, tag).first(), "pdfkit": render_pdfkit(&p).first(), "quicklook": render_quicklook(&p) }));
    }
    res.insert("6_png".into(), json!(pngs));
    Value::Object(res)
}
