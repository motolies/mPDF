//! 워커가 쓰는 주석·문서 상태·저장 모듈 함수 묶음입니다.
//!
//! 엔진은 `annot`·`doc_state`·`save` 모듈을 이 묶음을 거쳐서만 부릅니다. 앱은 실제 구현([`AnnotBackend::REAL`])을
//! 쓰고, 엔진 단위 테스트는 같은 계약을 지키는 대역으로 바꿔 엔진 쪽 순서·상태만 검증합니다.

use std::path::Path;

use pdfium_render::prelude::{FPDF_DOCUMENT, FPDF_PAGE, Pdfium, PdfiumLibraryBindings};

use crate::CoreError;
use crate::save::{Mutate, SaveReport};
use crate::types::{AnnotOp, Annotation, DocState, TextBoxFont};
use crate::{annot, doc_state, save};

/// `annot::read_page` 와 같은 모양의 함수입니다.
pub(crate) type ReadPage = fn(
    &dyn PdfiumLibraryBindings,
    FPDF_DOCUMENT,
    FPDF_PAGE,
    u32,
) -> Result<Vec<Annotation>, CoreError>;
/// `annot::hide_native` 와 같은 모양의 함수입니다.
pub(crate) type HideNative = fn(&dyn PdfiumLibraryBindings, FPDF_PAGE) -> Result<u32, CoreError>;
/// `annot::apply_ops` 와 같은 모양의 함수입니다.
pub(crate) type ApplyOps =
    fn(&dyn PdfiumLibraryBindings, FPDF_DOCUMENT, &[AnnotOp]) -> Result<u32, CoreError>;
/// `save::save_document` 와 같은 모양의 함수입니다.
pub(crate) type SaveDocument =
    for<'m> fn(&Pdfium, &Path, &Path, Mutate<'m>) -> Result<SaveReport, CoreError>;

/// `doc_state::read_state` 와 같은 모양의 함수입니다.
pub(crate) type ReadState = fn(&dyn PdfiumLibraryBindings, FPDF_DOCUMENT) -> Option<DocState>;
/// `doc_state::write_state` 와 같은 모양의 함수입니다.
pub(crate) type WriteState =
    fn(&dyn PdfiumLibraryBindings, FPDF_DOCUMENT, &DocState) -> Result<(), CoreError>;

/// 주석·문서 상태·저장 모듈 함수 묶음입니다.
#[derive(Clone, Copy)]
pub(crate) struct AnnotBackend {
    pub read_page: ReadPage,
    pub hide_native: HideNative,
    pub apply_ops: ApplyOps,
    pub read_state: ReadState,
    pub write_state: WriteState,
    pub save_document: SaveDocument,
    pub needs_exclusive_target: fn() -> bool,
    pub text_box_font: fn() -> Result<TextBoxFont, CoreError>,
}

impl AnnotBackend {
    /// 실제 `annot`·`doc_state`·`save` 모듈 구현입니다.
    pub(crate) const REAL: Self = Self {
        read_page: annot::read_page,
        hide_native: annot::hide_native,
        apply_ops: annot::apply_ops,
        read_state: doc_state::read_state,
        write_state: doc_state::write_state,
        save_document: save::save_document,
        needs_exclusive_target: save::needs_exclusive_target,
        text_box_font: annot::text_box_font,
    };
}
