//! 프런트엔드가 `invoke` 로 호출하는 명령입니다.
//!
//! - 이름은 `src/ipc/backend.ts` 메서드의 snake_case 이고, 인자 이름은 프런트가 camelCase 로 넘깁니다.
//! - `Engine` 메서드는 호출 스레드를 막으므로 모든 엔진 명령은 `async` 로 두고 블로킹 풀에서 부릅니다.
//!   동기 명령은 메인(UI) 스레드에서 돌기 때문입니다.
//! - 오류는 `{ code, message }` 객체(`CommandError`)로 보냅니다. `code` 는 화면이 사용자 문구를 고르는
//!   오류 종류(`mpdf_core::ErrorKind`)이고 `message` 는 원문입니다. 취소는 `code` 가 `cancelled`, `message` 가
//!   정확히 `"cancelled"` 입니다.
//! - 픽셀은 JSON 이 아닌 원시 바이트(`tauri::ipc::Response`)로 보냅니다. 앞 8바이트가 너비·높이
//!   (u32 LE)이고 뒤에 RGBA 가 이어집니다(`Bitmap::into_wire`).
//! - 저장(`save`·`save_as`)과 쪽 작업(편집·추출·나누기·합치기)도 블로킹 풀에서 끝날 때까지 기다리므로,
//!   500MB 문서를 쓰는 동안에도 UI 스레드는 막히지 않습니다.
//! - 세션 경로를 돌려주는 명령(`open_document`, `save_as`, `apply_page_edits`)은 그 경로를 기록하고
//!   `close_document` 는 지웁니다(`sessions`). 인쇄가 세션의 현재 파일을 찾는 데 씁니다.
//! - 쪽 영역 명령(`copy_image`, `recognize_text`)은 블로킹 풀 스레드에서 엔진에 그림을 받은 뒤 같은
//!   스레드에서 클립보드·글자 인식을 부릅니다. PDFium 워커는 그리는 동안만 씁니다.
//! - 업데이트 명령(`update_*`)의 확인·준비 실패는 오류가 아니라 상태(`failed`)로 돌려줍니다(`updater`).
//! - 창 명령(전체 화면, 제목)은 부른 창에 적용합니다. Rust 명령이라 화면에 창 권한을 더 주지 않습니다.
//! - 여러 창 명령(새 창, 목록, 다른 창 닫기, 알림)과 문서를 쥔 창의 기록은 `windows` 에 있습니다. 세션 번호는
//!   열 때 정해져 저장·쪽 편집으로 바뀌지 않으므로 그 기록은 열기·닫기와 탭 옮기기(`transfer_tab_*`)에서만 바꿉니다.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use mpdf_core::types::{
    AnnotOp, AnnotationChunk, Bitmap, Bookmark, CacheInfo, DocId, DocState, DocumentInfo,
    OutlineNode, PageEdit, PageInfo, PageLink, PageRange, PageSize, PdfPoint, PdfRect,
    RecoveredEdits, SaveOutcome, SearchChunk, SearchOptions, TextBoxFont, TextSelection,
    TileRequest,
};
use mpdf_core::{CoreError, Engine, ErrorKind};
use serde::Serialize;
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::bookmarks::BookmarkState;
use crate::close_watch::CloseWatch;
use crate::doc_settings::{DocSettings, DocSettingsState};
use crate::engine::EngineState;
use crate::error::CommandError;
use crate::open_requests::PendingFiles;
use crate::recent::{RecentFile, RecentState, SavedView};
use crate::region::RegionRequest;
use crate::runtime_profile::RuntimeProfile;
use crate::sessions::{OpenGate, SessionPaths};
use crate::update_store::UpdateStoreState;
use crate::updater::{self, UpdateInfo};
use crate::windows::placement::{self, PointerState, WindowHit};
use crate::windows::transfer::{self, TransferStarted, TransferTarget, TransferredTab};
use crate::windows::{self, SharedTopic, WindowInfo, WindowRegistry};

/// `pdfium_version` 명령의 응답입니다. 프런트의 `PdfiumVersion` 타입과 짝을 이룹니다.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfiumVersion {
    api_version: String,
    library_path: String,
}

/// 엔진 작업을 블로킹 풀에서 실행하고 코어 오류를 종류가 붙은 명령 오류로 바꿉니다.
/// 엔진이 시작되지 않았으면 시작 시 기록한 오류(`engine-unavailable`)를 돌려줍니다.
async fn run_engine<T, F>(state: &EngineState, job: F) -> Result<T, CommandError>
where
    T: Send + 'static,
    F: FnOnce(&Engine) -> Result<T, CoreError> + Send + 'static,
{
    let engine = state.engine()?;
    run_blocking(move || job(&engine).map_err(CommandError::from)).await
}

