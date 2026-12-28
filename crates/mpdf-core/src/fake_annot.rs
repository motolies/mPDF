//! 엔진 단위 테스트용 주석·문서 상태·저장 대역입니다(실제 `annot`·`doc_state`·`save` 모듈과 같은 계약).
//!
//! 실제 PDFium 저수준 API 로 주석을 다루므로 숨기기·다시 열기·렌더 결과를 픽셀로 확인할 수 있습니다.
//! - mPDF 주석: Square 주석, `/NM` = id, `/MPDFFake` = 주석 전체 JSON. 빨간 테두리로 그려집니다.
//! - 숨기기: `/MPDFFake` 가 있는 주석에 Hidden 플래그를 켭니다(문서 메모리의 주석 사전을 바꿉니다).
//! - 문서 상태 묶음: 시험 PDF 안의 첨부([`STATE_NAME`])에 JSON 으로 둡니다. 전역 값이 아니라 파일에 두므로
//!   실패한 저장·다른 이름으로 저장·파일 복사에서도 묶음이 실제처럼 파일을 따라갑니다.
//! - 저장: 원본을 새로 열어 변경을 적용하고 전체 저장(`FPDF_SaveAsCopy` 플래그 0)한 뒤 이름을 바꿉니다.
//!
//! 테스트가 동작을 바꾸는 스위치(실패·지연·배타 저장·숨기기 끄기)와 호출 기록은 전역 값이라,
//! 이 대역을 쓰는 테스트는 `engine_tests::serial` 로 직렬화합니다.
#![allow(clippy::missing_safety_doc)]

use std::fs;
use std::io;
use std::os::raw::{c_int, c_ulong, c_void};
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use pdfium_render::prelude::{
    FPDF_ANNOTATION, FPDF_ATTACHMENT, FPDF_DOCUMENT, FPDF_FILEWRITE, FPDF_PAGE, FS_RECTF, Pdfium,
    PdfiumLibraryBindings, PdfiumLibraryBindingsAccessor,
};

use crate::CoreError;
use crate::annot_backend::AnnotBackend;
use crate::save::{Mutate, SaveReport};
use crate::types::{
    AnnotKind, AnnotOp, AnnotStyle, Annotation, DocState, PdfRect, SaveMode, TextBoxFont,
};

/// fpdf_annot.h `FPDF_ANNOT_SQUARE`
const ANNOT_SQUARE: c_int = 5;
/// fpdf_annot.h `FPDF_ANNOT_FLAG_HIDDEN`
const FLAG_HIDDEN: c_int = 1 << 1;
/// mPDF 주석 표시 키입니다.
const KEY: &str = "MPDFFake";
/// 묶음을 담는 첨부의 이름입니다.
const STATE_NAME: &str = "fake-state.json";

/// 대역 묶음입니다.
pub(crate) const FAKE: AnnotBackend = AnnotBackend {
    read_page,
    hide_native,
    apply_ops,
    read_state,
    write_state,
    save_document,
    needs_exclusive_target,
    text_box_font,
};

/// 다음 저장 한 번을 실패시킵니다.
pub(crate) static FAIL_NEXT_SAVE: AtomicBool = AtomicBool::new(false);
/// 참이면 제자리 저장 전에 보기용 핸들을 닫아야 한다고 답합니다(Windows 흉내).
pub(crate) static EXCLUSIVE: AtomicBool = AtomicBool::new(false);
/// 거짓이면 숨기기를 하지 않습니다(숨기지 않았을 때 그려지는지 대조용).
pub(crate) static HIDE_ENABLED: AtomicBool = AtomicBool::new(true);
/// 저장 안에서 기다릴 시간(ms)입니다(저장 중 동시 요청 시험용).
pub(crate) static SAVE_DELAY_MS: AtomicU64 = AtomicU64::new(0);
/// 0 이 아니면 지금부터 이 번째 저장을 실패시킵니다(여러 단계로 나눠 쓰는 쪽 작업 시험용).
pub(crate) static FAIL_SAVE_AT: AtomicU64 = AtomicU64::new(0);
/// 대역 함수 호출 기록입니다(`read:<쪽>`, `hide`, `apply:<개수>`, `state:<책갈피 이름들>`, `save`).
/// 묶음 읽기는 열 때마다 하므로 기록하지 않습니다.
pub(crate) static CALLS: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// 호출을 기록합니다.
fn record(label: String) {
    CALLS.lock().unwrap_or_else(|p| p.into_inner()).push(label);
}

