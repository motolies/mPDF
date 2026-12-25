//! PDFium 저수준 `FPDFAnnot_*` 바인딩을 얇게 감싼 도우미입니다.
//! pdfium-render 0.9.8 고수준 API는 주석·페이지 원시 핸들을 공개하지 않으므로
//! 원시 문서 핸들에서 페이지를 따로 열어 주석을 다룹니다.

use pdfium_render::prelude::*;
use std::os::raw::{c_float, c_uint, c_ulong};

// fpdf_annot.h 의 주석 종류 상수입니다(바인딩 크레이트가 공개하지 않아 직접 정의합니다).
pub const ANNOT_TEXT: i32 = 1;
pub const ANNOT_FREETEXT: i32 = 3;
pub const ANNOT_LINE: i32 = 4;
pub const ANNOT_SQUARE: i32 = 5;
pub const ANNOT_CIRCLE: i32 = 6;
pub const ANNOT_HIGHLIGHT: i32 = 9;
pub const ANNOT_UNDERLINE: i32 = 10;
pub const ANNOT_STRIKEOUT: i32 = 12;
pub const ANNOT_STAMP: i32 = 13;
pub const ANNOT_INK: i32 = 15;

pub const COLOR_STROKE: i32 = 0; // FPDFANNOT_COLORTYPE_Color
pub const COLOR_INTERIOR: i32 = 1; // FPDFANNOT_COLORTYPE_InteriorColor
pub const AP_NORMAL: i32 = 0;
pub const FLAG_PRINT: i32 = 1 << 2;

/// 주석 종류 번호를 이름으로 바꿉니다.
pub fn subtype_name(t: i32) -> &'static str {
    match t {
        1 => "Text",
        2 => "Link",
        3 => "FreeText",
        4 => "Line",
        5 => "Square",
        6 => "Circle",
        7 => "Polygon",
        8 => "PolyLine",
        9 => "Highlight",
        10 => "Underline",
        11 => "Squiggly",
        12 => "StrikeOut",
        13 => "Stamp",
        14 => "Caret",
        15 => "Ink",
        16 => "Popup",
        20 => "Widget",
        _ => "Other",
    }
}

/// UTF-8 문자열을 PDFium 이 받는 NUL 종료 UTF-16LE 버퍼로 바꿉니다.
pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 원시 바인딩 묶음입니다.
pub struct Raw<'a> {
    pub b: &'a dyn PdfiumLibraryBindings,
}

impl<'a> Raw<'a> {
    /// 바인딩 참조로 도우미를 만듭니다.
    pub fn new(b: &'a dyn PdfiumLibraryBindings) -> Self {
        Self { b }
    }

    /// 파일 경로로 원시 문서를 엽니다.
    pub fn open(&self, path: &str) -> FPDF_DOCUMENT {
        unsafe { self.b.FPDF_LoadDocument(path, None) }
    }

    /// 원시 페이지를 엽니다. 다 쓰면 close_page 로 닫아야 합니다.
    pub fn page(&self, doc: FPDF_DOCUMENT, index: i32) -> FPDF_PAGE {
        unsafe { self.b.FPDF_LoadPage(doc, index) }
    }

    /// 원시 페이지를 닫습니다.
    pub fn close_page(&self, page: FPDF_PAGE) {
        unsafe { self.b.FPDF_ClosePage(page) }
    }

    /// 종류가 생성 지원 목록에 있는지 확인합니다.
    pub fn is_supported_subtype(&self, t: i32) -> bool {
        unsafe { self.b.FPDFAnnot_IsSupportedSubtype(t) != 0 }
    }

    /// 주석을 만듭니다. 실패하면 None 입니다.
    pub fn create(&self, page: FPDF_PAGE, t: i32) -> Option<FPDF_ANNOTATION> {
        let h = unsafe { self.b.FPDFPage_CreateAnnot(page, t) };
        (!h.is_null()).then_some(h)
    }

