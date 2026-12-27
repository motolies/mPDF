//! 여러 창을 다루는 장부와 창 동작입니다. 모든 창은 같은 화면을 띄운 동등한 문서 창이고, 처음 창(`main`)이 닫혀도
//! 나머지 창은 그대로 동작합니다.
//!
//! - [`WindowRegistry`]: 최근 사용 순서, 문서를 쥔 창, 여러 창을 차례로 닫는 흐름을 기록합니다. Tauri 핸들을 쓰지
//!   않는 로직이며, 닫기 요청을 보낼 창 이름만 돌려줍니다.
//! - 나머지 함수: 장부가 정한 창에 실제로 이벤트·닫기 요청을 보내고 새 창을 만듭니다. 장부의 잠금을 쥔 채로는 창을
//!   부르지 않습니다.
//!
//! 탭 옮기기의 보관과 확정은 하위 모듈 [`transfer`] 에 있습니다. 문서 소유와 한 잠금으로 바꿔야 해서 같은 장부를
//! 씁니다.
//!
//! 여러 창 닫기(종료, 다른 창 닫기): 창 하나에 닫기를 요청하고, 그 창이 파괴되면 다음 창으로 넘어갑니다. 창이
//! 거절하면(`close_request_declined`) 거기서 멈추고, 이미 닫힌 창은 닫힌 채 둡니다. 마지막 창이 파괴되면 Tauri 가
//! 앱을 끝내므로 저장 확인을 건너뛰는 종료는 하지 않습니다.

pub mod placement;
pub mod transfer;

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use mpdf_core::ErrorKind;
use mpdf_core::types::DocId;
use serde::{Deserialize, Serialize};
use tauri::utils::config::WindowConfig;
use tauri::{
    AppHandle, Emitter, LogicalPosition, Manager, Runtime, Webview, WebviewWindow,
    WebviewWindowBuilder, Window,
};
use tokio::sync::oneshot;

use crate::close_watch::CloseWatch;
use crate::error::CommandError;
use crate::json_store::lock;
use crate::open_requests::PendingFiles;
use transfer::Transfer;

/// 문서를 쥔 창에 그 탭을 보이라고 알리는 이벤트 이름입니다. `src/ipc/tauri.ts` 와 같아야 합니다.
pub const ACTIVATE_DOC_EVENT: &str = "mpdf://activate-doc";

/// 창들이 함께 쓰는 값이 바뀌었다고 알리는 이벤트 이름입니다. `src/ipc/tauri.ts` 와 같아야 합니다.
pub const SHARED_CHANGED_EVENT: &str = "mpdf://shared-changed";

/// 실행 중에 만드는 창의 이름 머리입니다. `capabilities/default.json` 의 `doc-*` 와 맞아야 합니다.
const LABEL_PREFIX: &str = "doc-";

/// 새 창을 연 창에서 오른쪽 아래로 비껴 놓는 거리(논리 픽셀)입니다.
const CASCADE_OFFSET: f64 = 24.0;

/// 창들이 함께 쓰는 값의 종류입니다. 프런트가 `notify_windows` 로 넘기는 값과 같습니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SharedTopic {
    Settings,
    Recents,
    AnnotStyles,
}

/// [`SHARED_CHANGED_EVENT`] 의 내용입니다.
#[derive(Debug, Clone, Serialize)]
struct SharedChanged {
    topic: SharedTopic,
}

/// [`ACTIVATE_DOC_EVENT`] 의 내용입니다.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActivateDoc {
    doc_id: DocId,
}

/// `list_windows` 가 돌려주는 창 하나입니다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WindowInfo {
    label: String,
    title: String,
    /// 지금 보이는 문서의 이름입니다. 시작 화면이면 없습니다(JSON 은 null).
    document: Option<String>,
    /// 부른 창인지 여부입니다.
    current: bool,
}

/// 앱 상태로 두는 창 장부입니다.
#[derive(Debug, Default)]
pub struct WindowRegistry(Mutex<Ledger>);

/// 장부의 내용입니다.
#[derive(Debug, Default)]
struct Ledger {
    /// 살아 있는 창 이름입니다. 최근에 쓴 창이 앞입니다.
    recent: Vec<String>,
    /// 문서 세션 → 그 탭을 가진 창 이름입니다.
    owners: HashMap<DocId, String>,
    /// 진행 중인 여러 창 닫기입니다. 한 번에 하나만 합니다.
    flow: Option<CloseFlow>,
    /// 지금까지 만든 창 이름 번호입니다.
    last_number: u32,
    /// 다른 창으로 옮기는 중인 탭입니다(맡긴 순서).
    transfers: Vec<Transfer>,
    /// 화면을 한 번이라도 불러오기 시작한 창입니다. 첫 화면과 새로 고침을 구분합니다.
    loaded: HashSet<String>,
    /// 창 이름 → 지금 보이는 문서의 이름입니다. 시작 화면인 창은 없습니다.
    documents: HashMap<String, String>,
}

