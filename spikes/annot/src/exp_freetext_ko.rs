//! 글상자를 FreeText 로 저장하는 방식(F3b)의 후속 실험입니다.
//!
//! 제품 `write_text_box` 와 같은 배치(배경 사각형 + 줄마다 서브셋 CID 글꼴 텍스트)로 Stamp 를 만든 뒤
//! `/Subtype` 을 FreeText 로 바꾸고 `/DA` 를 더합니다. 확인하는 것:
//!  1. 시험 파일: 1쪽은 현행 Stamp 와 FreeText 비교, 2쪽은 `/C`·`/DA` 글꼴 이름·외형 유무 변형
//!  2. PDFium·PDFKit·QuickLook 렌더
//!  3. PDFium 으로 다시 열어 렌더 후 저장(외형 보존), 삭제·재생성
//!  4. PDFKit 으로 글·위치를 바꿔 저장했을 때의 사전과 외형
//!  5. PDFium 만으로 `/Subtype (FreeText)` 문자열을 쓰고 저장 출력에서 같은 길이의 이름으로 바꾸는 방법
//!
//! 실행: `MPDF_ANNOT_SCRATCH=<출력 폴더> cargo run --release -- freetext-ko`
//! (`pdfkit_tool` 을 출력 폴더에 먼저 컴파일합니다.) 결과 JSON 도 출력 폴더에 씁니다.

use crate::common::*;
use crate::inspect;
use crate::raw::{self, Raw};
use lopdf::{Dictionary, Object};
use pdfium_render::prelude::*;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::os::raw::{c_int, c_ulong, c_void};
use std::process::Command;

/// 제품 `geometry::TEXT_BOX_PADDING`, `geometry::LINE_HEIGHT` 와 같은 값입니다.
const PADDING: f32 = 4.0;
const LINE_HEIGHT: f32 = 1.3;
/// 우리 사용자 키와 확인할 표준 키입니다.
const KEYS: [&str; 17] = [
    "Subtype", "Border", "NM", "MPDFKind", "MPDFStyle", "MPDFLines", "MPDFSeal", "MPDFModified", "Contents", "DA", "DS", "RC", "C", "CA", "Rect", "F", "M",
];

/// `/C` 를 어떻게 쓸지 정합니다.
#[derive(Clone, Copy, PartialEq)]
enum CKey {
    /// 현행 제품처럼 글자색을 씁니다.
    Text,
    /// FreeText 의 뜻대로 배경색을 쓰고, 배경이 없으면 쓰지 않습니다.
    Background,
}

/// 시험할 글상자 하나입니다.
#[derive(Clone)]
struct Box_ {
    nm: String,
    page: i32,
    rect: [f32; 4],
    lines: Vec<&'static str>,
    contents: &'static str,
    size: f32,
    color: [u32; 3],
    fill: Option<[u32; 3]>,
    /// FreeText 로 바꿀 때 `/DA` 에 쓸 글꼴 이름입니다. `None` 이면 Stamp 로 둡니다.
    da_font: Option<&'static str>,
    c_key: CKey,
    /// `/Border [0 0 0]` 을 쓰면 true 입니다. 없으면 PDFKit 이 외형을 다시 만들 때 1pt 검정 테두리를 그립니다.
    border0: bool,
    /// 바꾼 뒤 외형을 지우면 true 입니다.
    drop_ap: bool,
}

impl Box_ {
    /// `/DA` 값입니다(글꼴 이름·크기·글자색).
    fn da(&self) -> Option<String> {
        let unit = |v: u32| format!("{}", (v as f32 / 255.0 * 1000.0).round() / 1000.0);
        let [r, g, b] = self.color;
        self.da_font.map(|f| format!("/{f} {} Tf {} {} {} rg", self.size, unit(r), unit(g), unit(b)))
    }
}

/// 색을 `#rrggbb` 로 적습니다.
fn hex(c: [u32; 3]) -> String {
    format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])
}

