//! 인앱 업데이터: 새 버전을 확인해 받고, 고정한 인증서로 서명된 번들인지 검증해 설치된 번들 옆에 준비해 둡니다
//! (`mpdf-update`). 공식 릴리스 빌드에서만 켜집니다.
//!
//! 설치된 번들은 앱이 끝나는 순간에만 바꿉니다: 사용자가 다시 시작을 고르면 [`apply_for_restart`], 그냥 종료하면
//! [`apply_on_exit`] 입니다. 돌고 있는 앱의 번들을 바꾸면 열기 창 같은 시스템 호출이 실패해 앱이 죽습니다.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use mpdf_update::{Options, Signer, Staged, UpdateError, Updater, can_replace, remove_leftovers};
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::error::CommandError;
use crate::json_store::lock;
use crate::runtime_profile::{RuntimeKind, RuntimeProfile};
use crate::update_store::UpdateStoreState;

/// 보이는 업데이트 상태가 바뀌었을 때 화면에 보내는 이벤트 이름입니다. `src/ipc/tauri.ts` 와 같아야 합니다.
pub const UPDATE_CHANGED_EVENT: &str = "mpdf://update-changed";

/// 앱을 켠 뒤 첫 자동 확인까지의 시간입니다.
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
/// 자동 확인 간격입니다.
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// 새 버전 정보를 읽는 요청의 시간 제한입니다.
const CHECK_TIMEOUT: Duration = Duration::from_secs(2 * 60);
/// 업데이트 파일을 받는 요청의 시간 제한입니다.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// 업데이트 파일의 크기 상한입니다.
const MAX_ARCHIVE_BYTES: u64 = 300 * 1024 * 1024;
/// 최신 릴리스의 안내 파일입니다. `scripts/release.mjs` 가 만들고 게시합니다.
const RELEASE_ENDPOINT: &str =
    "https://github.com/motolies/mPDF/releases/latest/download/latest.json";
/// 안내 파일에서 이 빌드가 읽을 항목입니다.
const TARGET: &str = if cfg!(target_arch = "aarch64") {
    "darwin-aarch64"
} else {
    "darwin-x86_64"
};
/// 릴리스에 서명하는 인증서의 공개 정보입니다. 릴리스 스크립트가 같은 파일로 서명 키를 확인합니다.
const SIGNING_IDENTITY: &str = include_str!("../../packaging/signing-identity.json");
/// 리허설에서 쓸 업데이트 주소입니다. 배포 프로필은 이 변수를 읽지 않습니다.
const REHEARSAL_ENDPOINT: &str = "MPDF_UPDATER_ENDPOINT";

/// 업데이트 상태입니다. 프런트 `UpdateStatus` 와 짝을 이룹니다(`type` 태그로 구분).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum UpdateStatus {
    /// 이 실행은 스스로 업데이트하지 않습니다(공식 빌드가 아니거나 앱 번들 밖에서 실행).
    Disabled,
    /// 확인 전이거나 최신입니다.
    Idle,
    Checking,
    Downloading {
        version: String,
    },
    /// 받아서 준비해 두었습니다. 다시 시작하거나 종료하면 적용돼 `version` 이 됩니다. `notes` 는 변경 안내이고 없으면 비어 있습니다.
    Ready {
        version: String,
        notes: String,
    },
    /// 새 버전이 있지만 설치 폴더에 쓸 수 없어 사용자가 직접 설치해야 합니다.
    Blocked {
        version: String,
    },
    /// 확인·준비·적용에 실패했습니다. `message` 는 화면에 보일 안내이고 `detail` 은 원문(기록용)입니다.
    Failed {
        message: String,
        detail: String,
    },
}

/// 화면에 넘기는 업데이트 정보입니다. 프런트 `UpdateInfo` 와 짝을 이룹니다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// 지금 실행 중인 버전입니다.
    pub current_version: String,
    pub status: UpdateStatus,
    /// 자동 확인 설정입니다.
    pub auto_check: bool,
}