    /// 페이지 주석 수를 반환합니다.
    pub fn count(&self, page: FPDF_PAGE) -> i32 {
        unsafe { self.b.FPDFPage_GetAnnotCount(page) }
    }

    /// 순번으로 주석 핸들을 얻습니다.
    pub fn get(&self, page: FPDF_PAGE, i: i32) -> FPDF_ANNOTATION {
        unsafe { self.b.FPDFPage_GetAnnot(page, i) }
    }

    /// 주석 핸들을 닫습니다(문서에서 지우지는 않습니다).
    pub fn close(&self, a: FPDF_ANNOTATION) {
        unsafe { self.b.FPDFPage_CloseAnnot(a) }
    }

    /// 순번의 주석을 문서에서 지웁니다.
    pub fn remove(&self, page: FPDF_PAGE, i: i32) -> bool {
        unsafe { self.b.FPDFPage_RemoveAnnot(page, i) != 0 }
    }

    /// 주석 종류 번호를 읽습니다.
    pub fn subtype(&self, a: FPDF_ANNOTATION) -> i32 {
        unsafe { self.b.FPDFAnnot_GetSubtype(a) }
    }

    /// 키 존재 여부를 확인합니다.
    pub fn has_key(&self, a: FPDF_ANNOTATION, key: &str) -> bool {
        unsafe { self.b.FPDFAnnot_HasKey(a, key) != 0 }
    }

    /// 문자열 키를 씁니다(값은 PDF 문자열 객체가 됩니다).
    pub fn set_str(&self, a: FPDF_ANNOTATION, key: &str, value: &str) -> bool {
        let w = wide(value);
        unsafe { self.b.FPDFAnnot_SetStringValue(a, key, w.as_ptr()) != 0 }
    }

    /// 문자열·이름 키를 읽습니다. 키가 없으면 None 입니다.
    pub fn get_str(&self, a: FPDF_ANNOTATION, key: &str) -> Option<String> {
        if !self.has_key(a, key) {
            return None;
        }
        let len = unsafe { self.b.FPDFAnnot_GetStringValue(a, key, std::ptr::null_mut(), 0) };
        if len < 2 {
            return None;
        }
        let mut buf = vec![0u16; (len as usize) / 2];
        unsafe { self.b.FPDFAnnot_GetStringValue(a, key, buf.as_mut_ptr(), len) };
        Some(utf16_until_nul(&buf))
    }

    /// 숫자 키를 읽습니다.
    pub fn get_num(&self, a: FPDF_ANNOTATION, key: &str) -> Option<f32> {
        let mut v: c_float = 0.0;
        (unsafe { self.b.FPDFAnnot_GetNumberValue(a, key, &mut v) } != 0).then_some(v)
    }

    /// 선 색(0) 또는 채움 색(1)과 불투명도를 씁니다. AP 가 있으면 PDFium 이 거부합니다.
    pub fn set_color(&self, a: FPDF_ANNOTATION, kind: i32, rgba: [u32; 4]) -> bool {
        unsafe {
            self.b.FPDFAnnot_SetColor(
                a,
                kind as _,
                rgba[0] as c_uint,
                rgba[1] as c_uint,
                rgba[2] as c_uint,
                rgba[3] as c_uint,
            ) != 0
        }
    }

    /// 선 색(0) 또는 채움 색(1)을 읽습니다. AP 가 있으면 PDFium 이 거부합니다.
    pub fn get_color(&self, a: FPDF_ANNOTATION, kind: i32) -> Option<[u32; 4]> {
        let (mut r, mut g, mut b, mut al) = (0, 0, 0, 0);
        let ok = unsafe { self.b.FPDFAnnot_GetColor(a, kind as _, &mut r, &mut g, &mut b, &mut al) };
        (ok != 0).then_some([r, g, b, al])
    }

