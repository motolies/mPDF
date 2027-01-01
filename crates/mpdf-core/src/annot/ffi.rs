//! PDFium 저수준 `FPDFAnnot_*`·`FPDFPageObj_*` 바인딩을 얇게 감싼 도우미입니다.
//!
//! 이 모듈만 `unsafe` 로 PDFium 을 부릅니다. 넘겨받은 쪽·문서 핸들은 닫지 않고,
//! 여기서 연 주석 핸들(`Annot`)은 drop 될 때 `FPDFPage_CloseAnnot` 으로 닫습니다.

use std::os::raw::{c_float, c_int, c_uint, c_ulong};

use pdfium_render::prelude::{
    FPDF_ANNOTATION, FPDF_DOCUMENT, FPDF_FONT, FPDF_PAGE, FPDF_PAGEOBJECT, FS_POINTF,
    FS_QUADPOINTSF, FS_RECTF, PdfiumLibraryBindings,
};

use crate::types::{PdfPoint, PdfRect};

// fpdf_annot.h 의 주석 종류 번호입니다(바인딩 크레이트가 공개하지 않아 직접 둡니다).
pub(super) const SUBTYPE_TEXT: c_int = 1;
pub(super) const SUBTYPE_LINK: c_int = 2;
pub(super) const SUBTYPE_FREETEXT: c_int = 3;
pub(super) const SUBTYPE_LINE: c_int = 4;
pub(super) const SUBTYPE_SQUARE: c_int = 5;
pub(super) const SUBTYPE_CIRCLE: c_int = 6;
pub(super) const SUBTYPE_POLYGON: c_int = 7;
pub(super) const SUBTYPE_POLYLINE: c_int = 8;
pub(super) const SUBTYPE_HIGHLIGHT: c_int = 9;
pub(super) const SUBTYPE_UNDERLINE: c_int = 10;
pub(super) const SUBTYPE_SQUIGGLY: c_int = 11;
pub(super) const SUBTYPE_STRIKEOUT: c_int = 12;
pub(super) const SUBTYPE_STAMP: c_int = 13;
pub(super) const SUBTYPE_INK: c_int = 15;
pub(super) const SUBTYPE_POPUP: c_int = 16;
pub(super) const SUBTYPE_WIDGET: c_int = 20;
pub(super) const SUBTYPE_XFAWIDGET: c_int = 27;

/// 주석 플래그: 숨김(PDF 1.2 Hidden)입니다.
pub(super) const FLAG_HIDDEN: c_int = 1 << 1;
/// 주석 플래그: 인쇄(Print)입니다.
pub(super) const FLAG_PRINT: c_int = 1 << 2;

/// `FPDFANNOT_COLORTYPE_Color`(선·글자 색, `/C`)입니다.
const COLOR_STROKE: c_int = 0;
/// `FPDFANNOT_COLORTYPE_InteriorColor`(채움 색, `/IC`)입니다.
const COLOR_INTERIOR: c_int = 1;
/// `FPDF_ANNOT_APPEARANCEMODE_NORMAL` 입니다.
const AP_NORMAL: c_int = 0;
/// `FPDF_PAGEOBJ_TEXT` 입니다.
const PAGEOBJ_TEXT: c_int = 1;
/// `FPDF_PAGEOBJ_PATH` 입니다.
const PAGEOBJ_PATH: c_int = 2;
/// `FPDF_FILLMODE_NONE` 입니다.
pub(super) const FILL_NONE: c_int = 0;
/// `FPDF_FILLMODE_WINDING` 입니다.
const FILL_WINDING: c_int = 2;
/// `FPDF_LINECAP_ROUND` 입니다.
const LINECAP_ROUND: c_int = 1;
/// `FPDF_LINEJOIN_ROUND` 입니다.
const LINEJOIN_ROUND: c_int = 1;

/// 8비트 RGBA 색입니다.
pub(super) type Rgba = [u8; 4];

