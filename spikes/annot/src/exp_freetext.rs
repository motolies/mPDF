//! 검토 질문 4: FreeText 한글 표시.
//!  F1  PDFium FreeText(/DA Helv) + PDFium 이 렌더 때 만든 AP
//!  F1n F1 과 같지만 AP 를 지우고 저장(타 뷰어가 직접 그리는지)
//!  F2  /DA 에 한글 글꼴 이름을 넣었을 때 PDFium AP 생성 결과
//!  F3a PDFium 으로 만든 FreeText 에 lopdf 로 비임베드 CJK(Adobe-Korea1) 글꼴 AP 를 붙임
//!  F3b PDFium 이 한글 글꼴을 임베드해 만든 Stamp AP 를 그대로 둔 채 Subtype 만 FreeText 로 바꿈(lopdf)
//!  F4  한글 글꼴을 임베드한 Stamp(텍스트 객체 → FPDFAnnot_AppendObject) + 원문은 Contents
//! 그리고 FreeText 에 AppendObject 가 막히는지, Stamp 의 글자를 다시 편집할 수 있는지 확인합니다.

use crate::common::*;
use crate::inspect;
use crate::raw::{self, wide, Raw};
use lopdf::{dictionary, Object, Stream};
use pdfium_render::prelude::*;
use serde_json::{json, Map, Value};

pub const KO: &str = "한글 주석 테스트 ABC 123";

/// 원시 API 로 한글 글꼴을 임베드한 텍스트 객체를 만들어 주석(Stamp 등)에 넣습니다.
fn append_text(r: &Raw, doc: FPDF_DOCUMENT, a: FPDF_ANNOTATION, font: FPDF_FONT, text: &str, x: f32, y: f32, size: f32, rgb: [u32; 3]) -> Value {
    let b = r.b;
    let obj = unsafe { b.FPDFPageObj_CreateTextObj(doc, font, size) };
    let w = wide(text);
    let set_text = unsafe { b.FPDFText_SetText(obj, w.as_ptr()) } != 0;
    let fill = unsafe { b.FPDFPageObj_SetFillColor(obj, rgb[0], rgb[1], rgb[2], 255) } != 0;
    unsafe { b.FPDFPageObj_Transform(obj, 1.0, 0.0, 0.0, 1.0, x as f64, y as f64) };
    let appended = r.append_object(a, obj);
    json!({ "createTextObj": !obj.is_null(), "setText": set_text, "setFill": fill, "appendObject": appended })
}

/// 공통 메타 키를 씁니다.
fn meta(r: &Raw, a: FPDF_ANNOTATION, nm: &str, kind: &str) {
    r.set_str(a, "NM", nm);
    r.set_str(a, "MPDFKind", kind);
    r.set_str(a, "M", "D:20261224100000+09'00'");
    r.set_flags(a, raw::FLAG_PRINT);
}

/// 문자열에 쓰인 글리프만 남긴 서브셋 CID 글꼴을 PDFium 에 올리고, 그 글꼴의 CID 목록을 돌려줍니다.
/// subsetter 는 cmap 을 지우므로 ToUnicode CMap 과 CIDToGIDMap(항등)을 직접 만들어 FPDFText_LoadCidType2Font 에 넘깁니다.
fn load_subset_font(r: &Raw, doc: FPDF_DOCUMENT, font_data: &[u8], text: &str) -> (FPDF_FONT, Vec<u32>, usize) {
    let face = ttf_parser::Face::parse(font_data, 0).expect("글꼴 파싱 실패");
    let mut remap = subsetter::GlyphRemapper::new();
    let olds: Vec<(char, u16)> = text.chars().map(|c| (c, face.glyph_index(c).map(|g| g.0).unwrap_or(0))).collect();
    for (_, g) in &olds {
        remap.remap(*g);
    }
    let sub = subsetter::subset(font_data, 0, &remap).expect("서브셋 실패");
    let cids: Vec<u32> = olds.iter().map(|(_, g)| remap.get(*g).unwrap() as u32).collect();
    let mut bf = String::new();
    let mut seen = std::collections::BTreeMap::new();
    for ((c, _), cid) in olds.iter().zip(&cids) {
        seen.insert(*cid, *c);
    }
    for (cid, c) in &seen {
        let u: String = c.encode_utf16(&mut [0; 2]).iter().map(|x| format!("{x:04X}")).collect();
        bf.push_str(&format!("<{cid:04X}> <{u}>\n"));
    }
    let to_unicode = format!(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n{} beginbfchar\n{}endbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n",
        seen.len(),
        bf
    );
    let n = remap.num_gids() as u32;
    let cid_to_gid: Vec<u8> = (0..n).flat_map(|c| [(c >> 8) as u8, (c & 0xff) as u8]).collect();
    let font = unsafe {
        r.b.FPDFText_LoadCidType2Font(doc, sub.as_ptr(), sub.len() as u32, &to_unicode, cid_to_gid.as_ptr(), cid_to_gid.len() as u32)
    };
    (font, cids, sub.len())
}