    /// 주석 사각형(/Rect)을 씁니다. [왼, 아래, 오른, 위] 순서입니다.
    pub fn set_rect(&self, a: FPDF_ANNOTATION, r: [f32; 4]) -> bool {
        let rect = FS_RECTF { left: r[0], bottom: r[1], right: r[2], top: r[3] };
        unsafe { self.b.FPDFAnnot_SetRect(a, &rect) != 0 }
    }

    /// 주석 사각형(/Rect)을 읽습니다.
    pub fn get_rect(&self, a: FPDF_ANNOTATION) -> Option<[f32; 4]> {
        let mut r = FS_RECTF { left: 0.0, bottom: 0.0, right: 0.0, top: 0.0 };
        (unsafe { self.b.FPDFAnnot_GetRect(a, &mut r) } != 0).then_some([r.left, r.bottom, r.right, r.top])
    }

    /// 테두리(/Border) 선 굵기를 씁니다. 성공하면 PDFium 이 기존 AP 를 지웁니다.
    pub fn set_border(&self, a: FPDF_ANNOTATION, width: f32) -> bool {
        unsafe { self.b.FPDFAnnot_SetBorder(a, 0.0, 0.0, width) != 0 }
    }

    /// 테두리(/Border) 선 굵기를 읽습니다.
    pub fn get_border(&self, a: FPDF_ANNOTATION) -> Option<f32> {
        let (mut h, mut v, mut w) = (0.0f32, 0.0f32, 0.0f32);
        (unsafe { self.b.FPDFAnnot_GetBorder(a, &mut h, &mut v, &mut w) } != 0).then_some(w)
    }

    /// 잉크 획 하나를 /InkList 에 덧붙입니다. 반환값은 획 순번(-1 은 실패)입니다.
    pub fn add_ink(&self, a: FPDF_ANNOTATION, pts: &[(f32, f32)]) -> i32 {
        let v: Vec<FS_POINTF> = pts.iter().map(|&(x, y)| FS_POINTF { x, y }).collect();
        unsafe { self.b.FPDFAnnot_AddInkStroke(a, v.as_ptr(), v.len()) }
    }

    /// /InkList 를 지웁니다.
    pub fn remove_ink(&self, a: FPDF_ANNOTATION) -> bool {
        unsafe { self.b.FPDFAnnot_RemoveInkList(a) != 0 }
    }

    /// /InkList 의 모든 획 좌표를 읽습니다.
    pub fn ink_paths(&self, a: FPDF_ANNOTATION) -> Vec<Vec<(f32, f32)>> {
        let n = unsafe { self.b.FPDFAnnot_GetInkListCount(a) };
        (0..n)
            .map(|i| {
                let len = unsafe { self.b.FPDFAnnot_GetInkListPath(a, i, std::ptr::null_mut(), 0) };
                let mut buf = vec![FS_POINTF { x: 0.0, y: 0.0 }; len as usize];
                unsafe { self.b.FPDFAnnot_GetInkListPath(a, i, buf.as_mut_ptr(), len as c_ulong) };
                buf.iter().map(|p| (p.x, p.y)).collect()
            })
            .collect()
    }

    /// 사각형 [l,b,r,t] 를 쿼드포인트로 덧붙입니다(좌상, 우상, 좌하, 우하 순서).
    pub fn append_quad(&self, a: FPDF_ANNOTATION, r: [f32; 4]) -> bool {
        let q = quad_of(r);
        unsafe { self.b.FPDFAnnot_AppendAttachmentPoints(a, &q) != 0 }
    }

    /// 순번의 쿼드포인트를 바꿉니다.
    pub fn set_quad(&self, a: FPDF_ANNOTATION, i: usize, r: [f32; 4]) -> bool {
        let q = quad_of(r);
        unsafe { self.b.FPDFAnnot_SetAttachmentPoints(a, i, &q) != 0 }
    }

