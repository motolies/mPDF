//! 실험 공통 문맥입니다. 문서 열기(원시+고수준 하이브리드), 저장, PDFium·PDFKit 렌더, 주석 목록 읽기를 모읍니다.

use crate::raw::{self, Raw};
use pdfium_render::prelude::*;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;

/// PDFium dylib 경로입니다. 빌드할 때 `MPDF_PDFIUM_LIB` 로 바꿀 수 있습니다.
pub const PDFIUM_LIB: &str = match option_env!("MPDF_PDFIUM_LIB") {
    Some(path) => path,
    None => concat!(env!("CARGO_MANIFEST_DIR"), "/../../src-tauri/libs/mac-arm64/lib/libpdfium.dylib"),
};
/// 시험 문서와 출력을 두는 폴더입니다. 빌드할 때 `MPDF_ANNOT_SCRATCH` 로 바꿀 수 있습니다.
pub const SCRATCH: &str = match option_env!("MPDF_ANNOT_SCRATCH") {
    Some(path) => path,
    None => concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/tmp/annot-spike"),
};
/// 실제 스캔 책 경로입니다(읽기 전용). 빌드할 때 `MPDF_REAL_FILE` 로 줍니다.
pub const BOOK: &str = match option_env!("MPDF_REAL_FILE") {
    Some(path) => path,
    None => concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/tmp/real-book.pdf"),
};
pub const KO_FONT: &str = "/System/Library/Fonts/Supplemental/AppleGothic.ttf";

/// 모든 실험이 공유하는 PDFium 인스턴스와 경로입니다.
pub struct Ctx {
    pub pdfium: Pdfium,
}

impl Ctx {
    /// 번들한 PDFium dylib 에 바인딩합니다.
    pub fn new() -> Self {
        let b = Pdfium::bind_to_library(PDFIUM_LIB).expect("PDFium 바인딩 실패");
        Self { pdfium: Pdfium::new(b) }
    }

    /// 원시 바인딩 도우미를 돌려줍니다.
    pub fn raw(&self) -> Raw<'_> {
        Raw::new(self.pdfium.bindings())
    }

    /// 원시 핸들로 문서를 열고 같은 핸들을 고수준 PdfDocument 로도 감쌉니다.
    /// 주석은 원시 핸들로, 렌더·저장은 고수준 객체로 처리합니다(본 앱 구성 후보).
    pub fn open(&self, path: &str) -> (PdfDocument<'_>, FPDF_DOCUMENT) {
        let h = self.raw().open(path);
        assert!(!h.is_null(), "열기 실패: {path}");
        let doc = unsafe { self.pdfium.load_pdf_from_handle(h) }.expect("load_pdf_from_handle 실패");
        (doc, h)
    }

    /// 고수준 저장(FPDF_SaveAsCopy, flags=0)으로 파일에 씁니다.
    pub fn save(&self, doc: &PdfDocument, path: &str) {
        doc.save_to_file(path).expect("저장 실패");
    }

    /// 열린 문서의 한 쪽을 렌더합니다. 주석 포함 렌더는 PDFium 이 메모리 안에서 AP 를 생성하게 만듭니다.
    pub fn render_page(&self, doc: &PdfDocument, page: i32, out: Option<&str>) {
        let p = doc.pages().get(page as PdfPageIndex).expect("쪽 열기 실패");
        let bmp = p
            .render_with_config(&PdfRenderConfig::new().scale_page_by_factor(1.0).render_annotations(true))
            .expect("렌더 실패");
        if let Some(o) = out {
            bmp.as_image().expect("이미지 변환 실패").save(o).expect("PNG 저장 실패");
        }
    }

    /// 저장된 파일을 새 세션처럼 다시 열어 모든 쪽을 PDFium 으로 렌더합니다.
    pub fn render_file_pdfium(&self, pdf: &str, tag: &str) -> Vec<String> {
        let doc = self.pdfium.load_pdf_from_file(pdf, None).expect("다시 열기 실패");
        let mut outs = vec![];
        for i in 0..doc.pages().len() {
            let o = format!("{SCRATCH}/png/{tag}-p{i}-pdfium.png");
            self.render_page(&doc, i as i32, Some(&o));
            outs.push(o);
        }
        outs
    }
}

/// 스크래치 경로를 만듭니다.
pub fn out(name: &str) -> String {
    format!("{SCRATCH}/out/{name}")
}

