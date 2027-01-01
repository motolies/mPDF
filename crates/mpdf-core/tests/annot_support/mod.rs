//! 주석 통합 테스트(`annot.rs`, `annot_save.rs`)가 함께 쓰는 도우미입니다.
//!
//! 이 모듈을 쓰는 테스트 크레이트는 루트에 `mod annot`(`#[path]` 로 `src/annot` 포함)과
//! `mod test_pdf` 를 선언해야 합니다. PDFium 은 테스트 바이너리마다 한 번 바인딩합니다.
#![allow(dead_code)]

use std::fs;
use std::os::raw::{c_int, c_ulong, c_void};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use lopdf::{Dictionary, Object, Stream, dictionary};
use mpdf_core::types::{AnnotKind, AnnotOp, AnnotStyle, Annotation, PdfPoint, PdfRect};
use mpdf_core::{CoreError, PdfiumLibrary, dev_library_path};
use pdfium_render::prelude::{
    FPDF_DOCUMENT, FPDF_FILEWRITE, FPDF_PAGE, PdfiumLibraryBindings, PdfiumLibraryBindingsAccessor,
};

// ---------------------------------------------------------------------------
// 공통 도구
// ---------------------------------------------------------------------------

/// 이 프로세스의 PDFium 입니다.
pub fn library() -> &'static PdfiumLibrary {
    static LIB: OnceLock<PdfiumLibrary> = OnceLock::new();
    LIB.get_or_init(|| {
        let libs = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs");
        PdfiumLibrary::bind(dev_library_path(libs).unwrap()).expect("PDFium 바인딩")
    })
}

/// 원시 바인딩입니다.
pub fn b() -> &'static dyn PdfiumLibraryBindings {
    library().pdfium().bindings()
}