/// 시험 글상자 목록과 쪽별 라벨을 만듭니다.
fn plan() -> (Vec<Box_>, Value) {
    let mut boxes = vec![];
    let mut labels = vec![vec![], vec![]];
    let mut label = |page: usize, text: &str, x: f32, y: f32, size: f32| labels[page].push(json!({ "text": text, "x": x, "y": y, "size": size }));
    label(0, "1쪽: 왼쪽은 현행 방식(Stamp), 오른쪽은 새 방식(FreeText)입니다.", 40.0, 800.0, 13.0);
    label(0, "두 줄의 모양이 같아야 하고, 오른쪽 글상자는 두 번 눌러 글을 고칠 수 있어야 합니다.", 40.0, 782.0, 10.0);
    let one = ("한 줄", vec!["한글 글상자 ABC 123"], "한글 글상자 ABC 123", 16.0, [0, 0, 255], None, 30.0);
    let multi = ("여러 줄", vec!["첫째 줄: 가나다 ABC", "둘째 줄: 똠방각하 123", "셋째 줄: Hello 세계"], "첫째 줄: 가나다 ABC\n둘째 줄: 똠방각하 123\n셋째 줄: Hello 세계", 14.0, [200, 0, 0], None, 66.0);
    let bg = ("배경색 + 자동 줄바꿈", vec!["배경이 있는 글상자입니다. 폭에", "맞춰 자동으로 나뉜 Text 45"], "배경이 있는 글상자입니다. 폭에 맞춰 자동으로 나뉜 Text 45", 14.0, [0, 0, 0], Some([255, 245, 157]), 48.0);
    let mut top = 740.0f32;
    for (i, (name, lines, contents, size, color, fill, h)) in [one, multi, bg].into_iter().enumerate() {
        for (x, kind, da_font) in [(40.0f32, "stamp", None), (310.0, "freetext", Some("AppleGothic"))] {
            label(0, &format!("{} {name}", if da_font.is_some() { "(b) FreeText" } else { "(a) Stamp" }), x, top + 6.0, 10.0);
            boxes.push(Box_ {
                nm: format!("{kind}-{}", i + 1), page: 0, rect: [x, top - h, x + 245.0, top], lines: lines.clone(), contents, size, color, fill,
                da_font, c_key: if da_font.is_some() { CKey::Background } else { CKey::Text }, border0: da_font.is_some(), drop_ap: false,
            });
        }
        top -= h + 50.0;
    }
    label(1, "2쪽: FreeText 변형 비교(글상자를 고쳤을 때 배경색과 글꼴이 어떻게 바뀌는지 봅니다).", 40.0, 800.0, 13.0);
    let mut top = 750.0f32;
    for (nm, name, font, c_key, fill, drop_ap) in [
        ("v-c-text", "/C = 글자색(현행 값 그대로), 배경 없음", "AppleGothic", CKey::Text, None, false),
        ("v-c-text-bg", "/C = 글자색(현행 값 그대로), 배경 노랑", "AppleGothic", CKey::Text, Some([255, 245, 157]), false),
        ("v-no-border", "/Border 없음, /DA 글꼴 AppleGothic", "AppleGothic", CKey::Background, None, false),
        ("v-helv", "/DA 글꼴 Helv", "Helv", CKey::Background, None, false),
        ("v-helvetica", "/DA 글꼴 Helvetica", "Helvetica", CKey::Background, None, false),
        ("v-sdgothic", "/DA 글꼴 AppleSDGothicNeo-Regular", "AppleSDGothicNeo-Regular", CKey::Background, None, false),
        ("v-unknown", "/DA 글꼴 없는 이름(NoSuchFont)", "NoSuchFont", CKey::Background, None, false),
        ("v-noap", "외형 없음, /DA 글꼴 AppleGothic", "AppleGothic", CKey::Background, None, true),
    ] {
        label(1, name, 40.0, top + 6.0, 10.0);
        boxes.push(Box_ {
            nm: nm.into(), page: 1, rect: [40.0, top - 30.0, 330.0, top], lines: vec!["변형 글상자 ABC 123"], contents: "변형 글상자 ABC 123", size: 16.0,
            color: [0, 0, 255], fill, da_font: Some(font), c_key, border0: nm != "v-no-border", drop_ap,
        });
        top -= 70.0;
    }
    (boxes, json!(labels))
}