/// 앱 데이터 저장소(최근 파일, 책갈피) 작업을 블로킹 풀에서 실행합니다. 파일 입출력이 UI 스레드를
/// 막지 않게 합니다. 저장소를 준비하지 못했으면 그때 기록한 사유를 `other` 로 돌려줍니다.
async fn run_store<S, T, F>(store: Result<Arc<S>, String>, job: F) -> Result<T, CommandError>
where
    S: Send + Sync + 'static,
    T: Send + 'static,
    F: FnOnce(&S) -> Result<T, CommandError> + Send + 'static,
{
    let store = store?;
    run_blocking(move || job(&store)).await
}

/// 블로킹 작업을 블로킹 풀에서 실행합니다. 작업이 패닉하면 앱을 죽이지 않고 `other` 오류로 돌려줍니다.
async fn run_blocking<T, F>(job: F) -> Result<T, CommandError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, CommandError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|error| CommandError::other(format!("작업 스레드 오류: {error}")))?
}

/// PDFium 엔진 연결 상태를 확인합니다. 프런트가 시작 시 호출해 엔진 연결 여부를 표시합니다.
#[tauri::command]
pub async fn pdfium_version(engine: State<'_, EngineState>) -> Result<PdfiumVersion, CommandError> {
    run_engine(&engine, |engine| {
        Ok(PdfiumVersion {
            api_version: engine.api_version(),
            library_path: engine.library_path().display().to_string(),
        })
    })
    .await
}

/// 경로로 문서를 열고 세션을 만듭니다. 연 문서는 부른 창이 쥔 것으로 기록합니다.
///
/// 한 파일은 앱 전체에서 한 탭입니다. 이미 열린 파일이면(경로 표기가 달라도) 열지 않고, 그 문서를 쥔 창을 앞으로
/// 가져와 탭을 보이게 한 뒤 `already-open` 을 돌려줍니다. 쥔 창이 없는 세션(응답이 없어 강제로 닫은 창,
/// 새로 불러온 화면이 남긴 것)은 보여 줄 탭이 없으므로 새로 엽니다.
#[tauri::command]
pub async fn open_document(
    window: WebviewWindow,
    engine: State<'_, EngineState>,
    sessions: State<'_, SessionPaths>,
    gate: State<'_, OpenGate>,
    registry: State<'_, WindowRegistry>,
    path: String,
) -> Result<DocumentInfo, CommandError> {
    let _opening = gate.0.lock().await;
    let probe = path.clone();
    let open = run_engine(&engine, move |engine| {
        Ok(engine.find_open_document(Path::new(&probe)))
    })
    .await?;
    if let Some(doc) = open
        && let Some(owner) = registry.owner(doc)
    {
        windows::activate_document(window.app_handle(), &owner, doc);
        return Err(CommandError::new(
            ErrorKind::AlreadyOpen,
            format!("이미 열려 있는 파일입니다: {path}"),
        ));
    }
    let info = run_engine(&engine, move |engine| {
        engine.open_document(Path::new(&path))
    })
    .await?;
    sessions.record(&info);
    registry.own(info.doc_id, window.label());
    Ok(info)
}

/// 문서 세션을 닫습니다. 닫기에 실패해도(이미 닫힌 세션 등) 세션 경로와 쥔 창의 기록은 지웁니다.
/// 다른 창으로 옮기는 중이거나 다른 창이 쥔 문서는 닫지 않고 거절합니다(`WindowRegistry::check_close`).
#[tauri::command]
pub async fn close_document(
    window: WebviewWindow,
    engine: State<'_, EngineState>,
    sessions: State<'_, SessionPaths>,
    registry: State<'_, WindowRegistry>,
    doc_id: DocId,
) -> Result<(), CommandError> {
    registry.check_close(doc_id, window.label())?;
    let result = run_engine(&engine, move |engine| engine.close_document(doc_id)).await;
    sessions.forget(doc_id);
    registry.disown(doc_id);
    result
}

/// 모든 쪽의 표시 크기를 쪽 순서대로 반환합니다.
#[tauri::command]
pub async fn page_sizes(
    engine: State<'_, EngineState>,
    doc_id: DocId,
) -> Result<Vec<PageSize>, CommandError> {
    run_engine(&engine, move |engine| engine.page_sizes(doc_id)).await
}

/// 한 쪽의 회전·상자 정보를 반환합니다.
#[tauri::command]
pub async fn page_info(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    page: u32,
) -> Result<PageInfo, CommandError> {
    run_engine(&engine, move |engine| engine.page_info(doc_id, page)).await
}

/// 타일을 렌더해 원시 바이트로 반환합니다. 대기 중 취소되면 `"cancelled"` 오류입니다.
#[tauri::command]
pub async fn render_tile(
    engine: State<'_, EngineState>,
    request: TileRequest,
) -> Result<Response, CommandError> {
    run_engine(&engine, move |engine| {
        engine.render_tile(request).map(Bitmap::into_wire)
    })
    .await
    .map(Response::new)
}

