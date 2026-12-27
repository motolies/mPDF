use std::io;
use std::path::PathBuf;

use pdfium_render::prelude::{PdfiumError, PdfiumInternalError};
use serde::Serialize;

/// mpdf-core 가 반환하는 오류입니다.
#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    /// 사전 빌드 PDFium 을 준비하지 않은 OS·아키텍처에서 실행했습니다.
    #[error("지원하지 않는 플랫폼입니다: {os}-{arch}")]
    UnsupportedPlatform {
        os: &'static str,
        arch: &'static str,
    },

    /// 지정한 경로에 PDFium 동적 라이브러리 파일이 없습니다.
    #[error("PDFium 라이브러리 파일이 없습니다: {}", .0.display())]
    LibraryNotFound(PathBuf),

    /// PDFium 바인딩·호출 중 pdfium-render 가 오류를 반환했습니다.
    /// pdfium-render 의 `Display` 는 여러 줄 디버그 형식(`{:#?}`)이라 한 줄 디버그 형식으로 씁니다.
    #[error("PDFium 오류: {0:?}")]
    Pdfium(#[from] PdfiumError),

    /// 파일을 읽거나 쓰는 중 입출력 오류가 났습니다.
    #[error("입출력 오류: {0}")]
    Io(#[from] std::io::Error),

    /// 없는 문서 세션 번호입니다(이미 닫았거나 연 적이 없습니다).
    #[error("열려 있지 않은 문서입니다: {0}")]
    UnknownDocument(u32),

    /// 쪽 번호가 문서 범위를 벗어났습니다.
    #[error("쪽 번호가 범위를 벗어났습니다: {page} (전체 {page_count}쪽)")]
    PageOutOfRange { page: u32, page_count: u32 },

    /// 요청이 처리되기 전에 취소됐습니다. 프런트의 `CANCELLED` 상수와 같은 문자열입니다.
    #[error("cancelled")]
    Cancelled,

    /// 워커 스레드가 종료돼 요청을 처리할 수 없습니다.
    #[error("PDFium 워커가 종료됐습니다")]
    WorkerGone,

    /// 배율·타일 크기·좌표처럼 요청 값이 허용 범위를 벗어났습니다.
    #[error("잘못된 요청 값입니다: {0}")]
    InvalidArgument(String),

    /// 문서를 연 뒤(또는 마지막 저장 뒤) 다른 프로그램이 파일을 바꿔 제자리 저장을 하지 않았습니다.
    /// 미저장 연산과 저널은 그대로 남습니다. 다른 이름으로 저장은 할 수 있습니다.
    #[error("파일이 다른 프로그램에서 변경되어 저장할 수 없습니다. 다른 이름으로 저장하세요.")]
    FileChanged,

    /// 다른 프로그램이 파일의 쪽 구성(쪽 수·쪽 크기)을 바꾸었거나 파일이 없어져, 다른 이름으로
    /// 저장도 하지 않았습니다. 편집한 쪽과 저장할 쪽이 달라 주석이 엉뚱한 곳에 기록되기 때문입니다.
    #[error(
        "파일이 다른 프로그램에서 변경되어 쪽 구성이 달라졌으므로 저장할 수 없습니다. 파일을 다시 열어 주세요."
    )]
    FileStructureChanged,

    /// 다른 이름으로 저장할 대상이 다른 탭(다른 세션)에서 열려 있는 파일이라 저장하지 않았습니다.
    /// 그 세션의 보기용 핸들 밑에서 파일이 바뀌기 때문입니다.
    #[error("다른 탭에서 열려 있는 파일에는 저장할 수 없습니다.")]
    TargetOpenElsewhere,

    /// 이 운영체제에서는 지원하지 않는 기능입니다(예: 글자 인식). 값은 무엇을 지원하지 않는지 적은 문구입니다.
    #[error("지원하지 않는 기능입니다: {0}")]
    Unsupported(String),
}