/// 여러 창을 차례로 닫는 흐름입니다.
#[derive(Debug)]
struct CloseFlow {
    /// 닫기를 요청하고 기다리는 창입니다.
    current: String,
    /// 다른 창 닫기일 때만 있습니다. 종료는 남길 창도 결과를 받을 곳도 없습니다.
    others: Option<CloseOthers>,
}

/// 다른 창 닫기에서 남길 창과 모으는 결과입니다.
#[derive(Debug)]
struct CloseOthers {
    keeper: String,
    /// 닫힌 창이 알린 탭 경로입니다(알린 순서).
    paths: Vec<(String, Vec<String>)>,
    /// 모두 닫히면 경로를 보냅니다. 흐름이 멈추면 보내지 않고 버려져 받는 쪽이 알아챕니다.
    done: oneshot::Sender<Vec<String>>,
}

impl WindowRegistry {
    /// 창을 가장 오래된 자리에 더합니다. 이미 있으면 그대로 둡니다. 포커스를 얻으면 [`Self::focused`] 가 앞으로 옮깁니다.
    pub fn add(&self, label: &str) {
        let mut ledger = lock(&self.0);
        if !ledger.recent.iter().any(|known| known == label) {
            ledger.recent.push(label.to_owned());
        }
    }

    /// 포커스를 얻은 창을 맨 앞으로 옮깁니다. 장부에 없는 창(이미 파괴됨)은 무시합니다.
    pub fn focused(&self, label: &str) {
        let mut ledger = lock(&self.0);
        if let Some(index) = ledger.recent.iter().position(|known| known == label) {
            ledger.recent[..=index].rotate_right(1);
        }
    }

    /// 메뉴 명령·열기 요청을 받을 창(가장 최근에 쓴 창)입니다.
    pub fn target(&self) -> Option<String> {
        lock(&self.0).recent.first().cloned()
    }

    /// 살아 있는 창 이름을 최근 사용 순으로 돌려줍니다.
    pub fn labels(&self) -> Vec<String> {
        lock(&self.0).recent.clone()
    }

    /// 새 창의 이름을 정합니다. 한 실행 안에서 다시 쓰지 않습니다.
    fn next_label(&self) -> String {
        lock(&self.0).next_label()
    }

    /// 종료나 다른 창 닫기가 진행 중인지 여부입니다.
    fn is_closing(&self) -> bool {
        lock(&self.0).flow.is_some()
    }

    /// 창이 지금 보이는 문서의 이름을 기억합니다. 이름이 없거나 비어 있으면(시작 화면) 지웁니다. 장부에 없는 창은
    /// 무시합니다.
    pub fn show_document(&self, label: &str, name: Option<&str>) {
        let mut ledger = lock(&self.0);
        let name = name.map(str::trim).filter(|name| !name.is_empty());
        match name {
            Some(name) if ledger.recent.iter().any(|known| known == label) => {
                ledger.documents.insert(label.to_owned(), name.to_owned());
            }
            _ => {
                ledger.documents.remove(label);
            }
        }
    }

    /// 창이 지금 보이는 문서의 이름입니다.
    fn shown_document(&self, label: &str) -> Option<String> {
        lock(&self.0).documents.get(label).cloned()
    }

    /// 문서를 쥔 창을 기록합니다. 여는 사이에 파괴된 창이면 기록하지 않습니다.
    pub fn own(&self, doc: DocId, label: &str) {
        let mut ledger = lock(&self.0);
        if ledger.recent.iter().any(|known| known == label) {
            ledger.owners.insert(doc, label.to_owned());
        }
    }

    /// 닫은 문서의 기록을 지웁니다.
    pub fn disown(&self, doc: DocId) {
        lock(&self.0).owners.remove(&doc);
    }

    /// 문서를 쥔 창입니다.
    pub fn owner(&self, doc: DocId) -> Option<String> {
        lock(&self.0).owners.get(&doc).cloned()
    }

    /// 파괴된 창과 그 창이 쥔 문서의 기록을 지웁니다. 닫기 흐름이 기다리던 창이면 다음에 닫을 창을 돌려줍니다.
    #[must_use = "돌려준 창에 닫기를 요청해야 흐름이 이어집니다"]
    fn remove(&self, label: &str) -> Option<String> {
        let mut ledger = lock(&self.0);
        ledger.recent.retain(|known| known != label);
        ledger.loaded.remove(label);
        ledger.documents.remove(label);
        ledger.owners.retain(|_, owner| owner != label);
        let flow = ledger.flow.as_ref()?;
        if flow.keeper() == Some(label) {
            // 결과를 받을 창이 없어졌으므로 남은 창은 닫지 않습니다.
            ledger.flow = None;
            return None;
        }
        if flow.current != label {
            return None;
        }
        ledger.advance()
    }