/// 주석 핸들입니다. drop 될 때 닫습니다(문서에서 지우지는 않습니다).
pub(super) struct Annot<'b> {
    b: &'b dyn PdfiumLibraryBindings,
    h: FPDF_ANNOTATION,
}

impl Drop for Annot<'_> {
    /// `FPDFPage_CloseAnnot` 으로 핸들만 닫습니다.
    fn drop(&mut self) {
        unsafe { self.b.FPDFPage_CloseAnnot(self.h) };
    }
}

/// UTF-8 문자열을 PDFium 이 받는 NUL 종료 UTF-16LE 로 바꿉니다.
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// NUL 앞까지의 UTF-16 을 문자열로 바꿉니다.
fn from_wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// 쪽의 주석 수입니다.
pub(super) fn count(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) -> i32 {
    unsafe { b.FPDFPage_GetAnnotCount(page) }.max(0)
}

/// 순번의 주석을 엽니다. 실패하면 `None` 입니다.
pub(super) fn get(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE, index: i32) -> Option<Annot<'_>> {
    let h = unsafe { b.FPDFPage_GetAnnot(page, index) };
    (!h.is_null()).then_some(Annot { b, h })
}

/// 새 주석을 만듭니다. 종류를 PDFium 이 지원하지 않으면 `None` 입니다.
pub(super) fn create(
    b: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    subtype: c_int,
) -> Option<Annot<'_>> {
    let h = unsafe { b.FPDFPage_CreateAnnot(page, subtype) };
    (!h.is_null()).then_some(Annot { b, h })
}

/// 순번의 주석을 쪽의 `/Annots` 에서 지웁니다.
pub(super) fn remove(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE, index: i32) -> bool {
    unsafe { b.FPDFPage_RemoveAnnot(page, index) != 0 }
}

/// 문서의 쪽 수입니다.
pub(super) fn page_count(b: &dyn PdfiumLibraryBindings, doc: FPDF_DOCUMENT) -> u32 {
    unsafe { b.FPDF_GetPageCount(doc) }.max(0) as u32
}

/// 저장 전용 핸들에서 연 쪽입니다. drop 될 때 닫습니다.
pub(super) struct OwnedPage<'b> {
    b: &'b dyn PdfiumLibraryBindings,
    pub(super) h: FPDF_PAGE,
}

impl Drop for OwnedPage<'_> {
    /// `FPDF_ClosePage` 로 쪽을 닫습니다. 주석 변경은 문서 객체에 남습니다.
    fn drop(&mut self) {
        unsafe { self.b.FPDF_ClosePage(self.h) };
    }
}

/// 쪽을 엽니다. 실패하면 `None` 입니다.
pub(super) fn load_page(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    index: u32,
) -> Option<OwnedPage<'_>> {
    let h = unsafe { b.FPDF_LoadPage(doc, index as c_int) };
    (!h.is_null()).then_some(OwnedPage { b, h })
}

