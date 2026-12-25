//! 파일 연결·명령줄 인자로 넘어온 "이 PDF 를 열어 달라"는 요청을 프런트로 전달합니다.
//!
//! 경로가 들어오는 길은 OS 마다 다릅니다.
//! - macOS: Finder 더블클릭·"다음으로 열기"는 실행 중이든 아니든 `RunEvent::Opened` 로 옵니다.
//! - Windows: 파일을 열 때마다 `"mPDF.exe" "경로"` 로 새 프로세스가 뜹니다. 첫 프로세스는 자기
//!   명령줄 인자를 읽고, 이후 프로세스는 단일 인스턴스 플러그인이 첫 프로세스로 인자를 넘긴 뒤 끝납니다.
//! - 공통: 터미널에서 실행 파일에 경로를 넘기면 명령줄 인자로 옵니다.
//!
//! 프런트가 준비되기 전에 온 경로는 보관했다가 `take_pending_files` 로 한 번 넘기고,
//! 그 뒤에 온 경로는 [`OPEN_FILES_EVENT`] 이벤트로 보냅니다.

use std::ffi::OsString;
use std::path::Path;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, Runtime};

/// 실행 중에 열 파일을 프런트로 보낼 때 쓰는 이벤트 이름입니다.
/// `src/ipc/tauri.ts` 의 `OPEN_FILES_EVENT` 와 같아야 합니다.
pub const OPEN_FILES_EVENT: &str = "mpdf://open-files";

/// 프런트가 아직 받아 가지 않은 경로와, 받아 갔는지 여부입니다.
#[derive(Debug, Default)]
struct Pending {
    taken: bool,
    paths: Vec<String>,
}

/// 앱 상태로 보관하는 대기 목록입니다.
///
/// macOS 는 앱 준비(`setup`) 전에 `Opened` 가 올 수 있으므로 빌더 단계에서 `manage` 합니다.
#[derive(Debug, Default)]
pub struct PendingFiles(Mutex<Pending>);

impl PendingFiles {
    /// 이 프로세스의 명령줄 인자에 있는 PDF 경로로 대기 목록을 채워 만듭니다.
    pub fn from_startup_args() -> Self {
        let cwd = std::env::current_dir().unwrap_or_default();
        let paths = pdf_paths_from_args(std::env::args_os(), &cwd);
        if !paths.is_empty() {
            eprintln!("[mpdf] 명령줄로 받은 파일 {}개", paths.len());
        }
        Self(Mutex::new(Pending {
            taken: false,
            paths,
        }))
    }

    /// 보관한 경로를 한 번 넘기고, 이후 요청은 이벤트로 보내도록 바꿉니다.
    /// 두 번째 호출부터(새로 고침 등)는 빈 목록입니다.
    pub fn take(&self) -> Vec<String> {
        let mut pending = self.lock();
        pending.taken = true;
        std::mem::take(&mut pending.paths)
    }

    /// 프런트가 받아 가기 전이면 보관하고 `None` 을, 이미 받아 갔으면 보낼 경로를 돌려줍니다.
    fn hold_or_release(&self, paths: Vec<String>) -> Option<Vec<String>> {
        let mut pending = self.lock();
        if pending.taken {
            Some(paths)
        } else {
            pending.paths.extend(paths);
            None
        }
    }