/// PDFium 핸들을 여러 호출에 걸쳐 쓰므로 테스트를 하나씩 돌립니다.
pub fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// 테스트별 작업 폴더입니다.
pub fn workdir(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join("mpdf-core-annot")
        .join(name);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// 원시로 연 문서입니다. drop 될 때 닫습니다.
pub struct RawDoc(pub FPDF_DOCUMENT);

impl RawDoc {
    /// 파일을 엽니다.
    pub fn open(path: &Path) -> Self {
        let h = unsafe { b().FPDF_LoadDocument(path.to_str().unwrap(), None) };
        assert!(!h.is_null(), "열기 실패: {}", path.display());
        Self(h)
    }

    /// 쪽을 엽니다.
    pub fn page(&self, index: u32) -> RawPage {
        let h = unsafe { b().FPDF_LoadPage(self.0, index as c_int) };
        assert!(!h.is_null());
        RawPage(h)
    }

    /// 전체 저장(flags=0)으로 파일에 씁니다.
    pub fn save_full(&self, path: &Path) {
        #[repr(C)]
        struct Writer {
            fw: FPDF_FILEWRITE,
            buf: Vec<u8>,
        }
        /// PDFium 쓰기 콜백입니다.
        unsafe extern "C" fn write_block(
            this: *mut FPDF_FILEWRITE,
            data: *const c_void,
            size: c_ulong,
        ) -> c_int {
            let w = unsafe { &mut *(this as *mut Writer) };
            w.buf.extend_from_slice(unsafe {
                std::slice::from_raw_parts(data as *const u8, size as usize)
            });
            1
        }
        let mut w = Writer {
            fw: FPDF_FILEWRITE {
                version: 1,
                WriteBlock: Some(write_block),
            },
            buf: Vec::new(),
        };
        let ok =
            unsafe { b().FPDF_SaveAsCopy(self.0, &mut w as *mut Writer as *mut FPDF_FILEWRITE, 0) };
        assert_ne!(ok, 0, "저장 실패");
        fs::write(path, &w.buf).unwrap();
    }
}

impl Drop for RawDoc {
    /// 문서를 닫습니다.
    fn drop(&mut self) {
        unsafe { b().FPDF_CloseDocument(self.0) };
    }
}

/// 원시로 연 쪽입니다. drop 될 때 닫습니다.
pub struct RawPage(pub FPDF_PAGE);

impl Drop for RawPage {
    /// 쪽을 닫습니다.
    fn drop(&mut self) {
        unsafe { b().FPDF_ClosePage(self.0) };
    }
}

impl RawPage {
    /// 쪽을 주석 포함(FPDF_ANNOT)으로 1배 렌더해 BGRA 버퍼와 (폭, 높이, 행 바이트)를 돌려줍니다.
    pub fn render(&self) -> (Vec<u8>, i32, i32, i32) {
        let bb = b();
        let w = unsafe { bb.FPDF_GetPageWidthF(self.0) }.round() as i32;
        let h = unsafe { bb.FPDF_GetPageHeightF(self.0) }.round() as i32;
        unsafe {
            let bmp = bb.FPDFBitmap_Create(w, h, 1);
            bb.FPDFBitmap_FillRect(bmp, 0, 0, w, h, 0xFFFF_FFFF);
            bb.FPDF_RenderPageBitmap(bmp, self.0, 0, 0, w, h, 0, 0x01);
            let stride = bb.FPDFBitmap_GetStride(bmp);
            let ptr = bb.FPDFBitmap_GetBuffer(bmp) as *const u8;
            let buf = std::slice::from_raw_parts(ptr, (stride * h) as usize).to_vec();
            bb.FPDFBitmap_Destroy(bmp);
            (buf, w, h, stride)
        }
    }
}

/// 렌더 버퍼에서 쪽 좌표(좌하단 원점)의 (R, G, B) 를 읽습니다.
pub fn pixel(r: &(Vec<u8>, i32, i32, i32), x: f32, y: f32) -> [u8; 3] {
    let (buf, _, h, stride) = r;
    let (px, py) = (x.round() as i32, (*h as f32 - y).round() as i32);
    let i = (py * stride + px * 4) as usize;
    [buf[i + 2], buf[i + 1], buf[i]]
}

/// 흰 바탕인지 확인합니다.
pub fn is_white(c: [u8; 3]) -> bool {
    c.iter().all(|v| *v > 245)
}

/// 쪽의 주석을 읽습니다.
pub fn read(doc: &RawDoc, page: u32) -> Vec<Annotation> {
    let p = doc.page(page);
    crate::annot::read_page(b(), doc.0, p.0, page).unwrap()
}

/// 파일을 열어 연산을 적용하고 전체 저장한 뒤 바뀐 주석 수를 돌려줍니다.
pub fn apply_and_save(src: &Path, dst: &Path, ops: &[AnnotOp]) -> Result<u32, CoreError> {
    let doc = RawDoc::open(src);
    let n = crate::annot::apply_ops(b(), doc.0, ops)?;
    doc.save_full(dst);
    Ok(n)
}

/// 사각형 줄임말입니다.
pub fn r(left: f32, bottom: f32, right: f32, top: f32) -> PdfRect {
    PdfRect {
        left,
        bottom,
        right,
        top,
    }
}

/// 점 줄임말입니다.
pub fn p(x: f32, y: f32) -> PdfPoint {
    PdfPoint { x, y }
}

/// 모양 줄임말입니다.
pub fn style(color: &str, fill: Option<&str>, opacity: f32, width: f32, font: f32) -> AnnotStyle {
    AnnotStyle {
        color: color.into(),
        fill_color: fill.map(Into::into),
        opacity,
        stroke_width: width,
        font_size: font,
    }
}

/// 점들의 경계 사각형입니다.
pub fn bounds(points: &[Vec<PdfPoint>]) -> PdfRect {
    let all: Vec<&PdfPoint> = points.iter().flatten().collect();
    r(
        all.iter().map(|q| q.x).fold(f32::MAX, f32::min),
        all.iter().map(|q| q.y).fold(f32::MAX, f32::min),
        all.iter().map(|q| q.x).fold(f32::MIN, f32::max),
        all.iter().map(|q| q.y).fold(f32::MIN, f32::max),
    )
}

/// 사각형 합집합입니다.
pub fn union(rects: &[PdfRect]) -> PdfRect {
    r(
        rects.iter().map(|q| q.left).fold(f32::MAX, f32::min),
        rects.iter().map(|q| q.bottom).fold(f32::MAX, f32::min),
        rects.iter().map(|q| q.right).fold(f32::MIN, f32::max),
        rects.iter().map(|q| q.top).fold(f32::MIN, f32::max),
    )
}

/// 주석 기본값입니다.
pub fn base(id: &str, kind: AnnotKind, rect: PdfRect, st: AnnotStyle) -> Annotation {
    Annotation {
        id: id.into(),
        page: 0,
        kind,
        rect,
        quads: vec![],
        points: vec![],
        style: st,
        contents: String::new(),
        text_lines: vec![],
        modified: "2026-12-24T10:00:00.123Z".into(),
        foreign: false,
    }
}

/// 11종 주석입니다(0쪽, 남의 주석과 같은 쪽).
pub fn eleven() -> Vec<Annotation> {
    let mut v = Vec::new();

    let quads = vec![r(72.0, 695.0, 330.0, 722.0), r(72.0, 665.0, 250.0, 690.0)];
    let mut a = base(
        "mpdf-highlight-1",
        AnnotKind::Highlight,
        union(&quads),
        style("#ffd500", None, 0.4, 0.0, 0.0),
    );
    a.quads = quads;
    a.contents = "형광펜 메모".into();
    v.push(a);

    let quads = vec![r(72.0, 585.0, 300.0, 604.0)];
    let mut a = base(
        "mpdf-underline-1",
        AnnotKind::Underline,
        union(&quads),
        style("#e00000", None, 1.0, 1.0, 0.0),
    );
    a.quads = quads;
    v.push(a);

    let quads = vec![r(72.0, 615.0, 330.0, 640.0)];
    let mut a = base(
        "mpdf-strikeout-1",
        AnnotKind::Strikeout,
        union(&quads),
        style("#0000e0", None, 1.0, 1.5, 0.0),
    );
    a.quads = quads;
    v.push(a);

    let area = r(330.0, 280.0, 451.0, 372.0);
    let mut a = base(
        "mpdf-area-1",
        AnnotKind::AreaHighlight,
        area,
        style("#00ff00", None, 0.3, 0.0, 0.0),
    );
    a.quads = vec![area];
    v.push(a);

    let mut a = base(
        "mpdf-text-1",
        AnnotKind::FreeText,
        r(320.0, 120.0, 590.0, 200.0),
        style("#1a3cff", Some("#fff8c0"), 1.0, 1.0, 14.0),
    );
    a.text_lines = vec![
        "한글 주석 테스트 ABC 123".into(),
        "둘째 줄: 똠방각하 xyz".into(),
    ];
    a.contents = "한글 주석 테스트 ABC 123 둘째 줄: 똠방각하 xyz".into();
    v.push(a);

    v.push(base(
        "mpdf-square-1",
        AnnotKind::Square,
        r(72.0, 40.0, 170.0, 100.0),
        style("#ff0000", Some("#ffeeee"), 0.8, 3.0, 0.0),
    ));
    v.push(base(
        "mpdf-circle-1",
        AnnotKind::Circle,
        r(190.0, 40.0, 290.0, 100.0),
        style("#008800", None, 1.0, 2.0, 0.0),
    ));

    let pts = vec![vec![p(330.0, 240.0), p(560.0, 262.0)]];
    let mut a = base(
        "mpdf-line-1",
        AnnotKind::Line,
        bounds(&pts),
        style("#000000", None, 1.0, 2.0, 0.0),
    );
    a.points = pts;
    v.push(a);

    let pts = vec![vec![p(330.0, 215.0), p(560.0, 230.5)]];
    let mut a = base(
        "mpdf-arrow-1",
        AnnotKind::Arrow,
        bounds(&pts),
        style("#ff6600", None, 1.0, 2.5, 0.0),
    );
    a.points = pts;
    v.push(a);

    let pts = vec![
        vec![
            p(72.0, 130.0),
            p(100.0, 170.0),
            p(130.0, 135.0),
            p(160.0, 175.25),
        ],
        vec![p(72.0, 115.0), p(160.0, 115.0)],
    ];
    let mut a = base(
        "mpdf-ink-1",
        AnnotKind::Ink,
        bounds(&pts),
        style("#8800ff", None, 0.7, 2.0, 0.0),
    );
    a.points = pts;
    v.push(a);

    let mut a = base(
        "mpdf-note-1",
        AnnotKind::Note,
        r(540.0, 740.0, 560.0, 760.0),
        style("#00c8ff", None, 1.0, 1.0, 0.0),
    );
    a.contents = "메모: 한글 😀\n둘째 줄".into();
    v.push(a);
    v
}

/// 각 주석을 바꾼 값입니다(위치·색·굵기·내용·글꼴 크기).
pub fn edited(original: &[Annotation]) -> Vec<Annotation> {
    original
        .iter()
        .map(|a| {
            let mut e = a.clone();
            e.modified = "2026-12-24T11:30:00+09:00".into();
            e.style.color = "#123456".into();
            e.style.opacity = if a.kind == AnnotKind::Highlight {
                0.5
            } else {
                0.9
            };
            e.style.stroke_width = a.style.stroke_width + 1.0;
            let shift = |q: PdfRect| r(q.left + 5.0, q.bottom - 5.0, q.right + 5.0, q.top - 5.0);
            e.quads = a.quads.iter().map(|q| shift(*q)).collect();
            e.points = a
                .points
                .iter()
                .map(|s| s.iter().map(|q| p(q.x + 5.0, q.y - 5.0)).collect())
                .collect();
            e.rect = shift(a.rect);
            match a.kind {
                AnnotKind::FreeText => {
                    e.text_lines = vec!["수정: 가나다 XYZ".into(), String::new(), "셋째 줄".into()];
                    e.contents = "수정: 가나다 XYZ\n\n셋째 줄".into();
                    e.style.font_size = 18.0;
                    e.style.fill_color = None;
                }
                AnnotKind::Square => e.style.fill_color = None,
                AnnotKind::Circle => e.style.fill_color = Some("#ddffdd".into()),
                AnnotKind::Ink => e.points.push(vec![p(80.0, 150.0)]),
                AnnotKind::Note => e.contents = "고친 메모".into(),
                _ => {}
            }
            e
        })
        .collect()
}

/// 좌표 허용 오차(pt)입니다.
pub const EPS: f32 = 0.01;

/// 두 사각형이 허용 오차 안에서 같은지 확인합니다.
pub fn rect_close(a: PdfRect, b: PdfRect) -> bool {
    (a.left - b.left).abs() <= EPS
        && (a.bottom - b.bottom).abs() <= EPS
        && (a.right - b.right).abs() <= EPS
        && (a.top - b.top).abs() <= EPS
}

/// 읽은 주석이 원래 값과 같은지 확인합니다(좌표만 허용 오차).
pub fn assert_same(got: &Annotation, want: &Annotation) {
    let ctx = format!("{} ({:?})", want.id, want.kind);
    assert_eq!(got.id, want.id, "{ctx}");
    assert_eq!(got.page, want.page, "{ctx}");
    assert_eq!(got.kind, want.kind, "{ctx}");
    assert_eq!(got.foreign, want.foreign, "{ctx}");
    assert_eq!(got.style, want.style, "{ctx} 모양");
    assert_eq!(got.contents, want.contents, "{ctx} 내용");
    assert_eq!(got.text_lines, want.text_lines, "{ctx} 줄");
    assert_eq!(got.modified, want.modified, "{ctx} 수정 시각");
    assert!(
        rect_close(got.rect, want.rect),
        "{ctx} rect {:?} != {:?}",
        got.rect,
        want.rect
    );
    assert_eq!(got.quads.len(), want.quads.len(), "{ctx} 쿼드 수");
    for (g, w) in got.quads.iter().zip(&want.quads) {
        assert!(rect_close(*g, *w), "{ctx} 쿼드 {g:?} != {w:?}");
    }
    assert_eq!(got.points.len(), want.points.len(), "{ctx} 획 수");
    for (gs, ws) in got.points.iter().zip(&want.points) {
        assert_eq!(gs.len(), ws.len(), "{ctx} 점 수");
        for (g, w) in gs.iter().zip(ws) {
            assert!(
                (g.x - w.x).abs() <= EPS && (g.y - w.y).abs() <= EPS,
                "{ctx} 점 {g:?} != {w:?}"
            );
        }
    }
}

/// 우리 주석만 id 순서로 골라냅니다.
pub fn ours(list: &[Annotation]) -> Vec<Annotation> {
    let mut v: Vec<Annotation> = list.iter().filter(|a| !a.foreign).cloned().collect();
    v.sort_by(|a, b| a.id.cmp(&b.id));
    v
}

/// 기대값을 id 순서로 정렬합니다.
pub fn sorted(mut v: Vec<Annotation>) -> Vec<Annotation> {
    v.sort_by(|a, b| a.id.cmp(&b.id));
    v
}

// ---------------------------------------------------------------------------
// 남의 주석 시험 문서(lopdf)
// ---------------------------------------------------------------------------

/// 폼 XObject 외형 스트림을 추가합니다.
pub fn ap(doc: &mut lopdf::Document, bbox: [f32; 4], content: &str) -> Object {
    let id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject", "Subtype" => "Form",
            "BBox" => bbox.iter().map(|v| Object::Real(*v as f64)).collect::<Vec<_>>(),
            "Resources" => dictionary! {},
        },
        content.as_bytes().to_vec(),
    ));
    dictionary! { "N" => id }.into()
}

