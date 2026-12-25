//! PDF 첨부 파일(embedded file) 하나를 이름으로 읽고 씁니다.
//!
//! 지켜야 할 규칙(실험 근거는 `spikes/docstate/results/README.md`):
//! - 두 함수 모두 PDFium 을 쓰는 스레드에서만 부릅니다. 문서 핸들을 닫지 않습니다.
//! - `write_attachment` 는 저장 전용 핸들에서 부릅니다. 같은 핸들에서 `read_attachment` 를 부르지
//!   않습니다(PDFium 이 읽어 들인 옛 첨부 스트림을 증분에 다시 씁니다).
//! - 한 번의 저장에서 한 번만 씁니다. 여러 번 쓰면 버려진 스트림도 파일에 남습니다.

use std::os::raw::{c_ulong, c_void};

use pdfium_render::prelude::{FPDF_ATTACHMENT, FPDF_DOCUMENT, PdfiumLibraryBindings};

/// 이름이 `name` 인 첨부의 내용을 읽습니다.
///
/// 없거나, 읽지 못했거나, 비었거나, `max_len` 바이트를 넘으면 `None` 입니다.
pub(crate) fn read_attachment(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    name: &str,
    max_len: usize,
) -> Option<Vec<u8>> {
    let attachment = find_attachment(bindings, doc, name)?;
    let mut needed: c_ulong = 0;
    // SAFETY: attachment 는 열려 있는 doc 에서 얻었습니다. 버퍼 없이 부르면 길이만 돌려줍니다.
    let ok = unsafe {
        bindings.FPDFAttachment_GetFile(attachment, std::ptr::null_mut(), 0, &mut needed)
    };
    let len = usize::try_from(needed).ok()?;
    if ok == 0 || len == 0 || len > max_len {
        return None;
    }
    let mut buffer = vec![0_u8; len];
    let mut written: c_ulong = 0;
    // SAFETY: buffer 는 needed 바이트를 쓸 수 있습니다.
    let ok = unsafe {
        bindings.FPDFAttachment_GetFile(
            attachment,
            buffer.as_mut_ptr().cast::<c_void>(),
            needed,
            &mut written,
        )
    };
    (ok != 0 && written == needed).then_some(buffer)
}

/// 이름이 `name` 인 첨부의 내용을 `bytes` 로 씁니다. 이미 있으면 내용만 갈아 끼우고 없으면 더합니다.
///
/// 실패하면 문서 핸들에 변경이 일부 남을 수 있으므로 호출자는 저장을 멈춰야 합니다.
pub(crate) fn write_attachment(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    name: &str,
    bytes: &[u8],
) -> Result<(), String> {
    if bytes.is_empty() {
        return Err(format!("첨부 {name} 에 쓸 내용이 비었습니다"));
    }
    let len = c_ulong::try_from(bytes.len())
        .map_err(|_| format!("첨부 {name} 이 너무 큽니다: {} 바이트", bytes.len()))?;
    let attachment = match find_attachment(bindings, doc, name) {
        Some(found) => found,
        None => {
            // SAFETY: doc 은 열려 있는 문서입니다.
            let added = unsafe { bindings.FPDFDoc_AddAttachment_str(doc, name) };
            if added.is_null() {
                return Err(format!("첨부 {name} 을 더하지 못했습니다"));
            }
            added
        }
    };
    // SAFETY: bytes 는 호출 동안 살아 있고 PDFium 은 내용을 복사합니다.
    let ok = unsafe {
        bindings.FPDFAttachment_SetFile(attachment, doc, bytes.as_ptr().cast::<c_void>(), len)
    };
    if ok == 0 {
        return Err(format!("첨부 {name} 의 내용을 쓰지 못했습니다"));
    }
    Ok(())
}

/// 이름이 `name` 인 첫 첨부를 찾습니다. 핸들은 문서가 열려 있는 동안만 유효합니다.
fn find_attachment(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    name: &str,
) -> Option<FPDF_ATTACHMENT> {
    // SAFETY: doc 은 열려 있는 문서이고 번호는 개수 안입니다.
    let count = unsafe { bindings.FPDFDoc_GetAttachmentCount(doc) };
    (0..count)
        .map(|index| unsafe { bindings.FPDFDoc_GetAttachment(doc, index) })
        .find(|&attachment| {
            !attachment.is_null() && attachment_name(bindings, attachment).as_deref() == Some(name)
        })
}

/// 첨부의 파일 이름입니다. 이름이 없으면 `None` 입니다.
fn attachment_name(
    bindings: &dyn PdfiumLibraryBindings,
    attachment: FPDF_ATTACHMENT,
) -> Option<String> {
    // SAFETY: 버퍼 없이 부르면 필요한 바이트 수(끝의 0 포함)만 돌려줍니다.
    let needed = unsafe { bindings.FPDFAttachment_GetName(attachment, std::ptr::null_mut(), 0) };
    let units = usize::try_from(needed).ok()? / 2;
    if units <= 1 {
        return None;
    }
    let mut buffer = vec![0_u16; units];
    // SAFETY: buffer 는 needed 바이트를 쓸 수 있습니다.
    unsafe { bindings.FPDFAttachment_GetName(attachment, buffer.as_mut_ptr(), needed) };
    Some(String::from_utf16_lossy(&buffer[..units - 1]))
}
