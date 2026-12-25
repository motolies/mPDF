//! 인앱 업데이트가 앱 데이터 디렉터리에 두는 작은 JSON 파일 두 개입니다.
//!
//! - `update-settings.json`: 새 버전을 자동으로 확인할지입니다. 없거나 깨졌거나 모르는 버전이면 실행 환경의
//!   기본값을 씁니다. 자동 확인은 창과 무관하게 Rust 가 돌리므로 설정도 Rust 가 가집니다.
//! - `update-reopen.json`: 업데이트로 다시 시작할 때 열려 있던 파일의 경로입니다. 다음 시작 때 한 번 읽고
//!   지웁니다. 열려 있던 파일이 없어도 써서 "업데이트로 다시 시작했다"는 표시를 겸합니다.
//! - 쓰기는 임시 파일 후 교체입니다(`json_store`).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::json_store;

/// 자동 확인 설정 파일의 이름입니다.
const SETTINGS_FILE_NAME: &str = "update-settings.json";

/// 다시 열 목록 파일의 이름입니다.
const REOPEN_FILE_NAME: &str = "update-reopen.json";

/// 두 파일 형식의 버전입니다.
const STORE_VERSION: u32 = 1;

/// `update-settings.json` 의 내용입니다.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsDocument {
    version: u32,
    auto_check: bool,
}

/// `update-reopen.json` 의 내용입니다. 경로는 탭 순서입니다.
#[derive(Debug, Serialize, Deserialize)]
struct ReopenDocument {
    version: u32,
    paths: Vec<String>,
}

/// 업데이트 저장소입니다. 매번 파일을 읽고, 같은 프로세스 안의 동시 호출은 잠금으로 직렬화합니다.
pub struct UpdateStore {
    dir: PathBuf,
    lock: Mutex<()>,
}

impl UpdateStore {
    /// 주어진 폴더에 파일을 두는 저장소를 만듭니다. 파일은 처음 기록할 때 만듭니다.
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            lock: Mutex::new(()),
        }
    }

    /// 자동 확인 설정을 읽습니다. 저장한 값을 쓸 수 없으면 `default` 입니다.
    pub fn auto_check(&self, default: bool) -> bool {
        let _guard = json_store::lock(&self.lock);
        json_store::read::<SettingsDocument>(&self.dir.join(SETTINGS_FILE_NAME), "업데이트 설정")
            .filter(|document| document.version == STORE_VERSION)
            .map_or(default, |document| document.auto_check)
    }

    /// 자동 확인 설정을 저장합니다.
    pub fn set_auto_check(&self, enabled: bool) -> io::Result<()> {
        let _guard = json_store::lock(&self.lock);
        json_store::write(
            &self.dir.join(SETTINGS_FILE_NAME),
            &SettingsDocument {
                version: STORE_VERSION,
                auto_check: enabled,
            },
        )
    }

    /// 다시 시작한 뒤 열 파일 경로를 적습니다. 재시작 표시를 겸하므로 경로가 없어도 부릅니다.
    pub fn write_reopen(&self, paths: Vec<String>) -> io::Result<()> {
        let _guard = json_store::lock(&self.lock);
        json_store::write(
            &self.dir.join(REOPEN_FILE_NAME),
            &ReopenDocument {
                version: STORE_VERSION,
                paths,
            },
        )
    }

    /// 다시 열 파일 경로를 한 번 꺼냅니다. 목록은 내용과 상관없이 지우고, 지금 있는 파일만 돌려줍니다.
    /// 업데이트로 다시 시작한 실행이 아니면(목록이 없거나 읽을 수 없으면) `None` 입니다.
    pub fn take_reopen(&self) -> Option<Vec<String>> {
        let _guard = json_store::lock(&self.lock);
        let file = self.dir.join(REOPEN_FILE_NAME);
        let document = json_store::read::<ReopenDocument>(&file, "다시 열 파일 목록");
        if let Err(error) = fs::remove_file(&file)
            && error.kind() != io::ErrorKind::NotFound
        {
            eprintln!("[mpdf] 다시 열 파일 목록을 지우지 못했습니다: {error}");
        }
        let document = document.filter(|document| document.version == STORE_VERSION)?;
        Some(
            document
                .paths
                .into_iter()
                .filter(|path| Path::new(path).is_file())
                .collect(),
        )
    }
}

/// 앱 상태로 보관하는 저장소입니다. 데이터 폴더를 정하지 못하면 명령이 그 오류를 돌려줍니다.
pub struct UpdateStoreState(Result<Arc<UpdateStore>, String>);

impl UpdateStoreState {
    /// 앱 데이터 디렉터리를 쓰는 저장소를 만듭니다.
    pub fn init<R: Runtime>(app: &AppHandle<R>) -> Self {
        let result = app
            .path()
            .app_data_dir()
            .map(|dir| Arc::new(UpdateStore::new(dir)))
            .map_err(|error| format!("앱 데이터 디렉터리를 정하지 못했습니다: {error}"));
        if let Err(message) = &result {
            eprintln!("[mpdf] 업데이트 저장소 준비 실패: {message}");
        }
        Self(result)
    }