/// 아직 시작하지 않은 타일 요청을 취소합니다.
#[tauri::command]
pub async fn cancel_renders(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    request_ids: Vec<u64>,
) -> Result<(), CommandError> {
    run_engine(&engine, move |engine| {
        engine.cancel_renders(doc_id, &request_ids);
        Ok(())
    })
    .await
}

/// 긴 변이 `max_size` 픽셀인 썸네일을 원시 바이트로 반환합니다.
#[tauri::command]
pub async fn render_thumbnail(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    page: u32,
    max_size: u32,
) -> Result<Response, CommandError> {
    run_engine(&engine, move |engine| {
        engine
            .render_thumbnail(doc_id, page, max_size)
            .map(Bitmap::into_wire)
    })
    .await
    .map(Response::new)
}

/// 문서를 열지 않고 파일의 첫 쪽(표지)을 긴 변이 `max_size` 픽셀인 썸네일로 그려 원시 바이트로 반환합니다.
#[tauri::command]
pub async fn cover_thumbnail(
    engine: State<'_, EngineState>,
    path: String,
    max_size: u32,
) -> Result<Response, CommandError> {
    run_engine(&engine, move |engine| {
        engine
            .cover_thumbnail(Path::new(&path), max_size)
            .map(Bitmap::into_wire)
    })
    .await
    .map(Response::new)
}

/// 목차를 반환합니다. 없으면 빈 목록입니다.
#[tauri::command]
pub async fn outline(
    engine: State<'_, EngineState>,
    doc_id: DocId,
) -> Result<Vec<OutlineNode>, CommandError> {
    run_engine(&engine, move |engine| engine.outline(doc_id)).await
}

/// `from_page` 부터 최대 `page_count` 쪽을 검색합니다.
#[tauri::command]
pub async fn search(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    query: String,
    options: SearchOptions,
    from_page: u32,
    page_count: u32,
) -> Result<SearchChunk, CommandError> {
    run_engine(&engine, move |engine| {
        engine.search(doc_id, &query, options, from_page, page_count)
    })
    .await
}

/// 한 쪽에서 두 점 사이의 텍스트와 사각형을 반환합니다.
#[tauri::command]
pub async fn text_rects(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    page: u32,
    from: PdfPoint,
    to: PdfPoint,
) -> Result<TextSelection, CommandError> {
    run_engine(&engine, move |engine| {
        engine.text_rects(doc_id, page, from, to)
    })
    .await
}

/// `from_page` 부터 최대 `page_count` 쪽의 주석을 파일에 저장된 상태 그대로 읽습니다.
#[tauri::command]
pub async fn list_annotations(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    from_page: u32,
    page_count: u32,
) -> Result<AnnotationChunk, CommandError> {
    run_engine(&engine, move |engine| {
        engine.list_annotations(doc_id, from_page, page_count)
    })
    .await
}

/// 미저장 주석 연산을 코어에 순서대로 기록합니다(저널에도 남습니다).
#[tauri::command]
pub async fn apply_annotation_ops(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    ops: Vec<AnnotOp>,
) -> Result<(), CommandError> {
    run_engine(&engine, move |engine| {
        engine.apply_annotation_ops(doc_id, ops)
    })
    .await
}

/// 문서 상태 묶음(책갈피·책 쪽 번호 맞춤·마지막 읽던 자리)을 미저장 변경으로 기록합니다(저널에도 남습니다).
/// 파일에는 다음 저장 때 들어갑니다.
#[tauri::command]
pub async fn set_doc_state(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    state: DocState,
) -> Result<(), CommandError> {
    run_engine(&engine, move |engine| engine.set_doc_state(doc_id, state)).await
}

/// 지난 실행에서 남은 미저장 변경(주석 연산과 마지막 문서 상태 묶음)을 받습니다.
#[tauri::command]
pub async fn take_recovered_ops(
    engine: State<'_, EngineState>,
    doc_id: DocId,
) -> Result<RecoveredEdits, CommandError> {
    run_engine(&engine, move |engine| engine.take_recovered_ops(doc_id)).await
}

/// 지난 실행에서 남은 미저장 변경을 버립니다.
#[tauri::command]
pub async fn discard_recovered_ops(
    engine: State<'_, EngineState>,
    doc_id: DocId,
) -> Result<(), CommandError> {
    run_engine(&engine, move |engine| engine.discard_recovered_ops(doc_id)).await
}

/// 미저장 변경(주석 연산·문서 상태 묶음)을 파일에 기록합니다.
#[tauri::command]
pub async fn save(
    engine: State<'_, EngineState>,
    doc_id: DocId,
) -> Result<SaveOutcome, CommandError> {
    run_engine(&engine, move |engine| engine.save(doc_id)).await
}

/// 미저장 변경을 반영한 사본을 `path` 에 쓰고, 이 세션이 그 파일을 가리키게 바꿉니다.
/// 새 경로의 최근 파일 등록은 프런트가 `touch_recent` 로 합니다.
#[tauri::command]
pub async fn save_as(
    engine: State<'_, EngineState>,
    sessions: State<'_, SessionPaths>,
    doc_id: DocId,
    path: String,
) -> Result<DocumentInfo, CommandError> {
    let info = run_engine(&engine, move |engine| {
        engine.save_as(doc_id, Path::new(&path))
    })
    .await?;
    sessions.record(&info);
    Ok(info)
}