impl Annot<'_> {
    /// 주석 종류 번호입니다.
    pub(super) fn subtype(&self) -> c_int {
        unsafe { self.b.FPDFAnnot_GetSubtype(self.h) }
    }

    /// 사전에 키가 있는지 확인합니다.
    pub(super) fn has_key(&self, key: &str) -> bool {
        unsafe { self.b.FPDFAnnot_HasKey(self.h, key) != 0 }
    }

    /// 문자열(또는 이름) 키를 읽습니다. 없거나 비어 있으면 `None` 입니다.
    pub(super) fn get_str(&self, key: &str) -> Option<String> {
        if !self.has_key(key) {
            return None;
        }
        let len = unsafe {
            self.b
                .FPDFAnnot_GetStringValue(self.h, key, std::ptr::null_mut(), 0)
        };
        if len <= 2 {
            return None;
        }
        let mut buf = vec![0u16; len as usize / 2];
        unsafe {
            self.b
                .FPDFAnnot_GetStringValue(self.h, key, buf.as_mut_ptr(), len)
        };
        Some(from_wide(&buf))
    }

    /// 문자열 키를 씁니다(값은 PDF 문자열 객체가 됩니다).
    pub(super) fn set_str(&self, key: &str, value: &str) -> bool {
        let w = wide(value);
        unsafe { self.b.FPDFAnnot_SetStringValue(self.h, key, w.as_ptr()) != 0 }
    }

    /// 숫자 키를 읽습니다.
    pub(super) fn get_number(&self, key: &str) -> Option<f32> {
        let mut v: c_float = 0.0;
        (unsafe { self.b.FPDFAnnot_GetNumberValue(self.h, key, &mut v) } != 0).then_some(v)
    }

    /// `/Rect` 를 읽습니다.
    pub(super) fn rect(&self) -> Option<PdfRect> {
        let mut r = FS_RECTF {
            left: 0.0,
            bottom: 0.0,
            right: 0.0,
            top: 0.0,
        };
        (unsafe { self.b.FPDFAnnot_GetRect(self.h, &mut r) } != 0).then(|| normalize(r))
    }

    /// `/Rect` 를 씁니다.
    pub(super) fn set_rect(&self, r: PdfRect) -> bool {
        let rect = FS_RECTF {
            left: r.left,
            bottom: r.bottom,
            right: r.right,
            top: r.top,
        };
        unsafe { self.b.FPDFAnnot_SetRect(self.h, &rect) != 0 }
    }

    /// `/C`(선 색)와 `/CA`(불투명도)를 씁니다. 외형 스트림이 있으면 PDFium 이 거부합니다.
    pub(super) fn set_stroke_color(&self, c: Rgba) -> bool {
        self.set_color(COLOR_STROKE, c)
    }

    /// `/IC`(채움 색)와 `/CA` 를 씁니다. 외형 스트림이 있으면 PDFium 이 거부합니다.
    pub(super) fn set_interior_color(&self, c: Rgba) -> bool {
        self.set_color(COLOR_INTERIOR, c)
    }

    /// 색 종류별 공통 쓰기입니다.
    fn set_color(&self, kind: c_int, c: Rgba) -> bool {
        unsafe {
            self.b.FPDFAnnot_SetColor(
                self.h,
                kind as _,
                c[0] as c_uint,
                c[1] as c_uint,
                c[2] as c_uint,
                c[3] as c_uint,
            ) != 0
        }
    }

    /// `/C` 를 읽습니다. 키가 없거나 외형 스트림이 있으면 `None` 입니다(PDFium 은 키가 없어도 기본값을 줍니다).
    pub(super) fn stroke_color(&self) -> Option<Rgba> {
        self.color(COLOR_STROKE, "C")
    }

    /// `/IC` 를 읽습니다. 키가 없거나 외형 스트림이 있으면 `None` 입니다.
    pub(super) fn interior_color(&self) -> Option<Rgba> {
        self.color(COLOR_INTERIOR, "IC")
    }

    /// 색 종류별 공통 읽기입니다.
    fn color(&self, kind: c_int, key: &str) -> Option<Rgba> {
        if !self.has_key(key) {
            return None;
        }
        let (mut r, mut g, mut b, mut a) = (0, 0, 0, 0);
        let ok = unsafe {
            self.b
                .FPDFAnnot_GetColor(self.h, kind as _, &mut r, &mut g, &mut b, &mut a)
        };
        (ok != 0).then_some([r as u8, g as u8, b as u8, a as u8])
    }

    /// `/Border` 선 굵기를 씁니다. 성공하면 PDFium 이 기존 외형 스트림을 지웁니다.
    pub(super) fn set_border(&self, width: f32) -> bool {
        unsafe { self.b.FPDFAnnot_SetBorder(self.h, 0.0, 0.0, width) != 0 }
    }

    /// `/Border` 선 굵기를 읽습니다. `/BS` 만 있는 주석은 읽지 못합니다.
    pub(super) fn border(&self) -> Option<f32> {
        if !self.has_key("Border") {
            return None;
        }
        let (mut h, mut v, mut w) = (0.0, 0.0, 0.0);
        (unsafe { self.b.FPDFAnnot_GetBorder(self.h, &mut h, &mut v, &mut w) } != 0).then_some(w)
    }

    /// 주석 플래그(`/F`)입니다.
    pub(super) fn flags(&self) -> c_int {
        unsafe { self.b.FPDFAnnot_GetFlags(self.h) }
    }

    /// 주석 플래그(`/F`)를 씁니다.
    pub(super) fn set_flags(&self, flags: c_int) -> bool {
        unsafe { self.b.FPDFAnnot_SetFlags(self.h, flags) != 0 }
    }

    /// 쿼드포인트 하나를 사각형으로 덧붙입니다(좌상, 우상, 좌하, 우하 순서).
    pub(super) fn append_quad(&self, r: PdfRect) -> bool {
        let q = FS_QUADPOINTSF {
            x1: r.left,
            y1: r.top,
            x2: r.right,
            y2: r.top,
            x3: r.left,
            y3: r.bottom,
            x4: r.right,
            y4: r.bottom,
        };
        unsafe { self.b.FPDFAnnot_AppendAttachmentPoints(self.h, &q) != 0 }
    }

    /// 쿼드포인트를 각각 감싸는 사각형으로 읽습니다.
    pub(super) fn quads(&self) -> Vec<PdfRect> {
        if unsafe { self.b.FPDFAnnot_HasAttachmentPoints(self.h) } == 0 {
            return Vec::new();
        }
        let n = unsafe { self.b.FPDFAnnot_CountAttachmentPoints(self.h) };
        (0..n)
            .filter_map(|i| {
                let mut q = FS_QUADPOINTSF {
                    x1: 0.0,
                    y1: 0.0,
                    x2: 0.0,
                    y2: 0.0,
                    x3: 0.0,
                    y3: 0.0,
                    x4: 0.0,
                    y4: 0.0,
                };
                (unsafe { self.b.FPDFAnnot_GetAttachmentPoints(self.h, i, &mut q) } != 0).then(
                    || {
                        let xs = [q.x1, q.x2, q.x3, q.x4];
                        let ys = [q.y1, q.y2, q.y3, q.y4];
                        PdfRect {
                            left: xs.iter().copied().fold(f32::MAX, f32::min),
                            bottom: ys.iter().copied().fold(f32::MAX, f32::min),
                            right: xs.iter().copied().fold(f32::MIN, f32::max),
                            top: ys.iter().copied().fold(f32::MIN, f32::max),
                        }
                    },
                )
            })
            .collect()
    }

    /// 잉크 획 하나를 `/InkList` 에 덧붙입니다.
    pub(super) fn add_ink_stroke(&self, points: &[PdfPoint]) -> bool {
        let v: Vec<FS_POINTF> = points
            .iter()
            .map(|p| FS_POINTF { x: p.x, y: p.y })
            .collect();
        unsafe { self.b.FPDFAnnot_AddInkStroke(self.h, v.as_ptr(), v.len()) >= 0 }
    }

    /// `/InkList` 의 모든 획을 읽습니다.
    pub(super) fn ink_strokes(&self) -> Vec<Vec<PdfPoint>> {
        let n = unsafe { self.b.FPDFAnnot_GetInkListCount(self.h) };
        (0..n)
            .map(|i| {
                let len = unsafe {
                    self.b
                        .FPDFAnnot_GetInkListPath(self.h, i, std::ptr::null_mut(), 0)
                };
                let mut buf = vec![FS_POINTF { x: 0.0, y: 0.0 }; len as usize];
                unsafe {
                    self.b
                        .FPDFAnnot_GetInkListPath(self.h, i, buf.as_mut_ptr(), len as c_ulong)
                };
                buf.iter().map(|p| PdfPoint { x: p.x, y: p.y }).collect()
            })
            .collect()
    }

    /// Line 주석의 시작·끝 점입니다.
    pub(super) fn line(&self) -> Option<[PdfPoint; 2]> {
        let mut s = FS_POINTF { x: 0.0, y: 0.0 };
        let mut e = FS_POINTF { x: 0.0, y: 0.0 };
        (unsafe { self.b.FPDFAnnot_GetLine(self.h, &mut s, &mut e) } != 0)
            .then_some([PdfPoint { x: s.x, y: s.y }, PdfPoint { x: e.x, y: e.y }])
    }

    /// Polygon·PolyLine 주석의 꼭짓점입니다.
    pub(super) fn vertices(&self) -> Vec<PdfPoint> {
        let n = unsafe {
            self.b
                .FPDFAnnot_GetVertices(self.h, std::ptr::null_mut(), 0)
        };
        let mut buf = vec![FS_POINTF { x: 0.0, y: 0.0 }; n as usize];
        unsafe { self.b.FPDFAnnot_GetVertices(self.h, buf.as_mut_ptr(), n) };
        buf.iter().map(|p| PdfPoint { x: p.x, y: p.y }).collect()
    }

    /// 보통 외형(`/AP /N`) 내용 스트림을 문자열로 읽습니다. 없으면 빈 문자열입니다.
    pub(super) fn appearance_text(&self) -> String {
        let len = unsafe {
            self.b
                .FPDFAnnot_GetAP(self.h, AP_NORMAL, std::ptr::null_mut(), 0)
        };
        if len <= 2 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize / 2];
        unsafe {
            self.b
                .FPDFAnnot_GetAP(self.h, AP_NORMAL, buf.as_mut_ptr(), len)
        };
        from_wide(&buf)
    }

    /// 보통 외형(`/AP /N`) 스트림이 있는지 확인합니다.
    pub(super) fn has_appearance(&self) -> bool {
        let len = unsafe {
            self.b
                .FPDFAnnot_GetAP(self.h, AP_NORMAL, std::ptr::null_mut(), 0)
        };
        len > 2
    }

    /// 보통 외형을 내용 스트림으로 씁니다. PDFium 이 `/BBox` 를 `/Rect` 로 잡고,
    /// `/CA` 가 1 미만이면 `/Resources /ExtGState /GS` 를 붙입니다(내용에서 `/GS gs` 로 씁니다).
    pub(super) fn set_appearance(&self, content: &str) -> bool {
        let w = wide(content);
        unsafe { self.b.FPDFAnnot_SetAP(self.h, AP_NORMAL, w.as_ptr()) != 0 }
    }

    /// 모든 외형 스트림을 지웁니다.
    pub(super) fn clear_appearance(&self) -> bool {
        unsafe { self.b.FPDFAnnot_SetAP(self.h, AP_NORMAL, std::ptr::null()) != 0 }
    }

    /// 페이지 객체를 주석(Stamp·Ink)에 넣습니다. 객체 소유권은 주석으로 넘어가고 외형이 다시 만들어집니다.
    pub(super) fn append_object(&self, obj: FPDF_PAGEOBJECT) -> bool {
        unsafe { self.b.FPDFAnnot_AppendObject(self.h, obj) != 0 }
    }

    /// 외형 스트림 안의 객체에서 (첫 선 색, 첫 선 굵기, 첫 채움 색, 첫 글자 색)을 읽습니다.
    /// 외형이 있어 `FPDFAnnot_GetColor` 가 실패하는 주석(남의 주석, 다른 프로그램이 고친 우리 주석)의
    /// 모양을 짐작하는 데 씁니다.
    pub(super) fn appearance_paint(&self) -> ApPaint {
        let mut paint = ApPaint::default();
        let n = unsafe { self.b.FPDFAnnot_GetObjectCount(self.h) };
        for i in 0..n {
            let obj = unsafe { self.b.FPDFAnnot_GetObject(self.h, i) };
            if obj.is_null() {
                continue;
            }
            let kind = unsafe { self.b.FPDFPageObj_GetType(obj) };
            if kind == PAGEOBJ_TEXT && paint.text.is_none() {
                let (mut r, mut g, mut bl, mut a) = (0, 0, 0, 0);
                if unsafe {
                    self.b
                        .FPDFPageObj_GetFillColor(obj, &mut r, &mut g, &mut bl, &mut a)
                } != 0
                {
                    paint.text = Some([r as u8, g as u8, bl as u8, a as u8]);
                }
            }
            if kind != PAGEOBJ_PATH {
                continue;
            }
            let (mut fill_mode, mut stroke) = (0, 0);
            unsafe {
                self.b
                    .FPDFPath_GetDrawMode(obj, &mut fill_mode, &mut stroke)
            };
            let (mut r, mut g, mut bl, mut a) = (0, 0, 0, 0);
            if stroke != 0 && paint.stroke.is_none() {
                if unsafe {
                    self.b
                        .FPDFPageObj_GetStrokeColor(obj, &mut r, &mut g, &mut bl, &mut a)
                } != 0
                {
                    paint.stroke = Some([r as u8, g as u8, bl as u8, a as u8]);
                }
                let mut w: c_float = 0.0;
                if unsafe { self.b.FPDFPageObj_GetStrokeWidth(obj, &mut w) } != 0 {
                    paint.stroke_width = Some(w);
                }
            }
            if fill_mode != FILL_NONE
                && paint.fill.is_none()
                && unsafe {
                    self.b
                        .FPDFPageObj_GetFillColor(obj, &mut r, &mut g, &mut bl, &mut a)
                } != 0
            {
                paint.fill = Some([r as u8, g as u8, bl as u8, a as u8]);
            }
        }
        paint
    }
}