    /// 잠금을 얻습니다. 경로 목록은 항상 온전한 상태로만 바뀌므로 독이 든 잠금도 이어서 씁니다.
    fn lock(&self) -> std::sync::MutexGuard<'_, Pending> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// 열어 달라는 경로를 프런트로 전달합니다. 준비 전이면 보관하고, 준비 후면 이벤트로 보냅니다.
pub fn deliver<R: Runtime>(app: &AppHandle<R>, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    let Some(pending) = app.try_state::<PendingFiles>() else {
        eprintln!("[mpdf] 대기 목록이 없어 열기 요청을 버립니다: {paths:?}");
        return;
    };
    if let Some(paths) = pending.hold_or_release(paths)
        && let Err(error) = app.emit(OPEN_FILES_EVENT, &paths)
    {
        eprintln!("[mpdf] 열기 요청 이벤트를 보내지 못했습니다: {error}");
    }
}

/// 명령줄 인자(첫 항목은 실행 파일)에서 PDF 경로만 골라 절대 경로 문자열로 만듭니다.
/// `-` 로 시작하는 선택지는 건너뛰고, 상대 경로는 `cwd` 기준으로 풉니다.
pub fn pdf_paths_from_args<I, S>(args: I, cwd: &Path) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: Into<OsString>,
{
    args.into_iter()
        .skip(1)
        .map(Into::into)
        .filter(|arg| !arg.to_string_lossy().starts_with('-'))
        .map(|arg| cwd.join(arg))
        .filter(|path| is_pdf_path(path))
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

/// macOS `RunEvent::Opened` 의 URL 중 PDF 파일 경로만 고릅니다.
#[cfg(target_os = "macos")]
pub fn pdf_paths_from_urls(urls: &[tauri::Url]) -> Vec<String> {
    urls.iter()
        .filter_map(|url| url.to_file_path().ok())
        .filter(|path| is_pdf_path(path))
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

/// 확장자가 `.pdf`(대소문자 무시)인지 확인합니다.
fn is_pdf_path(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
}

/// 메인 창을 앞으로 가져옵니다. 다른 프로세스가 열기 요청을 넘겼을 때(Windows 단일 인스턴스)와 업데이트로
/// 다시 시작한 앱이 준비됐을 때 씁니다. 실패하면 기록만 남깁니다.
pub fn focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("[mpdf] 메인 창이 없어 앞으로 가져오지 못했습니다");
        return;
    };
    if let Err(error) = window.unminimize().and_then(|()| window.set_focus()) {
        eprintln!("[mpdf] 메인 창을 앞으로 가져오지 못했습니다: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 실행 파일과 선택지를 건너뛰고 PDF 만 절대 경로로 고릅니다(유닉스 경로 표기로 시험합니다).
    #[cfg(unix)]
    #[test]
    fn args_keep_only_pdf_paths_resolved_against_cwd() {
        let cwd = Path::new("/work");
        let args = [
            "/Applications/mPDF.app/Contents/MacOS/mpdf",
            "--flag",
            "보고서.PDF",
            "/abs/책.pdf",
            "notes.txt",
            "folder",
        ];
        assert_eq!(
            pdf_paths_from_args(args, cwd),
            vec!["/work/보고서.PDF".to_owned(), "/abs/책.pdf".to_owned()]
        );
    }

    /// 실행 파일 외에 인자가 없으면 빈 목록입니다.
    #[test]
    fn args_without_files_are_empty() {
        assert!(pdf_paths_from_args(["mpdf"], Path::new("/")).is_empty());
        assert!(pdf_paths_from_args(Vec::<String>::new(), Path::new("/")).is_empty());
    }

    /// 받아 가기 전에는 보관하고, 받아 간 뒤에는 이벤트로 보낼 경로를 돌려줍니다.
    #[test]
    fn pending_holds_until_taken_then_releases() {
        let pending = PendingFiles::default();
        assert_eq!(pending.hold_or_release(vec!["/a.pdf".into()]), None);
        assert_eq!(pending.hold_or_release(vec!["/b.pdf".into()]), None);

        assert_eq!(
            pending.take(),
            vec!["/a.pdf".to_owned(), "/b.pdf".to_owned()]
        );
        assert!(pending.take().is_empty());

        assert_eq!(
            pending.hold_or_release(vec!["/c.pdf".into()]),
            Some(vec!["/c.pdf".to_owned()])
        );
        assert!(pending.take().is_empty());
    }

    /// 파일 URL 중 PDF 만 경로로 바꿉니다(퍼센트 인코딩된 한글 포함).
    #[cfg(target_os = "macos")]
    #[test]
    fn urls_keep_only_pdf_files() {
        let urls = [
            "file:///Users/me/%EB%AC%B8%EC%84%9C.pdf",
            "file:///Users/me/image.png",
            "https://example.com/remote.pdf",
        ]
        .map(|url| tauri::Url::parse(url).unwrap());
        assert_eq!(
            pdf_paths_from_urls(&urls),
            vec!["/Users/me/문서.pdf".to_owned()]
        );
    }
}