/// 제품 `write_annotation`·`write_text_box` 를 따라 Stamp 글상자를 만듭니다.
fn write_box(r: &Raw, doc: FPDF_DOCUMENT, page: FPDF_PAGE, bx: &Box_, font_data: &[u8]) {
    let b = r.b;
    let a = r.create(page, raw::ANNOT_STAMP).expect("주석 만들기 실패");
    r.set_rect(a, bx.rect);
    let c = match (bx.c_key, bx.fill) {
        (CKey::Text, _) => Some(bx.color),
        (CKey::Background, fill) => fill,
    };
    if let Some(c) = c {
        r.set_color(a, raw::COLOR_STROKE, [c[0], c[1], c[2], 254]);
    }
    if bx.border0 {
        // 성공하면 PDFium 이 외형을 지우므로 글자를 넣기 전에 씁니다.
        r.set_border(a, 0.0);
    }
    r.set_flags(a, raw::FLAG_PRINT);
    let style = json!({ "color": hex(bx.color), "fillColor": bx.fill.map(hex), "opacity": 1.0, "strokeWidth": 1.0, "fontSize": bx.size });
    for (k, v) in [
        ("NM", bx.nm.clone()),
        ("MPDFKind", "freeText".into()),
        ("MPDFStyle", style.to_string()),
        ("MPDFModified", "2026-12-31T00:00:00.000Z".into()),
        ("M", "D:20261231000000Z".into()),
        ("Contents", bx.contents.into()),
        ("MPDFLines", json!(bx.lines).to_string()),
    ] {
        assert!(r.set_str(a, k, &v), "{k} 쓰기 실패");
    }
    if let Some(f) = bx.fill {
        let [l, bt, rt, t] = bx.rect;
        let obj = unsafe { b.FPDFPageObj_CreateNewRect(l, bt, rt - l, t - bt) };
        unsafe {
            b.FPDFPageObj_SetFillColor(obj, f[0], f[1], f[2], 255);
            b.FPDFPath_SetDrawMode(obj, 2, 0);
        }
        assert!(r.append_object(a, obj));
    }
    let face = ttf_parser::Face::parse(font_data, 0).unwrap();
    let em = face.units_per_em() as f32;
    let (asc, desc) = (face.ascender() as f32 / em, -(face.descender() as f32) / em);
    let base = (LINE_HEIGHT - asc - desc) / 2.0 + asc;
    let (font, codes) = load_font(r, doc, font_data, &bx.lines);
    for (i, line) in codes.iter().enumerate() {
        let y = bx.rect[3] - PADDING - bx.size * base - i as f32 * bx.size * LINE_HEIGHT;
        unsafe {
            let obj = b.FPDFPageObj_CreateTextObj(doc, font, bx.size);
            b.FPDFText_SetCharcodes(obj, line.as_ptr(), line.len());
            b.FPDFPageObj_SetFillColor(obj, bx.color[0], bx.color[1], bx.color[2], 255);
            b.FPDFPageObj_Transform(obj, 1.0, 0.0, 0.0, 1.0, (bx.rect[0] + PADDING) as f64, y as f64);
            assert!(r.append_object(a, obj));
        }
    }
    unsafe { b.FPDFFont_Close(font) };
    // 봉인 값의 계산식은 제품 시험(HEAD 사본)에서 확인하므로, 여기서는 키가 남는지만 봅니다.
    r.set_str(a, "MPDFSeal", "{\"v\":1,\"test\":true}");
    r.close(a);
}

/// 여러 줄에 쓰인 글자만 담은 서브셋 글꼴과 줄별 CID 를 만듭니다(제품 `LoadedFont::subset` 과 같은 방식).
fn load_font(r: &Raw, doc: FPDF_DOCUMENT, data: &[u8], lines: &[&str]) -> (FPDF_FONT, Vec<Vec<u32>>) {
    let face = ttf_parser::Face::parse(data, 0).unwrap();
    let mut remap = subsetter::GlyphRemapper::new();
    let mut uni = BTreeMap::new();
    let codes: Vec<Vec<u32>> = lines
        .iter()
        .map(|l| {
            l.chars()
                .map(|c| {
                    let cid = remap.remap(face.glyph_index(c).map_or(0, |g| g.0));
                    uni.entry(cid).or_insert(c);
                    cid as u32
                })
                .collect()
        })
        .collect();
    let sub = subsetter::subset(data, 0, &remap).unwrap();
    let bf: String = uni.iter().map(|(cid, c)| format!("<{cid:04X}> <{:04X}>\n", *c as u32)).collect();
    let cmap = format!(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n{} beginbfchar\n{bf}endbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n",
        uni.len()
    );
    let map: Vec<u8> = (0..remap.num_gids()).flat_map(|c| c.to_be_bytes()).collect();
    let font = unsafe { r.b.FPDFText_LoadCidType2Font(doc, sub.as_ptr(), sub.len() as u32, &cmap, map.as_ptr(), map.len() as u32) };
    assert!(!font.is_null(), "글꼴 넣기 실패");
    (font, codes)
}