/// 숫자 배열 객체입니다.
pub fn nums(v: &[f32]) -> Object {
    Object::Array(v.iter().map(|x| Object::Real(*x as f64)).collect())
}

/// `sample_pdf` 0쪽에 다른 프로그램이 만든 것처럼 여러 종류의 주석을 덧붙인 문서입니다.
///
/// 0쪽 주석 순서: [0] Square(AP 없음, 원래 있던 것), [1] Highlight(AP), [2] FreeText(AP 없음, /DA 가
/// 이름 객체 — PDFKit 방식), [3] Ink(AP 없음), [4] Text(AP, /NM 있음), [5] Popup(4의 창),
/// [6] Line(AP), [7] Stamp(AP), [8] Link.
pub fn foreign_fixture() -> Vec<u8> {
    let mut doc = lopdf::Document::load_mem(&crate::test_pdf::sample_pdf()).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    let mut new_annots: Vec<Dictionary> = Vec::new();

    let hl_ap = ap(
        &mut doc,
        [60.0, 560.0, 200.0, 580.0],
        "1 1 0 rg 60 560 140 20 re f",
    );
    new_annots.push(dictionary! {
        "Type" => "Annot", "Subtype" => "Highlight", "Rect" => nums(&[60.0, 560.0, 200.0, 580.0]),
        "QuadPoints" => nums(&[60.0, 580.0, 200.0, 580.0, 60.0, 560.0, 200.0, 560.0]),
        "C" => nums(&[1.0, 1.0, 0.0]), "F" => 4, "AP" => hl_ap,
        "T" => Object::string_literal("Other"), "M" => Object::string_literal("D:20250101120000+09'00'"),
    });
    new_annots.push(dictionary! {
        "Type" => "Annot", "Subtype" => "FreeText", "Rect" => nums(&[60.0, 740.0, 300.0, 780.0]),
        "Contents" => lopdf::text_string("PDFKit FreeText 한글"),
        "DA" => Object::Name(b"AppleSDGothicNeo-Regular 14 Tf 1.000 0.259 0.271 rg".to_vec()),
        "F" => 4,
    });
    new_annots.push(dictionary! {
        "Type" => "Annot", "Subtype" => "Ink", "Rect" => nums(&[420.0, 420.0, 520.0, 470.0]),
        "InkList" => vec![nums(&[425.0, 425.0, 470.0, 465.0, 515.0, 425.0])],
        "C" => nums(&[0.0, 0.5, 1.0]), "Border" => nums(&[0.0, 0.0, 3.0]), "F" => 4,
    });
    let note_ap = ap(
        &mut doc,
        [560.0, 700.0, 580.0, 720.0],
        "1 0.8 0 rg 560 700 20 20 re f",
    );
    let popup_id = doc.new_object_id();
    let note_id = doc.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Text", "Rect" => nums(&[560.0, 700.0, 580.0, 720.0]),
        "Contents" => lopdf::text_string("남의 메모"), "NM" => Object::string_literal("other-note-1"),
        "C" => nums(&[1.0, 0.8, 0.0]), "F" => 4, "AP" => note_ap, "Popup" => popup_id,
    });
    doc.objects.insert(
        popup_id,
        Object::Dictionary(dictionary! {
            "Type" => "Annot", "Subtype" => "Popup", "Rect" => nums(&[580.0, 600.0, 610.0, 720.0]),
            "Parent" => note_id, "F" => 28,
        }),
    );
    let line_ap = ap(
        &mut doc,
        [60.0, 140.0, 300.0, 170.0],
        "0 0 1 RG 2 w 65 145 m 295 165 l S",
    );
    new_annots.push(dictionary! {
        "Type" => "Annot", "Subtype" => "Line", "Rect" => nums(&[60.0, 140.0, 300.0, 170.0]),
        "L" => nums(&[65.0, 145.0, 295.0, 165.0]), "C" => nums(&[0.0, 0.0, 1.0]), "F" => 4, "AP" => line_ap,
    });
    let stamp_ap = ap(
        &mut doc,
        [460.0, 500.0, 600.0, 560.0],
        "0.8 0 0 RG 4 w 462 502 136 56 re S",
    );
    new_annots.push(dictionary! {
        "Type" => "Annot", "Subtype" => "Stamp", "Rect" => nums(&[460.0, 500.0, 600.0, 560.0]),
        "Name" => Object::Name(b"Approved".to_vec()), "F" => 4, "AP" => stamp_ap,
    });
    new_annots.push(dictionary! {
        "Type" => "Annot", "Subtype" => "Link", "Rect" => nums(&[72.0, 700.0, 200.0, 720.0]),
        "A" => dictionary! { "S" => "URI", "URI" => Object::string_literal("https://example.invalid") },
        "Border" => nums(&[0.0, 0.0, 0.0]),
    });

    let mut ids: Vec<Object> = Vec::new();
    for (i, dict) in new_annots.into_iter().enumerate() {
        ids.push(Object::Reference(doc.add_object(dict)));
        if i == 2 {
            ids.push(Object::Reference(note_id));
            ids.push(Object::Reference(popup_id));
        }
    }
    let page = doc.get_object_mut(page_id).unwrap().as_dict_mut().unwrap();
    match page.get_mut(b"Annots") {
        Ok(Object::Array(a)) => a.extend(ids),
        _ => panic!("시험 문서 0쪽에는 /Annots 배열이 있어야 합니다"),
    }
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

