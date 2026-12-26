//! 열린 문서의 파일을 OS 인쇄 대화상자로 보냅니다.
//!
//! - macOS: PDFKit 으로 파일을 열어(`PDFDocument initWithURL:` 은 CGPDFDocument 로 필요한 쪽만 읽어
//!   526MB 문서도 통째로 메모리에 올리지 않음) 인쇄 작업을 만들고, 부른 창에 붙는 시트로 띄웁니다.
//!   시트는 비동기라 명령은 대화상자가 뜨면 끝나며, 사용자가 취소해도 오류가 아닙니다.
//!   검증 기록은 `spikes/print/` 에 있습니다.
//! - Windows: 셸의 `print` 동사로 파일 연결 앱에 인쇄를 맡깁니다(컴파일·동작 미검증).
//! - 그 밖의 OS: 지원하지 않는다는 오류입니다.
//!
//! 파일에 저장된 내용만 인쇄하므로 미저장 주석은 화면이 먼저 저장합니다(계약).

use std::path::PathBuf;

use mpdf_core::ErrorKind;
use tauri::{Runtime, WebviewWindow};

use crate::error::CommandError;

/// 파일을 인쇄 대화상자로 보냅니다. 대화상자를 띄우는 데 실패하면 그 이유를 돌려줍니다.
/// 파일이 없으면 `not-found`, 플랫폼별 실패(문자열 사유)는 `other` 입니다.
pub async fn print_file<R: Runtime>(
    window: WebviewWindow<R>,
    path: PathBuf,
) -> Result<(), CommandError> {
    if !path.is_file() {
        return Err(CommandError::new(
            ErrorKind::NotFound,
            format!("인쇄할 파일이 없습니다: {}", path.display()),
        ));
    }
    platform::print_file(window, path)
        .await
        .map_err(CommandError::from)
}

#[cfg(target_os = "macos")]
mod platform {
    use std::cell::RefCell;
    use std::path::PathBuf;

    use objc2::rc::Retained;
    use objc2::{AllocAnyThread, MainThreadMarker};
    use objc2_app_kit::{NSPrintInfo, NSPrintOperation, NSWindow};
    use objc2_foundation::{NSCopying, NSString, NSURL};
    use objc2_pdf_kit::{PDFDocument, PDFPrintScalingMode};
    use tauri::{Runtime, WebviewWindow};

    thread_local! {
        /// 마지막 인쇄 작업과 그 문서입니다. 시트가 떠 있는 동안 해제되지 않게 다음 인쇄 때까지 붙잡아 둡니다.
        /// 문서는 파일을 매핑만 하므로 붙잡아 두어도 메모리에 통째로 올라가지 않습니다.
        static LAST_PRINT: RefCell<Option<(Retained<PDFDocument>, Retained<NSPrintOperation>)>> =
            const { RefCell::new(None) };
    }

