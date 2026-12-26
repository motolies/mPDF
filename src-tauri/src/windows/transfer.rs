//! 탭을 다른 창으로 옮기는 동안의 보관과 확정입니다. 문서 세션은 닫지 않고 소유 창만 바꿉니다.
//!
//! 보낸 창이 화면 상태(페이로드)를 맡기면([`begin`]) 받을 창이 가져가 탭을 만들고([`take`]) 확정합니다([`commit`]).
//! 확정 전까지 소유자는 보낸 창이라, 실패하거나 [`COMMIT_TIMEOUT`] 이 지나도 탭은 보낸 창에 남습니다.
//! 페이로드는 해석하지 않고 그대로 전달합니다.
//!
//! 위쪽의 `impl WindowRegistry` 는 Tauri 핸들을 쓰지 않는 로직이고, 아래쪽 함수가 창과 이벤트를 다룹니다.

use std::hash::{BuildHasher, RandomState};
use std::time::Duration;

use mpdf_core::types::DocId;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow};

use super::{WindowRegistry, build_window};
use crate::error::CommandError;
use crate::json_store::lock;

/// 받을 창에 가져갈 탭이 있다고 알리는 이벤트 이름입니다. 아래 이벤트 모두 `src/ipc/tauri.ts` 와 같아야 합니다.
pub const ADOPT_TAB_EVENT: &str = "mpdf://adopt-tab";
/// 보낸 창에 탭이 넘어갔다고 알리는 이벤트 이름입니다.
pub const TAB_ADOPTED_EVENT: &str = "mpdf://tab-adopted";
/// 보낸 창에 탭을 넘기지 못했다고 알리는 이벤트 이름입니다.
pub const TAB_TRANSFER_FAILED_EVENT: &str = "mpdf://tab-transfer-failed";
/// 다른 창에 탭을 모두 보내라고 알리는 이벤트 이름입니다.
pub const SEND_TABS_EVENT: &str = "mpdf://send-tabs";

/// 맡긴 뒤 확정을 기다리는 상한 시간입니다.
const COMMIT_TIMEOUT: Duration = Duration::from_secs(10);

/// 확정이 제때 오지 않았을 때의 실패 사유입니다.
const REASON_TIMEOUT: &str = "timeout";
/// 받을 창이 파괴되거나 화면을 새로 불러왔을 때의 실패 사유입니다.
const REASON_WINDOW_CLOSED: &str = "window-closed";

/// 탭을 받을 곳입니다. 프런트가 `transfer_tab_begin` 의 `target` 으로 넘깁니다.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TransferTarget {
    /// 새 창입니다. `x`·`y`(화면 논리 픽셀)가 모두 있으면 창 바깥 왼쪽 위를 그 자리에, 아니면 부른 창에서 비껴
    /// 놓습니다.
    New { x: Option<f64>, y: Option<f64> },
    /// 이미 있는 창입니다. `index` 는 놓을 탭 자리입니다.
    Window { label: String, index: Option<u32> },
}

/// `transfer_tab_begin` 의 응답입니다. `label` 은 받을 창 이름입니다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TransferStarted {
    token: String,
    label: String,
}

/// `transfer_tab_take` 의 응답입니다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferredTab {
    doc_id: DocId,
    payload: String,
    index: Option<u32>,
}

/// [`ADOPT_TAB_EVENT`] 의 내용입니다.
#[derive(Debug, Clone, Serialize)]
struct AdoptTab<'a> {
    token: &'a str,
}

/// [`TAB_ADOPTED_EVENT`] 의 내용입니다.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TabAdopted<'a> {
    token: &'a str,
    doc_id: DocId,
}

/// [`TAB_TRANSFER_FAILED_EVENT`] 의 내용입니다.
#[derive(Debug, Clone, Serialize)]
struct TabTransferFailed<'a> {
    token: &'a str,
    reason: &'a str,
}

/// [`SEND_TABS_EVENT`] 의 내용입니다.
#[derive(Debug, Clone, Serialize)]
struct SendTabs<'a> {
    to: &'a str,
}