/// 텍스트 박스에 쓰는 글꼴 정보를 받습니다.
#[tauri::command]
pub async fn text_box_font(engine: State<'_, EngineState>) -> Result<TextBoxFont, CommandError> {
    run_engine(&engine, |engine| engine.text_box_font()).await
}

/// 쪽 편집(순서 변경·삭제·회전)을 파일에 씁니다. `target_path` 가 있으면 그 경로에 새로 쓰고 세션이 그
/// 파일을 가리키게 하므로, 돌려받은 경로를 세션 경로로 기록합니다. `doc_state` 는 편집 뒤 쪽 번호의 문서
/// 상태 묶음이며 쪽 편집과 한 번에 기록합니다(없으면 파일의 묶음을 그대로 둡니다).
#[tauri::command]
pub async fn apply_page_edits(
    engine: State<'_, EngineState>,
    sessions: State<'_, SessionPaths>,
    doc_id: DocId,
    edit: PageEdit,
    target_path: Option<String>,
    doc_state: Option<DocState>,
) -> Result<DocumentInfo, CommandError> {
    let info = run_engine(&engine, move |engine| {
        engine.apply_page_edits(
            doc_id,
            edit,
            target_path.as_deref().map(Path::new),
            doc_state,
        )
    })
    .await?;
    sessions.record(&info);
    Ok(info)
}

/// 고른 쪽 범위들을 순서대로 이어 `target_path` 에 새 파일로 씁니다. 쓴 쪽 수를 돌려줍니다.
#[tauri::command]
pub async fn extract_pages(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    ranges: Vec<PageRange>,
    target_path: String,
) -> Result<u32, CommandError> {
    run_engine(&engine, move |engine| {
        engine.extract_pages(doc_id, ranges, Path::new(&target_path))
    })
    .await
}

/// 선택한 쪽과 그 쪽들의 미저장 주석을 함께 새 PDF로 내보냅니다.
#[tauri::command]
pub async fn export_annotated_pages(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    ranges: Vec<PageRange>,
    target_path: String,
) -> Result<u32, CommandError> {
    run_engine(&engine, move |engine| {
        engine.export_annotated_pages(doc_id, ranges, Path::new(&target_path))
    })
    .await
}

/// 문서를 `pages_per_file` 쪽씩 잘라 `target_dir` 에 씁니다. 만든 파일 경로를 순서대로 돌려줍니다.
#[tauri::command]
pub async fn split_every(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    pages_per_file: u32,
    target_dir: String,
    base_name: String,
) -> Result<Vec<String>, CommandError> {
    let files = run_engine(&engine, move |engine| {
        engine.split_every(doc_id, pages_per_file, Path::new(&target_dir), &base_name)
    })
    .await?;
    Ok(files
        .iter()
        .map(|file| file.to_string_lossy().into_owned())
        .collect())
}

/// 여러 PDF 를 순서대로 이어 `target_path` 에 새 파일로 씁니다. 합친 쪽 수를 돌려줍니다.
#[tauri::command]
pub async fn merge_files(
    engine: State<'_, EngineState>,
    paths: Vec<String>,
    target_path: String,
) -> Result<u32, CommandError> {
    run_engine(&engine, move |engine| {
        let sources = paths.into_iter().map(PathBuf::from).collect();
        engine.merge_files(sources, Path::new(&target_path))
    })
    .await
}

/// 세션의 현재 파일을 OS 인쇄 대화상자로 보냅니다(`print` 모듈). 부른 창에 대화상자를 붙입니다.
#[tauri::command]
pub async fn print(
    window: WebviewWindow,
    sessions: State<'_, SessionPaths>,
    doc_id: DocId,
) -> Result<(), CommandError> {
    let path = sessions
        .path(doc_id)
        .ok_or_else(|| CommandError::from(CoreError::UnknownDocument(doc_id)))?;
    crate::print::print_file(window, PathBuf::from(path)).await
}

/// UTF-8 텍스트 파일을 씁니다(주석 요약 내보내기). 임시 파일에 쓴 뒤 교체하므로 쓰는 도중 멈춰도
/// 기존 파일이 깨지지 않습니다. 같은 경로의 파일은 덮어씁니다.
#[tauri::command]
pub async fn write_text_file(path: String, text: String) -> Result<(), CommandError> {
    run_blocking(move || {
        crate::json_store::write_bytes(Path::new(&path), text.as_bytes())
            .map_err(|error| CommandError::io("파일을 쓰지 못했습니다", &error))
    })
    .await
}

/// 디스크에 쌓인 데이터 크기를 받습니다.
#[tauri::command]
pub async fn cache_info(engine: State<'_, EngineState>) -> Result<CacheInfo, CommandError> {
    run_engine(&engine, |engine| engine.cache_info()).await
}