    /// 메인 스레드에서 인쇄 시트를 띄우고, 띄웠는지(또는 왜 못 띄웠는지)를 기다려 돌려줍니다.
    pub async fn print_file<R: Runtime>(
        window: WebviewWindow<R>,
        path: PathBuf,
    ) -> Result<(), String> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                let _ = tx.send(show_print_sheet(&target, &path));
            })
            .map_err(|error| format!("인쇄를 시작하지 못했습니다: {error}"))?;
        tauri::async_runtime::spawn_blocking(move || rx.recv())
            .await
            .map_err(|error| format!("인쇄 대기 오류: {error}"))?
            .map_err(|_| "인쇄 대화상자 결과를 받지 못했습니다".to_owned())?
    }

    /// PDFKit 인쇄 작업을 만들어 창에 붙는 시트로 띄웁니다. 메인 스레드에서만 부릅니다.
    fn show_print_sheet<R: Runtime>(
        window: &WebviewWindow<R>,
        path: &std::path::Path,
    ) -> Result<(), String> {
        let mtm = MainThreadMarker::new().ok_or("인쇄는 메인 스레드에서만 시작할 수 있습니다")?;
        let ns_window = window
            .ns_window()
            .map_err(|error| format!("창을 찾지 못했습니다: {error}"))?;

        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        // SAFETY: 새로 할당한 객체를 파일 URL 로 초기화합니다. 실패하면 None 입니다.
        let document = unsafe { PDFDocument::initWithURL(PDFDocument::alloc(), &url) }
            .ok_or("PDF 를 열지 못해 인쇄할 수 없습니다")?;
        // SAFETY: 초기화가 끝난 문서의 상태 조회입니다.
        if unsafe { document.isLocked() } {
            return Err("암호가 걸린 문서는 인쇄할 수 없습니다".to_owned());
        }
        // SAFETY: 위와 같습니다.
        if !unsafe { document.allowsPrinting() } {
            return Err("이 문서는 인쇄가 허용되지 않습니다".to_owned());
        }

        // 인쇄 정보를 비워(None) 넘기면 인쇄 대화상자가 인쇄 세션 없이 열리다 PrintCore 에서 충돌합니다
        // (`PJCSessionHasApplicationSetPrinter`, 0x148 — spikes/print/결과.md). 공유 인쇄 정보의 복사본을 넘겨,
        // PDFKit 이 바꾸는 설정이 앱 전역에 남지 않게도 합니다.
        let print_info = NSPrintInfo::sharedPrintInfo().copy();
        // SAFETY: 쪽 맞춤·자동 회전 인쇄 작업을 만듭니다. 메인 스레드 표식을 넘깁니다.
        let operation = unsafe {
            document.printOperationForPrintInfo_scalingMode_autoRotate(
                Some(&print_info),
                PDFPrintScalingMode::PageScaleToFit,
                true,
                mtm,
            )
        }
        .ok_or("인쇄 작업을 만들지 못했습니다")?;
        let title = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        operation.setJobTitle(Some(&NSString::from_str(&title)));

        // SAFETY: Tauri 가 돌려준 부른 창의 NSWindow 포인터이며 메인 스레드에서만 씁니다. 대리자·완료
        // 선택자는 쓰지 않습니다(None, null). 작업과 문서는 아래에서 붙잡아 시트가 도는 동안 살아 있습니다.
        unsafe {
            let ns_window = &*(ns_window as *const NSWindow);
            operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
                ns_window,
                None,
                None,
                std::ptr::null_mut(),
            );
        }
        LAST_PRINT.with(|last| *last.borrow_mut() = Some((document, operation)));
        Ok(())
    }
}

#[cfg(windows)]
mod platform {
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;

    use tauri::{Runtime, WebviewWindow};
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    /// 셸의 `print` 동사로 파일 연결 앱에 인쇄를 맡깁니다. 동작은 연결된 앱에 따라 다릅니다(미검증).
    pub async fn print_file<R: Runtime>(
        _window: WebviewWindow<R>,
        path: PathBuf,
    ) -> Result<(), String> {
        tauri::async_runtime::spawn_blocking(move || {
            let wide = |text: &std::ffi::OsStr| -> Vec<u16> {
                text.encode_wide().chain(std::iter::once(0)).collect()
            };
            let verb = wide(std::ffi::OsStr::new("print"));
            let file = wide(path.as_os_str());
            // SAFETY: 널로 끝나는 UTF-16 문자열을 넘기고, 부모 창·인자·작업 폴더는 쓰지 않습니다.
            let result = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    verb.as_ptr(),
                    file.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    SW_SHOWNORMAL,
                )
            };
            // 반환값이 32 이하이면 실패입니다(ShellExecute 규약).
            if result as usize > 32 {
                Ok(())
            } else {
                Err(format!(
                    "인쇄를 시작하지 못했습니다(ShellExecute {})",
                    result as usize
                ))
            }
        })
        .await
        .map_err(|error| format!("인쇄 대기 오류: {error}"))?
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    use std::path::PathBuf;

    use tauri::{Runtime, WebviewWindow};

    /// 이 OS 에서는 인쇄를 지원하지 않습니다.
    pub async fn print_file<R: Runtime>(
        _window: WebviewWindow<R>,
        _path: PathBuf,
    ) -> Result<(), String> {
        Err("이 OS 에서는 인쇄를 지원하지 않습니다".to_owned())
    }
}