    /// 종료(모든 창 닫기)를 시작하고 먼저 닫을 창을 돌려줍니다. 이미 닫는 중이면 기다리던 창을 다시 돌려줍니다.
    /// 그 창이 그사이 멈췄을 때 새 요청의 응답 감시(`close_watch`)로 풀 수 있게 하려는 것입니다.
    fn begin_quit(&self) -> Option<String> {
        let mut ledger = lock(&self.0);
        if let Some(flow) = &ledger.flow {
            return Some(flow.current.clone());
        }
        let current = ledger.recent.first()?.clone();
        ledger.flow = Some(CloseFlow {
            current: current.clone(),
            others: None,
        });
        Some(current)
    }

    /// `keeper` 를 뺀 모든 창 닫기를 시작합니다. 먼저 닫을 창(없으면 이미 끝남)과 결과를 받을 곳을 돌려줍니다.
    /// 다른 닫기가 진행 중이면 `None` 입니다.
    fn begin_close_others(
        &self,
        keeper: &str,
    ) -> Option<(Option<String>, oneshot::Receiver<Vec<String>>)> {
        let mut ledger = lock(&self.0);
        if ledger.flow.is_some() {
            return None;
        }
        let (done, outcome) = oneshot::channel();
        ledger.flow = Some(CloseFlow {
            current: String::new(),
            others: Some(CloseOthers {
                keeper: keeper.to_owned(),
                paths: Vec::new(),
                done,
            }),
        });
        Some((ledger.advance(), outcome))
    }

    /// 창이 닫기를 거절했습니다. 흐름이 기다리던 창이면 흐름을 멈춥니다. 차례가 아닌 창의 거절은 무시합니다.
    pub fn declined(&self, label: &str) {
        let mut ledger = lock(&self.0);
        if ledger
            .flow
            .as_ref()
            .is_some_and(|flow| flow.current == label)
        {
            ledger.flow = None;
        }
    }

    /// 창이 파괴되기 직전에 알린 탭 경로를 모읍니다. 다른 창 닫기가 아니면 버립니다.
    pub fn closing(&self, label: &str, paths: Vec<String>) {
        let mut ledger = lock(&self.0);
        if let Some(others) = ledger.flow.as_mut().and_then(|flow| flow.others.as_mut())
            && others.keeper != label
        {
            others.paths.retain(|(known, _)| known != label);
            others.paths.push((label.to_owned(), paths));
        }
    }
}

impl Ledger {
    /// 새 창의 이름을 정합니다. 한 실행 안에서 다시 쓰지 않습니다.
    fn next_label(&mut self) -> String {
        self.last_number += 1;
        format!("{LABEL_PREFIX}{}", self.last_number)
    }

    /// 다음에 닫을 창을 정합니다. 매번 지금의 최근 사용 순서에서 고르므로 닫는 사이에 생긴 창도 닫습니다.
    /// 남은 창이 없으면 흐름을 끝내고 모은 경로를 보냅니다.
    fn advance(&mut self) -> Option<String> {
        let flow = self.flow.as_mut()?;
        let keeper = flow.others.as_ref().map(|others| others.keeper.as_str());
        let next = self
            .recent
            .iter()
            .find(|label| Some(label.as_str()) != keeper)
            .cloned();
        if let Some(label) = next {
            flow.current.clone_from(&label);
            return Some(label);
        }
        if let Some(others) = self.flow.take().and_then(|flow| flow.others) {
            let paths = others.paths.into_iter().flat_map(|(_, paths)| paths);
            // 기다리던 명령이 사라졌으면 받을 곳이 없습니다.
            let _ = others.done.send(paths.collect());
        }
        None
    }
}

impl CloseFlow {
    /// 닫지 않고 남길 창입니다.
    fn keeper(&self) -> Option<&str> {
        self.others.as_ref().map(|others| others.keeper.as_str())
    }
}

/// 창이 파괴됐을 때 장부를 정리하고, 닫기 흐름이 있으면 다음 창에 닫기를 요청합니다.
///
/// 엔진 세션은 닫지 않습니다. 정상으로 닫힌 창은 프런트가 이미 닫았고, 강제로 파괴된 창의 세션을 닫으면 저널이
/// 지워져 저장하지 않은 변경을 복구할 수 없습니다.
pub fn handle_destroyed<R: Runtime>(window: &Window<R>) {
    let (app, label) = (window.app_handle(), window.label());
    app.state::<CloseWatch>().forget(label);
    app.state::<PendingFiles>().not_ready(label);
    let registry = app.state::<WindowRegistry>();
    let quitting = lock(&registry.0)
        .flow
        .as_ref()
        .is_some_and(|f| f.others.is_none());
    if let Some(next) = forget_window(app, label) {
        request_close(app, next);
    } else if registry.target().is_none()
        && let Some(scan) = app.get_webview_window("scan")
    {
        if quitting {
            crate::scan::shutdown(app);
        } else if app.state::<crate::scan::State>().busy() || scan.is_visible().unwrap_or(false) {
            crate::scan::show(app)
        } else {
            let _ = scan.destroy();
        }
    }
}