/// 썸네일 캐시를 비웁니다. 지운 바이트 수를 돌려줍니다.
#[tauri::command]
pub async fn clear_thumbnail_cache(engine: State<'_, EngineState>) -> Result<u64, CommandError> {
    run_engine(&engine, |engine| engine.clear_thumbnail_cache()).await
}

/// 최근 파일 기록(문서별 보기 위치 포함)을 지웁니다. 즐겨찾기는 남습니다. 책갈피와 책별 보기 설정은
/// 지우지 않습니다.
#[tauri::command]
pub async fn clear_recent(recent: State<'_, RecentState>) -> Result<(), CommandError> {
    run_store(recent.store(), |store| {
        store
            .clear()
            .map_err(|error| CommandError::io("최근 파일 기록을 지우지 못했습니다", &error))
    })
    .await
}

/// 부른 창의 프런트가 닫기 요청을 받았다고 알립니다. 처리기를 부르기 전에 호출되며, 이 확인이 오지 않으면
/// 셸이 프런트가 멈춘 것으로 보고 창을 닫습니다(`close_watch`).
#[tauri::command]
pub fn acknowledge_close_request(window: WebviewWindow, watch: State<'_, CloseWatch>) {
    watch.acknowledge(window.label());
}

/// 부른 창이 닫기를 거절했다고 알립니다(저장 확인에서 취소 등). 그 창의 차례였던 종료·다른 창 닫기를 멈춥니다.
#[tauri::command]
pub fn close_request_declined(window: WebviewWindow, registry: State<'_, WindowRegistry>) {
    registry.declined(window.label());
}

/// 부른 창이 파괴되기 직전에 열려 있던 파일 경로를 알립니다. 다른 창 닫기(`close_other_windows`)가 모읍니다.
#[tauri::command]
pub fn window_closing(
    window: WebviewWindow,
    registry: State<'_, WindowRegistry>,
    paths: Vec<String>,
) {
    registry.closing(window.label(), paths);
}

/// 부른 창을 뺀 모든 창을 최근 사용 순으로 하나씩 닫고, 닫힌 창들에 열려 있던 경로를 닫은 순서대로 돌려줍니다.
/// 어느 창이 거절하면 `close-declined` 이고, 그때까지 닫힌 창은 닫힌 채 둡니다.
#[tauri::command]
pub async fn close_other_windows(window: WebviewWindow) -> Result<Vec<String>, CommandError> {
    windows::close_others(&window).await
}

/// 새 창을 만들어 앞으로 가져오고 그 이름을 돌려줍니다.
#[tauri::command]
pub async fn new_window(window: WebviewWindow) -> Result<String, CommandError> {
    windows::open_window(window.app_handle(), Some(window.label()))
}

/// 살아 있는 창을 최근 사용 순으로 돌려줍니다.
#[tauri::command]
pub async fn list_windows(window: WebviewWindow) -> Result<Vec<WindowInfo>, CommandError> {
    Ok(windows::list(&window))
}

/// 창들이 함께 쓰는 값을 바꿨다고 부른 창을 뺀 모든 창에 알립니다. 받은 창이 저장소에서 다시 읽습니다.
#[tauri::command]
pub async fn notify_windows(window: WebviewWindow, topic: SharedTopic) -> Result<(), CommandError> {
    windows::notify_others(&window, topic);
    Ok(())
}

/// 부른 창의 탭을 다른 창으로 옮기기 시작합니다. 새 창을 만들거나 받을 창에 알리고, 토큰과 받을 창 이름을 돌려줍니다.
/// `payload` 는 화면 상태(JSON 문자열)이며 해석하지 않고 그대로 넘깁니다.
#[tauri::command]
pub async fn transfer_tab_begin(
    window: WebviewWindow,
    doc_id: DocId,
    payload: String,
    target: TransferTarget,
) -> Result<TransferStarted, CommandError> {
    transfer::begin(&window, doc_id, payload, &target)
}

/// 부른 창이 받을 차례인 탭의 토큰을 맡긴 순서대로 돌려줍니다. 새 창이 뜨면서 부릅니다.
#[tauri::command]
pub async fn pending_adoptions(
    window: WebviewWindow,
    registry: State<'_, WindowRegistry>,
) -> Result<Vec<String>, CommandError> {
    Ok(registry.pending_adoptions(window.label()))
}

/// 부른 창이 받을 탭의 내용을 돌려줍니다. 확정 전까지 여러 번 불러도 같습니다.
#[tauri::command]
pub async fn transfer_tab_take(
    window: WebviewWindow,
    token: String,
) -> Result<TransferredTab, CommandError> {
    transfer::take(&window, &token)
}

/// 부른 창이 탭을 받았다고 확정합니다. 문서의 소유자가 부른 창으로 바뀝니다.
#[tauri::command]
pub async fn transfer_tab_commit(window: WebviewWindow, token: String) -> Result<(), CommandError> {
    transfer::commit(&window, &token)
}