impl UpdateStatus {
    /// 확인을 끝낸 뒤에도 화면에 남는 상태인지입니다.
    fn is_shown(&self) -> bool {
        matches!(self, Self::Ready { .. } | Self::Blocked { .. })
    }

    /// 다음 상태입니다. 이미 보이는 안내는 새 확인의 진행이나 실패로 지우지 않습니다. 준비해 둔 번들은 그대로
    /// 남으므로 재시작 대기는 더 새 버전을 준비했을 때만 바뀝니다(적용 실패는 이 규칙을 거치지 않습니다).
    fn advance(&self, next: Self) -> Self {
        let keep = match (self, &next) {
            (Self::Ready { .. }, Self::Ready { .. }) => false,
            (Self::Ready { .. }, _) => true,
            (
                Self::Blocked { .. },
                Self::Checking | Self::Downloading { .. } | Self::Failed { .. },
            ) => true,
            _ => false,
        };
        if keep { self.clone() } else { next }
    }

    /// 찾은 버전을 받아야 하는지입니다. 이미 준비해 둔 버전보다 새것일 때만 다시 받습니다.
    fn needs_download(&self, found: &str) -> bool {
        let Self::Ready { version, .. } = self else {
            return true;
        };
        match (Version::parse(found), Version::parse(version)) {
            (Ok(found), Ok(ready)) => found > ready,
            _ => found != version,
        }
    }
}

/// 업데이트 주소를 정하는 방법입니다.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Source {
    /// 업데이트하지 않습니다.
    Disabled,
    /// 최신 릴리스의 고정 주소입니다.
    Release,
    /// 리허설: 개발 프로필의 공식 빌드에 환경 변수로 준 주소입니다.
    Rehearsal(String),
}

/// 고정한 인증서 정보에서 업데이터가 쓰는 부분입니다.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigningIdentity {
    schema_version: u32,
    sha1: String,
    sha256: String,
}

/// 믿을 서명 인증서를 읽습니다. 형식이 틀리면 없습니다.
fn pinned_signer(json: &str) -> Option<Signer> {
    let pin: SigningIdentity = serde_json::from_str(json).ok()?;
    (pin.schema_version == 1)
        .then(|| Signer::new(&pin.sha1, &pin.sha256))
        .flatten()
}

/// 공식 릴리스 빌드인지입니다(`build.rs` 가 넣은 표시).
fn official_build() -> bool {
    is_official(env!("MPDF_BUILD_UPDATER"))
}

/// 빌드 표시 값의 뜻입니다.
fn is_official(flag: &str) -> bool {
    flag == "1"
}

/// 업데이터를 켤지 정합니다. 배포 프로필에서는 `endpoint` 를 부르지 않아 환경 변수로 주소를 바꿔치기할 수 없습니다.
fn select_source(
    official: bool,
    kind: &RuntimeKind,
    endpoint: impl FnOnce() -> Option<String>,
) -> Source {
    if !official {
        return Source::Disabled;
    }
    if *kind == RuntimeKind::Production {
        return Source::Release;
    }
    endpoint()
        .filter(|url| !url.is_empty())
        .map_or(Source::Disabled, Source::Rehearsal)
}

/// 확인·준비·적용 실패입니다. 화면에 보일 안내와 원문입니다.
#[derive(Debug, PartialEq, Eq)]
struct Failure {
    message: String,
    detail: String,
}

/// 실행 파일이 든 `.app` 번들(`<이름>.app/Contents/MacOS/<실행 파일>`)입니다. 번들 안이 아니면 없습니다.
fn app_bundle(exe: &Path) -> Option<&Path> {
    let app = exe.ancestors().nth(3)?;
    let in_bundle =
        exe.parent()?.ends_with("Contents/MacOS") && app.extension().is_some_and(|e| e == "app");
    in_bundle.then_some(app)
}

/// 준비해 둔 업데이트의 자리입니다.
enum Slot<T> {
    Empty,
    Staged(T),
    /// 이 실행에서 이미 적용했습니다. 앱이 곧 끝나므로 더 준비하거나 적용하지 않습니다.
    Applied,
}