/// 주석 사전을 `/NM` 으로 찾아 고칩니다.
fn edit_annots(path_in: &str, path_out: &str, mut f: impl FnMut(&str, &mut Dictionary)) {
    let mut doc = lopdf::Document::load(path_in).unwrap();
    let ids: Vec<_> = doc.get_pages().into_values().flat_map(|p| inspect::page_annots(&doc, p)).collect();
    for (id, d) in ids {
        let nm = d.get(b"NM").ok().and_then(|o| lopdf::decode_text_string(o).ok()).unwrap_or_default();
        f(&nm, doc.get_object_mut(id.unwrap()).unwrap().as_dict_mut().unwrap());
    }
    doc.save(path_out).unwrap();
}

/// 저장된 파일의 주석마다 확인할 키와 외형 요약·지문을 모읍니다. `/NM` 이 키입니다.
fn dump(path: &str) -> Map<String, Value> {
    let doc = match lopdf::Document::load(path) {
        Ok(d) => d,
        Err(e) => return Map::from_iter([("error".to_string(), json!(e.to_string()))]),
    };
    let sums = inspect::inspect(path);
    let mut out = Map::new();
    for (i, (_, page)) in doc.get_pages().into_iter().enumerate() {
        for (k, (_, d)) in inspect::page_annots(&doc, page).into_iter().enumerate() {
            let mut m = Map::new();
            for key in KEYS {
                m.insert(key.into(), d.get(key.as_bytes()).map_or(json!("<없음>"), |o| inspect::to_json(&doc, o, 2)));
            }
            let ap = sums["pages"][i]["annotations"][k]["AP"].clone();
            m.insert("AP".into(), json!({ "fonts": ap["fonts"], "BBox": ap["BBox"], "present": ap["present"], "contentLen": ap["contentLen"], "contentHead": ap["contentHead"] }));
            m.insert("apFingerprint".into(), inspect::fingerprint(&doc, &d)["AP"].clone());
            m.insert("keys".into(), json!(d.iter().map(|(k, _)| String::from_utf8_lossy(k).to_string()).collect::<Vec<_>>()));
            let nm = d.get(b"NM").ok().and_then(|o| lopdf::decode_text_string(o).ok()).unwrap_or(format!("no-nm-{i}-{k}"));
            out.insert(nm, Value::Object(m));
        }
    }
    out
}

/// PDFium(2배)·PDFKit(2배)·QuickLook 으로 렌더합니다.
fn shots(ctx: &Ctx, name: &str) {
    let path = out(name);
    let tag = name.trim_end_matches(".pdf");
    let doc = ctx.pdfium.load_pdf_from_file(&path, None).expect("PDFium 열기 실패");
    for (i, p) in doc.pages().iter().enumerate() {
        p.render_with_config(&PdfRenderConfig::new().scale_page_by_factor(2.0).render_annotations(true))
            .unwrap()
            .as_image()
            .unwrap()
            .save(format!("{SCRATCH}/png/{tag}-p{i}-pdfium.png"))
            .unwrap();
    }
    tool(&["render", &path, &format!("{SCRATCH}/png"), "2.0"]);
    render_quicklook(&path);
}