/// 탭 옮기기를 그만둡니다. 받을 창과 보낸 창이 부를 수 있고, 탭은 보낸 창에 남습니다.
#[tauri::command]
pub async fn transfer_tab_fail(
    window: WebviewWindow,
    token: String,
    reason: String,
) -> Result<(), CommandError> {
    transfer::fail(&window, &token, &reason)
}

/// 부른 창을 뺀 모든 창에 탭을 부른 창으로 보내라고 알리고, 알린 창 수를 돌려줍니다.
#[tauri::command]
pub async fn merge_all_windows(window: WebviewWindow) -> Result<usize, CommandError> {
    transfer::merge_all(&window)
}

/// 부른 창을 앞으로 가져옵니다. 뒤에 있는 창이 사용자에게 묻기 직전에 부릅니다(창 합치기의 쪽 편집 확인 등).
#[tauri::command]
pub async fn bring_to_front(window: WebviewWindow) -> Result<(), CommandError> {
    windows::focus(window.app_handle(), window.label());
    Ok(())
}

/// 화면의 한 점(논리 픽셀, `pointer_state` 의 위치)에 있는 창을 찾습니다. 겹치면 최근에 쓴 창이고 없으면 null 입니다.
#[tauri::command]
pub async fn window_at(
    window: WebviewWindow,
    x: f64,
    y: f64,
) -> Result<Option<WindowHit>, CommandError> {
    Ok(placement::window_at(&window, x, y))
}

/// 포인터의 지금 화면 위치(`window_at` 과 같은 좌표계)와 부른 창의 웹뷰 기준 위치, 제목 막대 높이, 단추가 눌려 있는지를
/// 알려 줍니다. 탭 끌기가 끝난 자리와, 취소인지 놓은 것인지를 가리는 데 씁니다. macOS 밖에서는 구현이 없어 오류입니다.
#[tauri::command]
pub async fn pointer_state(window: WebviewWindow) -> Result<PointerState, CommandError> {
    placement::pointer_state(&window)
        .ok_or_else(|| CommandError::other("포인터 상태를 읽지 못했습니다"))
}

/// 최근 파일 목록을 최근 순으로 반환합니다. 디스크에 없는 파일은 뺍니다.
#[tauri::command]
pub async fn recent_files(recent: State<'_, RecentState>) -> Result<Vec<RecentFile>, CommandError> {
    run_store(recent.store(), |store| Ok(store.list())).await
}

/// 문서를 열었음을 기록합니다(최근 파일 맨 앞으로). 쪽 수를 넘기지 않으면 기록해 둔 값을 유지합니다.
#[tauri::command]
pub async fn touch_recent(
    recent: State<'_, RecentState>,
    path: String,
    page_count: Option<u32>,
) -> Result<(), CommandError> {
    run_store(recent.store(), move |store| {
        store
            .touch(&path, page_count)
            .map_err(|error| CommandError::io("최근 파일 목록을 저장하지 못했습니다", &error))
    })
    .await
}

/// 최근 파일을 즐겨찾기에 넣거나 뺍니다. 기록에 없는 경로는 무시합니다.
#[tauri::command]
pub async fn set_recent_pinned(
    recent: State<'_, RecentState>,
    path: String,
    pinned: bool,
) -> Result<(), CommandError> {
    run_store(recent.store(), move |store| {
        store
            .set_pinned(&path, pinned)
            .map_err(|error| CommandError::io("즐겨찾기를 저장하지 못했습니다", &error))
    })
    .await
}

/// 최근 파일 기록에서 한 건을 지웁니다(즐겨찾기여도 지움). 파일은 그대로 둡니다.
#[tauri::command]
pub async fn remove_recent(
    recent: State<'_, RecentState>,
    path: String,
) -> Result<(), CommandError> {
    run_store(recent.store(), move |store| {
        store
            .remove(&path)
            .map_err(|error| CommandError::io("최근 파일 기록을 지우지 못했습니다", &error))
    })
    .await
}

/// 최근 파일을 Finder 에서 보여 줍니다. 기록에 없는 경로는 거절합니다(`external`).
#[tauri::command]
pub async fn reveal_recent(
    recent: State<'_, RecentState>,
    path: String,
) -> Result<(), CommandError> {
    run_store(recent.store(), move |store| {
        crate::external::reveal_recent(store, &path)
    })
    .await
}

/// 문서의 마지막 보기 상태를 저장합니다.
#[tauri::command]
pub async fn save_view(
    recent: State<'_, RecentState>,
    path: String,
    view: SavedView,
) -> Result<(), CommandError> {
    run_store(recent.store(), move |store| {
        store
            .save_view(&path, view)
            .map_err(|error| CommandError::io("보기 상태를 저장하지 못했습니다", &error))
    })
    .await
}