/// 0쪽 주석 사전들을 우리 주석 여부와 함께 비교용 값으로 풉니다(`/P`·`/Parent`·`/Popup` 참조 제외).
pub fn page0_dicts(path: &Path) -> Vec<(bool, String)> {
    page_dicts(path, 1)
}

/// `page_number`(1부터) 쪽 주석 사전들을 우리 주석 여부와 함께 비교용 값으로 풉니다.
pub fn page_dicts(path: &Path, page_number: u32) -> Vec<(bool, String)> {
    let doc = lopdf::Document::load(path).unwrap();
    let page_id = *doc.get_pages().get(&page_number).unwrap();
    let page = doc.get_dictionary(page_id).unwrap();
    let annots = match page.get(b"Annots").unwrap() {
        Object::Reference(id) => doc.get_object(*id).unwrap().as_array().unwrap().clone(),
        Object::Array(a) => a.clone(),
        _ => vec![],
    };
    annots
        .iter()
        .map(|o| {
            let d = doc.get_dictionary(o.as_reference().unwrap()).unwrap();
            (
                d.has(b"MPDFKind"),
                deep(&doc, &Object::Dictionary(d.clone()), 8),
            )
        })
        .collect()
}

/// 참조를 풀어 사전·스트림 내용을 문자열로 만듭니다.
pub fn deep(doc: &lopdf::Document, o: &Object, depth: u32) -> String {
    if depth == 0 {
        return "…".into();
    }
    match o {
        Object::Reference(id) => doc
            .get_object(*id)
            .map(|x| deep(doc, x, depth - 1))
            .unwrap_or_default(),
        Object::Dictionary(d) => {
            let mut keys: Vec<String> = d
                .iter()
                .filter(|(k, _)| {
                    !matches!(
                        k.as_slice(),
                        b"P" | b"Parent" | b"Popup" | b"Length" | b"Filter"
                    )
                })
                .map(|(k, v)| format!("{}={}", String::from_utf8_lossy(k), deep(doc, v, depth - 1)))
                .collect();
            keys.sort();
            format!("<<{}>>", keys.join(" "))
        }
        Object::Array(a) => format!(
            "[{}]",
            a.iter()
                .map(|x| deep(doc, x, depth - 1))
                .collect::<Vec<_>>()
                .join(" ")
        ),
        Object::Stream(s) => format!(
            "{}stream({})",
            deep(doc, &Object::Dictionary(s.dict.clone()), depth - 1),
            String::from_utf8_lossy(
                &s.decompressed_content()
                    .unwrap_or_else(|_| s.content.clone())
            )
        ),
        // 전체 저장은 숫자 표기를 다시 씁니다(1.0 → 1). 값이 같으면 같게 봅니다.
        Object::Real(v) => format!("{:.3}", v),
        Object::Integer(v) => format!("{:.3}", *v as f64),
        other => format!("{other:?}"),
    }
}