/// 확정을 기다리는 탭 하나입니다.
#[derive(Debug)]
pub(super) struct Transfer {
    token: String,
    doc: DocId,
    from: String,
    to: String,
    index: Option<u32>,
    payload: String,
}

/// 보관을 끝낸 이동입니다. 보낸 창에 결과를 알리는 데 씁니다.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Settled {
    token: String,
    doc: DocId,
    from: String,
}

impl From<Transfer> for Settled {
    /// 페이로드는 버리고 알릴 값만 남깁니다.
    fn from(transfer: Transfer) -> Self {
        Self {
            token: transfer.token,
            doc: transfer.doc,
            from: transfer.from,
        }
    }
}

impl WindowRegistry {
    /// 탭을 맡고 토큰과 받을 창을 정합니다. 새 창이면 이름을 정해 장부에 먼저 올립니다(뜨자마자 토큰을 물을 수 있음).
    ///
    /// 부른 창이 문서를 쥐고 있지 않거나, 이미 이동 중이거나, 받을 창이 없거나 부른 창 자신이거나, 종료·다른 창
    /// 닫기가 진행 중이면 거절합니다. 닫는 중에 옮기면 저장 확인이 끝난 창과 새 창 사이에서 탭을 잃을 수 있습니다.
    fn begin_transfer(
        &self,
        doc: DocId,
        from: &str,
        target: &TransferTarget,
        payload: String,
    ) -> Result<TransferStarted, String> {
        let mut ledger = lock(&self.0);
        if ledger.flow.is_some() {
            return Err("창을 닫는 중이라 탭을 옮길 수 없습니다".into());
        }
        if ledger.owners.get(&doc).map(String::as_str) != Some(from) {
            return Err(format!("이 창의 문서가 아닙니다: {doc}"));
        }
        if ledger.transfers.iter().any(|transfer| transfer.doc == doc) {
            return Err(format!("이미 옮기는 중인 문서입니다: {doc}"));
        }
        let (to, index) = match target {
            TransferTarget::New { .. } => {
                let label = ledger.next_label();
                ledger.recent.push(label.clone());
                (label, None)
            }
            TransferTarget::Window { label, .. } if label == from => {
                return Err("같은 창으로는 옮길 수 없습니다".into());
            }
            TransferTarget::Window { label, index } => {
                if !ledger.recent.contains(label) {
                    return Err(format!("받을 창이 없습니다: {label}"));
                }
                (label.clone(), *index)
            }
        };
        let token = new_token();
        ledger.transfers.push(Transfer {
            token: token.clone(),
            doc,
            from: from.to_owned(),
            to: to.clone(),
            index,
            payload,
        });
        Ok(TransferStarted { token, label: to })
    }

    /// 창이 받을 차례인 토큰을 맡긴 순서대로 돌려줍니다.
    pub fn pending_adoptions(&self, label: &str) -> Vec<String> {
        lock(&self.0)
            .transfers
            .iter()
            .filter(|transfer| transfer.to == label)
            .map(|transfer| transfer.token.clone())
            .collect()
    }

    /// 맡은 탭을 받을 창에 돌려줍니다. 확정 전까지 여러 번 불러도 같습니다.
    fn take_transfer(&self, token: &str, label: &str) -> Result<TransferredTab, String> {
        lock(&self.0)
            .transfers
            .iter()
            .find(|transfer| transfer.token == token && transfer.to == label)
            .map(|transfer| TransferredTab {
                doc_id: transfer.doc,
                payload: transfer.payload.clone(),
                index: transfer.index,
            })
            .ok_or_else(no_transfer)
    }

    /// 받을 창이 확정했습니다. 소유자를 바꾸고 보관을 끝냅니다.
    fn commit_transfer(&self, token: &str, label: &str) -> Result<Settled, String> {
        let mut ledger = lock(&self.0);
        let settled = ledger
            .settle(|transfer| transfer.token == token && transfer.to == label)
            .ok_or_else(no_transfer)?;
        // 받을 창이 방금 파괴됐거나 문서가 그사이 닫혔으면 소유자를 만들지 않습니다.
        let alive = ledger.recent.iter().any(|known| known == label);
        if !alive || ledger.owners.get(&settled.doc) != Some(&settled.from) {
            return Err(no_transfer());
        }
        ledger.owners.insert(settled.doc, label.to_owned());
        Ok(settled)
    }