/// 외형 스트림 경로에서 읽은 모양입니다.
#[derive(Debug, Default, Clone, Copy)]
pub(super) struct ApPaint {
    pub(super) stroke: Option<Rgba>,
    pub(super) stroke_width: Option<f32>,
    pub(super) fill: Option<Rgba>,
    /// 첫 글자 객체의 채움 색입니다(텍스트 박스).
    pub(super) text: Option<Rgba>,
}

/// 좌우·상하가 뒤집힌 사각형을 바로잡습니다.
fn normalize(r: FS_RECTF) -> PdfRect {
    PdfRect {
        left: r.left.min(r.right),
        bottom: r.bottom.min(r.top),
        right: r.left.max(r.right),
        top: r.bottom.max(r.top),
    }
}

/// 텍스트 박스의 한 줄입니다.
pub(super) struct TextRun<'c> {
    /// 글꼴 크기(pt)입니다.
    pub(super) size: f32,
    /// 서브셋 글꼴의 CID 목록입니다.
    pub(super) codes: &'c [u32],
    /// 줄 왼쪽 x 입니다.
    pub(super) x: f32,
    /// 기준선 y 입니다.
    pub(super) baseline: f32,
    /// 글자 색(알파 포함)입니다.
    pub(super) color: Rgba,
}