/// 파일 안 남의 주석에 PDFium 자동 외형 표식이 없는지 확인합니다.
/// (우리 형광펜은 곱하기 혼합 외형을 PDFium 생성기로 만들므로 표식이 붙습니다.)
pub fn assert_no_pdfium_generated_ap(path: &Path) {
    let doc = lopdf::Document::load(path).unwrap();
    for (_, id) in doc.get_pages() {
        for o in doc.get_page_annotations(id).unwrap_or_default() {
            if o.has(b"MPDFKind") {
                continue;
            }
            assert!(
                !o.has(b"PDFIUM_HasGeneratedAP"),
                "{}: PDFium 이 남의 주석에 외형을 끼워 넣었습니다",
                path.display()
            );
        }
    }
}

/// 우리 형광펜(highlight·areaHighlight) 외형의 혼합 방식(`/ExtGState` 의 `/BM`)을 NM 별로 돌려줍니다.
///
/// 내용이 부르는(`/이름 gs`) 상태만 봅니다. 객체를 넣은 외형에는 PDFium 이 쓰지 않는 기본 상태(`/GS`)도 남깁니다.
/// 부르는 상태가 없으면(불투명한 대체 외형) 리소스의 상태를 모두 봅니다.
pub fn highlight_blend_modes(path: &Path) -> Vec<(String, String)> {
    let doc = lopdf::Document::load(path).unwrap();
    let deref = |o: &Object| -> Object {
        match o {
            Object::Reference(id) => doc.get_object(*id).unwrap().clone(),
            other => other.clone(),
        }
    };
    let mut out = Vec::new();
    for (_, id) in doc.get_pages() {
        for d in doc.get_page_annotations(id).unwrap_or_default() {
            let kind = d
                .get(b"MPDFKind")
                .ok()
                .and_then(|o| lopdf::decode_text_string(o).ok());
            if !matches!(kind.as_deref(), Some("highlight" | "areaHighlight")) {
                continue;
            }
            let nm = lopdf::decode_text_string(d.get(b"NM").unwrap()).unwrap();
            let ap = deref(d.get(b"AP").unwrap());
            let n = deref(ap.as_dict().unwrap().get(b"N").unwrap());
            let stream = n.as_stream().unwrap();
            let res = deref(stream.dict.get(b"Resources").unwrap());
            let gs = deref(res.as_dict().unwrap().get(b"ExtGState").unwrap());
            let content = stream
                .decompressed_content()
                .unwrap_or_else(|_| stream.content.clone());
            let content = String::from_utf8_lossy(&content).into_owned();
            let used =
                |name: &[u8]| content.contains(&format!("/{} gs", String::from_utf8_lossy(name)));
            let any_used = gs.as_dict().unwrap().iter().any(|(name, _)| used(name));
            let modes: Vec<String> = gs
                .as_dict()
                .unwrap()
                .iter()
                .filter(|(name, _)| !any_used || used(name))
                .map(|(_, v)| {
                    let state = deref(v);
                    state
                        .as_dict()
                        .ok()
                        .and_then(|s| s.get(b"BM").ok())
                        .and_then(|bm| bm.as_name().ok())
                        .map(|n| String::from_utf8_lossy(n).into_owned())
                        .unwrap_or_default()
                })
                .collect();
            out.push((nm, modes.join(",")));
        }
    }
    out.sort();
    out
}