/// 앱 데이터에 남은 옛 책갈피(파일 경로별)를 쪽 순서로 받습니다. 없으면 빈 목록입니다.
/// 지금 책갈피는 PDF 안의 문서 상태 묶음(`set_doc_state`)에 있습니다.
#[tauri::command]
pub async fn bookmarks(
    bookmarks: State<'_, BookmarkState>,
    path: String,
) -> Result<Vec<Bookmark>, CommandError> {
    run_store(bookmarks.store(), move |store| Ok(store.get(&path))).await
}

/// 앱 데이터의 옛 책갈피를 바꿔 씁니다. 화면은 PDF 로 옮긴 뒤 빈 목록을 보내 지우는 데만 씁니다.
#[tauri::command]
pub async fn set_bookmarks(
    state: State<'_, BookmarkState>,
    path: String,
    bookmarks: Vec<Bookmark>,
) -> Result<(), CommandError> {
    run_store(state.store(), move |store| {
        store
            .set(&path, bookmarks)
            .map_err(|error| CommandError::io("책갈피를 저장하지 못했습니다", &error))
    })
    .await
}

/// 파일 경로에 딸린 보기 설정을 받습니다. 없으면 빈 설정입니다.
#[tauri::command]
pub async fn doc_settings(
    state: State<'_, DocSettingsState>,
    path: String,
) -> Result<DocSettings, CommandError> {
    run_store(state.store(), move |store| Ok(store.get(&path))).await
}

/// 파일 경로의 보기 설정 전체를 바꿔 씁니다(빈 설정이면 지웁니다).
#[tauri::command]
pub async fn set_doc_settings(
    state: State<'_, DocSettingsState>,
    path: String,
    settings: DocSettings,
) -> Result<(), CommandError> {
    run_store(state.store(), move |store| {
        store
            .set(&path, settings)
            .map_err(|error| CommandError::io("보기 설정을 저장하지 못했습니다", &error))
    })
    .await
}

/// 한 쪽의 링크 목록을 받습니다. 없으면 빈 목록입니다.
#[tauri::command]
pub async fn page_links(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    page: u32,
) -> Result<Vec<PageLink>, CommandError> {
    run_engine(&engine, move |engine| engine.page_links(doc_id, page)).await
}

/// 한 쪽의 사각형 안에 있는 글자를 받습니다. 없으면 빈 문자열입니다.
#[tauri::command]
pub async fn region_text(
    engine: State<'_, EngineState>,
    doc_id: DocId,
    page: u32,
    rect: PdfRect,
) -> Result<String, CommandError> {
    run_engine(&engine, move |engine| {
        engine.region_text(doc_id, page, rect)
    })
    .await
}

/// 쪽의 한 영역을 그려 글자를 인식합니다(`ocr`). 지원하지 않는 OS 에서는 `unsupported` 입니다.
#[tauri::command]
pub async fn recognize_text(
    engine: State<'_, EngineState>,
    request: RegionRequest,
) -> Result<String, CommandError> {
    let engine = engine.engine()?;
    run_blocking(move || crate::ocr::recognize_region(&engine, &request)).await
}

/// 선택한 쪽의 글자를 인식하고 새 PDF를 만듭니다.
#[tauri::command]
pub async fn start_document_ocr(
    engine: State<'_, EngineState>,
    jobs: State<'_, crate::document_ocr::Jobs>,
    doc_id: DocId,
    target_path: String,
    ranges: Vec<PageRange>,
    job_id: String,
    on_progress: tauri::ipc::Channel<crate::document_ocr::Progress>,
) -> Result<crate::document_ocr::Progress, CommandError> {
    let engine = engine.engine()?;
    let lease = jobs.begin(job_id)?;
    run_blocking(move || {
        crate::document_ocr::run(
            &engine,
            lease,
            doc_id,
            Path::new(&target_path),
            &ranges,
            |p| on_progress.send(p).is_ok(),
        )
    })
    .await
}

/// 현재 실행 중인 문서 인식을 중단합니다.
#[tauri::command]
pub fn cancel_document_ocr(jobs: State<'_, crate::document_ocr::Jobs>, job_id: String) {
    jobs.cancel(&job_id);
}

/// 글자를 클립보드에 넣습니다.
#[tauri::command]
pub async fn copy_text(text: String) -> Result<(), CommandError> {
    run_blocking(move || crate::clipboard::copy_text(&text)).await
}

/// 쪽의 한 영역을 그려 그림으로 클립보드에 넣습니다.
#[tauri::command]
pub async fn copy_image(
    engine: State<'_, EngineState>,
    request: RegionRequest,
) -> Result<(), CommandError> {
    let engine = engine.engine()?;
    run_blocking(move || {
        let bitmap = crate::region::render(&engine, &request)?;
        crate::clipboard::copy_image(bitmap)
    })
    .await
}

/// 주소를 기본 프로그램으로 엽니다. http, https, mailto 만 열고 그 밖은 거절합니다(`external`).
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), CommandError> {
    run_blocking(move || crate::external::open(&url)).await
}

