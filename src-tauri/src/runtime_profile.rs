//! 앱을 조립하기 전에 확정하는 실행 환경입니다. 배포 데이터는 옮기거나 복사하지 않습니다.
//!
//! 개발 실행은 checkout 의 실제 경로로 만든 워크트리 ID 로 앱 ID·앱 데이터 폴더·WebKit 저장소를 나눕니다.
//! 같은 값을 `scripts/dev-runtime.mjs` 의 `runtimeProfile` 도 계산하므로 규칙을 바꿀 때는 둘을 함께
//! 바꿉니다(`ids_match_dev_runtime_script` 시험이 같은 입력의 기대값을 고정합니다).
//!
//! - 워크트리 ID: 정규화한 checkout 경로(UTF-8)의 SHA-256 16진수 앞 16자
//! - 앱 ID: `io.github.motolies.mpdf.dev.<워크트리 ID>`, 창 제목: `mPDF Dev · <checkout 폴더 이름>`
//! - 앱 디렉터리: `<checkout>/target/runtime/<워크트리 ID>` 한 곳(캐시는 그 아래 `caches/`)
//! - WebKit 저장소 ID: 개발 앱 ID 의 SHA-256 앞 16바이트

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::utils::config::AppDirectoriesOverride;

/// 배포 앱의 앱 ID 입니다. `tauri.conf.json` 의 `identifier` 와 같아야 합니다.
const PRODUCTION_ID: &str = "io.github.motolies.mpdf";

/// 배포 앱의 제품 이름입니다. `tauri.conf.json` 의 `productName` 과 같아야 합니다.
const PRODUCT_NAME: &str = "mPDF";

/// 실행 환경 종류입니다.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeKind {
    Production,
    Development,
}

/// 화면에 알릴 수 있는 실행 환경 정보입니다.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub kind: RuntimeKind,
    /// 배포는 `production`, 개발은 워크트리 ID 입니다.
    pub id: String,
    /// 창 제목입니다(개발: `mPDF Dev · <checkout 폴더 이름>`).
    pub title: String,
}

/// 앱 조립 전에 정한 실행 환경과 그에 따른 격리 자원입니다.
#[derive(Clone, Debug)]
pub struct RuntimeProfile {
    pub info: RuntimeInfo,
    pub identifier: String,
    /// 개발 실행의 앱 디렉터리(`target/runtime/<워크트리 ID>`)입니다. 배포는 없습니다.
    pub root: Option<PathBuf>,
    /// 개발 실행의 WebKit 저장소 ID 입니다. 배포는 기본 저장소를 씁니다.
    pub data_store_identifier: Option<[u8; 16]>,
}

impl RuntimeProfile {
    /// 빌드 종류와 런처 설정을 함께 검사해 실행 환경을 정합니다.
    ///
    /// 개발 실행이면 checkout 자체에서 워크트리 ID 를 계산하고 앱 디렉터리를 미리 만듭니다. checkout 은
    /// 바이너리에 넣어 둔 경로와 런처가 넘긴 `MPDF_CHECKOUT_ROOT` 로 정합니다(`select_checkout`).
    pub fn detect() -> Result<Self, String> {
        let requested = std::env::var("MPDF_RUNTIME_MODE").unwrap_or_default();
        let kind = select_kind(
            cfg!(debug_assertions),
            tauri::is_dev(),
            env!("MPDF_BUILD_RUNTIME_MODE"),
            &requested,
        )?;
        if kind == RuntimeKind::Production {
            return Ok(Self::production());
        }
        let built = build_checkout()
            .map(dunce::canonicalize)
            .transpose()
            .map_err(|error| format!("작업 사본 경로를 확인하지 못했습니다: {error}"))?;
        let launcher = std::env::var_os("MPDF_CHECKOUT_ROOT")
            .map(dunce::canonicalize)
            .transpose()
            .map_err(|error| format!("MPDF_CHECKOUT_ROOT 경로를 확인하지 못했습니다: {error}"))?;
        let checkout = select_checkout(built, launcher)?;
        let profile = Self::development(&checkout)?;
        if let Some(root) = &profile.root {
            std::fs::create_dir_all(root)
                .map_err(|error| format!("실행 환경 폴더를 만들지 못했습니다: {error}"))?;
        }
        Ok(profile)
    }

