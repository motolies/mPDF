//! `mpdf-core` 대역 크레이트입니다.
//!
//! 저장 모듈과 시험 도우미(`tests/save_support`)가 쓰는 항목만 내보냅니다. 오류 타입과 PDFium 바인딩은
//! 실제 소스를 그대로 포함하고, 다른 작업자가 고치고 있는 나머지 크레이트에는 의존하지 않습니다.

#[path = "../../../../crates/mpdf-core/src/error.rs"]
mod error;
#[path = "../../../../crates/mpdf-core/src/library.rs"]
mod library;

pub use error::{CoreError, ErrorKind};
pub use library::{PdfiumLibrary, dev_library_path};

/// 저장 모듈이 쓰는 타입입니다.
pub mod types {
    /// 저장 방식입니다(실제 `types.rs` 의 `SaveMode` 와 같은 변형).
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum SaveMode {
        Incremental,
        Full,
    }
}