/// 없어진 창을 장부에서 지우고, 그 창이 받을 탭이 있었으면 보낸 창에 실패를 알립니다. 다음에 닫을 창을 돌려줍니다.
#[must_use = "돌려준 창에 닫기를 요청해야 흐름이 이어집니다"]
fn forget_window<R: Runtime>(app: &AppHandle<R>, label: &str) -> Option<String> {
    let registry = app.state::<WindowRegistry>();
    // 장부에서 먼저 지워야 정리하는 사이에 이 창으로 새로 맡기지 못합니다.
    let next = registry.remove(label);
    transfer::report_window_closed(app, &registry.abandon_transfers(label));
    next
}

/// 창이 화면을 (다시) 불러오기 시작했을 때, 이전 화면이 쥐던 문서와 준비 표시를 지웁니다.
///
/// 새로 고치면 이전 화면의 탭은 사라지지만 엔진 세션은 남습니다. 기록을 지우지 않으면 없는 탭을 보이라고 하게 돼
/// 그 파일을 다시 열 수 없습니다. 새로 고친 창이 받던 탭은 보낸 창에 남깁니다.
pub fn handle_page_started<R: Runtime>(webview: &Webview<R>) {
    let (app, label) = (webview.app_handle(), webview.label());
    app.state::<PendingFiles>().not_ready(label);
    let abandoned = app.state::<WindowRegistry>().page_started(label);
    transfer::report_window_closed(app, &abandoned);
}

/// 창을 앞으로 가져옵니다. 실패하면 기록만 남깁니다.
pub fn focus<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let Some(window) = app.get_webview_window(label) else {
        eprintln!("[mpdf] 창 {label} 이(가) 없어 앞으로 가져오지 못했습니다");
        return;
    };
    if let Err(error) = window.unminimize().and_then(|()| window.set_focus()) {
        eprintln!("[mpdf] 창 {label} 을(를) 앞으로 가져오지 못했습니다: {error}");
    }
}

/// 가장 최근에 쓴 창을 앞으로 가져옵니다. 다른 프로세스가 열기 요청을 넘겼을 때(Windows 단일 인스턴스)와
/// 업데이트로 다시 시작한 앱이 준비됐을 때 씁니다.
pub fn focus_target<R: Runtime>(app: &AppHandle<R>) {
    match app.state::<WindowRegistry>().target() {
        Some(label) => focus(app, &label),
        None => eprintln!("[mpdf] 앞으로 가져올 창이 없습니다"),
    }
}

/// 문서를 쥔 창을 앞으로 가져오고 그 탭을 보이라고 알립니다.
pub fn activate_document<R: Runtime>(app: &AppHandle<R>, owner: &str, doc_id: DocId) {
    focus(app, owner);
    if let Err(error) = app.emit_to(owner, ACTIVATE_DOC_EVENT, ActivateDoc { doc_id }) {
        eprintln!("[mpdf] 열린 문서를 보이라고 알리지 못했습니다: {error}");
    }
}

/// 가장 최근에 쓴 창에 닫기를 요청합니다('윈도우 닫기').
pub fn close_target<R: Runtime>(app: &AppHandle<R>) {
    let window = app
        .state::<WindowRegistry>()
        .target()
        .and_then(|label| app.get_webview_window(&label));
    let Some(window) = window else {
        eprintln!("[mpdf] 닫을 창이 없습니다");
        return;
    };
    if let Err(error) = window.close() {
        eprintln!("[mpdf] 창 닫기 요청을 보내지 못했습니다: {error}");
    }
}

/// 모든 창을 최근 사용 순으로 하나씩 닫습니다(종료). 마지막 창이 파괴되면 Tauri 가 앱을 끝냅니다.
pub fn quit<R: Runtime>(app: &AppHandle<R>) {
    if let Some(label) = app.state::<WindowRegistry>().begin_quit() {
        request_close(app, label);
    } else {
        crate::scan::shutdown(app)
    }
}

/// 부른 창을 뺀 모든 창을 하나씩 닫고, 닫힌 창들의 탭 경로를 돌려줍니다. 어느 창이 거절했거나 다른 닫기가 이미
/// 진행 중이면 `close-declined` 입니다.
pub async fn close_others<R: Runtime>(
    window: &WebviewWindow<R>,
) -> Result<Vec<String>, CommandError> {
    let app = window.app_handle();
    let Some((first, outcome)) = app
        .state::<WindowRegistry>()
        .begin_close_others(window.label())
    else {
        return Err(CommandError::new(
            ErrorKind::CloseDeclined,
            "이미 창을 닫는 중입니다",
        ));
    };
    if let Some(label) = first {
        request_close(app, label);
    }
    outcome.await.map_err(|_| {
        CommandError::new(
            ErrorKind::CloseDeclined,
            "다른 창이 닫기를 취소해 멈췄습니다",
        )
    })
}