    /// 저장소를 반환합니다.
    pub fn store(&self) -> Result<Arc<UpdateStore>, String> {
        self.0.clone()
    }
}

/// 업데이트로 다시 시작한 실행인지 기억하는 앱 상태입니다. 준비가 끝났을 때 창을 한 번만 앞으로 가져오는 데 씁니다.
pub struct RestartedByUpdate(AtomicBool);

impl RestartedByUpdate {
    /// 재시작 표시가 있었는지로 만듭니다.
    pub fn new(restarted: bool) -> Self {
        Self(AtomicBool::new(restarted))
    }

    /// 표시를 꺼내고 지웁니다. 두 번째부터는 `false` 입니다.
    pub fn take(&self) -> bool {
        self.0.swap(false, Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 임시 폴더에 저장소를 만듭니다. 데이터 폴더는 아직 없는 상태입니다.
    fn fixture() -> (tempfile::TempDir, UpdateStore) {
        let dir = tempfile::tempdir().expect("임시 폴더");
        let store = UpdateStore::new(dir.path().join("data"));
        (dir, store)
    }

    /// 저장된 값이 없거나 깨졌거나 모르는 버전이면 기본값입니다.
    #[test]
    fn auto_check_falls_back_to_the_default() {
        let (_dir, store) = fixture();
        fs::create_dir_all(&store.dir).unwrap();
        for raw in [
            None,
            Some("{ broken"),
            Some(r#"{"version":1}"#),
            Some(r#"{"version":99,"autoCheck":false}"#),
        ] {
            if let Some(raw) = raw {
                fs::write(store.dir.join(SETTINGS_FILE_NAME), raw).unwrap();
            }
            for default in [true, false] {
                assert_eq!(store.auto_check(default), default, "{raw:?}");
            }
        }
    }

    /// 저장한 값은 기본값과 상관없이 그대로 읽고, 다시 만든 저장소(앱 재시작)에서도 같습니다.
    #[test]
    fn auto_check_survives_restart() {
        let (_dir, store) = fixture();
        for enabled in [false, true] {
            store.set_auto_check(enabled).unwrap();
            let reopened = UpdateStore::new(store.dir.clone());
            assert_eq!(reopened.auto_check(!enabled), enabled);
        }
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(store.dir.join(SETTINGS_FILE_NAME)).unwrap()).unwrap();
        assert_eq!(json, serde_json::json!({ "version": 1, "autoCheck": true }));
    }

    /// 다시 열 목록은 순서대로 한 번만 꺼내고, 없어진 파일과 폴더는 뺍니다.
    #[test]
    fn reopen_list_is_taken_once_and_keeps_only_existing_files() {
        let (dir, store) = fixture();
        let path = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        fs::write(path("나.pdf"), b"").unwrap();
        fs::write(path("가.pdf"), b"").unwrap();
        fs::create_dir(path("폴더.pdf")).unwrap();
        store
            .write_reopen(vec![
                path("나.pdf"),
                path("없음.pdf"),
                path("폴더.pdf"),
                path("가.pdf"),
            ])
            .unwrap();

        assert_eq!(
            store.take_reopen(),
            Some(vec![path("나.pdf"), path("가.pdf")])
        );
        assert!(!store.dir.join(REOPEN_FILE_NAME).exists());
        assert_eq!(store.take_reopen(), None);
    }

    /// 열려 있던 파일이 없거나 모두 없어졌어도 재시작 표시는 남습니다.
    #[test]
    fn empty_reopen_list_still_marks_the_restart() {
        let (dir, store) = fixture();
        assert_eq!(store.take_reopen(), None);
        let missing = dir.path().join("없음.pdf").to_string_lossy().into_owned();
        for paths in [vec![], vec![missing]] {
            store.write_reopen(paths).unwrap();
            assert_eq!(store.take_reopen(), Some(vec![]));
            assert!(!store.dir.join(REOPEN_FILE_NAME).exists());
            assert_eq!(store.take_reopen(), None);
        }
    }

    /// 재시작 표시는 한 번만 꺼내지고, 평소 실행이면 처음부터 없습니다.
    #[test]
    fn restart_mark_is_taken_once() {
        let restarted = RestartedByUpdate::new(true);
        assert!(restarted.take());
        assert!(!restarted.take());
        assert!(!RestartedByUpdate::new(false).take());
    }

    /// 깨졌거나 모르는 버전인 목록은 열지 않고 지웁니다.
    #[test]
    fn unreadable_reopen_list_is_discarded() {
        let (_dir, store) = fixture();
        fs::create_dir_all(&store.dir).unwrap();
        let file = store.dir.join(REOPEN_FILE_NAME);
        for raw in ["{ broken", r#"{"version":99,"paths":[]}"#] {
            fs::write(&file, raw).unwrap();
            assert_eq!(store.take_reopen(), None);
            assert!(!file.exists(), "{raw}");
        }
    }
}