    /// 받을 창이나 보낸 창이 이동을 그만둡니다. 소유자는 보낸 창 그대로입니다.
    fn fail_transfer(&self, token: &str, label: &str) -> Result<Settled, String> {
        lock(&self.0)
            .settle(|transfer| {
                transfer.token == token && (transfer.to == label || transfer.from == label)
            })
            .ok_or_else(no_transfer)
    }

    /// 아직 확정되지 않았으면 보관을 끝냅니다(시간 초과, 맡기는 도중의 실패).
    fn drop_transfer(&self, token: &str) -> Option<Settled> {
        lock(&self.0).settle(|transfer| transfer.token == token)
    }

    /// 파괴된 창이 얽힌 이동을 끝냅니다. 그 창이 보내던 것은 알릴 곳이 없어 지우기만 하고, 받을 것은 돌려줍니다.
    pub(super) fn abandon_transfers(&self, label: &str) -> Vec<Settled> {
        lock(&self.0).abandon_transfers(label)
    }

    /// 화면을 불러오기 시작한 창의 문서 기록(쥔 문서, 보이는 문서 이름)을 지웁니다. 새로 고친 것이면 이전 화면이 하던 이동도 끝냅니다.
    /// 창의 첫 화면이면 이동을 남겨, 새 창이 뜨면서 받아 갈 수 있게 합니다.
    pub(super) fn page_started(&self, label: &str) -> Vec<Settled> {
        let mut ledger = lock(&self.0);
        ledger.owners.retain(|_, owner| owner != label);
        ledger.documents.remove(label);
        if ledger.loaded.insert(label.to_owned()) {
            return Vec::new();
        }
        ledger.abandon_transfers(label)
    }

    /// 창이 문서를 닫아도 되는지 확인합니다. 옮기는 중인 문서와 다른 창이 쥔 문서는 닫지 않습니다.
    ///
    /// 코어의 닫기는 미저장 변경과 저널을 버립니다. 받던 창이 실패를 정리하거나 보낸 창이 넘긴 탭을 치우다가 닫기를
    /// 부르면 상대 창이 쓰는 문서의 변경을 잃으므로 여기서 막습니다.
    pub fn check_close(&self, doc: DocId, label: &str) -> Result<(), String> {
        let ledger = lock(&self.0);
        if ledger.transfers.iter().any(|transfer| transfer.doc == doc) {
            return Err(format!("다른 창으로 옮기는 중인 문서입니다: {doc}"));
        }
        match ledger.owners.get(&doc) {
            Some(owner) if owner != label => Err(format!("다른 창이 쓰는 문서입니다: {doc}")),
            _ => Ok(()),
        }
    }
}

impl super::Ledger {
    /// 조건에 맞는 이동 하나의 보관을 끝냅니다.
    fn settle(&mut self, matches: impl Fn(&Transfer) -> bool) -> Option<Settled> {
        let index = self.transfers.iter().position(matches)?;
        Some(self.transfers.remove(index).into())
    }

    /// 창이 보내던 이동은 지우고, 받을 이동은 지운 뒤 돌려줍니다.
    fn abandon_transfers(&mut self, label: &str) -> Vec<Settled> {
        self.transfers.retain(|transfer| transfer.from != label);
        self.transfers
            .extract_if(.., |transfer| transfer.to == label)
            .map(Settled::from)
            .collect()
    }
}

/// 보관하지 않은 토큰이거나 부른 창의 것이 아닐 때의 안내입니다. 둘을 구분해 알려 주지 않습니다.
fn no_transfer() -> String {
    "옮기는 중인 탭이 아닙니다(이미 끝났거나 취소됨)".into()
}

/// 추측할 수 없는 토큰(128비트)을 만듭니다. 표준 라이브러리의 해시 키는 OS 난수에서 오므로 키를 모르면 값을 맞힐 수
/// 없습니다. 토큰만 믿지 않고 부른 창도 함께 확인합니다.
fn new_token() -> String {
    let half = |part: u8| RandomState::new().hash_one(part);
    format!("{:016x}{:016x}", half(0), half(1))
}

