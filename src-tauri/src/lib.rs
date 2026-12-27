//! mPDF 앱 셸입니다. 창·IPC 명령을 구성하고 PDF 처리는 `mpdf-core` 에 맡깁니다.

mod bookmarks;
mod clipboard;
mod close_watch;
mod commands;
mod doc_settings;
mod document_ocr;
mod engine;
mod error;
mod external;
mod json_store;
#[cfg(target_os = "macos")]
mod menu;
mod ocr;
mod open_requests;
mod print;
mod recent;
mod region;
mod runtime_profile;
mod scan;
mod sessions;
mod update_store;
mod updater;
mod window;
mod windows;

/// 코어의 시험용 PDF 작성기입니다(글자 인식 시험이 엔진으로 그릴 문서). 크레이트의 다른 항목에 의존하지
/// 않는 파일이라 코어 통합 시험처럼 경로로 포함합니다.
#[cfg(all(test, target_os = "macos"))]
#[path = "../../crates/mpdf-core/src/test_pdf.rs"]
mod test_pdf;

use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

/// Tauri 앱을 구성하고 실행합니다.
///
/// - 실행 환경: 창·플러그인을 만들기 전에 정합니다(`runtime_profile`). 개발 실행은 앱 ID·앱 디렉터리
///   (`target/runtime/<워크트리 ID>`)·WebKit 저장소·창 제목을 배포 앱과 나누고, 배포는 설정을 그대로 씁니다.
///   그래서 아래 엔진 저널·썸네일 캐시·최근 파일·책갈피도 개발 실행에서는 그 폴더 아래에 놓입니다.
/// - 빌더 단계: 명령줄 인자로 받은 PDF 를 대기 목록에 넣습니다(macOS `Opened` 가 `setup` 보다 먼저 올 수
///   있어 대기 목록은 여기서 등록합니다).
/// - `setup`: PDFium 엔진을 한 번 시작하고 최근 파일·책갈피·책별 보기 설정 저장소를 준비합니다. 실패해도
///   앱은 뜨고 명령이 오류 메시지를 돌려줍니다.
/// - 인앱 업데이트(`updater`): 공식 릴리스 빌드에서만 켜지고, 자동 확인은 시작 뒤 배경에서 돕니다. 시작할 때 지난
///   업데이트가 남긴 폴더를 지우고, 준비해 둔 새 버전은 앱이 끝날 때 적용합니다. 업데이트로
///   다시 시작했으면 그때 열려 있던 파일을 대기 목록에 넣어 다시 열고, 준비가 끝나면 창을 앞으로 가져옵니다.
/// - 바깥 주소 열기(`open_external`)는 opener 플러그인의 Rust 함수만 부르므로 플러그인을 등록하지 않습니다
///   (화면에 여는 권한이 생기지 않습니다).
/// - 실행 루프: macOS 파일 연결로 들어온 경로를 프런트로 전달하고, 업데이트 재시작 뒤 창을 앞으로 가져옵니다.
/// - 창 장부(`windows`): 창의 최근 사용 순서, 문서를 쥔 창, 여러 창을 차례로 닫는 흐름을 창 이벤트로 갱신합니다.
///   처음 창은 설정이 만들고(`setup` 보다 먼저) 나머지는 실행 중에 만듭니다.
/// - macOS 메뉴: Quit(Cmd+Q) 이 모든 창의 프런트 닫기 처리기를 거치게 하고, 탭 닫기·저장·실행 취소 같은
///   단축키를 메뉴 명령으로 최근에 쓴 창에 보냅니다(`menu` 모듈).
/// - 창 닫기 감시: 닫기 요청에 프런트가 응답하지 않으면 창을 강제로 닫습니다(`close_watch` 모듈).
pub fn run() {
    let profile =
        runtime_profile::RuntimeProfile::detect().expect("mPDF 실행 환경을 정하지 못했습니다");
    let mut context = tauri::generate_context!();
    // 앱 ID·앱 디렉터리·WebKit 저장소는 창과 플러그인이 만들어지기 전에 바꿔야 합니다.
    profile.configure(context.config_mut());

    let builder = tauri::Builder::default();

    // 다른 플러그인보다 먼저 등록해야 두 번째 프로세스가 나머지 초기화 전에 끝납니다.
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        let paths = open_requests::pdf_paths_from_args(argv, std::path::Path::new(&cwd));
        open_requests::deliver(app, paths);
        windows::focus_target(app);
    }));

    // macOS 만 앱 메뉴를 만듭니다. Windows 는 메뉴가 없으므로 Ctrl+W·Ctrl+S·Ctrl+Shift+S·Ctrl+Z·Ctrl+Y·
    // Ctrl+P·Ctrl+,·Ctrl+1~3·Ctrl+Shift+O·Ctrl+Shift+F 같은 단축키가 웹뷰 keydown 으로 바로 들어오고 메뉴 명령
    // 이벤트는 오지 않습니다(프런트가 화면 단축키로 같은 명령을 부르며, 입력란의 실행 취소는 WebView2 기본
    // 동작이 맡습니다). WebView2 는 Ctrl+P·Ctrl+F·F5 를 브라우저 기능으로도 받으므로 Windows 에서는
    // `browserAcceleratorKeys: false` 창 설정이 필요할 수 있습니다(미검증).
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::build).on_menu_event(menu::handle_event);

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .manage(profile)
        .manage(scan::State::default())
        .manage(document_ocr::Jobs::default())
        .manage(open_requests::PendingFiles::from_startup_args())
        .manage(close_watch::CloseWatch::default())
        .manage(sessions::SessionPaths::default())
        .manage(sessions::OpenGate::default())
        .manage(windows::WindowRegistry::default())
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } if window.label() == "scan" => {
                let state = window.state::<scan::State>();
                if window.state::<windows::WindowRegistry>().target().is_some() {
                    api.prevent_close();
                    let _ = window.hide();
                } else if state.busy() {
                    api.prevent_close();
                    let _ = window.minimize();
                }
            }
            _ if window.label() == "scan" => {}
            WindowEvent::CloseRequested { .. } => close_watch::watch_close_request(window),
            WindowEvent::Focused(true) => window
                .state::<windows::WindowRegistry>()
                .focused(window.label()),
            WindowEvent::Destroyed => windows::handle_destroyed(window),
            _ => {}
        })
        .on_page_load(|webview, payload| {
            if webview.label() != "scan" && payload.event() == PageLoadEvent::Started {
                windows::handle_page_started(webview);
            }
        })
        .setup(|app| {
            for label in app.webview_windows().into_keys() {
                app.state::<windows::WindowRegistry>().add(&label);
            }
            app.manage(engine::EngineState::init(app.handle()));
            app.manage(recent::RecentState::init(app.handle()));
            app.manage(bookmarks::BookmarkState::init(app.handle()));
            app.manage(doc_settings::DocSettingsState::init(app.handle()));
            let update_store = update_store::UpdateStoreState::init(app.handle());
            let reopen = update_store
                .store()
                .ok()
                .and_then(|store| store.take_reopen());
            app.manage(update_store::RestartedByUpdate::new(reopen.is_some()));
            open_requests::deliver(app.handle(), reopen.unwrap_or_default());
            app.manage(update_store);
            let updater =
                updater::AppUpdater::detect(&app.state::<runtime_profile::RuntimeProfile>());
            updater.clean_leftovers();
            app.manage(updater);
            updater::spawn_auto_check(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            scan::scan_open,
            scan::scan_preview,
            scan::scan_command,
            scan::scan_status,
            commands::pdfium_version,
            commands::open_document,
            commands::close_document,
            commands::page_sizes,
            commands::page_info,
            commands::render_tile,
            commands::cancel_renders,
            commands::render_thumbnail,
            commands::cover_thumbnail,
            commands::outline,
            commands::search,
            commands::text_rects,
            commands::recent_files,
            commands::touch_recent,
            commands::set_recent_pinned,
            commands::remove_recent,
            commands::reveal_recent,
            commands::save_view,
            commands::bookmarks,
            commands::set_bookmarks,
            commands::take_pending_files,
            commands::list_annotations,
            commands::apply_annotation_ops,
            commands::set_doc_state,
            commands::take_recovered_ops,
            commands::discard_recovered_ops,
            commands::save,
            commands::save_as,
            commands::text_box_font,
            commands::acknowledge_close_request,
            commands::close_request_declined,
            commands::window_closing,
            commands::close_other_windows,
            commands::new_window,
            commands::list_windows,
            commands::notify_windows,
            commands::transfer_tab_begin,
            commands::pending_adoptions,
            commands::transfer_tab_take,
            commands::transfer_tab_commit,
            commands::transfer_tab_fail,
            commands::merge_all_windows,
            commands::bring_to_front,
            commands::window_at,
            commands::pointer_state,
            commands::apply_page_edits,
            commands::extract_pages,
            commands::export_annotated_pages,
            commands::split_every,
            commands::merge_files,
            commands::print,
            commands::write_text_file,
            commands::cache_info,
            commands::clear_thumbnail_cache,
            commands::clear_recent,
            commands::doc_settings,
            commands::set_doc_settings,
            commands::page_links,
            commands::region_text,
            commands::recognize_text,
            commands::start_document_ocr,
            commands::cancel_document_ocr,
            commands::copy_text,
            commands::copy_image,
            commands::open_external,
            commands::set_fullscreen,
            commands::is_fullscreen,
            commands::set_document_title,
            commands::update_status,
            commands::update_check,
            commands::update_auto_get,
            commands::update_auto_set,
            commands::update_restart,
        ])
        .build(context)
        .expect("mPDF 를 구성하는 중 오류가 발생했습니다");

    app.run(handle_run_event);
}