/// PDFKit 도구를 부르고 표준 출력을 돌려줍니다.
fn tool(args: &[&str]) -> String {
    let o = Command::new(format!("{SCRATCH}/pdfkit_tool")).args(args).output().expect("pdfkit_tool 실행 실패");
    assert!(o.status.success(), "pdfkit_tool {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

/// JSON 을 파일로 쓰고 경로를 돌려줍니다.
fn write_json(name: &str, v: &Value) -> String {
    let p = format!("{SCRATCH}/{name}");
    std::fs::write(&p, serde_json::to_string_pretty(v).unwrap()).unwrap();
    p
}

/// PDFium 저장 출력을 메모리에 모으는 구조체입니다. 첫 필드가 `FPDF_FILEWRITE` 여야 합니다.
#[repr(C)]
struct Sink {
    fw: FPDF_FILEWRITE,
    data: Vec<u8>,
}

/// PDFium `WriteBlock` 콜백입니다. 받은 바이트를 뒤에 붙입니다.
unsafe extern "C" fn write_block(this: *mut FPDF_FILEWRITE, data: *const c_void, size: c_ulong) -> c_int {
    let sink = unsafe { &mut *(this as *mut Sink) };
    sink.data.extend_from_slice(unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) });
    1
}

/// `FPDF_SaveAsCopy` 를 flags(0 전체, 1 증분)로 불러 출력 전체를 돌려줍니다.
fn save_bytes(r: &Raw, doc: FPDF_DOCUMENT, flags: u32) -> Vec<u8> {
    let mut sink = Box::new(Sink { fw: FPDF_FILEWRITE { version: 1, WriteBlock: Some(write_block) }, data: vec![] });
    assert!(unsafe { r.b.FPDF_SaveAsCopy(doc, &mut sink.fw, flags as _) } != 0, "저장 실패");
    std::mem::take(&mut sink.data)
}

/// 질문 3: 다시 열어 모든 쪽을 주석 포함 렌더한 뒤 전체·증분 저장하고, 외형 지문이 같은지 비교합니다.
fn reopen_and_save(ctx: &Ctx, src: &str) -> Value {
    let before = dump(&out(src));
    let mut res = Map::new();
    for (tag, flags) in [("full", 0u32), ("incremental", 1)] {
        let (doc, h) = ctx.open(&out(src));
        for p in 0..doc.pages().len() as i32 {
            ctx.render_page(&doc, p, None);
        }
        let name = format!("q3-{tag}.pdf");
        std::fs::write(out(&name), save_bytes(&ctx.raw(), h, flags)).unwrap();
        drop(doc);
        let after = dump(&out(&name));
        let cmp: Map<String, Value> = before
            .iter()
            .map(|(nm, b)| {
                let a = after.get(nm).cloned().unwrap_or(Value::Null);
                let changed: Vec<&str> = KEYS.iter().copied().filter(|k| a[k] != b[k]).collect();
                (nm.clone(), json!({ "apSame": a["apFingerprint"] == b["apFingerprint"], "apFontsAfter": a["AP"]["fonts"], "changedKeys": changed, "keysAfter": a["keys"] }))
            })
            .collect();
        res.insert(tag.into(), Value::Object(cmp));
    }
    Value::Object(res)
}

/// 질문 3: FreeText 를 지우고 같은 `/NM` 으로 새로 만든 뒤(제품의 수정 방식) 저장합니다.
fn delete_recreate(ctx: &Ctx, src: &str, boxes: &[Box_], font: &[u8]) -> Value {
    let (doc, h) = ctx.open(&out(src));
    let r = ctx.raw();
    let page = r.page(h, 0);
    let before = r.count(page);
    let i = r.find_by_nm(page, "freetext-1").unwrap();
    let a = r.get(page, i);
    // FreeText 로 바꾼 뒤에도 외형 객체를 읽을 수 있는지, 객체를 더하고 뺄 수 있는지 봅니다.
    let objects = r.object_count(a);
    let remove_object = unsafe { r.b.FPDFAnnot_RemoveObject(a, 0) } != 0;
    r.close(a);
    let removed = r.remove(page, i);
    let mid = r.count(page);
    let mut bx = boxes.iter().find(|b| b.nm == "freetext-1").unwrap().clone();
    bx.lines = vec!["다시 만든 글상자 XYZ"];
    bx.contents = "다시 만든 글상자 XYZ";
    write_box(&r, h, page, &bx, font);
    r.close_page(page);
    ctx.save(&doc, &out("q3-recreated.pdf"));
    drop(doc);
    let d = dump(&out("q3-recreated.pdf"));
    json!({ "objectCount": objects, "removeObjectOnFreeText": remove_object, "removeAnnot": removed, "counts": [before, mid, d.len()], "after": d["freetext-1"] })
}