/// 서브셋 글꼴로 텍스트 객체를 만들어 주석에 넣습니다.
fn append_subset_text(r: &Raw, doc: FPDF_DOCUMENT, a: FPDF_ANNOTATION, font_data: &[u8], text: &str, x: f32, y: f32, size: f32, rgb: [u32; 3]) -> Value {
    let (font, cids, sub_len) = load_subset_font(r, doc, font_data, text);
    let b = r.b;
    let obj = unsafe { b.FPDFPageObj_CreateTextObj(doc, font, size) };
    let set = unsafe { b.FPDFText_SetCharcodes(obj, cids.as_ptr(), cids.len()) } != 0;
    unsafe { b.FPDFPageObj_SetFillColor(obj, rgb[0], rgb[1], rgb[2], 255) };
    unsafe { b.FPDFPageObj_Transform(obj, 1.0, 0.0, 0.0, 1.0, x as f64, y as f64) };
    let appended = r.append_object(a, obj);
    unsafe { b.FPDFFont_Close(font) };
    json!({ "fontLoaded": !font.is_null(), "subsetBytes": sub_len, "setCharcodes": set, "appendObject": appended })
}

/// F5: 서브셋 한글 글꼴을 임베드한 Stamp(PDFium API 만 사용). 생성 → 저장 → 재편집 → 저장, 파일 크기 측정.
pub fn stamp_subset(ctx: &Ctx) -> Value {
    let r = ctx.raw();
    let font_data = std::fs::read(KO_FONT).unwrap();
    let pdf = fixture_copy("text.pdf", "ft_subset_src.pdf");
    let (doc, h) = ctx.open(&pdf);
    let page = r.page(h, 0);
    let a = r.create(page, raw::ANNOT_STAMP).unwrap();
    meta(&r, a, "ft-F5", "textbox");
    let rect = [60.0, 100.0, 380.0, 140.0];
    r.set_rect(a, rect);
    r.set_str(a, "Contents", KO);
    r.set_str(a, "MPDFStyle", "{\"fontSize\":16,\"color\":\"#0000ff\"}");
    let c1 = append_subset_text(&r, h, a, &font_data, KO, rect[0] + 4.0, rect[1] + 12.0, 16.0, [0, 0, 255]);
    r.close(a);
    r.close_page(page);
    ctx.save(&doc, &out("ft_subset.pdf"));
    drop(doc);

    let (doc, h) = ctx.open(&out("ft_subset.pdf"));
    let page = r.page(h, 0);
    let a = r.get(page, r.find_by_nm(page, "ft-F5").unwrap());
    let n = r.object_count(a);
    let removed: Vec<bool> = (0..n).rev().map(|k| unsafe { r.b.FPDFAnnot_RemoveObject(a, k) } != 0).collect();
    let edited = "수정: 가나다 똠방각하 XYZ";
    let c2 = append_subset_text(&r, h, a, &font_data, edited, rect[0] + 4.0, rect[1] + 12.0, 18.0, [200, 0, 0]);
    r.set_str(a, "Contents", edited);
    r.close(a);
    r.close_page(page);
    ctx.save(&doc, &out("ft_subset_edit.pdf"));
    drop(doc);

    // 텍스트 추출로 ToUnicode 가 맞는지 확인합니다(외형 객체 → 문자열).
    let extract = |p: &str| -> Vec<String> {
        let d = ctx.pdfium.load_pdf_from_file(p, None).unwrap();
        let pg = d.pages().get(0).unwrap();
        pg.annotations()
            .iter()
            .flat_map(|a| a.objects().iter().filter_map(|o| o.as_text_object().map(|t| t.text())).collect::<Vec<_>>())
            .collect()
    };
    let size = |p: &str| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    let mut pngs = vec![];
    for name in ["ft_subset.pdf", "ft_subset_edit.pdf"] {
        let p = out(name);
        let tag = name.trim_end_matches(".pdf");
        pngs.push(json!({ "file": name, "pdfium": ctx.render_file_pdfium(&p, tag).first(), "pdfkit": render_pdfkit(&p).first(), "quicklook": render_quicklook(&p) }));
    }
    json!({
        "create": c1, "reedit": { "removed": removed, "append": c2 },
        "textFromApObjects": { "ft_subset.pdf": extract(&out("ft_subset.pdf")), "ft_subset_edit.pdf": extract(&out("ft_subset_edit.pdf")) },
        "sizes": { "fixture_text.pdf": size(&format!("{SCRATCH}/fixtures/text.pdf")), "ft_subset.pdf": size(&out("ft_subset.pdf")), "ft_subset_edit.pdf": size(&out("ft_subset_edit.pdf")) },
        "inspect": inspect::inspect(&out("ft_subset_edit.pdf")),
        "pdfkit": dump_pdfkit(&out("ft_subset_edit.pdf")),
        "png": pngs,
    })
}