/// 우리 주석이 모두 `/AP /N` 스트림을 갖췄는지 확인합니다.
pub fn assert_ours_have_ap(path: &Path) {
    let doc = lopdf::Document::load(path).unwrap();
    let mut n = 0;
    for (_, id) in doc.get_pages() {
        for d in doc.get_page_annotations(id).unwrap_or_default() {
            if !d.has(b"MPDFKind") {
                continue;
            }
            n += 1;
            let ap = d.get(b"AP").and_then(|o| match o {
                Object::Reference(id) => doc.get_dictionary(*id),
                Object::Dictionary(d) => Ok(d),
                _ => Err(lopdf::Error::DictKey("AP".into())),
            });
            let stream = ap
                .ok()
                .and_then(|ap| ap.get(b"N").ok())
                .and_then(|n| n.as_reference().ok())
                .and_then(|id| doc.get_object(id).ok())
                .and_then(|o| o.as_stream().ok());
            let Some(stream) = stream else {
                panic!("외형 스트림이 없습니다: {:?}", d.get(b"NM"));
            };
            // PDFKit 은 /Resources 가 없는 외형의 색을 무시하고 검정으로 그립니다.
            assert!(
                stream.dict.has(b"Resources"),
                "외형에 /Resources 가 없습니다: {:?}",
                d.get(b"NM")
            );
        }
    }
    assert!(n > 0);
}

