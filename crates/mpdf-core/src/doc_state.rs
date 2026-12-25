//! PDF 안에 담는 문서 상태 묶음([`DocState`])을 읽고 쓰는 자리입니다.
//!
//! 형식: 첨부 파일(embedded file) `mpdf-state.json` 하나에 `{"v":1,"bookmarks":[…],"bookPageStart":…,"view":…}`
//! 를 담습니다. `v` 는 이 모듈에서만 붙이고 뗍니다. 압축은 PDFium 이 저장할 때 합니다(Flate).
//!
//! 계약:
//! - 읽기는 보기용 핸들에서(열 때, 저장·쪽 편집 뒤 다시 열 때), 쓰기는 저장 전용 핸들에서만 부릅니다.
//!   보기용 핸들에는 쓰지 않습니다.
//! - `annot` 모듈처럼 PDFium 워커 스레드에서만 부릅니다.
//! - 읽지 못하는 묶음(모르는 `v`, 깨진 JSON, 상한 초과)은 "없음"으로 봅니다. 묶음 때문에 문서 열기가
//!   실패하면 안 되기 때문입니다. 읽은 값을 쪽 수에 맞추는 일은 부르는 쪽(`worker::opened_info`)이 합니다.
//! - 쓰지 못하면 반드시 오류입니다. 저장 전체가 멈춰야 파일·미저장 변경·저널이 그대로 남습니다.
//!
//! PDFium 의 특이 동작과 그래서 지키는 규칙(실험: `spikes/docstate/results/README.md`):
//! - 저장 핸들에서 읽은 객체는 바뀌지 않아도 증분에 다시 쓰입니다. 그래서 쓰기 전에 옛 내용을 읽어 비교하지
//!   않습니다.
//! - 한 저장에서 두 번 쓰면 버려진 첫 스트림도 파일에 남습니다. 저장마다 마지막 묶음 하나만 씁니다
//!   (`engine_annot::split_edits`).
//! - 갱신은 `FPDFAttachment_SetFile` 로 내용만 덮어씁니다. 지우고 다시 더하면 버려진 파일 사양이 남습니다.
//! - 첨부를 찾을 때 얻는 이름은 파일 사양의 이름인데, 더할 때의 중복 판정은 이름 트리의 키로 합니다. 키는
//!   `mpdf-state.json` 인데 파일 이름이 다른 첨부가 있으면 찾지도 더하지도 못합니다. 남의 첨부를 지우지 않고
//!   저장 실패로 알립니다.

use std::io;
use std::os::raw::{c_ulong, c_void};

use pdfium_render::prelude::{FPDF_ATTACHMENT, FPDF_DOCUMENT, PdfiumLibraryBindings};
use serde::{Deserialize, Serialize};

use crate::CoreError;
use crate::types::DocState;

/// 묶음을 담는 첨부 파일의 이름입니다.
const ATTACHMENT_NAME: &str = "mpdf-state.json";

/// 묶음 JSON 의 최대 크기입니다. 넘으면 읽지 않으므로 쓰지도 않습니다.
const MAX_LEN: usize = 1024 * 1024;

/// 형식 버전입니다. 형식이 바뀌면 올리고, 다른 버전은 읽지 않습니다.
const FORMAT_VERSION: u32 = 1;

/// 파일 안 JSON 의 모양입니다. 묶음의 필드에 버전을 더해 한 층으로 폅니다.
#[derive(Serialize, Deserialize)]
struct Versioned<S> {
    v: u32,
    #[serde(flatten)]
    state: S,
}

/// 파일에 든 묶음을 읽습니다. 없거나 해석하지 못하면 `None` 입니다.
pub(crate) fn read_state(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
) -> Option<DocState> {
    decode(&read_attachment(bindings, doc, ATTACHMENT_NAME, MAX_LEN)?)
}

/// 묶음을 문서에 기록합니다(이미 있으면 내용만 바꿈). 저장마다 한 번만 부릅니다.
///
/// 실패하면 핸들에 변경이 일부 남을 수 있으므로 호출자는 저장을 멈춰야 합니다.
pub(crate) fn write_state(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    state: &DocState,
) -> Result<(), CoreError> {
    write_attachment(bindings, doc, ATTACHMENT_NAME, &encode(state)?)
}

/// 묶음을 파일에 담을 JSON 으로 만듭니다. 다시 읽지 못할 크기면 거절합니다.
fn encode(state: &DocState) -> Result<Vec<u8>, CoreError> {
    let json = serde_json::to_vec(&Versioned {
        v: FORMAT_VERSION,
        state,
    })
    .map_err(io::Error::other)?;
    if json.len() > MAX_LEN {
        return Err(CoreError::InvalidArgument(format!(
            "책갈피 정보가 너무 커서 PDF 에 저장할 수 없습니다: {} 바이트(최대 {MAX_LEN})",
            json.len()
        )));
    }
    Ok(json)
}

/// 파일에서 읽은 JSON 을 해석합니다. 모르는 버전이거나 모양이 다르면 `None` 입니다.
fn decode(json: &[u8]) -> Option<DocState> {
    let Versioned { v, state } = serde_json::from_slice(json).ok()?;
    (v == FORMAT_VERSION).then_some(state)
}