/// 비임베드 Adobe-Korea1 Type0 글꼴(HYGoThic-Medium, UniKS-UCS2-H) 객체를 문서에 추가합니다.
fn add_cjk_font(doc: &mut lopdf::Document) -> lopdf::ObjectId {
    let desc = doc.add_object(dictionary! {
        "Type" => "FontDescriptor", "FontName" => "HYGoThic-Medium", "Flags" => 6,
        "FontBBox" => vec![(-6).into(), (-145).into(), 1003.into(), 880.into()],
        "ItalicAngle" => 0, "Ascent" => 880, "Descent" => -120, "CapHeight" => 880, "StemV" => 93,
    });
    let cid = doc.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "CIDFontType0", "BaseFont" => "HYGoThic-Medium",
        "CIDSystemInfo" => dictionary! { "Registry" => Object::string_literal("Adobe"), "Ordering" => Object::string_literal("Korea1"), "Supplement" => 1 },
        "FontDescriptor" => desc, "DW" => 1000,
        "W" => vec![1.into(), 95.into(), 500.into()],
    });
    doc.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type0", "BaseFont" => "HYGoThic-Medium", "Encoding" => "UniKS-UCS2-H",
        "DescendantFonts" => vec![Object::Reference(cid)],
    })
}

/// /DR 방식: 문서 AcroForm /DR 에 한글 글꼴을 한 번 등록한 뒤, PDFium 이 FreeText AP 를 그 글꼴로 만들게 할 수 있는지 확인합니다.
pub fn dr_trick(ctx: &Ctx) -> Value {
    // 1) lopdf: 카탈로그에 AcroForm /DR /Font /KoGothic 등록(문서당 1회).
    let src = format!("{SCRATCH}/fixtures/text.pdf");
    let dr_src = out("ft_dr_src.pdf");
    {
        let mut doc = lopdf::Document::load(&src).unwrap();
        let font = add_cjk_font(&mut doc);
        let root = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        let cat = doc.get_object_mut(root).unwrap().as_dict_mut().unwrap();
        cat.set(
            "AcroForm",
            dictionary! { "Fields" => Vec::<Object>::new(), "DR" => dictionary! { "Font" => dictionary! { "KoGothic" => font } }, "DA" => Object::string_literal("/KoGothic 12 Tf 0 g") },
        );
        doc.save(&dr_src).unwrap();
    }
    // 2) PDFium: DA 가 /KoGothic 인 FreeText 생성 → 렌더(AP 생성) → 저장.
    let r = ctx.raw();
    let (doc, h) = ctx.open(&dr_src);
    let page = r.page(h, 0);
    let a = r.create(page, raw::ANNOT_FREETEXT).unwrap();
    meta(&r, a, "ft-DR", "freeText");
    let create = json!({
        "rect": r.set_rect(a, [60.0, 100.0, 330.0, 140.0]),
        "contents": r.set_str(a, "Contents", KO),
        "da": r.set_str(a, "DA", "/KoGothic 14 Tf 0 0 1 rg"),
        "border": r.set_border(a, 1.0),
        "bg": r.set_color(a, raw::COLOR_STROKE, [255, 255, 204, 255]),
    });
    r.close(a);
    r.close_page(page);
    ctx.render_page(&doc, 0, None);
    let page = r.page(h, 0);
    let a = r.get(page, r.find_by_nm(page, "ft-DR").unwrap());
    let ap1 = r.get_ap(a);
    r.close(a);
    r.close_page(page);
    ctx.save(&doc, &out("ft_dr.pdf"));
    drop(doc);

    // 3) 다시 열어 내용 수정 → AP 지움 → 렌더로 재생성 → 저장(재편집 경로).
    let (doc, h) = ctx.open(&out("ft_dr.pdf"));
    let page = r.page(h, 0);
    let a = r.get(page, r.find_by_nm(page, "ft-DR").unwrap());
    let edit = json!({
        "clearAP": r.set_ap(a, None),
        "contents": r.set_str(a, "Contents", "수정: 가나다 똠방각하 XYZ"),
        "da": r.set_str(a, "DA", "/KoGothic 18 Tf 1 0 0 rg"),
        "rect": r.set_rect(a, [60.0, 90.0, 380.0, 140.0]),
    });
    r.close(a);
    r.close_page(page);
    ctx.render_page(&doc, 0, None);
    let page = r.page(h, 0);
    let a = r.get(page, r.find_by_nm(page, "ft-DR").unwrap());
    let ap2 = r.get_ap(a);
    r.close(a);
    r.close_page(page);
    ctx.save(&doc, &out("ft_dr_edit.pdf"));
    drop(doc);

    let mut pngs = vec![];
    for name in ["ft_dr.pdf", "ft_dr_edit.pdf"] {
        let p = out(name);
        let tag = name.trim_end_matches(".pdf");
        pngs.push(json!({ "file": name, "pdfium": ctx.render_file_pdfium(&p, tag).first(), "pdfkit": render_pdfkit(&p).first(), "quicklook": render_quicklook(&p) }));
    }
    json!({ "create": create, "apAfterRender": ap1, "edit": edit, "apAfterEditRender": ap2,
            "inspect": inspect::inspect(&out("ft_dr_edit.pdf")), "pdfkit": dump_pdfkit(&out("ft_dr_edit.pdf")), "png": pngs })
}