/// 부른 창의 탭을 맡고, 새 창을 만들거나 받을 창에 알립니다. 여기서 실패하면 보관도 남기지 않습니다.
///
/// 새 창을 만들 수 있으므로 메인 스레드에서 부르지 않습니다.
pub fn begin<R: Runtime>(
    window: &WebviewWindow<R>,
    doc: DocId,
    payload: String,
    target: &TransferTarget,
) -> Result<TransferStarted, CommandError> {
    let app = window.app_handle();
    let registry = app.state::<WindowRegistry>();
    let started = registry.begin_transfer(doc, window.label(), target, payload)?;
    let handed = match *target {
        TransferTarget::New { x, y } => {
            build_window(app, &started.label, Some(window.label()), x.zip(y))
        }
        TransferTarget::Window { .. } => app
            .emit_to(
                started.label.as_str(),
                ADOPT_TAB_EVENT,
                AdoptTab {
                    token: &started.token,
                },
            )
            .map_err(|error| CommandError::other(format!("받을 창에 알리지 못했습니다: {error}"))),
    };
    if let Err(error) = handed {
        registry.drop_transfer(&started.token);
        return Err(error);
    }
    expire_later(app, started.token.clone());
    Ok(started)
}

/// 맡은 탭을 부른 창에 돌려줍니다.
pub fn take<R: Runtime>(
    window: &WebviewWindow<R>,
    token: &str,
) -> Result<TransferredTab, CommandError> {
    let registry = window.state::<WindowRegistry>();
    Ok(registry.take_transfer(token, window.label())?)
}

/// 부른 창을 새 소유자로 확정하고 보낸 창에 알립니다.
pub fn commit<R: Runtime>(window: &WebviewWindow<R>, token: &str) -> Result<(), CommandError> {
    let registry = window.state::<WindowRegistry>();
    let settled = registry.commit_transfer(token, window.label())?;
    let payload = TabAdopted {
        token: &settled.token,
        doc_id: settled.doc,
    };
    if let Err(error) = window.emit_to(settled.from.as_str(), TAB_ADOPTED_EVENT, payload) {
        eprintln!("[mpdf] 탭이 넘어갔다고 알리지 못했습니다: {error}");
    }
    Ok(())
}

/// 부른 창의 뜻으로 이동을 그만두고 보낸 창에 알립니다.
pub fn fail<R: Runtime>(
    window: &WebviewWindow<R>,
    token: &str,
    reason: &str,
) -> Result<(), CommandError> {
    let registry = window.state::<WindowRegistry>();
    let settled = registry.fail_transfer(token, window.label())?;
    report_failure(window.app_handle(), &settled, reason);
    Ok(())
}

/// 받을 창이 없어진 이동들을 보낸 창에 알립니다.
pub(super) fn report_window_closed<R: Runtime>(app: &AppHandle<R>, abandoned: &[Settled]) {
    for settled in abandoned {
        report_failure(app, settled, REASON_WINDOW_CLOSED);
    }
}

/// 부른 창을 뺀 모든 창에 탭을 부른 창으로 보내라고 알리고, 알린 창 수를 돌려줍니다.
pub fn merge_all<R: Runtime>(window: &WebviewWindow<R>) -> Result<usize, CommandError> {
    let registry = window.state::<WindowRegistry>();
    if registry.is_closing() {
        return Err(CommandError::other(
            "창을 닫는 중이라 창을 합칠 수 없습니다",
        ));
    }
    let to = window.label();
    let mut asked = 0;
    for label in registry.labels() {
        if label == to {
            continue;
        }
        match window.emit_to(label.as_str(), SEND_TABS_EVENT, SendTabs { to }) {
            Ok(()) => asked += 1,
            Err(error) => {
                eprintln!("[mpdf] 창 {label} 에 탭을 보내라고 알리지 못했습니다: {error}")
            }
        }
    }
    Ok(asked)
}