/// 이름이 `name` 인 첨부의 내용을 읽습니다.
///
/// 없거나, 읽지 못했거나, 비었거나, `max_len` 바이트를 넘으면 `None` 입니다. `max_len` 은 돌려주는 크기만
/// 제한합니다(압축을 푸는 PDFium 내부 메모리는 막지 못하는 것으로 봅니다).
fn read_attachment(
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
fn write_attachment(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    name: &str,
    bytes: &[u8],
) -> Result<(), CoreError> {
    if bytes.is_empty() {
        return Err(failed(format!("첨부 {name} 에 쓸 내용이 비었습니다")));
    }
    let len = c_ulong::try_from(bytes.len()).map_err(|_| {
        failed(format!(
            "첨부 {name} 이 너무 큽니다: {} 바이트",
            bytes.len()
        ))
    })?;
    let attachment = match find_attachment(bindings, doc, name) {
        Some(found) => found,
        None => {
            // SAFETY: doc 은 열려 있는 문서입니다.
            let added = unsafe { bindings.FPDFDoc_AddAttachment_str(doc, name) };
            if added.is_null() {
                return Err(failed(format!(
                    "첨부 {name} 을 PDF 에 더하지 못했습니다. 다른 프로그램이 같은 이름({name})으로 등록한 \
                     다른 첨부가 있을 수 있습니다"
                )));
            }
            added
        }
    };
    // SAFETY: bytes 는 호출 동안 살아 있고 PDFium 은 내용을 복사합니다.
    let ok = unsafe {
        bindings.FPDFAttachment_SetFile(attachment, doc, bytes.as_ptr().cast::<c_void>(), len)
    };
    if ok == 0 {
        return Err(failed(format!("첨부 {name} 의 내용을 쓰지 못했습니다")));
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

/// PDFium 이 첨부를 쓰지 못했을 때의 오류입니다(종류는 `ErrorKind::Other`).
fn failed(reason: String) -> CoreError {
    CoreError::Io(io::Error::other(reason))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{Bookmark, StateView};

    /// 모든 필드를 채운 묶음입니다.
    fn state() -> DocState {
        DocState {
            bookmarks: vec![Bookmark {
                page: 12,
                label: "3장 \"표\"".into(),
                created_at: 1_766_600_000_000,
            }],
            book_page_start: Some(14),
            view: Some(StateView {
                page: 120,
                page_offset: 0.25,
                saved_at: 1_766_600_000_001,
            }),
        }
    }

    /// 파일 안 JSON 은 버전과 묶음의 필드가 한 층에 있고, 다시 읽으면 같은 값입니다.
    #[test]
    fn json_is_flat_with_version_and_round_trips() {
        let json = encode(&state()).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&json).unwrap(),
            serde_json::json!({
                "v": 1,
                "bookmarks": [{ "page": 12, "label": "3장 \"표\"", "createdAt": 1_766_600_000_000_u64 }],
                "bookPageStart": 14,
                "view": { "page": 120, "pageOffset": 0.25, "savedAt": 1_766_600_000_001_u64 },
            })
        );
        assert_eq!(decode(&json), Some(state()));
        let empty = DocState::default();
        assert_eq!(decode(&encode(&empty).unwrap()), Some(empty));
    }

    /// 빠진 필드는 빈 값으로, 모르는 필드는 무시하고, 정수로 적힌 위치도 읽습니다.
    #[test]
    fn decode_accepts_missing_and_extra_fields() {
        assert_eq!(decode(br#"{"v":1}"#), Some(DocState::default()));
        let json = br#"{"v":1,"later":[1],"view":{"page":3,"pageOffset":1,"savedAt":7}}"#;
        let view = decode(json).unwrap().view.unwrap();
        assert_eq!((view.page, view.page_offset, view.saved_at), (3, 1.0, 7));
    }

    /// 모르는 버전, 버전 없음, 깨진 JSON, 모양이 다른 값은 없는 것으로 봅니다.
    #[test]
    fn decode_rejects_unknown_or_broken_json() {
        for bad in [
            r#"{"v":2,"bookmarks":[]}"#,
            r#"{"bookmarks":[]}"#,
            r#"{"v":1,"bookmarks":["#,
            r#"{"v":1,"bookmarks":[{"page":-1,"label":"","createdAt":0}]}"#,
            r#"{"v":"1"}"#,
            "[]",
            "",
        ] {
            assert_eq!(decode(bad.as_bytes()), None, "{bad:?}");
        }
    }

    /// 다시 읽지 못할 크기의 묶음은 쓰기 전에 거절합니다.
    #[test]
    fn encode_rejects_what_could_not_be_read_back() {
        let mut big = state();
        big.bookmarks[0].label = "가".repeat(MAX_LEN / 3);
        assert!(matches!(encode(&big), Err(CoreError::InvalidArgument(_))));
        big.bookmarks[0].label = "가".repeat(MAX_LEN / 3 - 200);
        assert_eq!(decode(&encode(&big).unwrap()), Some(big));
    }
}