/// 준비해 둔 업데이트를 한 번만 적용하게 지키는 보관함입니다. 적용하는 동안 잠가 두어, 다시 시작하려고 적용하는 중에
/// 앱이 종료돼도 종료 처리가 교체가 끝날 때까지 기다립니다.
struct Pending<T>(Mutex<Slot<T>>);

impl<T> Pending<T> {
    /// 새로 준비한 것을 넣습니다. 앞서 준비한 것은 버려집니다(폴더도 지워짐). 이미 적용했으면 새것을 버립니다.
    fn put(&self, staged: T) {
        let mut slot = lock(&self.0);
        if !matches!(*slot, Slot::Applied) {
            *slot = Slot::Staged(staged);
        }
    }

    /// 준비해 둔 것이 있으면 꺼내 적용합니다. 이번에 적용했으면 `true` 이고, 준비한 것이 없거나 이미 적용했으면 `false`
    /// 입니다. 실패하면 준비한 것은 버려집니다.
    fn apply<E>(&self, apply: impl FnOnce(T) -> Result<(), E>) -> Result<bool, E> {
        let mut slot = lock(&self.0);
        match std::mem::replace(&mut *slot, Slot::Empty) {
            Slot::Empty => Ok(false),
            Slot::Applied => {
                *slot = Slot::Applied;
                Ok(false)
            }
            Slot::Staged(staged) => {
                apply(staged)?;
                *slot = Slot::Applied;
                Ok(true)
            }
        }
    }
}

/// 앱 하나의 업데이트 상태입니다.
pub struct AppUpdater {
    source: Source,
    /// 바꿀 `.app` 번들과 믿을 서명 인증서입니다. 꺼져 있으면 없습니다.
    target: Option<(PathBuf, Signer)>,
    status: Mutex<UpdateStatus>,
    /// 준비해 둔 업데이트입니다.
    pending: Pending<Staged>,
    /// 확인·준비는 한 번에 하나만 합니다(자동 확인과 수동 확인이 겹칠 수 있습니다).
    running: tokio::sync::Mutex<()>,
}

impl AppUpdater {
    /// 빌드 표시·실행 프로필·실행 위치로 상태를 만듭니다.
    pub fn detect(profile: &RuntimeProfile) -> Self {
        let source = select_source(official_build(), &profile.info.kind, || {
            std::env::var(REHEARSAL_ENDPOINT).ok()
        });
        let exe = std::env::current_exe().ok();
        let bundle = exe.as_deref().and_then(app_bundle);
        Self::new(source, bundle, pinned_signer(SIGNING_IDENTITY))
    }

    /// 번들 밖에서 실행 중이거나 믿을 인증서를 읽을 수 없으면 끕니다.
    fn new(source: Source, bundle: Option<&Path>, signer: Option<Signer>) -> Self {
        let target = bundle.map(Path::to_path_buf).zip(signer);
        let source = if target.is_some() {
            source
        } else {
            Source::Disabled
        };
        let status = if source == Source::Disabled {
            UpdateStatus::Disabled
        } else {
            UpdateStatus::Idle
        };
        Self {
            source,
            target,
            status: Mutex::new(status),
            pending: Pending(Mutex::new(Slot::Empty)),
            running: tokio::sync::Mutex::default(),
        }
    }

    /// 이 실행이 스스로 업데이트하는지입니다.
    fn enabled(&self) -> bool {
        self.source != Source::Disabled
    }

    /// 지금 상태입니다.
    pub fn status(&self) -> UpdateStatus {
        lock(&self.status).clone()
    }

    /// 앞선 실행이 번들 옆에 남긴 준비 폴더(옛 번들 포함)를 지웁니다. 새로 준비한 것을 지우지 않게 앱을 시작할 때, 확인을
    /// 시작하기 전에 부릅니다. 업데이터가 꺼져 있으면 아무것도 하지 않습니다.
    pub fn clean_leftovers(&self) {
        let Some((bundle, _)) = self.target.as_ref().filter(|_| self.enabled()) else {
            return;
        };
        if let Err(error) = remove_leftovers(bundle) {
            eprintln!("[mpdf] 지난 업데이트의 폴더를 지우지 못했습니다: {error}");
        }
    }