    /// 배포 앱의 앱 ID 와 기본 WebKit 저장소를 그대로 씁니다.
    pub(crate) fn production() -> Self {
        Self {
            info: RuntimeInfo {
                kind: RuntimeKind::Production,
                id: "production".into(),
                title: PRODUCT_NAME.into(),
            },
            identifier: PRODUCTION_ID.into(),
            root: None,
            data_store_identifier: None,
        }
    }

    /// 정규화한 checkout 경로만으로 개발 실행의 격리 자원을 정합니다.
    pub(crate) fn development(checkout: &Path) -> Result<Self, String> {
        let checkout = dunce::canonicalize(checkout).map_err(|error| error.to_string())?;
        let path = checkout
            .to_str()
            .ok_or("작업 사본 경로가 UTF-8 이 아닙니다")?;
        let id = worktree_id(path);
        let name = checkout
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("checkout");
        let identifier = format!("{PRODUCTION_ID}.dev.{id}");
        Ok(Self {
            info: RuntimeInfo {
                kind: RuntimeKind::Development,
                id: id.clone(),
                title: format!("{PRODUCT_NAME} Dev · {name}"),
            },
            data_store_identifier: Some(data_store_identifier(&identifier)),
            identifier,
            root: Some(checkout.join("target/runtime").join(id)),
        })
    }

    /// 창·플러그인을 만들기 전에 앱 ID, 모든 앱 디렉터리, 창 제목, WebKit 저장소를 바꿉니다. 배포는 그대로 둡니다.
    ///
    /// - 앱 디렉터리: 단일 루트 재지정은 설정·데이터·로컬 데이터를 루트로, 캐시를 `<루트>/caches`, 로그를
    ///   `<루트>/logs` 로 보냅니다(tauri-utils `AppDirectoriesOverride::Root`). 엔진 저널·최근 파일·책갈피
    ///   (`app_data_dir`)와 썸네일 캐시(`app_cache_dir`)가 모두 그 아래로 갑니다.
    /// - WebKit 저장소: 창 설정의 `profile_identifier` 에 넣습니다. `data_store_identifier` 는 Tauri 2.11 부터
    ///   폐기 예정이고, macOS 에서는 둘 다 같은 `WKWebsiteDataStore(forIdentifier:)` 로 갑니다.
    ///   Windows 에서는 같은 값이 WebView2 프로필 이름이 됩니다.
    /// - 웹뷰 데이터 폴더(`data_directory`)는 두지 않습니다. 설정의 절대 경로는 Tauri 가 무시하고, 비워 두면
    ///   Windows·Linux 는 재지정된 앱 로컬 데이터 폴더(이 루트)를 씁니다.
    pub fn configure(&self, config: &mut tauri::Config) {
        let Some(root) = &self.root else {
            return;
        };
        config.identifier = self.identifier.clone();
        config.product_name = Some(self.info.title.clone());
        config.app.app_directories_override = Some(AppDirectoriesOverride::Root(root.clone()));
        for window in &mut config.app.windows {
            window.title = self.info.title.clone();
            window.profile_identifier = self.data_store_identifier;
        }
    }

    /// 업데이트 자동 확인의 기본값입니다. 배포만 켜고, 개발 실행은 켜기 전에는 스스로 확인하지 않습니다.
    pub fn update_auto_check_default(&self) -> bool {
        self.info.kind == RuntimeKind::Production
    }
}

/// 이 바이너리를 빌드한 checkout 입니다(`src-tauri` 가 저장소 루트 바로 아래에 있습니다).
///
/// 개발용 빌드에만 있습니다. 배포 빌드에는 빌드한 컴퓨터의 경로를 넣지 않습니다(`build.rs`).
fn build_checkout() -> Option<PathBuf> {
    #[cfg(mpdf_embed_checkout)]
    return Some(Path::new(env!("CARGO_MANIFEST_DIR")).join(".."));
    #[cfg(not(mpdf_embed_checkout))]
    return None;
}