    /// 모든 쿼드포인트를 [x1,y1,...,x4,y4] 로 읽습니다.
    pub fn quads(&self, a: FPDF_ANNOTATION) -> Vec<[f32; 8]> {
        let n = unsafe { self.b.FPDFAnnot_CountAttachmentPoints(a) };
        (0..n)
            .filter_map(|i| {
                let mut q = FS_QUADPOINTSF { x1: 0.0, y1: 0.0, x2: 0.0, y2: 0.0, x3: 0.0, y3: 0.0, x4: 0.0, y4: 0.0 };
                (unsafe { self.b.FPDFAnnot_GetAttachmentPoints(a, i, &mut q) } != 0)
                    .then_some([q.x1, q.y1, q.x2, q.y2, q.x3, q.y3, q.x4, q.y4])
            })
            .collect()
    }

    /// 보통 외형(/AP /N) 내용 스트림을 씁니다. None 이면 모든 외형을 지웁니다.
    pub fn set_ap(&self, a: FPDF_ANNOTATION, content: Option<&str>) -> bool {
        match content {
            Some(c) => {
                let w = wide(c);
                unsafe { self.b.FPDFAnnot_SetAP(a, AP_NORMAL, w.as_ptr()) != 0 }
            }
            None => unsafe { self.b.FPDFAnnot_SetAP(a, AP_NORMAL, std::ptr::null()) != 0 },
        }
    }

    /// 보통 외형(/AP /N) 내용 스트림을 읽습니다. 없으면 빈 문자열입니다.
    pub fn get_ap(&self, a: FPDF_ANNOTATION) -> String {
        let len = unsafe { self.b.FPDFAnnot_GetAP(a, AP_NORMAL, std::ptr::null_mut(), 0) };
        if len < 2 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) / 2];
        unsafe { self.b.FPDFAnnot_GetAP(a, AP_NORMAL, buf.as_mut_ptr(), len) };
        utf16_until_nul(&buf)
    }

    /// Line 주석의 시작·끝 점을 읽습니다.
    pub fn get_line(&self, a: FPDF_ANNOTATION) -> Option<[f32; 4]> {
        let mut s = FS_POINTF { x: 0.0, y: 0.0 };
        let mut e = FS_POINTF { x: 0.0, y: 0.0 };
        (unsafe { self.b.FPDFAnnot_GetLine(a, &mut s, &mut e) } != 0).then_some([s.x, s.y, e.x, e.y])
    }

    /// 주석 플래그(/F)를 씁니다.
    pub fn set_flags(&self, a: FPDF_ANNOTATION, f: i32) -> bool {
        unsafe { self.b.FPDFAnnot_SetFlags(a, f) != 0 }
    }

    /// 주석 안 페이지 객체 수(Ink·Stamp 외형 객체)를 읽습니다.
    pub fn object_count(&self, a: FPDF_ANNOTATION) -> i32 {
        unsafe { self.b.FPDFAnnot_GetObjectCount(a) }
    }

    /// 페이지 객체를 주석(Ink·Stamp)에 넣습니다. PDFium 이 AP 를 다시 만듭니다.
    pub fn append_object(&self, a: FPDF_ANNOTATION, obj: FPDF_PAGEOBJECT) -> bool {
        unsafe { self.b.FPDFAnnot_AppendObject(a, obj) != 0 }
    }

    /// NM 값으로 주석 순번을 찾습니다.
    pub fn find_by_nm(&self, page: FPDF_PAGE, nm: &str) -> Option<i32> {
        (0..self.count(page)).find(|&i| {
            let a = self.get(page, i);
            let hit = self.get_str(a, "NM").as_deref() == Some(nm);
            self.close(a);
            hit
        })
    }
}

/// UTF-16 버퍼를 NUL 앞까지 문자열로 바꿉니다.
fn utf16_until_nul(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// 사각형을 PDF 표준 쿼드포인트 순서(좌상, 우상, 좌하, 우하)로 바꿉니다.
fn quad_of(r: [f32; 4]) -> FS_QUADPOINTSF {
    let [l, b, rr, t] = r;
    FS_QUADPOINTSF { x1: l, y1: t, x2: rr, y2: t, x3: l, y3: b, x4: rr, y4: b }
}