    /// 다시 시작하면 새 버전이 되는지입니다.
    fn is_ready(&self) -> bool {
        matches!(self.status(), UpdateStatus::Ready { .. })
    }

    /// 상태를 옮기고 옮긴 뒤의 상태를 돌려줍니다.
    fn advance(&self, next: UpdateStatus) -> UpdateStatus {
        let mut status = lock(&self.status);
        *status = status.advance(next);
        status.clone()
    }

    /// 이 앱을 바꿀 업데이터입니다. 꺼져 있으면 없습니다. http 주소는 리허설에서만 받습니다.
    fn updater(&self, current_version: Version) -> Option<Updater> {
        let (bundle, signer) = self.target.clone()?;
        let (manifest_url, allow_http) = match &self.source {
            Source::Disabled => return None,
            Source::Release => (RELEASE_ENDPOINT.to_string(), false),
            Source::Rehearsal(endpoint) => (endpoint.clone(), true),
        };
        Some(Updater::new(Options {
            manifest_url,
            target: TARGET.into(),
            current_version,
            bundle,
            signer,
            user_agent: "mPDF".into(),
            allow_http,
            check_timeout: CHECK_TIMEOUT,
            download_timeout: DOWNLOAD_TIMEOUT,
            max_archive_bytes: MAX_ARCHIVE_BYTES,
        }))
    }

    /// 확인하고, 새 버전이면 받아서 준비해 둡니다. 다음 상태를 돌려주며 실패는 안내와 원문으로 돌려줍니다.
    async fn run(&self, app: &AppHandle) -> Result<UpdateStatus, Failure> {
        let (Some(updater), Some((bundle, _))) = (
            self.updater(app.package_info().version.clone()),
            &self.target,
        ) else {
            return Ok(UpdateStatus::Disabled);
        };
        let found = updater.check().await.map_err(|error| {
            eprintln!("[mpdf] 새 버전을 확인하지 못했습니다: {error}");
            Failure {
                message:
                    "새 버전 정보를 읽지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요."
                        .into(),
                detail: error.to_string(),
            }
        })?;
        let Some(release) = found else {
            return Ok(UpdateStatus::Idle);
        };
        let version = release.version.to_string();
        let current = self.status();
        if !current.needs_download(&version) {
            return Ok(current);
        }
        // 쓸 수 없는 폴더면 받기 전에 알립니다.
        if !can_replace(bundle) {
            eprintln!("[mpdf] 설치 폴더에 쓸 수 없어 {version} 업데이트를 받지 않습니다");
            return Ok(UpdateStatus::Blocked { version });
        }
        self.advance(UpdateStatus::Downloading {
            version: version.clone(),
        });
        let staged = updater.stage(&release).await.map_err(|error| {
            eprintln!("[mpdf] {version} 업데이트를 준비하지 못했습니다: {error}");
            Failure {
                message: format!(
                    "{version} 버전을 받거나 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요."
                ),
                detail: error.to_string(),
            }
        })?;
        self.pending.put(staged);
        Ok(UpdateStatus::Ready {
            version,
            notes: release.notes,
        })
    }

    /// 준비해 둔 업데이트가 있으면 설치된 번들과 바꿉니다. 끝날 때까지 막으며, 앱이 끝나기 직전에만 부릅니다.
    /// 실패하면 준비한 것은 버려지므로 상태도 실패로 바꿉니다(다음 확인 때 다시 받습니다).
    fn apply_pending(&self, current_version: Version) -> Result<bool, Failure> {
        let Some(updater) = self.updater(current_version) else {
            return Ok(false);
        };
        self.pending
            .apply(|staged| {
                let version = staged.version().to_string();
                updater.apply(staged).map_err(|error| {
                    eprintln!("[mpdf] {version} 업데이트를 적용하지 못했습니다: {error}");
                    Failure {
                        message: apply_failure(&version, &error),
                        detail: error.to_string(),
                    }
                })
            })
            .inspect_err(|Failure { message, detail }| {
                *lock(&self.status) = UpdateStatus::Failed {
                    message: message.clone(),
                    detail: detail.clone(),
                };
            })
    }
}