/// 실행 루프의 이벤트를 처리합니다.
///
/// - 준비 완료: 업데이트로 다시 시작한 실행이면 창을 앞으로 가져옵니다. Tauri 2.13 의 재시작은 macOS 에서
///   `open -g` 로 새 앱을 뒤에 띄우기 때문입니다. `setup` 은 이 이벤트보다 먼저 끝납니다.
/// - 종료: 준비해 둔 업데이트가 있으면 설치된 번들을 바꿉니다. 창 닫기·Cmd+Q·Dock 종료·로그아웃이 모두 이 이벤트를
///   거칩니다. 다시 시작하는 경우에는 새 앱을 띄우기 전에 옵니다.
/// - macOS 열기 요청: Finder 더블클릭·"다음으로 열기"로 넘어온 PDF 를 프런트로 전달합니다. 앱이 이 요청으로
///   처음 뜬 경우에도 같은 이벤트가 오며, 그때는 대기 목록에 보관됩니다. 다른 OS 는 명령줄 인자·단일 인스턴스로
///   받습니다.
fn handle_run_event(app: &AppHandle, event: RunEvent) {
    match event {
        RunEvent::Ready => {
            let restarted = app
                .try_state::<update_store::RestartedByUpdate>()
                .is_some_and(|state| state.take());
            if restarted {
                windows::focus_target(app);
            }
        }
        RunEvent::Exit => {
            scan::drain(app);
            updater::apply_on_exit(app)
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            open_requests::deliver(app, open_requests::pdf_paths_from_urls(&urls));
        }
        _ => {}
    }
}