/// 호출 기록을 비우고 지금까지의 기록을 돌려줍니다.
pub(crate) fn take_calls() -> Vec<String> {
    std::mem::take(&mut *CALLS.lock().unwrap_or_else(|p| p.into_inner()))
}

/// 스위치를 기본값으로 되돌립니다.
pub(crate) fn reset() {
    FAIL_NEXT_SAVE.store(false, Ordering::SeqCst);
    EXCLUSIVE.store(false, Ordering::SeqCst);
    HIDE_ENABLED.store(true, Ordering::SeqCst);
    SAVE_DELAY_MS.store(0, Ordering::SeqCst);
    FAIL_SAVE_AT.store(0, Ordering::SeqCst);
    take_calls();
}

/// 주석의 문자열 값을 읽습니다. 키가 없으면 `None` 입니다.
fn get_string(b: &dyn PdfiumLibraryBindings, annot: FPDF_ANNOTATION, key: &str) -> Option<String> {
    unsafe {
        if b.FPDFAnnot_HasKey(annot, key) == 0 {
            return None;
        }
        let bytes = b.FPDFAnnot_GetStringValue(annot, key, std::ptr::null_mut(), 0);
        let mut units = vec![0_u16; (bytes as usize).div_ceil(2).max(1)];
        b.FPDFAnnot_GetStringValue(annot, key, units.as_mut_ptr(), bytes);
        let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
        Some(String::from_utf16_lossy(&units[..end]))
    }
}

/// 주석에 문자열 값을 씁니다.
fn set_string(b: &dyn PdfiumLibraryBindings, annot: FPDF_ANNOTATION, key: &str, value: &str) {
    let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe { b.FPDFAnnot_SetStringValue(annot, key, wide.as_ptr()) };
}

/// 대역 `read_page`: mPDF 주석은 저장해 둔 JSON 그대로, 남의 주석은 사각형만 읽습니다.
fn read_page(
    b: &dyn PdfiumLibraryBindings,
    _doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    index: u32,
) -> Result<Vec<Annotation>, CoreError> {
    record(format!("read:{index}"));
    let mut list = Vec::new();
    let count = unsafe { b.FPDFPage_GetAnnotCount(page) };
    for i in 0..count {
        let annot = unsafe { b.FPDFPage_GetAnnot(page, i) };
        if annot.is_null() {
            continue;
        }
        let item = match get_string(b, annot, KEY).and_then(|json| serde_json::from_str(&json).ok())
        {
            Some(ours) => ours,
            None => {
                let mut rect = FS_RECTF {
                    left: 0.0,
                    top: 0.0,
                    right: 0.0,
                    bottom: 0.0,
                };
                unsafe { b.FPDFAnnot_GetRect(annot, &mut rect) };
                Annotation {
                    // 실제 구현처럼 쪽 번호를 넣어 문서 전체에서 겹치지 않게 합니다.
                    id: get_string(b, annot, "NM")
                        .map(|nm| format!("foreign-{index}-nm-{nm}"))
                        .unwrap_or_else(|| format!("foreign-{index}-{i}")),
                    page: index,
                    kind: AnnotKind::Square,
                    rect: PdfRect {
                        left: rect.left,
                        bottom: rect.bottom,
                        right: rect.right,
                        top: rect.top,
                    },
                    quads: Vec::new(),
                    points: Vec::new(),
                    style: AnnotStyle {
                        color: "#ff0000".into(),
                        fill_color: None,
                        opacity: 1.0,
                        stroke_width: 1.0,
                        font_size: 0.0,
                    },
                    contents: String::new(),
                    text_lines: Vec::new(),
                    modified: String::new(),
                    foreign: true,
                }
            }
        };
        unsafe { b.FPDFPage_CloseAnnot(annot) };
        list.push(item);
    }
    Ok(list)
}

/// 대역 `hide_native`: mPDF 주석에 Hidden 플래그를 켭니다.
fn hide_native(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) -> Result<u32, CoreError> {
    record("hide".into());
    if !HIDE_ENABLED.load(Ordering::SeqCst) {
        return Ok(0);
    }
    let mut hidden = 0;
    let count = unsafe { b.FPDFPage_GetAnnotCount(page) };
    for i in 0..count {
        let annot = unsafe { b.FPDFPage_GetAnnot(page, i) };
        if annot.is_null() {
            continue;
        }
        unsafe {
            if b.FPDFAnnot_HasKey(annot, KEY) != 0 {
                let flags = b.FPDFAnnot_GetFlags(annot);
                b.FPDFAnnot_SetFlags(annot, flags | FLAG_HIDDEN);
                hidden += 1;
            }
            b.FPDFPage_CloseAnnot(annot);
        }
    }
    Ok(hidden)
}