/// 적용 실패 안내입니다. 화면은 이미 문서를 닫은 뒤라 앱을 다시 열게 하고, 옛 앱을 제자리로 되돌리지 못한 드문
/// 경우에는 옮겨 둔 위치를 알립니다.
fn apply_failure(version: &str, error: &UpdateError) -> String {
    if let UpdateError::NotRestored { kept, .. } = error {
        return format!(
            "{version} 버전 적용이 중간에 멈춰 쓰던 앱을 {} 에 옮겨 두었습니다. 새 버전을 직접 설치해 주세요.",
            kept.display()
        );
    }
    format!(
        "{version} 버전을 적용하지 못해 지금 버전을 그대로 두었습니다. 앱을 종료한 뒤 다시 열어 주세요."
    )
}

/// 저장된 자동 확인 설정입니다. 설정 저장소를 준비하지 못했으면 사용자가 꺼 두었을 수 있으므로 확인하지 않습니다.
fn auto_check_allowed(app: &AppHandle) -> bool {
    let default = app.state::<RuntimeProfile>().update_auto_check_default();
    app.state::<UpdateStoreState>()
        .store()
        .is_ok_and(|store| store.auto_check(default))
}

/// 화면에 넘길 업데이트 정보입니다. 네트워크는 쓰지 않지만 설정 파일을 읽으므로 UI 스레드에서 부르지 않습니다.
pub fn update_info(app: &AppHandle) -> UpdateInfo {
    UpdateInfo {
        current_version: app.package_info().version.to_string(),
        status: app.state::<AppUpdater>().status(),
        auto_check: auto_check_allowed(app),
    }
}

/// 상태가 바뀌었음을 화면에 알립니다. 보내지 못하면 기록만 남깁니다.
fn emit_changed(app: &AppHandle, info: &UpdateInfo) {
    if let Err(error) = app.emit(UPDATE_CHANGED_EVENT, info) {
        eprintln!("[mpdf] 업데이트 상태를 화면에 보내지 못했습니다: {error}");
    }
}

/// 다시 시작하기 직전에 준비해 둔 업데이트를 적용합니다. 실패하면 오류를 돌려주고, 이때는 다시 시작하지 않습니다.
/// 검증과 교체가 끝날 때까지 막으므로 블로킹 풀에서 부릅니다.
pub fn apply_for_restart(app: &AppHandle) -> Result<(), CommandError> {
    let updater = app.state::<AppUpdater>();
    if !updater.is_ready() {
        return Err("다시 시작해서 적용할 업데이트가 없습니다".into());
    }
    match updater.apply_pending(app.package_info().version.clone()) {
        Ok(_) => Ok(()),
        Err(Failure { detail, .. }) => {
            // 준비한 것이 없어졌으므로 다시 시작 단추를 거두게 합니다.
            emit_changed(app, &update_info(app));
            Err(detail.into())
        }
    }
}

/// 앱이 끝날 때 준비해 둔 업데이트가 있으면 적용합니다. 다음에 켜면 새 버전입니다. 다시 시작하려고 이미 적용했으면
/// 아무것도 하지 않고, 실패는 기록만 남깁니다(설치된 앱은 그대로이고 다음 실행이 다시 받습니다).
pub fn apply_on_exit(app: &AppHandle) {
    if let Some(updater) = app.try_state::<AppUpdater>() {
        // 실패는 `apply_pending` 이 이미 기록했고, 끝나는 앱에는 알릴 화면이 없습니다.
        let _ = updater.apply_pending(app.package_info().version.clone());
    }
}