impl CoreError {
    /// 화면이 사용자 문구를 고를 때 쓰는 오류 종류를 돌려줍니다.
    ///
    /// 변형을 더하면 여기서 컴파일 오류가 나도록 와일드카드를 쓰지 않습니다(새 오류의 종류를 반드시 정함).
    pub fn kind(&self) -> ErrorKind {
        match self {
            Self::UnsupportedPlatform { .. } | Self::LibraryNotFound(_) | Self::WorkerGone => {
                ErrorKind::EngineUnavailable
            }
            Self::Pdfium(error) => ErrorKind::of_pdfium(error),
            Self::Io(error) => ErrorKind::of_io(error),
            Self::FileChanged => ErrorKind::FileChanged,
            Self::FileStructureChanged => ErrorKind::FileStructureChanged,
            Self::TargetOpenElsewhere => ErrorKind::TargetOpenElsewhere,
            Self::Cancelled => ErrorKind::Cancelled,
            Self::Unsupported(_) => ErrorKind::Unsupported,
            Self::UnknownDocument(_) | Self::PageOutOfRange { .. } | Self::InvalidArgument(_) => {
                ErrorKind::Other
            }
        }
    }
}

/// 오류의 종류입니다. 화면은 이 값으로 "무엇이 잘못됐고 무엇을 하면 되는지" 문구를 고르고, 원문
/// 메시지는 '자세히' 로만 보여 줍니다.
///
/// JSON 값은 kebab-case 이며 프런트 `src/ipc/types.ts` 의 `ErrorCode` 와 같아야 합니다(계약).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorKind {
    /// 암호가 걸린(또는 지원하지 않는 보안 방식으로 암호화된) 문서라 열 수 없습니다.
    PasswordRequired,
    /// PDF 가 아니거나 손상돼 읽을 수 없습니다.
    InvalidDocument,
    /// 파일이나 폴더가 없습니다.
    NotFound,
    /// 읽거나 쓸 권한이 없습니다(읽기 전용 파일·파일 시스템 포함).
    PermissionDenied,
    /// 디스크 공간(또는 할당량)이 모자랍니다.
    DiskFull,
    /// 다른 프로그램이 파일을 바꿔 제자리 저장을 하지 않았습니다.
    FileChanged,
    /// 다른 프로그램이 쪽 구성을 바꿔 저장할 수 없습니다.
    FileStructureChanged,
    /// 저장 대상이 다른 탭에서 열려 있습니다.
    TargetOpenElsewhere,
    /// 열려는 파일이 이미 열려 있습니다(한 파일은 앱 전체에서 한 탭). 코어가 아니라 셸이 냅니다.
    AlreadyOpen,
    /// 닫아 달라고 한 창 가운데 하나가 닫기를 거절했습니다. 코어가 아니라 셸이 냅니다.
    CloseDeclined,
    /// 새 사본을 만들 경로에 파일이 이미 있습니다.
    TargetExists,
    /// 다른 창에서 이미 문서 인식을 실행 중입니다.
    OcrBusy,
    /// 요청이 취소됐습니다.
    Cancelled,
    /// PDF 엔진을 쓸 수 없습니다(라이브러리 없음·바인딩 실패·워커 종료).
    EngineUnavailable,
    /// 이 운영체제에서는 지원하지 않는 기능입니다(예: 글자 인식).
    Unsupported,
    /// 그 밖의 오류입니다.
    Other,
}