/// 쪽의 우리 주석이 모두 "다른 프로그램이 고치지 않음"으로 판정되는지 확인합니다(봉인 대조).
pub fn assert_no_external_changes(path: &Path, page: u32) {
    let doc = RawDoc::open(path);
    let p = doc.page(page);
    let changes = crate::annot::external_changes(b(), p.0);
    assert!(!changes.is_empty(), "봉인이 있는 우리 주석이 있어야 합니다");
    for (id, fields) in changes {
        assert!(
            fields.is_empty(),
            "{}: {id} 가 외부 수정으로 판정됐습니다: {fields:?}",
            path.display()
        );
    }
}

/// 쪽의 우리 주석별로 외부 수정으로 판정된 필드 이름입니다.
pub fn external_changes(path: &Path, page: u32) -> Vec<(String, Vec<&'static str>)> {
    let doc = RawDoc::open(path);
    let p = doc.page(page);
    crate::annot::external_changes(b(), p.0)
}

/// PDFKit 편집 도구(`pdfkit-edit.swift`)를 한 번만 컴파일해 경로를 돌려줍니다(macOS, swiftc 필요).
#[cfg(target_os = "macos")]
pub fn pdfkit_edit_tool() -> PathBuf {
    static TOOL: OnceLock<PathBuf> = OnceLock::new();
    TOOL.get_or_init(|| {
        let script =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/annot_support/pdfkit-edit.swift");
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("mpdf-core-annot-tools");
        fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("pdfkit-edit");
        let fresh = match (fs::metadata(&bin), fs::metadata(&script)) {
            (Ok(b), Ok(s)) => b.modified().unwrap() >= s.modified().unwrap(),
            _ => false,
        };
        if !fresh {
            let status = std::process::Command::new("swiftc")
                .arg("-o")
                .arg(&bin)
                .arg(&script)
                .status()
                .expect("swiftc 를 실행할 수 있어야 합니다");
            assert!(status.success(), "pdfkit-edit.swift 컴파일 실패");
        }
        bin
    })
    .clone()
}

