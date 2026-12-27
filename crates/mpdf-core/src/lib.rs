//! mPDF PDF 엔진 코어입니다.
//!
//! PDFium 동적 라이브러리의 경로 해석과 바인딩, 그리고 PDFium 전용 워커 스레드(`Engine`)를
//! 담당하며 Tauri에 의존하지 않습니다. 앱 셸(`src-tauri`)은 이 크레이트를 통해서만 PDFium을 사용합니다.

mod annot;
mod annot_backend;
mod doc_state;
mod document;
mod engine;
mod engine_annot;
mod engine_pages;
mod error;
mod journal;
mod library;
mod links;
mod ocr_copy;
mod ocr_font;
mod outline;
mod page_cache;
mod pages;
mod queue;
mod render;
mod save;
pub mod scan_pdf;
mod text;
mod thumb_cache;
pub mod types;
mod worker;

#[cfg(test)]
mod engine_annot_tests;
#[cfg(test)]
mod engine_pages_tests;
#[cfg(test)]
mod engine_reading_tests;
#[cfg(test)]
mod engine_tests;
#[cfg(test)]
mod fake_annot;
#[cfg(test)]
mod measure;
#[cfg(test)]
mod test_pdf;

pub use engine::Engine;
pub use error::{CoreError, ErrorKind};
pub use library::{PdfiumLibrary, dev_library_path, library_file_name, platform_library_subpath};