/// 쪽에서 `/NM` 이 id 인 mPDF 주석의 순번을 찾습니다.
fn find(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE, id: &str) -> Option<c_int> {
    let count = unsafe { b.FPDFPage_GetAnnotCount(page) };
    (0..count).find(|&i| {
        let annot = unsafe { b.FPDFPage_GetAnnot(page, i) };
        if annot.is_null() {
            return false;
        }
        let ours = get_string(b, annot, KEY).is_some()
            && get_string(b, annot, "NM").as_deref() == Some(id);
        unsafe { b.FPDFPage_CloseAnnot(annot) };
        ours
    })
}

/// 쪽에 mPDF 주석 하나를 만듭니다.
fn create(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE, annotation: &Annotation) {
    unsafe {
        let annot = b.FPDFPage_CreateAnnot(page, ANNOT_SQUARE);
        if annot.is_null() {
            return;
        }
        let r = annotation.rect;
        let rect = FS_RECTF {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        };
        b.FPDFAnnot_SetRect(annot, &rect);
        b.FPDFAnnot_SetColor(annot, 0, 255, 0, 0, 255);
        set_string(b, annot, "NM", &annotation.id);
        let mut stored = annotation.clone();
        stored.foreign = false;
        set_string(b, annot, KEY, &serde_json::to_string(&stored).unwrap());
        b.FPDFPage_CloseAnnot(annot);
    }
}

/// 대역 `apply_ops`: 만들기·바꾸기(지우고 다시 만들기)·지우기를 순서대로 적용합니다.
fn apply_ops(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    ops: &[AnnotOp],
) -> Result<u32, CoreError> {
    record(format!("apply:{}", ops.len()));
    let mut applied = 0;
    for op in ops {
        let page_index = match op {
            AnnotOp::Create { annotation } | AnnotOp::Update { annotation } => annotation.page,
            AnnotOp::Delete { page, .. } => *page,
        };
        let page = unsafe { b.FPDF_LoadPage(doc, page_index as c_int) };
        if page.is_null() {
            continue;
        }
        match op {
            AnnotOp::Create { annotation } => {
                create(b, page, annotation);
                applied += 1;
            }
            AnnotOp::Update { annotation } => {
                if let Some(index) = find(b, page, &annotation.id) {
                    unsafe { b.FPDFPage_RemoveAnnot(page, index) };
                    create(b, page, annotation);
                    applied += 1;
                }
            }
            AnnotOp::Delete { id, .. } => {
                if let Some(index) = find(b, page, id) {
                    unsafe { b.FPDFPage_RemoveAnnot(page, index) };
                    applied += 1;
                }
            }
        }
        unsafe { b.FPDF_ClosePage(page) };
    }
    Ok(applied)
}

/// 첨부 이름을 읽습니다.
fn attachment_name(b: &dyn PdfiumLibraryBindings, attachment: FPDF_ATTACHMENT) -> String {
    let bytes = unsafe { b.FPDFAttachment_GetName(attachment, std::ptr::null_mut(), 0) };
    let mut units = vec![0_u16; (bytes as usize).div_ceil(2).max(1)];
    unsafe { b.FPDFAttachment_GetName(attachment, units.as_mut_ptr(), bytes) };
    let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
    String::from_utf16_lossy(&units[..end])
}

/// 묶음을 담은 첨부의 순번과 핸들을 찾습니다.
fn find_state(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
) -> Option<(c_int, FPDF_ATTACHMENT)> {
    (0..unsafe { b.FPDFDoc_GetAttachmentCount(doc) })
        .map(|index| (index, unsafe { b.FPDFDoc_GetAttachment(doc, index) }))
        .find(|&(_, attachment)| {
            !attachment.is_null() && attachment_name(b, attachment) == STATE_NAME
        })
}

/// 대역 `read_state`: 첨부의 JSON 을 그대로 읽습니다. 없거나 깨졌으면 `None` 입니다.
fn read_state(b: &dyn PdfiumLibraryBindings, doc: FPDF_DOCUMENT) -> Option<DocState> {
    let (_, attachment) = find_state(b, doc)?;
    let mut len: c_ulong = 0;
    unsafe { b.FPDFAttachment_GetFile(attachment, std::ptr::null_mut(), 0, &mut len) };
    let mut data = vec![0_u8; len as usize];
    let ok =
        unsafe { b.FPDFAttachment_GetFile(attachment, data.as_mut_ptr().cast(), len, &mut len) };
    (ok != 0)
        .then(|| serde_json::from_slice(&data).ok())
        .flatten()
}