/// 글자 아래에 놓을 테두리 없는 배경 사각형을 만듭니다.
pub(super) fn new_text_background(
    b: &dyn PdfiumLibraryBindings,
    rect: PdfRect,
    color: Rgba,
) -> FPDF_PAGEOBJECT {
    let obj = unsafe {
        b.FPDFPageObj_CreateNewRect(
            rect.left,
            rect.bottom,
            rect.right - rect.left,
            rect.top - rect.bottom,
        )
    };
    if obj.is_null() {
        return obj;
    }
    let [r, g, blue, alpha] = color.map(c_uint::from);
    let ok = unsafe {
        b.FPDFPageObj_SetFillColor(obj, r, g, blue, alpha) != 0
            && b.FPDFPath_SetDrawMode(obj, FILL_WINDING, 0) != 0
    };
    if !ok {
        destroy_object(b, obj);
        return std::ptr::null_mut();
    }
    obj
}

/// 영역 형광펜을 테두리 없이 채운 사각형 객체로 만듭니다(곱하기 혼합). 만들지 못하면 null 입니다.
pub(super) fn new_area_highlight(
    b: &dyn PdfiumLibraryBindings,
    rect: PdfRect,
    color: Rgba,
) -> FPDF_PAGEOBJECT {
    let obj = new_text_background(b, rect, color);
    if !obj.is_null() {
        unsafe { b.FPDFPageObj_SetBlendMode(obj, "Multiply") };
    }
    obj
}

