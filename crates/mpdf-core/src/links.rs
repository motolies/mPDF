//! 쪽 안의 링크 주석을 읽습니다.
//!
//! `FPDFLink_Enumerate` 로 쪽의 링크 주석을 차례로 훑습니다. 대상은 책갈피(`outline.rs`)처럼 링크의
//! `/Dest` 를 먼저 보고, 없으면 `/A` 의 GoTo 동작에서 찾습니다(`FPDFLink_GetDest` 가 이 순서로 찾아 줍니다).
//! 다만 `FPDFLink_GetDest` 는 다른 파일로 가는 동작(GoToR·GoToE)의 대상도 돌려주는데, 그 쪽 번호는 이
//! 문서의 쪽이 아니므로 그런 동작이 달린 링크는 넣지 않습니다. URI 동작은 주소를 돌려줍니다.
//!
//! 대상이 없는 링크(없는 쪽, 지원하지 않는 동작, 빈 주소)는 목록에 넣지 않습니다. 영역은 PDF 사용자 공간
//! 그대로이며 좌표 변환은 프런트가 합니다. 손상된 문서에 대비해 쪽당 링크 수와 주소 길이에 상한을 둡니다.

use std::os::raw::{c_int, c_ulong};

use pdfium_render::prelude::{
    FPDF_ACTION, FPDF_BOOL, FPDF_DEST, FPDF_DOCUMENT, FPDF_LINK, FPDF_PAGE, FS_RECTF,
    PdfiumLibraryBindings,
};

use crate::types::{LinkTarget, PageLink, PdfPoint, PdfRect};

/// fpdf_doc.h `PDFACTION_REMOTEGOTO`: 다른 파일의 쪽으로 가는 동작입니다.
const PDFACTION_REMOTEGOTO: c_ulong = 2;
/// fpdf_doc.h `PDFACTION_URI`
const PDFACTION_URI: c_ulong = 3;
/// fpdf_doc.h `PDFACTION_EMBEDDEDGOTO`: 첨부 파일의 쪽으로 가는 동작입니다.
const PDFACTION_EMBEDDEDGOTO: c_ulong = 5;
/// 한 쪽에서 돌려줄 링크 수 상한입니다.
const MAX_LINKS: usize = 10_000;
/// 주소의 바이트 길이 상한입니다(끝의 NUL 포함). 넘으면 그 링크를 넣지 않습니다.
const MAX_URI_BYTES: c_ulong = 64 * 1024;

/// 쪽의 링크 목록을 읽습니다. 링크가 없으면 빈 목록입니다.
///
/// `doc` 은 `page` 를 불러온 문서 핸들이고 `page_count` 는 그 문서의 쪽 수입니다.
pub(crate) fn read(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    page_count: u32,
) -> Vec<PageLink> {
    let mut links = Vec::new();
    let mut start: c_int = 0;
    let mut link: FPDF_LINK = std::ptr::null_mut();
    while links.len() < MAX_LINKS
        && unsafe { bindings.FPDFLink_Enumerate(page, &mut start, &mut link) } != 0
    {
        if link.is_null() {
            continue;
        }
        let (Some(rect), Some(target)) = (
            annot_rect(bindings, link),
            target(bindings, doc, link, page_count),
        ) else {
            continue;
        };
        links.push(PageLink { rect, target });
    }
    links
}

/// 링크의 누를 수 있는 영역입니다. 꼭짓점 순서가 뒤집혀 있어도 좌<우, 하<상으로 맞춥니다.
fn annot_rect(bindings: &dyn PdfiumLibraryBindings, link: FPDF_LINK) -> Option<PdfRect> {
    let mut raw = FS_RECTF {
        left: 0.0,
        top: 0.0,
        right: 0.0,
        bottom: 0.0,
    };
    if unsafe { bindings.FPDFLink_GetAnnotRect(link, &mut raw) } == 0 {
        return None;
    }
    let values = [raw.left, raw.bottom, raw.right, raw.top];
    if !values.iter().all(|v| v.is_finite()) {
        return None;
    }
    Some(PdfRect {
        left: raw.left.min(raw.right),
        bottom: raw.bottom.min(raw.top),
        right: raw.left.max(raw.right),
        top: raw.bottom.max(raw.top),
    })
}

