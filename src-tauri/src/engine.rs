//! 앱 시작 시 PDFium 라이브러리 경로를 해석하고 `mpdf_core::Engine` 을 띄워 보관합니다.

use std::path::PathBuf;
use std::sync::Arc;

use mpdf_core::Engine;
use tauri::{AppHandle, Manager, Runtime};

use crate::error::CommandError;

/// 엔진 시작 결과입니다.
///
/// 시작에 실패해도 앱은 뜨게 두고, 명령이 시작 시 기록한 오류를 화면에 전달합니다. 실패 원인(라이브러리
/// 없음·폴더를 정하지 못함·바인딩 실패)과 상관없이 오류 종류는 `engine-unavailable` 입니다.
/// 명령은 블로킹 풀에서 엔진을 부르므로 `Arc` 로 나눠 씁니다.
pub struct EngineState(Result<Arc<Engine>, CommandError>);

impl EngineState {
    /// 실행 환경에 맞는 PDFium 경로와 캐시·데이터 폴더를 정해 엔진을 한 번 시작합니다.
    pub fn init<R: Runtime>(app: &AppHandle<R>) -> Self {
        let result = locate_library(app).and_then(|library_path| {
            let cache_dir = engine_cache_dir(app)?;
            let data_dir = engine_data_dir(app)?;
            Engine::start(library_path, cache_dir, data_dir)
                .map(Arc::new)
                .map_err(|error| error.to_string())
        });
        let result = result.map_err(CommandError::engine_unavailable);

        match &result {
            Ok(engine) => eprintln!(
                "[mpdf] PDFium 엔진 시작: {} (API {})",
                engine.library_path().display(),
                engine.api_version()
            ),
            Err(error) => eprintln!("[mpdf] PDFium 엔진 시작 실패: {}", error.message),
        }

        Self(result)
    }

    /// 엔진을 반환합니다. 시작에 실패했다면 그때 기록한 오류(`engine-unavailable`)를 반환합니다.
    pub fn engine(&self) -> Result<Arc<Engine>, CommandError> {
        self.0.clone()
    }
}

/// 엔진에 넘길 캐시 폴더로 앱 캐시 디렉터리 자체를 정합니다(OS 가 비울 수 있는 곳).
/// 엔진이 그 아래 `thumbnails/<문서 키>/<쪽>-<긴 변>.jpg` 배치를 직접 만들므로 셸은 하위 폴더를 붙이지
/// 않습니다(붙이면 경로가 두 번 겹칩니다).
fn engine_cache_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map_err(|error| format!("앱 캐시 디렉터리를 정하지 못했습니다: {error}"))
}

/// 엔진에 넘길 데이터 폴더로 앱 데이터 디렉터리 자체를 정합니다(보존되는 곳, 최근 파일 JSON 과 같은 곳).
/// 엔진이 그 아래 `journal/` 을 만들어 미저장 주석 연산의 저널을 둡니다.
fn engine_data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|error| format!("앱 데이터 디렉터리를 정하지 못했습니다: {error}"))
}

/// 후보 경로 중 실제로 파일이 있는 첫 경로를 고릅니다.
/// 하나도 없으면 확인한 경로를 모두 담은 오류 메시지를 반환합니다.
fn locate_library<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let candidates = library_candidates(app);
    if let Some(found) = candidates.iter().find(|path| path.is_file()) {
        return Ok(found.clone());
    }

    let tried = candidates
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    Err(format!(
        "PDFium 라이브러리를 찾지 못했습니다. 확인한 경로: [{tried}]. \
         개발 환경이면 scripts/fetch-pdfium.sh 를 실행하세요."
    ))
}

/// 실행 환경별 PDFium 경로 후보를 우선순위대로 만듭니다.
///
/// - 개발 빌드(debug): `src-tauri/libs/<플랫폼>/...` 를 먼저 봅니다.
/// - 번들 실행: macOS 는 `.app/Contents/Frameworks/`, Windows 는 리소스 디렉터리입니다.
fn library_candidates<R: Runtime>(app: &AppHandle<R>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    #[cfg(debug_assertions)]
    {
        let libs_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("libs");
        if let Ok(path) = mpdf_core::dev_library_path(libs_dir) {
            candidates.push(path);
        }
    }

    candidates.extend(bundled_library_path(app));
    candidates
}

/// macOS 번들 안의 PDFium 경로입니다.
/// `bundle.macOS.frameworks` 로 넣은 파일은 `.app/Contents/Frameworks/` 에 놓입니다.
#[cfg(target_os = "macos")]
fn bundled_library_path<R: Runtime>(_app: &AppHandle<R>) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let contents_dir = exe.parent()?.parent()?;
    Some(
        contents_dir
            .join("Frameworks")
            .join(mpdf_core::library_file_name()),
    )
}

/// Windows 번들 안의 PDFium 경로입니다.
/// `tauri.windows.conf.json` 의 `bundle.resources` 가 리소스 디렉터리 최상위에 둡니다.
#[cfg(target_os = "windows")]
fn bundled_library_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    use tauri::path::BaseDirectory;

    app.path()
        .resolve(mpdf_core::library_file_name(), BaseDirectory::Resource)
        .ok()
}

/// 번들 배치를 정하지 않은 플랫폼에는 번들 경로 후보가 없습니다.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn bundled_library_path<R: Runtime>(_app: &AppHandle<R>) -> Option<PathBuf> {
    None
}