/// 개발 실행이 쓸 checkout 을 고릅니다. 두 경로 모두 정규화한 값이어야 합니다.
///
/// 둘 다 있는데 다르면 오류입니다(다른 워크트리의 바이너리가 이 워크트리의 데이터를 쓰지 않게 합니다).
/// 배포 빌드를 개발 모드로 실행하면 넣어 둔 경로가 없으므로 런처가 준 경로를 씁니다.
fn select_checkout(built: Option<PathBuf>, launcher: Option<PathBuf>) -> Result<PathBuf, String> {
    match (built, launcher) {
        (Some(built), Some(launcher)) if built != launcher => Err(format!(
            "런처({})와 빌드({})가 서로 다른 작업 사본을 씁니다",
            launcher.display(),
            built.display()
        )),
        (Some(checkout), _) | (None, Some(checkout)) => Ok(checkout),
        (None, None) => Err(
            "이 빌드에는 작업 사본 경로가 없습니다. MPDF_CHECKOUT_ROOT 에 저장소 루트 경로를 넣어 실행하세요"
                .into(),
        ),
    }
}

/// checkout 경로 문자열로 워크트리 ID(SHA-256 16진수 앞 16자 = 앞 8바이트)를 만듭니다.
fn worktree_id(path: &str) -> String {
    to_hex(&Sha256::digest(path.as_bytes())[..8])
}

/// 개발 앱 ID 로 WebKit 저장소 ID(SHA-256 앞 16바이트)를 만듭니다.
fn data_store_identifier(identifier: &str) -> [u8; 16] {
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&Sha256::digest(identifier.as_bytes())[..16]);
    bytes
}

/// 바이트열을 소문자 16진수로 씁니다. sha2 0.11 의 해시 출력(hybrid-array)은 `{:x}` 서식을 지원하지 않습니다.
fn to_hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut hex, byte| {
            // String 에 쓰기는 실패하지 않습니다.
            let _ = write!(hex, "{byte:02x}");
            hex
        })
}