/// 닫기 흐름의 차례가 된 창에 닫기를 요청합니다. 저장 확인이 가려지지 않게 창을 먼저 앞으로 가져옵니다.
/// 요청을 보내지 못하면 저장 확인을 건너뛰지 않도록 흐름을 멈춥니다.
fn request_close<R: Runtime>(app: &AppHandle<R>, first: String) {
    let registry = app.state::<WindowRegistry>();
    let mut next = Some(first);
    while let Some(label) = next {
        let Some(window) = app.get_webview_window(&label) else {
            next = forget_window(app, &label);
            continue;
        };
        focus(app, &label);
        if let Err(error) = window.close() {
            eprintln!("[mpdf] 창 {label} 에 닫기 요청을 보내지 못해 멈춥니다: {error}");
            registry.declined(&label);
        }
        return;
    }
}

/// 살아 있는 창을 최근 사용 순으로 모읍니다.
pub fn list<R: Runtime>(caller: &WebviewWindow<R>) -> Vec<WindowInfo> {
    let registry = caller.state::<WindowRegistry>();
    registry
        .labels()
        .into_iter()
        .filter_map(|label| {
            let title = caller.get_webview_window(&label)?.title().ok()?;
            let current = label == caller.label();
            let document = registry.shown_document(&label);
            Some(WindowInfo {
                label,
                title,
                document,
                current,
            })
        })
        .collect()
}

/// 부른 창을 뺀 모든 창에 함께 쓰는 값이 바뀌었다고 알립니다.
pub fn notify_others<R: Runtime>(caller: &WebviewWindow<R>, topic: SharedTopic) {
    for label in caller.state::<WindowRegistry>().labels() {
        if label == caller.label() {
            continue;
        }
        let payload = SharedChanged { topic };
        if let Err(error) = caller.emit_to(label.as_str(), SHARED_CHANGED_EVENT, payload) {
            eprintln!("[mpdf] 창 {label} 에 바뀐 값을 알리지 못했습니다: {error}");
        }
    }
}

/// 메뉴의 '새 창'입니다. 메뉴 처리기를 막지 않게 따로 만들고, 실패하면 기록만 남깁니다.
#[cfg(target_os = "macos")]
pub fn spawn_window<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let opener = app.state::<WindowRegistry>().target();
        if let Err(error) = open_window(&app, opener.as_deref()) {
            eprintln!("[mpdf] {}", error.message);
        }
    });
}

/// 새 창을 만들어 앞으로 가져오고 그 이름을 돌려줍니다. `opener` 가 있으면 그 창에서 조금 비껴 놓습니다.
/// 메인 스레드에서 부르지 않습니다([`build_window`]).
pub fn open_window<R: Runtime>(
    app: &AppHandle<R>,
    opener: Option<&str>,
) -> Result<String, CommandError> {
    let registry = app.state::<WindowRegistry>();
    let label = registry.next_label();
    // 만드는 도중에 포커스 이벤트가 먼저 올 수 있으므로 장부에 먼저 올립니다.
    registry.add(&label);
    build_window(app, &label, opener, None)?;
    Ok(label)
}

/// 장부에 올린 이름으로 창을 만들어 앞으로 가져옵니다. `position`(창 바깥 왼쪽 위, 논리 픽셀)이 없거나
/// 모든 모니터를 벗어나면 `opener` 에서 비껴 놓고, 그 자리도 벗어나면 OS 기본 자리에 둡니다.
/// 만들지 못하면 장부에서 지웁니다.
///
/// 창 만들기는 메인 스레드의 처리를 기다리므로 메인 스레드에서 부르지 않습니다(Windows 에서 멈춥니다).
fn build_window<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    opener: Option<&str>,
    position: Option<(f64, f64)>,
) -> Result<(), CommandError> {
    let built = match app.config().app.windows.first() {
        Some(base) => {
            let on_screen =
                |place| placement::fit_to_screens(app, place, (base.width, base.height));
            let position = position.and_then(on_screen).or_else(|| {
                opener
                    .and_then(|label| app.get_webview_window(label))
                    .and_then(|window| cascade_position(&window))
                    .and_then(on_screen)
            });
            WebviewWindowBuilder::from_config(app, &window_config(base, label, position))
                .and_then(|builder| builder.build())
                .map(|window| align_outer(&window, position))
                .map_err(|error| format!("새 창을 만들지 못했습니다: {error}"))
        }
        None => Err("새 창의 본이 될 창 설정이 없습니다".to_owned()),
    };
    let registry = app.state::<WindowRegistry>();
    if let Err(message) = built {
        if let Some(next) = registry.remove(label) {
            request_close(app, next);
        }
        return Err(CommandError::other(message));
    }
    // 만드는 사이에 종료가 시작되면 아직 없는 창으로 보고 장부에서 지웠을 수 있습니다. 다시 올려야 종료가 이 창도
    // 닫습니다. 그사이 정말로 파괴된 창은 되살리지 않습니다.
    if app.get_webview_window(label).is_some() {
        registry.add(label);
        focus(app, label);
    }
    Ok(())
}