/// 확인·준비를 한 번 합니다. 이미 돌고 있으면 끝난 뒤에 이어서 하고, 보이는 상태가 바뀌면 화면에 알립니다.
/// 이 확인이 끝난 때의 정보를 돌려줍니다(기다리던 다른 확인이 곧바로 시작해도 그 진행 상태가 섞이지 않습니다).
pub async fn check_and_stage(app: &AppHandle) -> UpdateInfo {
    let updater = app.state::<AppUpdater>();
    if !updater.enabled() {
        return update_info(app);
    }
    let _running = updater.running.lock().await;
    let before = updater.status();
    updater.advance(UpdateStatus::Checking);
    let next = updater
        .run(app)
        .await
        .unwrap_or_else(|Failure { message, detail }| UpdateStatus::Failed { message, detail });
    let after = updater.advance(next);
    let info = update_info(app);
    if before != after && (before.is_shown() || after.is_shown()) {
        emit_changed(app, &info);
    }
    info
}

/// 자동 확인 루프를 시작합니다. 설정은 매번 읽으므로 끄고 켜는 데 다시 시작할 필요가 없습니다.
pub fn spawn_auto_check(app: AppHandle) {
    if !app.state::<AppUpdater>().enabled() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_DELAY).await;
        loop {
            if auto_check_allowed(&app) {
                check_and_stage(&app).await;
            }
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 재시작 대기 상태입니다.
    fn ready(version: &str) -> UpdateStatus {
        UpdateStatus::Ready {
            version: version.into(),
            notes: String::new(),
        }
    }

    /// 직접 설치 필요 상태입니다.
    fn blocked(version: &str) -> UpdateStatus {
        UpdateStatus::Blocked {
            version: version.into(),
        }
    }

    /// 실패 상태입니다.
    fn failed() -> UpdateStatus {
        UpdateStatus::Failed {
            message: "x".into(),
            detail: "y".into(),
        }
    }

    /// 받는 중 상태입니다.
    fn downloading(version: &str) -> UpdateStatus {
        UpdateStatus::Downloading {
            version: version.into(),
        }
    }

    /// 공식 빌드의 배포 프로필만 켜지고, 리허설 주소는 공식 빌드의 개발 프로필에서만 씁니다.
    #[test]
    fn enabled_only_for_official_production_or_explicit_rehearsal() {
        let url = || Some("http://127.0.0.1/latest.json".to_string());
        let rehearsal = Source::Rehearsal("http://127.0.0.1/latest.json".into());
        assert!(is_official("1"));
        assert!(!is_official(""));
        let kind = RuntimeKind::Development;
        assert_eq!(select_source(true, &kind, url), rehearsal);
        assert_eq!(select_source(true, &kind, || None), Source::Disabled);
        assert_eq!(
            select_source(true, &kind, || Some(String::new())),
            Source::Disabled
        );
        assert_eq!(select_source(false, &kind, url), Source::Disabled);
        assert_eq!(
            select_source(false, &RuntimeKind::Production, url),
            Source::Disabled
        );
    }

    /// 배포 프로필은 주소 환경 변수를 읽지도 않습니다(주소 바꿔치기 방지).
    #[test]
    fn production_never_reads_the_rehearsal_endpoint() {
        for official in [true, false] {
            let source = select_source(official, &RuntimeKind::Production, || {
                panic!("배포 프로필이 {REHEARSAL_ENDPOINT} 를 읽었습니다")
            });
            assert!(!matches!(source, Source::Rehearsal(_)));
        }
        assert_eq!(
            select_source(true, &RuntimeKind::Production, || None),
            Source::Release
        );
    }

    /// 번들 밖에서 실행하면 공식 빌드라도 끕니다.
    #[test]
    fn disabled_outside_an_app_bundle() {
        let inside = app_bundle(Path::new("/Applications/mPDF.app/Contents/MacOS/mpdf"));
        assert_eq!(inside, Some(Path::new("/Applications/mPDF.app")));
        let signer = || pinned_signer(SIGNING_IDENTITY);
        let on = AppUpdater::new(Source::Release, inside, signer());
        assert!(on.enabled());
        assert_eq!(on.status(), UpdateStatus::Idle);

        for exe in ["/r/target/release/mpdf", "/x/mPDF/Contents/MacOS/mpdf"] {
            let bundle = app_bundle(Path::new(exe));
            assert_eq!(bundle, None, "{exe}");
            let off = AppUpdater::new(Source::Release, bundle, signer());
            assert!(!off.enabled());
            assert_eq!(off.status(), UpdateStatus::Disabled);
        }
        assert_eq!(
            AppUpdater::new(Source::Disabled, inside, signer()).status(),
            UpdateStatus::Disabled
        );
        // 믿을 인증서를 읽을 수 없으면 번들 안에서도 끕니다.
        assert_eq!(
            AppUpdater::new(Source::Release, inside, None).status(),
            UpdateStatus::Disabled
        );
    }

    /// 버려질 때 이름을 적는 준비물입니다. 앞서 준비한 폴더가 지워지는 때를 봅니다.
    struct Folder(
        &'static str,
        std::rc::Rc<std::cell::RefCell<Vec<&'static str>>>,
    );

    impl Drop for Folder {
        fn drop(&mut self) {
            self.1.borrow_mut().push(self.0);
        }
    }

    /// 더 새 버전을 준비하면 앞서 준비한 것을 버리고, 적용은 한 번만 합니다(재시작 경로에서 했으면 종료 경로는 건너뜀).
    #[test]
    fn pending_update_is_replaced_by_newer_and_applied_once() {
        let dropped = std::rc::Rc::default();
        let folder = |name| Folder(name, std::rc::Rc::clone(&dropped));
        let pending = Pending(Mutex::new(Slot::Empty));
        let never = |_: Folder| -> Result<(), ()> { panic!("적용할 것이 없습니다") };
        assert_eq!(pending.apply(never), Ok(false));

        pending.put(folder("1.1.0"));
        assert!(dropped.borrow().is_empty());
        pending.put(folder("1.2.0"));
        assert_eq!(*dropped.borrow(), ["1.1.0"]);

        let applied = pending.apply(|staged| {
            assert_eq!(staged.0, "1.2.0");
            Ok::<_, ()>(())
        });
        assert_eq!(applied, Ok(true));
        assert_eq!(pending.apply(never), Ok(false));

        // 적용한 뒤 늦게 끝난 준비는 버립니다.
        pending.put(folder("1.3.0"));
        assert_eq!(dropped.borrow().last(), Some(&"1.3.0"));
        assert_eq!(pending.apply(never), Ok(false));
    }

    /// 적용에 실패하면 준비한 것을 다시 쓰지 않고, 새로 준비한 것은 적용할 수 있습니다.
    #[test]
    fn failed_apply_discards_the_pending_update() {
        let pending = Pending(Mutex::new(Slot::Empty));
        pending.put(1);
        assert_eq!(pending.apply(|_| Err("실패")), Err("실패"));
        assert_eq!(pending.apply(|_| Ok::<_, ()>(())), Ok(false));
        pending.put(2);
        assert_eq!(pending.apply(|_| Ok::<_, ()>(())), Ok(true));
    }

    /// 준비해 둔 것이 없거나 업데이터가 꺼져 있으면 종료할 때 아무것도 하지 않습니다.
    #[test]
    fn nothing_is_applied_without_a_staged_update() {
        let bundle = Path::new("/nonexistent/mPDF.app");
        for source in [Source::Release, Source::Disabled] {
            let updater = AppUpdater::new(source, Some(bundle), pinned_signer(SIGNING_IDENTITY));
            let before = updater.status();
            updater.clean_leftovers();
            assert_eq!(updater.apply_pending(Version::new(1, 0, 0)), Ok(false));
            assert_eq!(updater.status(), before);
        }
    }

    /// 보이는 안내는 새 확인의 진행·실패로 지워지지 않습니다.
    #[test]
    fn shown_status_survives_later_checks() {
        for next in [
            UpdateStatus::Checking,
            downloading("2.0.0"),
            failed(),
            UpdateStatus::Idle,
            blocked("2.0.0"),
        ] {
            assert_eq!(ready("1.1.0").advance(next.clone()), ready("1.1.0"));
            assert_eq!(UpdateStatus::Idle.advance(next.clone()), next);
        }
        assert_eq!(ready("1.1.0").advance(ready("1.2.0")), ready("1.2.0"));

        for next in [UpdateStatus::Checking, downloading("1.1.0"), failed()] {
            assert_eq!(blocked("1.1.0").advance(next), blocked("1.1.0"));
        }
        // 폴더에 쓸 수 있게 됐거나, 더 새 버전이 나왔거나, 그 버전이 내려갔으면 바뀝니다.
        for next in [ready("1.1.0"), blocked("1.2.0"), UpdateStatus::Idle] {
            assert_eq!(blocked("1.1.0").advance(next.clone()), next);
        }
    }

    /// 준비해 둔 버전과 같거나 낮으면 다시 받지 않고, 더 새 버전만 받습니다. 문자열이 아니라 버전으로 비교합니다.
    #[test]
    fn only_newer_than_the_installed_one_is_downloaded() {
        for (found, want) in [
            ("0.9.0", false),
            ("0.8.0", false),
            ("0.10.0", true),
            ("0.9.1", true),
        ] {
            assert_eq!(ready("0.9.0").needs_download(found), want, "{found}");
        }
        for status in [UpdateStatus::Checking, blocked("0.9.0"), failed()] {
            assert!(status.needs_download("0.9.0"));
        }
    }

    /// 화면에 넘기는 모양: `type` 태그와 camelCase 필드입니다.
    #[test]
    fn info_is_serialized_for_the_frontend() {
        let info = UpdateInfo {
            current_version: "1.0.0".into(),
            status: ready("1.1.0"),
            auto_check: true,
        };
        assert_eq!(
            serde_json::to_value(info).unwrap(),
            serde_json::json!({
                "currentVersion": "1.0.0",
                "status": { "type": "ready", "version": "1.1.0", "notes": "" },
                "autoCheck": true
            })
        );
        for (status, want) in [
            (
                UpdateStatus::Disabled,
                serde_json::json!({ "type": "disabled" }),
            ),
            (UpdateStatus::Idle, serde_json::json!({ "type": "idle" })),
            (
                UpdateStatus::Checking,
                serde_json::json!({ "type": "checking" }),
            ),
            (
                downloading("1.1.0"),
                serde_json::json!({ "type": "downloading", "version": "1.1.0" }),
            ),
            (
                blocked("1.1.0"),
                serde_json::json!({ "type": "blocked", "version": "1.1.0" }),
            ),
            (
                failed(),
                serde_json::json!({ "type": "failed", "message": "x", "detail": "y" }),
            ),
        ] {
            assert_eq!(serde_json::to_value(status).unwrap(), want);
        }
    }

    /// 저장소에 고정한 인증서 정보는 읽히고, 형식이 틀리면 없습니다.
    #[test]
    fn signing_identity_is_read_or_rejected() {
        assert!(pinned_signer(SIGNING_IDENTITY).is_some());
        let pin = |schema: u32, sha1: usize, sha256: usize| {
            serde_json::json!({
                "schemaVersion": schema,
                "commonName": "x",
                "sha1": "A".repeat(sha1),
                "sha256": "B".repeat(sha256),
            })
            .to_string()
        };
        assert_eq!(
            pinned_signer(&pin(1, 40, 64)),
            Signer::new(&"A".repeat(40), &"B".repeat(64))
        );
        for broken in [
            pin(2, 40, 64),
            pin(1, 39, 64),
            pin(1, 40, 40),
            r#"{"schemaVersion":1}"#.into(),
            "not json".into(),
        ] {
            assert_eq!(pinned_signer(&broken), None, "{broken}");
        }
    }
}