/// 링크가 가리키는 곳입니다. 대상이 없거나 지원하지 않는 동작이면 `None` 입니다.
fn target(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    link: FPDF_LINK,
    page_count: u32,
) -> Option<LinkTarget> {
    let action = unsafe { bindings.FPDFLink_GetAction(link) };
    let kind = (!action.is_null()).then(|| unsafe { bindings.FPDFAction_GetType(action) });
    if matches!(kind, Some(PDFACTION_REMOTEGOTO | PDFACTION_EMBEDDEDGOTO)) {
        return None;
    }
    let dest = unsafe { bindings.FPDFLink_GetDest(doc, link) };
    if !dest.is_null() {
        return page_target(bindings, doc, dest, page_count);
    }
    // 남은 경우는 GoTo 인데 대상을 찾지 못했거나(`PDFACTION_GOTO`), 실행·자바스크립트처럼 지원하지 않는
    // 동작이거나, 동작이 없는 링크입니다.
    match kind {
        Some(PDFACTION_URI) => uri(bindings, doc, action).map(|uri| LinkTarget::Uri { uri }),
        _ => None,
    }
}

/// 대상(`FPDF_DEST`)을 쪽 번호와 도착 위치로 바꿉니다. 쪽이 범위를 벗어나면 `None` 입니다.
///
/// 도착 위치는 `/XYZ left top zoom` 형식일 때만 얻습니다. `top` 이 없으면 쪽 맨 위로 보고 `point` 를
/// 비우고, `left` 만 없으면 0(쪽 왼쪽 끝 쪽)으로 채웁니다.
fn page_target(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    dest: FPDF_DEST,
    page_count: u32,
) -> Option<LinkTarget> {
    let index = unsafe { bindings.FPDFDest_GetDestPageIndex(doc, dest) };
    let page = u32::try_from(index)
        .ok()
        .filter(|&page| page < page_count)?;
    let (mut has_x, mut has_y, mut has_zoom): (FPDF_BOOL, FPDF_BOOL, FPDF_BOOL) = (0, 0, 0);
    let (mut x, mut y, mut zoom) = (0.0_f32, 0.0_f32, 0.0_f32);
    let located = unsafe {
        bindings.FPDFDest_GetLocationInPage(
            dest,
            &mut has_x,
            &mut has_y,
            &mut has_zoom,
            &mut x,
            &mut y,
            &mut zoom,
        )
    } != 0;
    let point = (located && has_y != 0 && y.is_finite()).then(|| PdfPoint {
        x: if has_x != 0 && x.is_finite() { x } else { 0.0 },
        y,
    });
    Some(LinkTarget::Page { page, point })
}

/// URI 동작의 주소입니다. 비었거나 너무 길면 `None` 입니다.
///
/// PDFium 은 NUL 로 끝나는 바이트열을 주며 UTF-8 이 아닐 수도 있어, 잘못된 바이트는 대체 문자로 바꿉니다
/// (화면이 열기 전에 주소를 보여 주고 확인을 받습니다).
fn uri(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    action: FPDF_ACTION,
) -> Option<String> {
    let needed = unsafe { bindings.FPDFAction_GetURIPath(doc, action, std::ptr::null_mut(), 0) };
    if needed <= 1 || needed > MAX_URI_BYTES {
        return None;
    }
    let mut bytes = vec![0_u8; needed as usize];
    let written =
        unsafe { bindings.FPDFAction_GetURIPath(doc, action, bytes.as_mut_ptr().cast(), needed) };
    let len = (written as usize).min(bytes.len());
    let end = bytes[..len].iter().position(|&b| b == 0).unwrap_or(len);
    let text = String::from_utf8_lossy(&bytes[..end]).trim().to_owned();
    (!text.is_empty()).then_some(text)
}