/// 처음 창의 설정을 본으로 새 창의 설정을 만듭니다. 이름과 위치만 바꾸므로 개발 실행이 바꾼 제목과 WebKit 저장소
/// (`runtime_profile`)가 그대로 따라옵니다. 위치를 모르면 설정의 위치(없으면 OS 기본)를 씁니다.
fn window_config(base: &WindowConfig, label: &str, position: Option<(f64, f64)>) -> WindowConfig {
    let mut config = base.clone();
    config.label = label.to_owned();
    if let Some((x, y)) = position {
        config.x = Some(x);
        config.y = Some(y);
    }
    config
}

/// 만든 창의 바깥 왼쪽 위를 정한 자리에 맞춥니다. macOS 에서 창 설정의 위치는 내용 영역의 왼쪽 위로 쓰입니다(tao 0.38 의
/// `initWithContentRect`). 지금의 기본 제목 막대 방식은 내용 영역이 창 전체라 이미 같은 자리이지만, 내용 영역이 제목 막대
/// 아래에서 시작하는 방식(`Transparent`)으로 바꿔도 어긋나지 않게 합니다. 실패하면 기록만 남깁니다.
fn align_outer<R: Runtime>(window: &WebviewWindow<R>, position: Option<(f64, f64)>) {
    if let Some((x, y)) = position
        && let Err(error) = window.set_position(LogicalPosition::new(x, y))
    {
        eprintln!("[mpdf] 새 창의 자리를 맞추지 못했습니다: {error}");
    }
}