/// CID 글꼴로 한 줄 텍스트 객체를 만듭니다.
pub(super) fn new_text_object(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    font: FPDF_FONT,
    run: &TextRun<'_>,
) -> FPDF_PAGEOBJECT {
    let obj = unsafe { b.FPDFPageObj_CreateTextObj(doc, font, run.size) };
    if obj.is_null() {
        return obj;
    }
    let c = run.color;
    unsafe {
        b.FPDFText_SetCharcodes(obj, run.codes.as_ptr(), run.codes.len());
        b.FPDFPageObj_SetFillColor(
            obj,
            c[0] as c_uint,
            c[1] as c_uint,
            c[2] as c_uint,
            c[3] as c_uint,
        );
        b.FPDFPageObj_Transform(obj, 1.0, 0.0, 0.0, 1.0, run.x as f64, run.baseline as f64);
    }
    obj
}

/// 자유 형광펜 획 하나를 경로 객체로 만듭니다: 선만 긋고, 둥근 끝·이음, 곱하기 혼합입니다.
///
/// 주석에 넣으면 PDFium 이 알파와 혼합 방식을 외형의 `/ExtGState`(`/CA`, `/BM /Multiply`)로 씁니다.
/// 점 하나인 획은 같은 점으로 이어 둥근 점이 되게 합니다. 점이 없거나 만들지 못하면 null 입니다.
pub(super) fn new_marker_stroke(
    b: &dyn PdfiumLibraryBindings,
    points: &[PdfPoint],
    width: f32,
    color: Rgba,
) -> FPDF_PAGEOBJECT {
    let Some(first) = points.first() else {
        return std::ptr::null_mut();
    };
    // 새 경로는 (x, y) 로 옮긴 상태에서 시작합니다.
    let obj = unsafe { b.FPDFPageObj_CreateNewPath(first.x, first.y) };
    if obj.is_null() {
        return obj;
    }
    let rest = if points.len() == 1 {
        points
    } else {
        &points[1..]
    };
    let mut ok = true;
    unsafe {
        for p in rest {
            ok &= b.FPDFPath_LineTo(obj, p.x, p.y) != 0;
        }
        ok &= b.FPDFPath_SetDrawMode(obj, FILL_NONE, 1) != 0;
        ok &= b.FPDFPageObj_SetStrokeColor(
            obj,
            color[0] as c_uint,
            color[1] as c_uint,
            color[2] as c_uint,
            color[3] as c_uint,
        ) != 0;
        ok &= b.FPDFPageObj_SetStrokeWidth(obj, width) != 0;
        ok &= b.FPDFPageObj_SetLineCap(obj, LINECAP_ROUND) != 0;
        ok &= b.FPDFPageObj_SetLineJoin(obj, LINEJOIN_ROUND) != 0;
        b.FPDFPageObj_SetBlendMode(obj, "Multiply");
    }
    if ok {
        obj
    } else {
        destroy_object(b, obj);
        std::ptr::null_mut()
    }
}

