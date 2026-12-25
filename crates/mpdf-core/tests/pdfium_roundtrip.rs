//! 개발용 PDFium 바이너리로 문서 생성·저장·재열기가 되는지 확인하는 통합 테스트입니다.
//! `scripts/fetch-pdfium.sh` 로 `src-tauri/libs/` 를 먼저 채워야 합니다.

use std::path::Path;

use mpdf_core::{PdfiumLibrary, dev_library_path};
use pdfium_render::prelude::PdfPagePaperSize;

/// 1쪽짜리 PDF 를 만들어 임시 파일에 저장한 뒤 다시 열어 페이지 수가 1인지 확인합니다.
/// 바인딩은 프로세스당 한 번만 가능하므로 이 파일에는 테스트를 하나만 둡니다.
#[test]
fn creates_saves_and_reopens_single_page_pdf() {
    let libs_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs");
    let library_path = dev_library_path(&libs_dir).expect("지원 플랫폼이어야 합니다");
    let library = PdfiumLibrary::bind(&library_path).expect("PDFium 바인딩에 성공해야 합니다");
    let pdfium = library.pdfium();

    let temp_dir = tempfile::tempdir().expect("임시 디렉터리를 만들 수 있어야 합니다");
    let pdf_path = temp_dir.path().join("one-page.pdf");

    {
        let mut document = pdfium
            .create_new_pdf()
            .expect("새 문서를 만들 수 있어야 합니다");
        document
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::a4())
            .expect("페이지를 추가할 수 있어야 합니다");
        document
            .save_to_file(&pdf_path)
            .expect("문서를 저장할 수 있어야 합니다");
    }

    let reopened = pdfium
        .load_pdf_from_file(&pdf_path, None)
        .expect("저장한 문서를 다시 열 수 있어야 합니다");
    assert_eq!(reopened.pages().len(), 1);
    assert!(!library.api_version().is_empty());
}
