use std::env::consts::{ARCH, OS};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use pdfium_render::prelude::{Pdfium, PdfiumLibraryBindingsAccessor};

use crate::CoreError;

/// 현재 빌드 대상(OS·아키텍처)의 PDFium 파일이 `libs` 디렉터리 아래 어디에 있는지 반환합니다.
///
/// `scripts/fetch-pdfium.sh` 가 푸는 배치를 따릅니다.
/// macOS arm64 는 `mac-arm64/lib/libpdfium.dylib`, Windows x64 는 `win-x64/bin/pdfium.dll` 이며,
/// 그 밖의 대상은 사전 빌드본을 준비하지 않았으므로 `None` 입니다.
pub fn platform_library_subpath() -> Option<&'static str> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("mac-arm64/lib/libpdfium.dylib")
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("win-x64/bin/pdfium.dll")
    } else {
        None
    }
}

/// 개발 환경의 `libs` 디렉터리(예: `src-tauri/libs`)를 기준으로 현재 플랫폼의 PDFium 경로를 만듭니다.
///
/// 파일이 실제로 있는지는 확인하지 않습니다. 존재 확인은 [`PdfiumLibrary::bind`] 에서 합니다.
pub fn dev_library_path(libs_dir: impl AsRef<Path>) -> Result<PathBuf, CoreError> {
    platform_library_subpath()
        .map(|subpath| libs_dir.as_ref().join(subpath))
        .ok_or(CoreError::UnsupportedPlatform { os: OS, arch: ARCH })
}

/// 현재 플랫폼의 PDFium 동적 라이브러리 파일 이름(`libpdfium.dylib`, `pdfium.dll` 등)을 반환합니다.
///
/// 번들 안의 라이브러리 경로를 조립할 때 사용합니다.
pub fn library_file_name() -> OsString {
    Pdfium::pdfium_platform_library_name()
}

/// 바인딩과 초기화를 마친 PDFium 인스턴스와, 불러온 라이브러리 경로를 함께 보관합니다.
pub struct PdfiumLibrary {
    pdfium: Pdfium,
    path: PathBuf,
}

impl PdfiumLibrary {
    /// 주어진 경로의 PDFium 동적 라이브러리를 열어 바인딩하고 초기화합니다.
    ///
    /// pdfium-render 는 바인딩을 전역에 한 번만 등록하므로 프로세스당 한 번만 성공합니다.
    /// 두 번째 호출은 `CoreError::Pdfium(PdfiumLibraryBindingsAlreadyInitialized)` 를 반환하므로,
    /// 호출자는 성공한 인스턴스를 보관해 재사용해야 합니다.
    pub fn bind(path: impl AsRef<Path>) -> Result<Self, CoreError> {
        let path = path.as_ref();
        if !path.is_file() {
            return Err(CoreError::LibraryNotFound(path.to_path_buf()));
        }

        let bindings = Pdfium::bind_to_library(path)?;
        Ok(Self {
            pdfium: Pdfium::new(bindings),
            path: path.to_path_buf(),
        })
    }

    /// 문서 열기·생성 등에 쓸 PDFium 인스턴스를 반환합니다.
    pub fn pdfium(&self) -> &Pdfium {
        &self.pdfium
    }

    /// 바인딩한 동적 라이브러리의 경로를 반환합니다.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 바인딩에 사용한 PDFium FPDF API 버전(예: `8179`)을 반환합니다.
    ///
    /// pdfium-render 의 컴파일 시 feature(`pdfium_8179` 등) 기준 값이며,
    /// 불러온 바이너리 자체의 빌드 번호를 읽은 값은 아닙니다.
    pub fn api_version(&self) -> String {
        let version = format!("{:?}", self.pdfium.bindings().version());
        version.trim_start_matches('V').to_owned()
    }
}