/// 외형이 없을 때 PDFium 이 주석 포함 렌더에서 외형을 만드는 종류인지 확인합니다.
///
/// PDFium `CPDF_GenerateAP::GenerateAnnotAP` 의 대상(Circle, FreeText, Highlight, Ink, Popup, Square,
/// Squiggly, StrikeOut, Text, Underline)과, `NeedAppearances` 일 때 양식 경로로 외형이 생기는 Widget 입니다.
/// Line·Link·Stamp 등은 만들지 않습니다(M0 스파이크에서 Line 확인).
pub(super) fn pdfium_generates_ap(subtype: c_int) -> bool {
    matches!(
        subtype,
        SUBTYPE_CIRCLE
            | SUBTYPE_FREETEXT
            | SUBTYPE_HIGHLIGHT
            | SUBTYPE_INK
            | SUBTYPE_POPUP
            | SUBTYPE_SQUARE
            | SUBTYPE_SQUIGGLY
            | SUBTYPE_STRIKEOUT
            | SUBTYPE_TEXT
            | SUBTYPE_UNDERLINE
            | SUBTYPE_WIDGET
    )
}

/// 쪽을 주석 포함(`FPDF_ANNOT`)으로 8×8 픽셀에 렌더합니다. 그림은 버립니다.
///
/// PDFium 은 주석 포함 렌더에서 외형이 없고 숨기지 않은 주석의 외형을 만들어 문서에 기록합니다.
/// 글줄 형광펜(Highlight)의 곱하기 혼합(`/BM /Multiply`) 외형은 이 경로로만 얻을 수 있습니다.
pub(super) fn render_tiny(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) {
    const SIDE: c_int = 8;
    const FPDF_ANNOT: c_int = 0x01;
    unsafe {
        let bmp = b.FPDFBitmap_Create(SIDE, SIDE, 0);
        if bmp.is_null() {
            return;
        }
        b.FPDFBitmap_FillRect(bmp, 0, 0, SIDE, SIDE, 0xFFFF_FFFF);
        b.FPDF_RenderPageBitmap(bmp, page, 0, 0, SIDE, SIDE, 0, FPDF_ANNOT);
        b.FPDFBitmap_Destroy(bmp);
    }
}