/// 부른 창을 전체 화면으로 바꾸거나 되돌립니다.
#[tauri::command]
pub async fn set_fullscreen(window: WebviewWindow, on: bool) -> Result<(), CommandError> {
    window
        .set_fullscreen(on)
        .map_err(|error| CommandError::other(format!("전체 화면을 바꾸지 못했습니다: {error}")))
}

/// 부른 창이 지금 전체 화면인지 알려 줍니다.
#[tauri::command]
pub async fn is_fullscreen(window: WebviewWindow) -> Result<bool, CommandError> {
    window
        .is_fullscreen()
        .map_err(|error| CommandError::other(format!("전체 화면 상태를 읽지 못했습니다: {error}")))
}

/// 부른 창의 제목에 문서 이름과 저장하지 않은 변경 표시를 보입니다(`window`). 이름이 없으면 기본 제목
/// (실행 환경이 정한 제목)으로 되돌립니다. 이름은 창 목록(`list_windows`)의 `document` 로도 씁니다.
#[tauri::command]
pub async fn set_document_title(
    window: WebviewWindow,
    profile: State<'_, RuntimeProfile>,
    registry: State<'_, WindowRegistry>,
    name: Option<String>,
    dirty: bool,
) -> Result<(), CommandError> {
    registry.show_document(window.label(), name.as_deref());
    let title = crate::window::document_title(&profile.info.title, name.as_deref(), dirty);
    window
        .set_title(&title)
        .map_err(|error| CommandError::other(format!("창 제목을 바꾸지 못했습니다: {error}")))
}

/// 앱 시작 전·직후에 파일 연결·명령줄 인자로 넘어온 경로를 한 번 넘깁니다.
/// 이 호출 뒤에 부른 창으로 들어오는 요청은 `mpdf://open-files` 이벤트로 갑니다.
#[tauri::command]
pub fn take_pending_files(window: WebviewWindow, pending: State<'_, PendingFiles>) -> Vec<String> {
    pending.take(window.label())
}

/// 업데이트 상태를 받습니다. 네트워크를 쓰지 않습니다.
#[tauri::command]
pub async fn update_status(app: AppHandle) -> Result<UpdateInfo, CommandError> {
    run_blocking(move || Ok(updater::update_info(&app))).await
}

/// 지금 확인하고 새 버전이면 받아 준비해 둔 뒤 결과를 돌려줍니다. 실패도 상태(`failed`)로 돌려줍니다.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateInfo, CommandError> {
    Ok(updater::check_and_stage(&app).await)
}

/// 업데이트 자동 확인 설정을 받습니다. 저장한 적이 없으면 실행 환경의 기본값입니다.
#[tauri::command]
pub async fn update_auto_get(
    state: State<'_, UpdateStoreState>,
    profile: State<'_, RuntimeProfile>,
) -> Result<bool, CommandError> {
    let default = profile.update_auto_check_default();
    run_store(state.store(), move |store| Ok(store.auto_check(default))).await
}

/// 업데이트 자동 확인 설정을 저장합니다. 다음 확인 시각부터 따릅니다.
#[tauri::command]
pub async fn update_auto_set(
    state: State<'_, UpdateStoreState>,
    enabled: bool,
) -> Result<(), CommandError> {
    run_store(state.store(), move |store| {
        store
            .set_auto_check(enabled)
            .map_err(|error| CommandError::io("업데이트 설정을 저장하지 못했습니다", &error))
    })
    .await
}

/// 준비해 둔 새 버전으로 설치된 번들을 바꾸고 앱을 다시 시작합니다. 성공하면 돌아오지 않고, 바꾸지 못하면 다시
/// 시작하지 않고 오류를 돌려줍니다.
///
/// Tauri 의 재시작은 창 닫기 요청을 거치지 않으므로, 창 닫기와 같은 저장 확인을 마친 화면만 부릅니다.
/// `reopen` 은 다음 시작 때 다시 열 파일 경로입니다. 비어 있어도 적어, 다시 뜬 앱이 창을 앞으로 가져올 표시로
/// 씁니다. 화면은 이미 문서 세션을 닫았으므로, 이 목록을 적지 못해도 기록만 남기고 다시 시작합니다.
#[tauri::command]
pub async fn update_restart(
    app: AppHandle,
    state: State<'_, UpdateStoreState>,
    reopen: Vec<String>,
) -> Result<(), CommandError> {
    let handle = app.clone();
    run_blocking(move || {
        crate::scan::drain(&handle);
        updater::apply_for_restart(&handle)
    })
    .await?;
    let written = run_store(state.store(), move |store| {
        store
            .write_reopen(reopen)
            .map_err(|error| CommandError::io("다시 열 파일 목록을 쓰지 못했습니다", &error))
    })
    .await;
    if let Err(error) = written {
        eprintln!(
            "[mpdf] 다시 시작한 뒤 파일을 다시 열거나 창을 앞으로 가져올 수 없습니다: {}",
            error.message
        );
    }
    app.restart()
}