/// 시험 문서를 출력 폴더로 복사해 작업용 경로를 돌려줍니다.
pub fn fixture_copy(fixture: &str, name: &str) -> String {
    let dst = out(name);
    std::fs::copy(format!("{SCRATCH}/fixtures/{fixture}"), &dst).expect("시험 문서 복사 실패");
    dst
}

/// PDFKit(Swift 도구)으로 쪽별 PNG 를 만듭니다.
pub fn render_pdfkit(pdf: &str) -> Vec<String> {
    let o = Command::new(format!("{SCRATCH}/pdfkit_tool"))
        .args(["render", pdf, &format!("{SCRATCH}/png"), "1.0"])
        .output()
        .expect("pdfkit_tool 실행 실패");
    String::from_utf8_lossy(&o.stdout).lines().map(str::to_string).collect()
}

/// PDFKit(Swift 도구)으로 주석 속성을 읽습니다.
pub fn dump_pdfkit(pdf: &str) -> Value {
    let o = Command::new(format!("{SCRATCH}/pdfkit_tool")).args(["dump", pdf]).output().expect("pdfkit_tool 실행 실패");
    serde_json::from_slice(&o.stdout).unwrap_or_else(|e| json!({ "error": e.to_string(), "stderr": String::from_utf8_lossy(&o.stderr) }))
}

/// QuickLook(qlmanage) 썸네일을 만듭니다(첫 쪽만 생성됩니다).
pub fn render_quicklook(pdf: &str) -> String {
    let dir = format!("{SCRATCH}/png/ql");
    std::fs::create_dir_all(&dir).ok();
    let _ = Command::new("qlmanage").args(["-t", "-s", "900", "-o", &dir, pdf]).output();
    format!("{dir}/{}.png", Path::new(pdf).file_name().unwrap().to_string_lossy())
}

/// 원시 API 로 한 쪽의 모든 주석 속성을 읽어 JSON 으로 만듭니다.
pub fn list_raw(r: &Raw, doc: FPDF_DOCUMENT, page_index: i32) -> Vec<Value> {
    let page = r.page(doc, page_index);
    let mut v = vec![];
    for i in 0..r.count(page) {
        let a = r.get(page, i);
        let t = r.subtype(a);
        let ap = r.get_ap(a);
        v.push(json!({
            "index": i,
            "subtype": raw::subtype_name(t),
            "NM": r.get_str(a, "NM"),
            "MPDFKind": r.get_str(a, "MPDFKind"),
            "MPDFGeom": r.get_str(a, "MPDFGeom"),
            "Contents": r.get_str(a, "Contents"),
            "M": r.get_str(a, "M"),
            "T": r.get_str(a, "T"),
            "DA": r.get_str(a, "DA"),
            "rect": r.get_rect(a),
            "C_getColor": r.get_color(a, raw::COLOR_STROKE),
            "IC_getColor": r.get_color(a, raw::COLOR_INTERIOR),
            "CA": r.get_num(a, "CA"),
            "border": r.get_border(a),
            "quads": r.quads(a),
            "ink": r.ink_paths(a),
            "line": r.get_line(a),
            "apLen": ap.len(),
            "apHead": ap.chars().take(80).collect::<String>(),
            "objectCount": r.object_count(a),
        }));
        r.close(a);
    }
    r.close_page(page);
    v
}

/// 고수준 API 로 한 쪽의 주석을 읽습니다. 색 읽기는 AP 가 있으면 위험한 폴백을 타므로 여기서 하지 않습니다.
pub fn list_hl(doc: &PdfDocument, page_index: i32) -> Vec<Value> {
    let page = doc.pages().get(page_index as PdfPageIndex).unwrap();
    page.annotations()
        .iter()
        .map(|a| {
            json!({
                "type": format!("{:?}", a.annotation_type()),
                "name(NM)": a.name(),
                "contents": a.contents(),
                "bounds": a.bounds().ok().map(|b| [b.left().value, b.bottom().value, b.right().value, b.top().value]),
                "modification_date": a.modification_date(),
                "creation_date": a.creation_date(),
                "creator(T)": a.creator(),
                "attachment_points": a.attachment_points().len(),
                "objects": a.objects().len(),
            })
        })
        .collect()
}

/// 디렉터리를 준비합니다.
pub fn ensure_dirs() {
    for d in ["out", "png", "png/ql", "fixtures"] {
        std::fs::create_dir_all(PathBuf::from(SCRATCH).join(d)).ok();
    }
}