/// 아직 주석에 넣지 않은 페이지 객체를 해제합니다(넣기에 실패했을 때).
pub(super) fn destroy_object(b: &dyn PdfiumLibraryBindings, obj: FPDF_PAGEOBJECT) {
    if !obj.is_null() {
        unsafe { b.FPDFPageObj_Destroy(obj) };
    }
}

/// 서브셋 TrueType 글꼴을 CID 글꼴(Identity-H)로 문서에 올립니다. 실패하면 `None` 입니다.
pub(super) fn load_cid_font<'b>(
    b: &'b dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    font_data: &[u8],
    to_unicode: &str,
    cid_to_gid: &[u8],
) -> Option<FontHandle<'b>> {
    let h = unsafe {
        b.FPDFText_LoadCidType2Font(
            doc,
            font_data.as_ptr(),
            font_data.len() as u32,
            to_unicode,
            cid_to_gid.as_ptr(),
            cid_to_gid.len() as u32,
        )
    };
    (!h.is_null()).then_some(FontHandle { b, h })
}

/// 문서에 올린 글꼴 핸들입니다. drop 될 때 핸들만 닫습니다(글꼴 객체는 문서에 남습니다).
pub(super) struct FontHandle<'b> {
    b: &'b dyn PdfiumLibraryBindings,
    pub(super) h: FPDF_FONT,
}

impl Drop for FontHandle<'_> {
    /// `FPDFFont_Close` 로 핸들을 닫습니다.
    fn drop(&mut self) {
        unsafe { self.b.FPDFFont_Close(self.h) };
    }
}