/// 실행 환경 종류를 정합니다. 디버그 여부만으로 배포를 판단하지 않아 최적화한 개발 실행도 격리합니다.
///
/// 디버그 빌드, `tauri dev` 빌드, 빌드 때 기록한 개발 요청, 실행 때의 개발 요청 중 하나라도 있으면 개발
/// 실행입니다. 실행 때 요청 값은 비어 있거나 `development` 여야 합니다(배포로 낮추는 값은 없습니다).
fn select_kind(
    debug: bool,
    tauri_dev: bool,
    built_mode: &str,
    requested: &str,
) -> Result<RuntimeKind, String> {
    if !matches!(requested, "" | "development") {
        return Err(format!(
            "MPDF_RUNTIME_MODE 값 '{requested}' 을(를) 알 수 없습니다(비워 두거나 development)"
        ));
    }
    if debug || tauri_dev || built_mode == "development" || requested == "development" {
        Ok(RuntimeKind::Development)
    } else {
        Ok(RuntimeKind::Production)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 시험을 컴파일한 checkout 입니다. 릴리스 프로필의 시험에서도 있어야 해서 `build_checkout` 을 쓰지 않습니다.
    fn test_checkout() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
    }

    /// 넣어 둔 경로가 없으면 런처의 경로를 쓰고, 둘이 다르거나 둘 다 없으면 오류입니다.
    #[test]
    fn checkout_falls_back_to_launcher_and_rejects_mismatch() {
        let a = || Some(PathBuf::from("/work/a"));
        let b = || Some(PathBuf::from("/work/b"));
        assert_eq!(select_checkout(a(), None), Ok("/work/a".into()));
        assert_eq!(select_checkout(None, b()), Ok("/work/b".into()));
        assert_eq!(select_checkout(a(), a()), Ok("/work/a".into()));
        let mismatch = select_checkout(a(), b()).unwrap_err();
        assert!(mismatch.contains("/work/a") && mismatch.contains("/work/b"));
        let missing = select_checkout(None, None).unwrap_err();
        assert!(missing.contains("MPDF_CHECKOUT_ROOT"));
    }

    /// 디버그 빌드에는 이 checkout 의 경로가 들어 있습니다.
    #[cfg(debug_assertions)]
    #[test]
    fn debug_build_embeds_its_checkout() {
        assert_eq!(build_checkout(), Some(test_checkout()));
    }

    /// 직접 실행과 최적화한 개발 빌드가 배포로 분류되지 않고, 모르는 요청 값은 거부합니다.
    #[test]
    fn development_detection_cannot_be_downgraded() {
        assert_eq!(
            select_kind(false, true, "", "").unwrap(),
            RuntimeKind::Development
        );
        assert_eq!(
            select_kind(false, false, "development", "").unwrap(),
            RuntimeKind::Development
        );
        assert_eq!(
            select_kind(false, false, "", "development").unwrap(),
            RuntimeKind::Development
        );
        assert_eq!(
            select_kind(true, false, "", "").unwrap(),
            RuntimeKind::Development
        );
        assert_eq!(
            select_kind(false, false, "", "").unwrap(),
            RuntimeKind::Production
        );
        assert!(select_kind(true, true, "", "production").is_err());
        assert!(select_kind(false, false, "", "test").is_err());
    }

    /// 배포 설정은 바꾸지 않고, 개발 설정은 앱 ID·앱 디렉터리·창 제목·WebKit 저장소를 바꿉니다.
    #[test]
    fn config_is_isolated_before_build_and_production_is_unchanged() {
        let mut config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config.identifier, PRODUCTION_ID);
        assert_eq!(config.product_name.as_deref(), Some(PRODUCT_NAME));
        assert_eq!(config.app.windows[0].label, "main");

        let original = serde_json::to_value(&config).unwrap();
        RuntimeProfile::production().configure(&mut config);
        assert_eq!(serde_json::to_value(&config).unwrap(), original);

        let dev = RuntimeProfile::development(&test_checkout()).unwrap();
        dev.configure(&mut config);
        assert_eq!(config.identifier, dev.identifier);
        assert_eq!(
            config.product_name.as_deref(),
            Some(dev.info.title.as_str())
        );
        assert_eq!(config.app.windows[0].title, dev.info.title);
        assert_eq!(
            config.app.windows[0].profile_identifier,
            dev.data_store_identifier
        );
        assert_eq!(config.app.windows[0].data_directory, None);
        assert_eq!(
            config.app.app_directories_override,
            Some(AppDirectoriesOverride::Root(dev.root.clone().unwrap()))
        );
        // 창 라벨은 그대로여야 capabilities(`main`)와 메뉴·인쇄가 창을 찾습니다.
        assert_eq!(config.app.windows[0].label, "main");
    }

    /// 같은 checkout 은 경로 표기가 달라도 같은 자원을, 다른 checkout 은 다른 자원을 씁니다.
    #[test]
    fn resources_are_stable_and_isolated() {
        let checkout = test_checkout();
        let dev = RuntimeProfile::development(&checkout).unwrap();
        let again = RuntimeProfile::development(&checkout.join("src-tauri/..")).unwrap();
        let other = RuntimeProfile::development(&checkout.join("src-tauri")).unwrap();
        assert_eq!(dev.root, again.root);
        assert_eq!(dev.identifier, again.identifier);
        assert_eq!(dev.data_store_identifier, again.data_store_identifier);
        assert_ne!(dev.identifier, other.identifier);
        assert_ne!(dev.data_store_identifier, other.data_store_identifier);
        assert_ne!(dev.root, other.root);

        let canonical = dunce::canonicalize(&checkout).unwrap();
        assert_eq!(
            dev.root,
            Some(canonical.join("target/runtime").join(&dev.info.id))
        );
        assert_eq!(dev.info.id.len(), 16);
        assert!(dev.identifier.starts_with("io.github.motolies.mpdf.dev."));
        assert!(dev.info.title.starts_with("mPDF Dev · "));
        assert_eq!(RuntimeProfile::production().identifier, PRODUCTION_ID);
        assert_eq!(RuntimeProfile::production().root, None);
        assert!(!dev.update_auto_check_default());
        assert!(RuntimeProfile::production().update_auto_check_default());
    }

    /// `scripts/dev-runtime.mjs` 가 같은 입력에서 계산한 값과 같습니다(한글·공백 경로의 UTF-8 해시 포함).
    /// 기대값은 Node `createHash('sha256')` 로 만들었습니다.
    #[test]
    fn ids_match_dev_runtime_script() {
        let id = worktree_id("/Users/example/git/mPDF 작업");
        assert_eq!(id, "665e0c34866600c3");
        let identifier = format!("{PRODUCTION_ID}.dev.{id}");
        assert_eq!(identifier, "io.github.motolies.mpdf.dev.665e0c34866600c3");
        assert_eq!(
            data_store_identifier(&identifier),
            [
                247, 16, 114, 51, 251, 127, 194, 164, 205, 104, 87, 119, 216, 248, 1, 156
            ]
        );
    }
}