/// PDFKit 으로 고칠 내용입니다: `page` 쪽 `/NM`=`nm` 주석을 (dx, dy) 옮기고, 색·내용을 바꿉니다.
#[derive(Debug, Clone, Copy)]
pub struct PdfkitEdit<'a> {
    pub page: u32,
    pub nm: &'a str,
    pub dx: f32,
    pub dy: f32,
    pub color: Option<&'a str>,
    pub contents: Option<&'a str>,
}

/// PDFKit 으로 `src` 의 주석 하나를 고쳐 `dst` 에 저장합니다(macOS, swiftc 필요).
#[cfg(target_os = "macos")]
pub fn pdfkit_edit(src: &Path, dst: &Path, edit: &PdfkitEdit<'_>) {
    let mut cmd = std::process::Command::new(pdfkit_edit_tool());
    cmd.arg(src)
        .arg(dst)
        .arg(edit.page.to_string())
        .arg(edit.nm)
        .arg(edit.dx.to_string())
        .arg(edit.dy.to_string())
        .arg(edit.color.unwrap_or("-"));
    if let Some(text) = edit.contents {
        cmd.arg(text);
    }
    let out = cmd.output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("\"ok\":true"),
        "PDFKit 편집 실패({}): {stdout} {}",
        edit.nm,
        String::from_utf8_lossy(&out.stderr)
    );
}
