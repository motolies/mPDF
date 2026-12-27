//! PDF 표준 주석을 읽고 쓰는 모듈입니다(M2, 주석 트랙 소유).
//!
//! 이 파일의 `pub(crate)` 함수 시그니처는 엔진 트랙(`engine_annot.rs`, `worker.rs`)과 맺은 계약입니다.
//! 본문과 하위 모듈은 자유롭게 구성하되 시그니처를 바꿔야 하면 팀장에게 먼저 알립니다.
//!
//! 규칙(M0 주석 스파이크 `spikes/annot` 에서 확인):
//! - 주석은 저수준 `FPDFAnnot_*` 바인딩으로만 다룹니다. pdfium-render 고수준 주석 API 는 쓰지 않습니다
//!   (외형 스트림이 있는 주석에서 SIGSEGV).
//! - 모든 함수는 PDFium 워커 스레드에서만 부릅니다. 넘겨받은 문서·쪽 핸들을 닫지 않습니다.
//! - mPDF 가 만든 주석은 `/NM`(식별자)과 `/MPDFKind`(종류) 키로 구분합니다. 이 키가 없으면 남의 주석입니다.
//!
//! 이 모듈은 `crate::CoreError` 와 `crate::types` 외의 크레이트 내부에 의존하지 않습니다.
//! 주석 테스트(`tests/annot.rs`)가 PDFium 을 따로 바인딩하는 별도 프로세스에서 이 모듈을 `#[path]` 로
//! 포함해 시험하기 때문입니다(PDFium 바인딩은 프로세스당 한 번).
//!
//! 종류별 기록 방식은 `write.rs`, 키 이름·봉인은 `keys.rs`, 외형은 `appearance.rs`, 글꼴은 `font.rs`,
//! 프런트와 같아야 하는 모양 수치는 `geometry.rs`(프런트 TS 와 대조하는 테스트 포함)를 봅니다.

mod appearance;
mod ffi;
pub(crate) mod font;
mod geometry;
mod keys;
mod read;
mod write;

use pdfium_render::prelude::{FPDF_DOCUMENT, FPDF_PAGE, PdfiumLibraryBindings};

use crate::CoreError;
use crate::types::{AnnotOp, Annotation, TextBoxFont};

/// 한 쪽의 주석을 모두 읽습니다. 남의 주석은 `foreign = true` 로 돌려줍니다.
///
/// 읽기만 하고 쪽을 바꾸지 않습니다. 우리 주석은 저장할 때 넣어 둔 키에서 원래 값을 복원합니다
/// (선·화살표의 끝점, 텍스트 박스의 원문·줄 목록·모양 등).
/// 다른 프로그램이 표준 키(위치·외형·`/CA`·`/Border`·`/Contents`)를 고쳤으면 봉인(`/MPDFSeal`)과 대조해
/// 바뀐 필드만 표준 키에서 읽습니다. 종류는 `/MPDFKind` 를 따릅니다.
pub(crate) fn read_page(
    bindings: &dyn PdfiumLibraryBindings,
    _doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    page_index: u32,
) -> Result<Vec<Annotation>, CoreError> {
    Ok(read::read_page(bindings, page, page_index))
}

/// 보기용 핸들의 쪽에서 mPDF 가 만든 주석이 그려지지 않게 합니다. 숨긴 개수를 돌려줍니다.
///
/// 보기용 핸들은 저장에 쓰지 않으므로 메모리 안의 쪽만 바꿉니다. 같은 쪽에 여러 번 불러도 됩니다.
/// 반드시 `read_page` 로 읽은 뒤에 부릅니다(숨긴 뒤에는 읽은 결과가 달라질 수 있습니다).
///
/// 구현: 숨김 플래그(`/F` 의 Hidden 비트)를 켭니다. PDFium 은 이 플래그가 켜진 주석을 렌더하지 않습니다.
pub(crate) fn hide_native(
    bindings: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
) -> Result<u32, CoreError> {
    Ok(read::hide_native(bindings, page))
}

/// 저장 전용 핸들에 미저장 연산을 순서대로 적용합니다. 실제로 바뀐 주석 수를 돌려줍니다.
///
/// - 필요한 쪽을 스스로 열고 닫습니다.
/// - 같은 id 에 대한 연산은 마지막 결과만 남도록 정리해도 됩니다(만들었다 지운 주석은 기록하지 않음).
/// - 기록한 주석은 다른 뷰어에서 보이도록 외형 스트림을 갖춰야 합니다.
/// - 같은 쪽에 있는 남의 주석은 저장 전과 같은 상태로 남겨야 합니다(외형 스트림이 없던 주석에
///   PDFium 이 끼워 넣은 것은 되돌립니다).
/// - 없는 id 를 고치거나 지우는 연산, 남의 주석을 건드리는 연산은 건너뜁니다.
///
/// 구현: 형광펜·영역 강조를 뺀 종류는 외형을 직접 씁니다(렌더하지 않음). 형광펜·영역 강조는 곱하기
/// 혼합 외형을 PDFium 생성기로 만들기 위해 그 쪽만 8×8 로 렌더합니다. 이때 외형 없는 다른 주석은
/// 숨김 플래그로 잠시 가리고, 가릴 수 없는 남의 주석(`/F` 없음)이 있으면 렌더 대신 Normal 혼합 외형을
/// 직접 씁니다. 외형이 확정된 뒤 봉인(`/MPDFSeal`)을 남깁니다.
/// 위치 값이 빠진 주석(끝점 없는 선 등)은 `InvalidArgument` 로 거절합니다.
pub(crate) fn apply_ops(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    ops: &[AnnotOp],
) -> Result<u32, CoreError> {
    write::apply_ops(bindings, doc, ops)
}

/// 쪽의 우리 주석마다 다른 프로그램이 바꾼 필드 이름을 돌려줍니다(시험·진단용, 계약 밖).
///
/// 기록할 때 남긴 봉인(`/MPDFSeal`)과 현재 표준 키를 대조한 결과입니다. 빈 목록이면 손대지 않은 것입니다.
#[cfg(test)]
#[allow(dead_code)]
pub(crate) fn external_changes(
    bindings: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
) -> Vec<(String, Vec<&'static str>)> {
    read::external_changes(bindings, page)
}

/// 텍스트 박스에 쓰는 글꼴 정보를 돌려줍니다. 글꼴 파일을 찾지 못하면 오류입니다.
pub(crate) fn text_box_font() -> Result<TextBoxFont, CoreError> {
    font::text_box_font()
}
