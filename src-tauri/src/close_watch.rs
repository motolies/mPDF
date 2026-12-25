//! 창 닫기 요청에 프런트가 응답하는지 감시합니다.
//!
//! 프런트가 닫기 처리기를 등록하면 Tauri 는 닫기를 보류하고 이벤트만 보냅니다. 처리기(저장 확인
//! 대화상자 등)는 시간이 얼마나 걸려도 되지만, 프런트가 멈춰 이벤트를 받지도 못하면 창이 영영 닫히지
//! 않습니다. JS 타이머는 JS 가 멈추면 함께 멈추므로 감시는 Rust 에 둡니다.
//!
//! 닫기 요청마다 번호를 매기고, 프런트가 처리기를 부르기 전에 보내는 수신 확인
//! (`acknowledge_close_request` 명령)이 [`ACK_TIMEOUT`] 안에 오지 않으면 창을 강제로 닫습니다.
//! 확인이 온 뒤에는 처리기가 끝날 때까지 기다립니다. 새로 고침 뒤 옛 JS 리스너가 남아 닫기가 보류된
//! 경우(개발 모드)도 확인이 오지 않으므로 같은 길로 풀립니다.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::{Manager, Runtime, Window};

/// 프런트의 수신 확인을 기다리는 상한 시간입니다.
pub const ACK_TIMEOUT: Duration = Duration::from_secs(3);

/// 닫기 요청 번호와 프런트가 확인한 마지막 번호입니다.
#[derive(Debug, Default)]
pub struct CloseWatch {
    requested: AtomicU64,
    acknowledged: AtomicU64,
}

impl CloseWatch {
    /// 새 닫기 요청을 기록하고 그 번호를 돌려줍니다(1부터).
    pub fn begin(&self) -> u64 {
        self.requested.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// 지금까지 들어온 닫기 요청을 프런트가 받았다고 기록합니다.
    pub fn acknowledge(&self) {
        let latest = self.requested.load(Ordering::SeqCst);
        self.acknowledged.fetch_max(latest, Ordering::SeqCst);
    }

    /// `request` 번 요청(또는 그 뒤 요청)을 프런트가 받았는지 확인합니다.
    pub fn is_acknowledged(&self, request: u64) -> bool {
        self.acknowledged.load(Ordering::SeqCst) >= request
    }
}

/// 창의 닫기 요청을 감시합니다. [`ACK_TIMEOUT`] 안에 프런트 확인이 없으면 창을 강제로 닫습니다.
/// 프런트에 닫기 처리기가 없어 창이 이미 닫혔으면 아무것도 하지 않습니다.
pub fn watch_close_request<R: Runtime>(window: &Window<R>) {
    let Some(watch) = window.try_state::<CloseWatch>() else {
        return;
    };
    let request = watch.begin();
    let app = window.app_handle().clone();
    let label = window.label().to_owned();

    std::thread::spawn(move || {
        std::thread::sleep(ACK_TIMEOUT);
        let acknowledged = app
            .try_state::<CloseWatch>()
            .is_none_or(|watch| watch.is_acknowledged(request));
        if acknowledged {
            return;
        }
        let Some(window) = app.get_webview_window(&label) else {
            return;
        };
        eprintln!(
            "[mpdf] 닫기 요청 {request} 에 프런트가 {}초 안에 응답하지 않아 창을 닫습니다",
            ACK_TIMEOUT.as_secs()
        );
        if let Err(error) = window.destroy() {
            eprintln!("[mpdf] 창을 강제로 닫지 못했습니다: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 확인 전에는 미확인이고, 확인하면 그때까지의 요청이 모두 확인됩니다.
    #[test]
    fn acknowledges_requests_up_to_latest() {
        let watch = CloseWatch::default();
        let first = watch.begin();
        assert_eq!(first, 1);
        assert!(!watch.is_acknowledged(first));

        watch.acknowledge();
        assert!(watch.is_acknowledged(first));

        let second = watch.begin();
        assert!(!watch.is_acknowledged(second));
        watch.acknowledge();
        assert!(watch.is_acknowledged(second));
    }

    /// 요청이 없을 때의 확인은 다음 요청을 미리 확인하지 않습니다.
    #[test]
    fn early_acknowledge_does_not_cover_future_requests() {
        let watch = CloseWatch::default();
        watch.acknowledge();
        let request = watch.begin();
        assert!(!watch.is_acknowledged(request));
    }

    /// 대화상자 중 다시 누른 닫기처럼 확인 전에 요청이 겹쳐도, 한 번의 확인이 둘 다 덮습니다.
    #[test]
    fn one_acknowledge_covers_overlapping_requests() {
        let watch = CloseWatch::default();
        let first = watch.begin();
        let second = watch.begin();
        watch.acknowledge();
        assert!(watch.is_acknowledged(first));
        assert!(watch.is_acknowledged(second));
    }
}