/// 질문 4: PDFKit 으로 글·위치를 바꿔 저장한 결과를 모읍니다.
fn pdfkit_edits(ctx: &Ctx, src: &str, boxes: &[Box_]) -> Value {
    let mut res = Map::new();
    let bounds = |b: &Box_| json!([b.rect[0], b.rect[1] - 20.0, b.rect[2] - b.rect[0], b.rect[3] - b.rect[1] + 10.0]);
    let text = "고친 문장 뷁쉙 EDIT 789";
    let all: Vec<&Box_> = boxes.iter().collect();
    for (tag, edits) in [
        ("resave", vec![]),
        ("contents", all.iter().map(|b| json!({ "nm": b.nm, "contents": text })).collect::<Vec<_>>()),
        ("bounds", all.iter().map(|b| json!({ "nm": b.nm, "bounds": bounds(b) })).collect()),
        ("both", all.iter().map(|b| json!({ "nm": b.nm, "contents": text, "bounds": bounds(b) })).collect()),
    ] {
        let name = format!("q4-pdfkit-{tag}.pdf");
        let spec = write_json(&format!("edits-{tag}.json"), &json!(edits));
        let log = tool(&["ftedit", &out(src), &out(&name), &spec]);
        shots(ctx, &name);
        res.insert(tag.into(), json!({ "log": log, "annots": dump(&out(&name)), "pdfkit": dump_pdfkit(&out(&name)) }));
    }
    Value::Object(res)
}

/// 질문 5: 마지막에 `/Subtype` 을 문자열로 쓰고, 저장 출력에서 그 값을 같은 길이의 이름으로 바꿉니다.
fn same_length_patch(ctx: &Ctx, src: &str, boxes: &[Box_], font: &[u8]) -> Value {
    let mut res = Map::new();
    let modern = out("src-xrefstream.pdf");
    let mut d = lopdf::Document::load(out(src)).unwrap();
    d.save_modern(&mut std::fs::File::create(&modern).unwrap()).unwrap();
    tool(&["encrypt", &out(src), &out("src-encrypted.pdf")]);
    for source in [src, "src-xrefstream.pdf", "src-encrypted.pdf"] {
        for (mode, flags) in [("full", 0u32), ("incremental", 1)] {
            let (doc, h) = ctx.open(&out(source));
            let r = ctx.raw();
            let original = std::fs::metadata(out(source)).unwrap().len() as usize;
            let page = r.page(h, 0);
            let mut set = vec![];
            for bx in boxes.iter().filter(|b| b.nm.starts_with("freetext-")) {
                write_box(&r, h, page, bx, font);
                let a = r.get(page, r.find_by_nm(page, &bx.nm).unwrap());
                set.push(json!({ "da": r.set_str(a, "DA", &bx.da().unwrap()), "subtype": r.set_str(a, "Subtype", "FreeText"), "readBackSubtype": raw::subtype_name(r.subtype(a)) }));
                r.close(a);
            }
            r.close_page(page);
            let mut bytes = save_bytes(&r, h, flags);
            drop(doc);
            let from = if flags == 1 { original } else { 0 };
            let (found, shown) = patch_subtype(&mut bytes, from);
            let name = format!("q5-{}-{mode}.pdf", source.trim_end_matches(".pdf"));
            std::fs::write(out(&name), &bytes).unwrap();
            let annots = dump(&out(&name));
            let (again, h) = ctx.open(&out(&name));
            let types: Vec<Value> = list_raw(&r, h, 0).iter().map(|a| json!([a["NM"], a["subtype"], a["DA"]])).collect();
            drop(again);
            // xref 스트림 원본의 증분 출력은 PDFium 이 교차 참조를 규격대로 쓰지 않아 PDFKit 이 열지 못합니다
            // (제품은 delta.rs 가 다시 씁니다). 여기서는 여는지 여부만 기록합니다.
            let kit = dump_pdfkit(&out(&name));
            let opens = kit["error"].is_null();
            let kit: Vec<Value> = kit["pages"][0]["annotations"].as_array().cloned().unwrap_or_default().iter().map(|a| json!([a["type"], a["contents"], a["fontName"], a["fontSize"]])).collect();
            if opens {
                shots(ctx, &name);
            }
            res.insert(
                format!("{source} {mode}"),
                json!({ "set": set, "pdfkitOpens": opens, "patched": found, "rawBefore": shown, "lopdf": annots.iter().map(|(k, v)| json!([k, v["Subtype"], v["DA"]])).collect::<Vec<_>>(), "pdfium": types, "pdfkit": kit }),
            );
        }
    }
    Value::Object(res)
}