impl ErrorKind {
    /// 입출력 오류의 종류를 정합니다. 셸이 앱 데이터·텍스트 파일을 쓸 때 난 오류에도 씁니다.
    ///
    /// 디스크 가득 참은 `StorageFull`(유닉스 `ENOSPC`, Windows `ERROR_DISK_FULL`·`ERROR_HANDLE_DISK_FULL`)과
    /// `QuotaExceeded`(`EDQUOT`)입니다. 표준 라이브러리가 OS 오류 번호를 이 값으로 바꿔 주므로 번호를 따로
    /// 보지 않습니다.
    pub fn of_io(error: &io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::NotFound => Self::NotFound,
            io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => {
                Self::PermissionDenied
            }
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Self::DiskFull,
            _ => Self::Other,
        }
    }

    /// pdfium-render 오류의 종류를 정합니다.
    ///
    /// 문서 열기 실패는 PDFium `FPDF_GetLastError` 값을 감싼 `PdfiumLibraryInternalError` 로 옵니다
    /// (pdfium-render 0.9.8 `Pdfium::pdfium_document_handle_to_result`). 값의 뜻은 PDFium 헤더 주석을 따릅니다.
    /// - `PasswordError`(FPDF_ERR_PASSWORD, "Password required or incorrect password"): 암호 필요
    /// - `SecurityError`(FPDF_ERR_SECURITY, "Unsupported security scheme"): 표준이 아닌 보안 처리기로
    ///   암호화된 문서입니다. 사용자에게는 "보호된 문서라 열 수 없음" 이 가장 가까우므로 암호 필요로 봅니다.
    /// - `FormatError`(FPDF_ERR_FORMAT, "File not in PDF format or corrupted"), `PageError`
    ///   (FPDF_ERR_PAGE, "Page not found or content error"): 형식·손상
    /// - `FileError`(FPDF_ERR_FILE, "File not found or could not be opened"): 파일 없음
    /// - `Unknown`: 그 밖
    fn of_pdfium(error: &PdfiumError) -> Self {
        match error {
            PdfiumError::PdfiumLibraryInternalError(internal) => match internal {
                PdfiumInternalError::PasswordError | PdfiumInternalError::SecurityError => {
                    Self::PasswordRequired
                }
                PdfiumInternalError::FormatError | PdfiumInternalError::PageError => {
                    Self::InvalidDocument
                }
                PdfiumInternalError::FileError => Self::NotFound,
                PdfiumInternalError::Unknown => Self::Other,
            },
            PdfiumError::IoError(error) => Self::of_io(error),
            PdfiumError::LoadLibraryError(_)
            | PdfiumError::LoadLibraryFunctionNameError(_)
            | PdfiumError::PdfiumLibraryBindingsAlreadyInitialized => Self::EngineUnavailable,
            _ => Self::Other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PDFium 내부 오류 값을 감싼 코어 오류를 만듭니다.
    fn internal(error: PdfiumInternalError) -> CoreError {
        CoreError::Pdfium(PdfiumError::PdfiumLibraryInternalError(error))
    }

    /// 입출력 오류 종류로 코어 오류를 만듭니다.
    fn io_error(kind: io::ErrorKind) -> CoreError {
        CoreError::Io(io::Error::new(kind, "시험"))
    }

    /// 코어 고유 변형은 각자 정해진 종류입니다.
    #[test]
    fn core_variants_map_to_fixed_kinds() {
        let cases = [
            (
                CoreError::UnsupportedPlatform {
                    os: "plan9",
                    arch: "mips",
                },
                ErrorKind::EngineUnavailable,
            ),
            (
                CoreError::LibraryNotFound(PathBuf::from("/x/libpdfium.dylib")),
                ErrorKind::EngineUnavailable,
            ),
            (CoreError::WorkerGone, ErrorKind::EngineUnavailable),
            (CoreError::FileChanged, ErrorKind::FileChanged),
            (
                CoreError::FileStructureChanged,
                ErrorKind::FileStructureChanged,
            ),
            (
                CoreError::TargetOpenElsewhere,
                ErrorKind::TargetOpenElsewhere,
            ),
            (CoreError::Cancelled, ErrorKind::Cancelled),
            (
                CoreError::Unsupported("글자 인식".into()),
                ErrorKind::Unsupported,
            ),
            (CoreError::UnknownDocument(7), ErrorKind::Other),
            (
                CoreError::PageOutOfRange {
                    page: 9,
                    page_count: 3,
                },
                ErrorKind::Other,
            ),
            (CoreError::InvalidArgument("x".into()), ErrorKind::Other),
        ];
        for (error, expected) in cases {
            assert_eq!(error.kind(), expected, "{error}");
        }
    }

    /// PDFium 문서 열기 오류 값별 종류입니다.
    #[test]
    fn pdfium_internal_errors_map_by_meaning() {
        let cases = [
            (
                PdfiumInternalError::PasswordError,
                ErrorKind::PasswordRequired,
            ),
            (
                PdfiumInternalError::SecurityError,
                ErrorKind::PasswordRequired,
            ),
            (PdfiumInternalError::FormatError, ErrorKind::InvalidDocument),
            (PdfiumInternalError::PageError, ErrorKind::InvalidDocument),
            (PdfiumInternalError::FileError, ErrorKind::NotFound),
            (PdfiumInternalError::Unknown, ErrorKind::Other),
        ];
        for (error, expected) in cases {
            let label = format!("{error:?}");
            assert_eq!(internal(error).kind(), expected, "{label}");
        }
    }

    /// 바인딩 실패는 엔진을 쓸 수 없음, 감싼 입출력 오류는 입출력 규칙, 나머지는 그 밖입니다.
    #[test]
    fn other_pdfium_errors_map_to_engine_io_or_other() {
        let already = CoreError::Pdfium(PdfiumError::PdfiumLibraryBindingsAlreadyInitialized);
        assert_eq!(already.kind(), ErrorKind::EngineUnavailable);
        let name = CoreError::Pdfium(PdfiumError::LoadLibraryFunctionNameError("FPDF_X".into()));
        assert_eq!(name.kind(), ErrorKind::EngineUnavailable);
        let wrapped = CoreError::Pdfium(PdfiumError::IoError(io::Error::from(
            io::ErrorKind::PermissionDenied,
        )));
        assert_eq!(wrapped.kind(), ErrorKind::PermissionDenied);
        let failure = CoreError::Pdfium(PdfiumError::PdfiumFunctionReturnValueIndicatedFailure);
        assert_eq!(failure.kind(), ErrorKind::Other);
    }

    /// 입출력 오류 종류별 매핑입니다.
    #[test]
    fn io_errors_map_by_kind() {
        let cases = [
            (io::ErrorKind::NotFound, ErrorKind::NotFound),
            (io::ErrorKind::PermissionDenied, ErrorKind::PermissionDenied),
            (
                io::ErrorKind::ReadOnlyFilesystem,
                ErrorKind::PermissionDenied,
            ),
            (io::ErrorKind::StorageFull, ErrorKind::DiskFull),
            (io::ErrorKind::QuotaExceeded, ErrorKind::DiskFull),
            (io::ErrorKind::AlreadyExists, ErrorKind::Other),
            (io::ErrorKind::InvalidInput, ErrorKind::Other),
            (io::ErrorKind::Other, ErrorKind::Other),
        ];
        for (kind, expected) in cases {
            assert_eq!(io_error(kind).kind(), expected, "{kind:?}");
        }
    }

    /// OS 오류 번호(ENOSPC·EROFS·EDQUOT)도 표준 라이브러리가 종류로 바꿔 주므로 같은 결과입니다.
    #[cfg(unix)]
    #[test]
    fn raw_os_errors_map_through_std_kinds() {
        let raw = |code: i32| CoreError::Io(io::Error::from_raw_os_error(code)).kind();
        assert_eq!(raw(libc::ENOSPC), ErrorKind::DiskFull);
        assert_eq!(raw(libc::EDQUOT), ErrorKind::DiskFull);
        assert_eq!(raw(libc::EROFS), ErrorKind::PermissionDenied);
        assert_eq!(raw(libc::EACCES), ErrorKind::PermissionDenied);
        assert_eq!(raw(libc::ENOENT), ErrorKind::NotFound);
    }

    /// 종류의 JSON 값은 프런트 `ErrorCode` 와 같은 kebab-case 입니다.
    #[test]
    fn kinds_serialize_as_kebab_case_codes() {
        let cases = [
            (ErrorKind::PasswordRequired, "password-required"),
            (ErrorKind::InvalidDocument, "invalid-document"),
            (ErrorKind::NotFound, "not-found"),
            (ErrorKind::PermissionDenied, "permission-denied"),
            (ErrorKind::DiskFull, "disk-full"),
            (ErrorKind::FileChanged, "file-changed"),
            (ErrorKind::FileStructureChanged, "file-structure-changed"),
            (ErrorKind::TargetOpenElsewhere, "target-open-elsewhere"),
            (ErrorKind::AlreadyOpen, "already-open"),
            (ErrorKind::CloseDeclined, "close-declined"),
            (ErrorKind::TargetExists, "target-exists"),
            (ErrorKind::OcrBusy, "ocr-busy"),
            (ErrorKind::Cancelled, "cancelled"),
            (ErrorKind::EngineUnavailable, "engine-unavailable"),
            (ErrorKind::Unsupported, "unsupported"),
            (ErrorKind::Other, "other"),
        ];
        for (kind, expected) in cases {
            assert_eq!(serde_json::to_value(kind).unwrap(), expected);
        }
    }

    /// PDFium 오류 메시지는 한 줄입니다(여러 줄 디버그 출력을 쓰지 않음).
    #[test]
    fn pdfium_message_is_single_line() {
        let message = internal(PdfiumInternalError::FormatError).to_string();
        assert_eq!(
            message,
            "PDFium 오류: PdfiumLibraryInternalError(FormatError)"
        );
    }
}