/// 연 창에서 [`CASCADE_OFFSET`] 만큼 비낀 위치(논리 픽셀)입니다. 창 위치를 읽지 못하면 `None` 입니다.
fn cascade_position<R: Runtime>(opener: &WebviewWindow<R>) -> Option<(f64, f64)> {
    let scale = opener.scale_factor().ok()?;
    let position = opener.outer_position().ok()?.to_logical::<f64>(scale);
    Some((position.x + CASCADE_OFFSET, position.y + CASCADE_OFFSET))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_profile::RuntimeProfile;

    /// 창을 차례로 연(뒤에 연 창이 앞) 장부입니다.
    fn registry(labels: &[&str]) -> WindowRegistry {
        let registry = WindowRegistry::default();
        for label in labels {
            registry.add(label);
            registry.focused(label);
        }
        registry
    }

    /// 포커스를 얻은 창이 맨 앞이 되고 나머지 순서는 유지되며, 파괴된 창은 빠집니다.
    #[test]
    fn recent_order_follows_focus_and_removal() {
        let registry = registry(&["main", "doc-1", "doc-2"]);
        assert_eq!(registry.labels(), ["doc-2", "doc-1", "main"]);
        registry.focused("main");
        assert_eq!(registry.labels(), ["main", "doc-2", "doc-1"]);
        assert_eq!(registry.target().as_deref(), Some("main"));

        assert_eq!(registry.remove("main"), None);
        assert_eq!(registry.target().as_deref(), Some("doc-2"));
        // 파괴된 뒤 늦게 온 포커스는 창을 되살리지 않습니다.
        registry.focused("main");
        assert_eq!(registry.labels(), ["doc-2", "doc-1"]);

        assert_eq!(registry.remove("doc-2"), None);
        assert_eq!(registry.remove("doc-1"), None);
        assert_eq!(registry.target(), None);
    }

    /// 새로 더한 창은 포커스를 얻기 전까지 명령을 받지 않고, 두 번 더해도 하나입니다.
    #[test]
    fn added_window_waits_for_focus() {
        let registry = registry(&["main"]);
        registry.add("doc-1");
        registry.add("doc-1");
        assert_eq!(registry.labels(), ["main", "doc-1"]);
    }

    /// 창 이름은 다시 쓰지 않습니다.
    #[test]
    fn labels_are_never_reused() {
        let registry = WindowRegistry::default();
        assert_eq!(registry.next_label(), "doc-1");
        registry.add("doc-1");
        assert_eq!(registry.remove("doc-1"), None);
        assert_eq!(registry.next_label(), "doc-2");
    }

    /// 문서를 쥔 창은 열 때 기록하고, 닫거나 창이 파괴되면 지웁니다. 다른 창의 문서는 그대로입니다.
    #[test]
    fn ownership_ends_with_document_or_window() {
        let registry = registry(&["main", "doc-1"]);
        registry.own(1, "main");
        registry.own(2, "doc-1");
        registry.own(3, "doc-1");
        assert_eq!(registry.owner(1).as_deref(), Some("main"));
        assert_eq!(registry.owner(9), None);

        registry.disown(2);
        assert_eq!(registry.owner(2), None);
        assert_eq!(registry.owner(3).as_deref(), Some("doc-1"));

        assert_eq!(registry.remove("doc-1"), None);
        assert_eq!(registry.owner(3), None);
        assert_eq!(registry.owner(1).as_deref(), Some("main"));

        // 여는 사이에 파괴된 창은 문서를 쥐지 않습니다.
        registry.own(4, "doc-1");
        assert_eq!(registry.owner(4), None);
    }

    /// 화면을 새로 불러온 창은 문서를 놓지만 창은 남습니다.
    #[test]
    fn reloaded_window_releases_documents() {
        let registry = registry(&["main", "doc-1"]);
        registry.own(1, "main");
        registry.own(2, "doc-1");
        assert!(registry.page_started("main").is_empty());
        assert_eq!(registry.owner(1), None);
        assert_eq!(registry.owner(2).as_deref(), Some("doc-1"));
        assert_eq!(registry.labels(), ["doc-1", "main"]);
    }

    /// 보이는 문서의 이름은 창마다 기억하고, 시작 화면으로 돌아가거나 새로 고치거나 파괴되면 지웁니다.
    #[test]
    fn shown_document_follows_the_window() {
        let registry = registry(&["main", "doc-1"]);
        assert_eq!(registry.shown_document("main"), None);
        registry.show_document("main", Some("책.pdf"));
        registry.show_document("doc-1", Some("논문.pdf"));
        assert_eq!(registry.shown_document("main").as_deref(), Some("책.pdf"));
        registry.show_document("main", Some("다른 책.pdf"));
        assert_eq!(
            registry.shown_document("main").as_deref(),
            Some("다른 책.pdf")
        );

        for start_screen in [None, Some("  ")] {
            registry.show_document("main", Some("책.pdf"));
            registry.show_document("main", start_screen);
            assert_eq!(registry.shown_document("main"), None);
        }
        assert_eq!(
            registry.shown_document("doc-1").as_deref(),
            Some("논문.pdf"),
            "다른 창은 그대로입니다"
        );

        registry.show_document("main", Some("책.pdf"));
        assert!(registry.page_started("main").is_empty());
        assert_eq!(registry.shown_document("main"), None, "새로 고침");

        assert_eq!(registry.remove("doc-1"), None);
        assert_eq!(registry.shown_document("doc-1"), None, "파괴");
        // 파괴된 뒤 늦게 온 이름은 남기지 않습니다.
        registry.show_document("doc-1", Some("논문.pdf"));
        assert_eq!(registry.shown_document("doc-1"), None);
    }

    /// 종료는 최근 사용 순으로 하나씩, 앞 창이 파괴된 뒤에만 다음 창으로 넘어갑니다.
    #[test]
    fn quit_closes_windows_one_by_one() {
        let registry = registry(&["main", "doc-1", "doc-2"]);
        assert_eq!(registry.begin_quit().as_deref(), Some("doc-2"));
        // 저장 확인 중에 다시 종료를 고르면 같은 창에 다시 요청합니다.
        assert_eq!(registry.begin_quit().as_deref(), Some("doc-2"));
        assert_eq!(registry.remove("doc-2").as_deref(), Some("doc-1"));
        // 차례가 아닌 창이 먼저 닫혀도 기다리던 창을 계속 기다립니다.
        assert_eq!(registry.remove("main"), None);
        assert_eq!(registry.remove("doc-1"), None);
        assert_eq!(registry.begin_quit(), None);
    }

    /// 종료 도중에 생긴 창도 닫습니다.
    #[test]
    fn quit_includes_windows_created_meanwhile() {
        let registry = registry(&["main"]);
        assert_eq!(registry.begin_quit().as_deref(), Some("main"));
        registry.add("doc-1");
        assert_eq!(registry.remove("main").as_deref(), Some("doc-1"));
    }

    /// 기다리던 창이 거절하면 멈추고, 그 뒤 창을 닫아도 이어지지 않으며, 다시 종료할 수 있습니다.
    #[test]
    fn declined_quit_stops() {
        let registry = registry(&["main", "doc-1", "doc-2"]);
        assert_eq!(registry.begin_quit().as_deref(), Some("doc-2"));
        assert_eq!(registry.remove("doc-2").as_deref(), Some("doc-1"));
        // 차례가 아닌 창의 거절은 흐름과 상관없습니다.
        registry.declined("main");
        assert_eq!(registry.begin_quit().as_deref(), Some("doc-1"));

        registry.declined("doc-1");
        registry.focused("main");
        assert_eq!(registry.remove("doc-1"), None);
        assert_eq!(registry.begin_quit().as_deref(), Some("main"));
    }

    /// 다른 창 닫기는 부른 창을 남기고, 닫힌 창들의 경로를 닫은 순서대로 이어 돌려줍니다.
    #[test]
    fn close_others_collects_paths_in_order() {
        let registry = registry(&["doc-1", "doc-2", "main"]);
        let (first, mut outcome) = registry.begin_close_others("main").unwrap();
        assert_eq!(first.as_deref(), Some("doc-2"));
        assert!(registry.begin_close_others("main").is_none());

        registry.closing("doc-2", vec!["/a.pdf".into(), "/b.pdf".into()]);
        assert_eq!(registry.remove("doc-2").as_deref(), Some("doc-1"));
        assert!(outcome.try_recv().is_err());
        // 같은 창이 다시 알리면 나중 값을 씁니다. 남길 창의 경로는 모으지 않습니다.
        registry.closing("doc-1", vec!["/old.pdf".into()]);
        registry.closing("doc-1", vec!["/c.pdf".into()]);
        registry.closing("main", vec!["/keep.pdf".into()]);
        assert_eq!(registry.remove("doc-1"), None);

        assert_eq!(outcome.try_recv().unwrap(), ["/a.pdf", "/b.pdf", "/c.pdf"]);
        assert_eq!(registry.labels(), ["main"]);
        assert!(registry.begin_close_others("main").is_some());
    }

    /// 다른 창이 없으면 바로 빈 목록으로 끝납니다.
    #[test]
    fn close_others_without_others_finishes_immediately() {
        let registry = registry(&["main"]);
        let (first, mut outcome) = registry.begin_close_others("main").unwrap();
        assert_eq!(first, None);
        assert!(outcome.try_recv().unwrap().is_empty());
    }

    /// 어느 창이 거절하거나 부른 창이 없어지면 결과를 보내지 않고 끝납니다.
    #[test]
    fn close_others_stops_when_declined_or_caller_is_gone() {
        use tokio::sync::oneshot::error::TryRecvError;

        let declined = registry(&["doc-1", "main"]);
        let (_, mut outcome) = declined.begin_close_others("main").unwrap();
        declined.declined("doc-1");
        assert_eq!(outcome.try_recv(), Err(TryRecvError::Closed));
        assert_eq!(declined.labels(), ["main", "doc-1"]);

        let gone = registry(&["doc-1", "doc-2", "main"]);
        let (_, mut outcome) = gone.begin_close_others("main").unwrap();
        assert_eq!(gone.remove("main"), None);
        assert_eq!(outcome.try_recv(), Err(TryRecvError::Closed));
        assert_eq!(gone.remove("doc-2"), None);
        assert_eq!(gone.labels(), ["doc-1"]);
    }

    /// 새 창은 개발 실행이 바꾼 제목·WebKit 저장소를 물려받고 이름과 위치만 다릅니다.
    #[test]
    fn new_window_inherits_the_first_window_config() {
        let mut config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let checkout = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let dev = RuntimeProfile::development(&checkout).unwrap();
        dev.configure(&mut config);
        let base = &config.app.windows[0];

        let moved = window_config(base, "doc-1", Some((10.0, 20.0)));
        assert_eq!(moved.label, "doc-1");
        assert_eq!((moved.x, moved.y), (Some(10.0), Some(20.0)));
        assert_eq!(moved.title, dev.info.title);
        assert!(moved.profile_identifier.is_some());
        assert_eq!(moved.profile_identifier, dev.data_store_identifier);

        let mut same = window_config(base, "doc-2", None);
        same.label.clone_from(&base.label);
        assert_eq!(&same, base);
    }

    /// 이벤트·명령의 JSON 모양은 프런트와 맺은 계약과 같습니다.
    #[test]
    fn payloads_match_the_frontend_contract() {
        use serde_json::json;

        for (topic, name) in [
            (SharedTopic::Settings, "settings"),
            (SharedTopic::Recents, "recents"),
            (SharedTopic::AnnotStyles, "annot-styles"),
        ] {
            assert_eq!(
                serde_json::to_value(SharedChanged { topic }).unwrap(),
                json!({ "topic": name })
            );
            assert_eq!(
                serde_json::from_value::<SharedTopic>(json!(name)).unwrap(),
                topic
            );
        }
        assert_eq!(
            serde_json::to_value(ActivateDoc { doc_id: 7 }).unwrap(),
            json!({ "docId": 7 })
        );
        assert_eq!(
            serde_json::to_value(WindowInfo {
                label: "main".into(),
                title: "mPDF".into(),
                document: None,
                current: true,
            })
            .unwrap(),
            json!({ "label": "main", "title": "mPDF", "document": null, "current": true })
        );
        assert_eq!(
            serde_json::to_value(WindowInfo {
                label: "doc-1".into(),
                title: "책.pdf — mPDF".into(),
                document: Some("책.pdf".into()),
                current: false,
            })
            .unwrap(),
            json!({
                "label": "doc-1",
                "title": "책.pdf — mPDF",
                "document": "책.pdf",
                "current": false
            })
        );
    }
}