/// `/Subtype(문자열)` 을 `/Subtype/FreeText` + 공백으로 바꿉니다. 길이는 그대로입니다.
/// (찾은 수, 바꾸기 전 바이트)를 돌려줍니다. 실험이라 바이트를 훑지만, 제품은 객체 단위로 찾아야 합니다.
fn patch_subtype(bytes: &mut [u8], from: usize) -> (usize, Vec<String>) {
    const KEY: &[u8] = b"/Subtype";
    const NAME: &[u8] = b"/FreeText";
    let mut shown = vec![];
    let mut at = from;
    while let Some(p) = bytes[at..].windows(KEY.len()).position(|w| w == KEY) {
        let start = at + p + KEY.len();
        at = start;
        let close = match bytes.get(start) {
            Some(b'(') => b')',
            Some(b'<') if bytes.get(start + 1) != Some(&b'<') => b'>',
            _ => continue,
        };
        // 이스케이프한 괄호를 건너뛰며 문자열 끝을 찾습니다.
        let mut end = start + 1;
        while bytes[end] != close {
            end += if bytes[end] == b'\\' { 2 } else { 1 };
        }
        let len = end + 1 - start;
        shown.push(format!("{len}바이트 {}", bytes[start..=end].escape_ascii()));
        assert!(len >= NAME.len(), "이름이 들어갈 자리가 없습니다");
        bytes[start..=end].fill(b' ');
        bytes[start..start + NAME.len()].copy_from_slice(NAME);
        at = end;
    }
    (shown.len(), shown)
}

/// 실험 전체를 실행하고 결과 JSON 을 스크래치에 씁니다.
pub fn run(ctx: &Ctx) {
    let font = std::fs::read(KO_FONT).unwrap();
    let (boxes, labels) = plan();
    let spec = write_json("labels.json", &labels);
    tool(&["labels", &out("src.pdf"), &spec]);

    // 1) 모두 Stamp 로 만든 뒤 lopdf 로 FreeText 로 바꿉니다.
    let (doc, h) = ctx.open(&out("src.pdf"));
    let r = ctx.raw();
    for p in 0..2 {
        let page = r.page(h, p);
        for bx in boxes.iter().filter(|b| b.page == p) {
            write_box(&r, h, page, bx, &font);
        }
        r.close_page(page);
    }
    ctx.save(&doc, &out("stamp-only.pdf"));
    drop(doc);
    const MAIN: &str = "freetext-ko-test.pdf";
    edit_annots(&out("stamp-only.pdf"), &out(MAIN), |nm, d| {
        let bx = boxes.iter().find(|b| b.nm == nm).unwrap();
        if let Some(da) = bx.da() {
            d.set("Subtype", Object::Name(b"FreeText".to_vec()));
            d.set("DA", Object::string_literal(da));
        }
        if bx.drop_ap {
            d.remove(b"AP");
        }
    });
    shots(ctx, MAIN);

    let res = json!({
        "q1_annots": dump(&out(MAIN)),
        "q2_pdfkit": dump_pdfkit(&out(MAIN)),
        "q3_reopenSave": reopen_and_save(ctx, MAIN),
        "q3_recreate": delete_recreate(ctx, MAIN, &boxes, &font),
        "q4_pdfkitEdits": pdfkit_edits(ctx, MAIN, &boxes),
        "q5_sameLength": same_length_patch(ctx, "src.pdf", &boxes, &font),
    });
    println!("결과 기록: {}", write_json("result.json", &res));
}