/// 제때 확정되지 않으면 이동을 끝내고 보낸 창에 알립니다.
fn expire_later<R: Runtime>(app: &AppHandle<R>, token: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(COMMIT_TIMEOUT).await;
        if let Some(settled) = app.state::<WindowRegistry>().drop_transfer(&token) {
            report_failure(&app, &settled, REASON_TIMEOUT);
        }
    });
}

/// 보낸 창에 이동 실패를 알립니다.
fn report_failure<R: Runtime>(app: &AppHandle<R>, settled: &Settled, reason: &str) {
    let payload = TabTransferFailed {
        token: &settled.token,
        reason,
    };
    if let Err(error) = app.emit_to(settled.from.as_str(), TAB_TRANSFER_FAILED_EVENT, payload) {
        eprintln!("[mpdf] 탭을 옮기지 못했다고 알리지 못했습니다: {error}");
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// `main` 이 문서 1·2 를, `doc-9` 가 문서 3 을 쥔 장부입니다.
    fn registry() -> WindowRegistry {
        let registry = WindowRegistry::default();
        for label in ["doc-9", "main"] {
            registry.add(label);
            registry.focused(label);
            assert!(registry.page_started(label).is_empty());
        }
        registry.own(1, "main");
        registry.own(2, "main");
        registry.own(3, "doc-9");
        registry
    }

    /// 새 창으로 보냅니다.
    const NEW: TransferTarget = TransferTarget::New { x: None, y: None };

    /// `doc-9` 의 둘째 자리로 보냅니다.
    fn to_doc_9() -> TransferTarget {
        TransferTarget::Window {
            label: "doc-9".into(),
            index: Some(1),
        }
    }

    /// 맡긴 탭은 받을 창만, 몇 번이든 같은 값으로 가져가고, 확정하면 소유자가 바뀌고 보관이 끝납니다.
    #[test]
    fn transfer_moves_ownership_on_commit() {
        let registry = registry();
        let started = registry
            .begin_transfer(1, "main", &to_doc_9(), "{}".into())
            .unwrap();
        assert_eq!(started.label, "doc-9");
        let token = started.token.as_str();
        assert_eq!(registry.pending_adoptions("doc-9"), [token]);
        assert!(registry.pending_adoptions("main").is_empty());

        let tab = registry.take_transfer(token, "doc-9").unwrap();
        assert_eq!((tab.doc_id, tab.index), (1, Some(1)));
        assert_eq!(tab.payload, "{}");
        assert_eq!(registry.take_transfer(token, "doc-9").unwrap(), tab);
        assert!(registry.take_transfer(token, "main").is_err());
        assert!(registry.commit_transfer(token, "main").is_err());
        assert_eq!(registry.owner(1).as_deref(), Some("main"));

        let settled = registry.commit_transfer(token, "doc-9").unwrap();
        assert_eq!((settled.doc, settled.from.as_str()), (1, "main"));
        assert_eq!(registry.owner(1).as_deref(), Some("doc-9"));
        assert!(registry.pending_adoptions("doc-9").is_empty());
        assert!(registry.take_transfer(token, "doc-9").is_err());
        assert!(registry.commit_transfer(token, "doc-9").is_err());
        assert_eq!(registry.drop_transfer(token), None);
    }

    /// 새 창은 만들기 전에 이름과 토큰이 정해지고, 첫 화면을 불러와도 받을 탭이 남습니다.
    #[test]
    fn new_window_can_claim_its_tab_after_first_load() {
        let registry = registry();
        let started = registry
            .begin_transfer(1, "main", &NEW, "p".into())
            .unwrap();
        assert_eq!(started.label, "doc-1");
        assert!(registry.labels().contains(&started.label));
        assert!(registry.page_started("doc-1").is_empty());
        assert_eq!(
            registry.pending_adoptions("doc-1"),
            [started.token.as_str()]
        );
        assert!(registry.commit_transfer(&started.token, "doc-1").is_ok());
        assert_eq!(registry.owner(1).as_deref(), Some("doc-1"));
    }

    /// 소유하지 않은 문서, 이미 옮기는 문서, 없는 창, 자기 자신으로는 맡기지 못합니다.
    #[test]
    fn begin_rejects_invalid_requests() {
        let registry = registry();
        let begin =
            |doc, target: &TransferTarget| registry.begin_transfer(doc, "main", target, "".into());
        let window = |label: &str| TransferTarget::Window {
            label: label.into(),
            index: None,
        };
        assert!(begin(3, &NEW).is_err(), "다른 창의 문서");
        assert!(begin(99, &NEW).is_err(), "모르는 문서");
        assert!(begin(1, &window("main")).is_err(), "자기 자신");
        assert!(begin(1, &window("doc-404")).is_err(), "없는 창");
        assert_eq!(registry.labels(), ["main", "doc-9"], "창을 더하지 않습니다");

        let first = begin(1, &to_doc_9()).unwrap();
        assert!(begin(1, &NEW).is_err(), "이미 옮기는 중");
        let second = begin(2, &to_doc_9()).unwrap();
        assert_ne!(first.token, second.token);
        assert_eq!(
            registry.pending_adoptions("doc-9"),
            [first.token, second.token]
        );
    }

    /// 종료나 다른 창 닫기가 진행 중이면 맡기지 못하고, 멈추면 다시 맡길 수 있습니다.
    #[test]
    fn begin_waits_for_close_flow() {
        let registry = registry();
        assert_eq!(registry.begin_quit().as_deref(), Some("main"));
        assert!(registry.is_closing());
        assert!(registry.begin_transfer(1, "main", &NEW, "".into()).is_err());
        registry.declined("main");
        assert!(registry.begin_transfer(1, "main", &NEW, "".into()).is_ok());
    }

    /// 실패는 받을 창과 보낸 창만 알릴 수 있고, 소유자는 그대로라 다시 맡길 수 있습니다.
    #[test]
    fn failure_keeps_the_owner() {
        let registry = registry();
        registry.add("doc-8");
        for caller in ["doc-9", "main"] {
            let token = registry
                .begin_transfer(1, "main", &to_doc_9(), "".into())
                .unwrap()
                .token;
            assert!(registry.fail_transfer(&token, "doc-8").is_err());
            let settled = registry.fail_transfer(&token, caller).unwrap();
            assert_eq!(settled.from, "main");
            assert!(registry.fail_transfer(&token, caller).is_err());
            assert!(registry.commit_transfer(&token, "doc-9").is_err());
            assert_eq!(registry.owner(1).as_deref(), Some("main"));
        }
    }

    /// 시간이 지나면 한 번만 끝내고, 늦은 확정은 소유자를 바꾸지 못합니다.
    #[test]
    fn expired_transfer_cannot_be_committed() {
        let registry = registry();
        let token = registry
            .begin_transfer(1, "main", &to_doc_9(), "".into())
            .unwrap()
            .token;
        assert_eq!(registry.drop_transfer(&token).unwrap().from, "main");
        assert_eq!(registry.drop_transfer(&token), None);
        assert!(registry.commit_transfer(&token, "doc-9").is_err());
        assert_eq!(registry.owner(1).as_deref(), Some("main"));
    }

    /// 받을 창이 파괴되면 알릴 이동을 돌려주고, 보낸 창이 파괴되면 지우기만 합니다.
    #[test]
    fn destroyed_window_ends_its_transfers() {
        let receiver_gone = registry();
        let token = receiver_gone
            .begin_transfer(1, "main", &to_doc_9(), "".into())
            .unwrap()
            .token;
        assert_eq!(receiver_gone.remove("doc-9"), None);
        // 정리하기 전에 온 확정도 파괴된 창을 소유자로 만들지 않습니다.
        let abandoned = receiver_gone.abandon_transfers("doc-9");
        assert_eq!(abandoned.len(), 1);
        assert_eq!(abandoned[0].token, token);
        assert_eq!(receiver_gone.owner(1).as_deref(), Some("main"));

        let sender_gone = registry();
        let token = sender_gone
            .begin_transfer(1, "main", &to_doc_9(), "".into())
            .unwrap()
            .token;
        assert_eq!(sender_gone.remove("main"), None);
        assert!(sender_gone.abandon_transfers("main").is_empty());
        assert!(sender_gone.commit_transfer(&token, "doc-9").is_err());
        assert_eq!(sender_gone.owner(1), None);
    }

    /// 파괴된 창의 확정은 정리보다 먼저 와도 거절합니다.
    #[test]
    fn dead_window_cannot_commit() {
        let registry = registry();
        let token = registry
            .begin_transfer(1, "main", &to_doc_9(), "".into())
            .unwrap()
            .token;
        assert_eq!(registry.remove("doc-9"), None);
        assert!(registry.commit_transfer(&token, "doc-9").is_err());
        assert_eq!(registry.owner(1).as_deref(), Some("main"));
    }

    /// 이미 떠 있던 받을 창이 화면을 새로 고치면 받을 이동을 끝냅니다.
    #[test]
    fn reloaded_receiver_ends_its_transfers() {
        let registry = registry();
        registry
            .begin_transfer(1, "main", &to_doc_9(), "".into())
            .unwrap();
        let abandoned = registry.page_started("doc-9");
        assert_eq!(abandoned.len(), 1);
        assert_eq!(abandoned[0].from, "main");
        assert!(registry.pending_adoptions("doc-9").is_empty());
        assert_eq!(registry.owner(1).as_deref(), Some("main"));
        assert_eq!(registry.owner(3), None, "새로 고친 창의 문서는 놓습니다");
    }

    /// 옮기는 중이거나 다른 창이 쥔 문서는 닫지 못하고, 넘겨받은 창은 닫을 수 있습니다.
    #[test]
    fn close_is_limited_to_the_settled_owner() {
        let registry = registry();
        assert!(registry.check_close(1, "main").is_ok());
        assert!(registry.check_close(3, "main").is_err());
        assert!(
            registry.check_close(99, "main").is_ok(),
            "쥔 창이 없는 문서"
        );

        let token = registry
            .begin_transfer(1, "main", &to_doc_9(), "".into())
            .unwrap()
            .token;
        assert!(registry.check_close(1, "main").is_err());
        assert!(registry.check_close(1, "doc-9").is_err());
        registry.commit_transfer(&token, "doc-9").unwrap();
        assert!(registry.check_close(1, "main").is_err());
        assert!(registry.check_close(1, "doc-9").is_ok());
    }

    /// 명령·이벤트의 JSON 모양은 프런트와 맺은 계약과 같습니다.
    #[test]
    fn payloads_match_the_frontend_contract() {
        let target = |value| serde_json::from_value::<TransferTarget>(value).unwrap();
        assert_eq!(target(json!({ "kind": "new" })), NEW);
        assert_eq!(
            target(json!({ "kind": "new", "x": 10, "y": -20.5 })),
            TransferTarget::New {
                x: Some(10.0),
                y: Some(-20.5)
            }
        );
        assert_eq!(
            target(json!({ "kind": "window", "label": "doc-9", "index": 1 })),
            to_doc_9()
        );
        assert_eq!(
            target(json!({ "kind": "window", "label": "main" })),
            TransferTarget::Window {
                label: "main".into(),
                index: None
            }
        );

        let value = |payload: serde_json::Result<serde_json::Value>| payload.unwrap();
        assert_eq!(
            value(serde_json::to_value(TransferStarted {
                token: "t".into(),
                label: "doc-1".into()
            })),
            json!({ "token": "t", "label": "doc-1" })
        );
        assert_eq!(
            value(serde_json::to_value(TransferredTab {
                doc_id: 7,
                payload: "{}".into(),
                index: None
            })),
            json!({ "docId": 7, "payload": "{}", "index": null })
        );
        assert_eq!(
            value(serde_json::to_value(AdoptTab { token: "t" })),
            json!({ "token": "t" })
        );
        assert_eq!(
            value(serde_json::to_value(TabAdopted {
                token: "t",
                doc_id: 7
            })),
            json!({ "token": "t", "docId": 7 })
        );
        assert_eq!(
            value(serde_json::to_value(TabTransferFailed {
                token: "t",
                reason: REASON_TIMEOUT
            })),
            json!({ "token": "t", "reason": "timeout" })
        );
        assert_eq!(
            value(serde_json::to_value(SendTabs { to: "main" })),
            json!({ "to": "main" })
        );
    }
}