/// F3a: 비임베드 Adobe-Korea1 Type0 글꼴을 쓰는 FreeText 외형 스트림을 lopdf 로 붙입니다.
fn attach_cjk_ap(path_in: &str, path_out: &str, nm: &str) -> Value {
    let mut doc = lopdf::Document::load(path_in).unwrap();
    let page_id = *doc.get_pages().get(&2).unwrap();
    let annots = inspect::page_annots(&doc, page_id);
    let Some((Some(aid), d)) = annots.into_iter().find(|(_, d)| d.get(b"NM").ok().and_then(|o| lopdf::decode_text_string(o).ok()).as_deref() == Some(nm)) else {
        return json!({ "error": "NM 못 찾음" });
    };
    let rect: Vec<f32> = d.get(b"Rect").unwrap().as_array().unwrap().iter().map(|o| o.as_float().unwrap()).collect();
    let font = add_cjk_font(&mut doc);
    // UCS-2 빅엔디언 16진 문자열로 본문을 씁니다.
    let hex: String = KO.encode_utf16().map(|u| format!("{u:04X}")).collect();
    let content = format!(
        "1 1 .8 rg {l} {b} {w} {h} re f 0 0 1 RG 1 w {l1} {b1} {w1} {h1} re S BT 0 0 1 rg /F1 14 Tf {tx} {ty} Td <{hex}> Tj ET",
        l = rect[0], b = rect[1], w = rect[2] - rect[0], h = rect[3] - rect[1],
        l1 = rect[0] + 0.5, b1 = rect[1] + 0.5, w1 = rect[2] - rect[0] - 1.0, h1 = rect[3] - rect[1] - 1.0,
        tx = rect[0] + 4.0, ty = rect[1] + 12.0
    );
    let reals = |v: &[f32]| v.iter().map(|x| Object::Real(*x as f64)).collect::<Vec<_>>();
    let ap = doc.add_object(Stream::new(
        dictionary! { "Type" => "XObject", "Subtype" => "Form", "BBox" => reals(&rect), "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } } },
        content.into_bytes(),
    ));
    let annot = doc.get_object_mut(aid).unwrap().as_dict_mut().unwrap();
    annot.set("AP", dictionary! { "N" => ap });
    doc.save(path_out).unwrap();
    json!({ "attachedTo": format!("{} {} R", aid.0, aid.1) })
}

/// F3b: Stamp 의 Subtype 을 FreeText 로 바꾸고 /DA 를 더합니다(외형은 PDFium 이 임베드 글꼴로 만든 그대로).
fn stamp_to_freetext(path_in: &str, path_out: &str, nm: &str) -> Value {
    let mut doc = lopdf::Document::load(path_in).unwrap();
    let page_id = *doc.get_pages().get(&2).unwrap();
    let Some((Some(aid), _)) = inspect::page_annots(&doc, page_id)
        .into_iter()
        .find(|(_, d)| d.get(b"NM").ok().and_then(|o| lopdf::decode_text_string(o).ok()).as_deref() == Some(nm))
    else {
        return json!({ "error": "NM 못 찾음" });
    };
    let annot = doc.get_object_mut(aid).unwrap().as_dict_mut().unwrap();
    annot.set("Subtype", Object::Name(b"FreeText".to_vec()));
    annot.set("DA", Object::string_literal("/Helv 14 Tf 0 0 1 rg"));
    doc.save(path_out).unwrap();
    json!({ "converted": format!("{} {} R", aid.0, aid.1) })
}

/// FreeText 한글 실험 전체를 실행합니다.
pub fn run(ctx: &Ctx) -> Value {
    let r = ctx.raw();
    let mut res = Map::new();
    let font_bytes = std::fs::read(KO_FONT).unwrap();

    let pdf = fixture_copy("text.pdf", "ft_src.pdf");
    let (doc, h) = ctx.open(&pdf);
    let page = r.page(h, 1);
    let mut made = Map::new();

    // F1·F1n·F2: PDFium FreeText.
    for (nm, top, da) in [
        ("ft-F1", 720.0f32, "/Helv 14 Tf 0 0 1 rg"),
        ("ft-F1n", 660.0, "/Helv 14 Tf 0 0 1 rg"),
        ("ft-F2", 600.0, "/HYGoThic-Medium 14 Tf 0 0 1 rg"),
        ("ft-F3a", 540.0, "/Helv 14 Tf 0 0 1 rg"),
    ] {
        let a = r.create(page, raw::ANNOT_FREETEXT).unwrap();
        meta(&r, a, nm, "freeText");
        let v = json!({
            "rect": r.set_rect(a, [60.0, top - 40.0, 330.0, top]),
            "contents": r.set_str(a, "Contents", KO),
            "da": r.set_str(a, "DA", da),
            "border": r.set_border(a, 1.0),
            "bg": r.set_color(a, raw::COLOR_STROKE, [255, 255, 204, 255]),
        });
        made.insert(nm.into(), v);
        r.close(a);
    }

    // FreeText 에 텍스트 객체 추가가 막히는지 확인합니다.
    let font = unsafe { r.b.FPDFText_LoadFont(h, font_bytes.as_ptr(), font_bytes.len() as u32, 2, 1) };
    let ft_probe = {
        let a = r.create(page, raw::ANNOT_FREETEXT).unwrap();
        meta(&r, a, "ft-append-probe", "probe");
        r.set_rect(a, [400.0, 700.0, 560.0, 720.0]);
        let v = append_text(&r, h, a, font, "가", 402.0, 704.0, 12.0, [0, 0, 0]);
        r.close(a);
        v
    };
    res.insert("appendObjectToFreeText".into(), ft_probe);

    // F4·F3b 원본: 한글 글꼴(AppleGothic) 임베드 Stamp.
    for (nm, top) in [("ft-F4", 480.0f32), ("ft-F3b", 420.0)] {
        let a = r.create(page, raw::ANNOT_STAMP).unwrap();
        meta(&r, a, nm, "textbox");
        let rect = [60.0, top - 40.0, 330.0, top];
        let mut v = json!({ "rect": r.set_rect(a, rect), "contents": r.set_str(a, "Contents", KO), "style": r.set_str(a, "MPDFStyle", "{\"fontSize\":14,\"color\":\"#0000ff\"}") });
        v["text"] = append_text(&r, h, a, font, KO, rect[0] + 4.0, rect[1] + 12.0, 14.0, [0, 0, 255]);
        v["objectCount"] = json!(r.object_count(a));
        made.insert(nm.into(), v);
        r.close(a);
    }
    unsafe { r.b.FPDFFont_Close(font) };
    r.close_page(page);
    res.insert("create".into(), Value::Object(made));

    // 렌더로 AP 생성(F1·F2·F3a) → F1n 만 AP 를 지움 → 저장.
    ctx.render_page(&doc, 1, None);
    let page = r.page(h, 1);
    let mut aps = Map::new();
    for i in 0..r.count(page) {
        let a = r.get(page, i);
        let nm = r.get_str(a, "NM").unwrap_or_default();
        if nm == "ft-F1n" {
            r.set_ap(a, None);
        }
        aps.insert(nm, json!({ "apLen": r.get_ap(a).len(), "apHead": r.get_ap(a).chars().take(400).collect::<String>() }));
        r.close(a);
    }
    r.close_page(page);
    res.insert("apAfterRender".into(), Value::Object(aps));
    ctx.save(&doc, &out("ft_pdfium.pdf"));
    drop(doc);

    // lopdf 후처리: F3a 에 CJK AP, F3b 를 FreeText 로 전환.
    res.insert("F3a_attach".into(), attach_cjk_ap(&out("ft_pdfium.pdf"), &out("ft_step2.pdf"), "ft-F3a"));
    res.insert("F3b_convert".into(), stamp_to_freetext(&out("ft_step2.pdf"), &out("ft_final.pdf"), "ft-F3b"));

    // 다시 열어 읽기(Contents UTF-16 왕복 포함) + 원시 검사 + PDFKit.
    let (doc, h) = ctx.open(&out("ft_final.pdf"));
    let list = list_raw(&r, h, 1);
    let contents_ok: Vec<Value> = list.iter().map(|a| json!({ "NM": a["NM"], "subtype": a["subtype"], "contentsRoundTrip": a["Contents"] == json!(KO) })).collect();
    res.insert("reopen".into(), json!({ "contentsCheck": contents_ok, "rawList": list }));

    // F4 다시 편집: 텍스트 객체 제거 → 새 글자 추가 → Contents 갱신.
    let page = r.page(h, 1);
    let i = r.find_by_nm(page, "ft-F4").unwrap();
    let a = r.get(page, i);
    let n_before = r.object_count(a);
    let removed = (0..n_before).rev().map(|k| unsafe { r.b.FPDFAnnot_RemoveObject(a, k) } != 0).collect::<Vec<_>>();
    let font = unsafe { r.b.FPDFText_LoadFont(h, font_bytes.as_ptr(), font_bytes.len() as u32, 2, 1) };
    let rect = r.get_rect(a).unwrap();
    let re = append_text(&r, h, a, font, "수정된 한글 텍스트 XYZ", rect[0] + 4.0, rect[1] + 12.0, 16.0, [200, 0, 0]);
    let cset = r.set_str(a, "Contents", "수정된 한글 텍스트 XYZ");
    unsafe { r.b.FPDFFont_Close(font) };
    r.close(a);
    r.close_page(page);
    ctx.save(&doc, &out("ft_final_edited.pdf"));
    drop(doc);
    res.insert("F4_reedit".into(), json!({ "objectsBefore": n_before, "removed": removed, "append": re, "setContents": cset }));

    res.insert("inspect_final".into(), inspect::inspect(&out("ft_final.pdf")));
    res.insert("inspect_final_edited".into(), inspect::inspect(&out("ft_final_edited.pdf")));
    res.insert("pdfkit_final".into(), dump_pdfkit(&out("ft_final.pdf")));
    let size = |p: &str| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    res.insert(
        "fileSizes".into(),
        json!({ "fixture_text.pdf": size(&format!("{SCRATCH}/fixtures/text.pdf")), "ft_pdfium.pdf(Stamp 2개, AppleGothic 임베드)": size(&out("ft_pdfium.pdf")),
                "ft_final.pdf": size(&out("ft_final.pdf")), "ft_final_edited.pdf(글꼴 재로딩)": size(&out("ft_final_edited.pdf")), "AppleGothic.ttf": size(KO_FONT) }),
    );
    let mut pngs = vec![];
    for name in ["ft_final.pdf", "ft_final_edited.pdf"] {
        let p = out(name);
        let tag = name.trim_end_matches(".pdf");
        // QuickLook 은 첫 쪽만 그리므로 2쪽만 떼어 낸 사본을 만듭니다(PDFium 쪽 복사는 주석을 함께 옮깁니다).
        let p2 = out(&format!("{tag}_p2only.pdf"));
        {
            let src = ctx.pdfium.load_pdf_from_file(&p, None).unwrap();
            let mut dst = ctx.pdfium.create_new_pdf().unwrap();
            dst.pages_mut().copy_page_range_from_document(&src, 1..=1, 0).unwrap();
            dst.save_to_file(&p2).unwrap();
        }
        pngs.push(json!({ "file": name, "pdfium": ctx.render_file_pdfium(&p, tag), "pdfkit": render_pdfkit(&p), "quicklook_p2only": render_quicklook(&p2) }));
    }
    res.insert("png".into(), json!(pngs));
    Value::Object(res)
}