/// 대역 `write_state`: 옛 첨부를 빼고 새로 넣습니다. 쪽 수 검사는 엔진의 몫이라 하지 않습니다.
fn write_state(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    state: &DocState,
) -> Result<(), CoreError> {
    let labels: Vec<&str> = state.bookmarks.iter().map(|m| m.label.as_str()).collect();
    record(format!("state:{}", labels.join(",")));
    if let Some((index, _)) = find_state(b, doc) {
        unsafe { b.FPDFDoc_DeleteAttachment(doc, index) };
    }
    let json = serde_json::to_vec(state).unwrap();
    let name: Vec<u16> = STATE_NAME
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let ok = unsafe {
        let attachment = b.FPDFDoc_AddAttachment(doc, name.as_ptr());
        !attachment.is_null()
            && b.FPDFAttachment_SetFile(
                attachment,
                doc,
                json.as_ptr().cast(),
                json.len() as c_ulong,
            ) != 0
    };
    if !ok {
        return Err(CoreError::Io(io::Error::other(
            "대역: 묶음을 쓰지 못했습니다",
        )));
    }
    Ok(())
}

/// PDFium 저장 출력을 메모리에 모으는 쓰기 구조체입니다.
#[repr(C)]
struct Sink {
    fw: FPDF_FILEWRITE,
    data: Vec<u8>,
}

/// PDFium `WriteBlock` 콜백: 받은 바이트를 모읍니다.
unsafe extern "C" fn write_block(
    this: *mut FPDF_FILEWRITE,
    data: *const c_void,
    size: c_ulong,
) -> c_int {
    let sink = unsafe { &mut *(this as *mut Sink) };
    let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) };
    sink.data.extend_from_slice(bytes);
    1
}

/// 대역 `save_document`: 원본을 새로 열어 변경을 적용하고 전체 저장한 뒤 임시 파일을 `target` 으로 바꿉니다.
fn save_document(
    pdfium: &Pdfium,
    source: &Path,
    target: &Path,
    mutate: Mutate<'_>,
) -> Result<SaveReport, CoreError> {
    record("save".into());
    let delay = SAVE_DELAY_MS.load(Ordering::SeqCst);
    if delay > 0 {
        std::thread::sleep(Duration::from_millis(delay));
    }
    if FAIL_NEXT_SAVE.swap(false, Ordering::SeqCst) {
        return Err(CoreError::Io(io::Error::other("대역 저장 실패")));
    }
    let at = FAIL_SAVE_AT.load(Ordering::SeqCst);
    if at > 0 {
        FAIL_SAVE_AT.store(at - 1, Ordering::SeqCst);
        if at == 1 {
            return Err(CoreError::Io(io::Error::other("대역 저장 실패(n번째)")));
        }
    }
    let b = pdfium.bindings();
    let raw = unsafe { b.FPDF_LoadDocument(&source.to_string_lossy(), None) };
    if raw.is_null() {
        return Err(CoreError::Io(io::Error::other(
            "대역: 원본을 열지 못했습니다",
        )));
    }
    let result = mutate(b, raw).and_then(|()| {
        let mut sink = Sink {
            fw: FPDF_FILEWRITE {
                version: 1,
                WriteBlock: Some(write_block),
            },
            data: Vec::new(),
        };
        let ok = unsafe { b.FPDF_SaveAsCopy(raw, &mut sink.fw, 0) };
        if ok == 0 {
            return Err(CoreError::Io(io::Error::other(
                "대역: FPDF_SaveAsCopy 실패",
            )));
        }
        Ok(sink.data)
    });
    unsafe { b.FPDF_CloseDocument(raw) };
    let data = result?;
    let temp = target.with_extension("fake-tmp");
    fs::write(&temp, &data)?;
    fs::rename(&temp, target)?;
    Ok(SaveReport {
        mode: SaveMode::Full,
        file_size: data.len() as u64,
        appended: 0,
    })
}

/// 대역 `needs_exclusive_target`: 스위치 값을 돌려줍니다.
fn needs_exclusive_target() -> bool {
    EXCLUSIVE.load(Ordering::SeqCst)
}

/// 대역 `text_box_font`
fn text_box_font() -> Result<TextBoxFont, CoreError> {
    Ok(TextBoxFont {
        family: "FakeSans".into(),
        line_height: 1.25,
    })
}
