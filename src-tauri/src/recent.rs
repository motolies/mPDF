//! 최근 파일 목록과 문서별 마지막 보기 위치를 앱 데이터 디렉터리의 JSON 파일 하나에 보관합니다.
//!
//! - 목록은 최근에 연 순서(맨 앞이 가장 최근)이며 최대 [`MAX_RECENT`] 개를 남깁니다. 즐겨찾기(`pinned`)는
//!   이 개수에 들지 않고, 기록을 비워도(`clear`) 남습니다.
//! - 조회할 때 디스크에 없는 파일은 응답에서 뺍니다. 외장 디스크처럼 잠시 없는 파일의 기록을
//!   잃지 않도록 저장소에서는 지우지 않고, 새 파일이 들어오며 자연스럽게 밀려나게 둡니다.
//! - 저장은 같은 폴더의 임시 파일에 쓴 뒤 이름 바꾸기로 교체해, 쓰는 도중 멈춰도 기존 목록이 남습니다
//!   (`json_store`).
//! - 경로는 프런트가 넘긴 문자열을 그대로 키로 씁니다. Windows 의 `canonicalize` 는 `\\?\` 접두어가
//!   붙은 경로를 돌려주므로 정규화하지 않습니다. 책갈피 저장소도 같은 규칙을 따릅니다.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::json_store;

/// 최근 파일 목록에 남기는 최대 개수입니다(즐겨찾기 제외).
pub const MAX_RECENT: usize = 20;

/// 앱 데이터 디렉터리 안의 저장 파일 이름입니다.
const STORE_FILE_NAME: &str = "recent-files.json";

/// 저장 파일 형식의 버전입니다. 형식을 바꾸면 올리고 읽을 때 옛 형식을 변환합니다.
const STORE_VERSION: u32 = 1;

/// 최근 파일 한 건입니다. 프런트의 `RecentFile` 과 짝을 이룹니다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentFile {
    pub path: String,
    pub name: String,
    /// 마지막으로 연 시각(유닉스 밀리초)입니다.
    pub last_opened: u64,
    pub view: Option<SavedView>,
    /// 즐겨찾기 여부입니다. 이 값을 두기 전의 기록은 거짓으로 읽습니다.
    #[serde(default)]
    pub pinned: bool,
    /// 마지막으로 열었을 때의 쪽 수입니다(읽기 진행률용). 아직 모르면 없습니다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_count: Option<u32>,
}

/// 문서별로 기억하는 보기 상태입니다. 프런트의 `SavedView` 와 짝을 이룹니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedView {
    pub page: u32,
    /// 쪽 높이에 대한 세로 위치 비율(0~1)입니다.
    pub page_offset: f64,
    pub zoom_mode: ZoomMode,
    /// `zoom_mode` 가 `Custom` 일 때의 배율입니다(1 = 100%).
    pub zoom: f64,
    /// 저장한 시각(유닉스 밀리초, 프런트가 넣어 보냄)입니다. PDF 안에 저장된 자리와 견줘 최근 것을 고르는 데
    /// 씁니다. 이 값을 두기 전의 기록에는 없습니다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_at: Option<u64>,
}

/// 확대 방식입니다. JSON 값은 프런트와 같은 `custom`, `fit-width`, `fit-page` 입니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ZoomMode {
    Custom,
    FitWidth,
    FitPage,
}

/// 디스크에 쓰는 문서 전체입니다.
#[derive(Debug, Serialize, Deserialize)]
struct StoreDocument {
    version: u32,
    files: Vec<RecentFile>,
}

/// 최근 파일 저장소입니다.
///
/// 메모리에 목록을 따로 들고 있지 않고 매번 파일을 읽어 고칩니다. 개발 빌드와 설치본이 같은
/// 데이터 폴더를 함께 쓰는 경우에도 서로의 기록을 덮어쓸 가능성을 줄이기 위해서입니다.
/// 같은 프로세스 안의 동시 호출은 잠금으로 직렬화합니다.
pub struct RecentStore {
    file: PathBuf,
    lock: Mutex<()>,
}

impl RecentStore {
    /// 주어진 파일 경로를 쓰는 저장소를 만듭니다. 파일은 처음 기록할 때 만듭니다.
    pub fn new(file: PathBuf) -> Self {
        Self {
            file,
            lock: Mutex::new(()),
        }
    }

    /// 최근 순 목록을 반환합니다. 디스크에 없는 파일은 뺍니다.
    pub fn list(&self) -> Vec<RecentFile> {
        let _guard = self.lock();
        self.load()
            .into_iter()
            .filter(|entry| Path::new(&entry.path).is_file())
            .collect()
    }

    /// 저장소에 그 경로의 기록이 있는지 확인합니다. 파일이 디스크에 있는지는 보지 않습니다.
    pub fn contains(&self, path: &str) -> bool {
        let _guard = self.lock();
        self.load().iter().any(|entry| entry.path == path)
    }

    /// 문서를 지금 열었다고 기록합니다. `page_count` 가 없으면 기록해 둔 쪽 수를 유지합니다.
    pub fn touch(&self, path: &str, page_count: Option<u32>) -> io::Result<()> {
        self.touch_at(path, page_count, now_millis())
    }

    /// 문서를 `now` 시각에 열었다고 기록합니다.
    /// 이미 있으면 맨 앞으로 옮기고 보기 상태·즐겨찾기는 유지하며, 즐겨찾기가 아닌 기록을
    /// [`MAX_RECENT`] 개로 자릅니다.
    fn touch_at(&self, path: &str, page_count: Option<u32>, now: u64) -> io::Result<()> {
        let _guard = self.lock();
        let mut files = self.load();
        let previous = files
            .iter()
            .position(|entry| entry.path == path)
            .map(|index| files.remove(index));

        files.insert(
            0,
            RecentFile {
                path: path.to_owned(),
                name: display_name(path),
                last_opened: now,
                view: previous.as_ref().and_then(|entry| entry.view),
                pinned: previous.as_ref().is_some_and(|entry| entry.pinned),
                page_count: page_count.or(previous.and_then(|entry| entry.page_count)),
            },
        );
        trim_unpinned(&mut files);
        self.store(&files)
    }

    /// 문서의 마지막 보기 상태를 저장합니다.
    /// 목록에 없는 문서(기록 전이거나 이미 밀려난 문서)는 무시합니다. 목 백엔드와 같은 동작입니다.
    pub fn save_view(&self, path: &str, view: SavedView) -> io::Result<()> {
        let _guard = self.lock();
        let mut files = self.load();
        let Some(entry) = files.iter_mut().find(|entry| entry.path == path) else {
            return Ok(());
        };
        if entry.view == Some(view) {
            return Ok(());
        }
        entry.view = Some(view);
        self.store(&files)
    }

    /// 문서를 즐겨찾기에 넣거나 뺍니다. 목록에 없는 문서는 무시합니다.
    /// 빼면 다시 개수 제한을 받으므로, 넘친 만큼 오래된 기록(뺀 문서일 수도 있음)을 지웁니다.
    pub fn set_pinned(&self, path: &str, pinned: bool) -> io::Result<()> {
        let _guard = self.lock();
        let mut files = self.load();
        let Some(entry) = files.iter_mut().find(|entry| entry.path == path) else {
            return Ok(());
        };
        if entry.pinned == pinned {
            return Ok(());
        }
        entry.pinned = pinned;
        trim_unpinned(&mut files);
        self.store(&files)
    }

    /// 문서의 기록을 즐겨찾기 여부와 상관없이 지웁니다. 없으면 아무 일도 하지 않습니다.
    pub fn remove(&self, path: &str) -> io::Result<()> {
        self.retain(|entry| entry.path != path)
    }

    /// 최근 파일 기록(문서별 보기 위치 포함)을 지웁니다. 즐겨찾기는 보기 위치까지 그대로 두고, 책갈피는
    /// 다른 저장소라 그대로입니다.
    pub fn clear(&self) -> io::Result<()> {
        self.retain(|entry| entry.pinned)
    }

    /// 조건에 맞는 기록만 남깁니다. 지울 것이 없으면 쓰지 않습니다.
    fn retain(&self, keep: impl FnMut(&RecentFile) -> bool) -> io::Result<()> {
        let _guard = self.lock();
        let mut files = self.load();
        let before = files.len();
        files.retain(keep);
        if files.len() == before {
            return Ok(());
        }
        self.store(&files)
    }

    /// 같은 프로세스 안의 동시 호출을 직렬화하는 잠금을 얻습니다.
    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        json_store::lock(&self.lock)
    }

    /// 저장 파일을 읽습니다. 파일이 없으면 빈 목록이고, 깨졌거나 모르는 버전이면 기록을 남기고
    /// 빈 목록으로 시작합니다(다음 기록 때 새 파일로 교체됩니다).
    fn load(&self) -> Vec<RecentFile> {
        match json_store::read::<StoreDocument>(&self.file, "최근 파일 목록") {
            Some(document) if document.version == STORE_VERSION => document.files,
            Some(document) => {
                eprintln!(
                    "[mpdf] 최근 파일 목록 형식 버전 {} 을(를) 알 수 없어 비우고 시작합니다",
                    document.version
                );
                Vec::new()
            }
            None => Vec::new(),
        }
    }

    /// 목록을 저장 파일에 원자적으로 씁니다.
    fn store(&self, files: &[RecentFile]) -> io::Result<()> {
        let document = StoreDocument {
            version: STORE_VERSION,
            files: files.to_vec(),
        };
        json_store::write(&self.file, &document)
    }
}

/// 앱 상태로 보관하는 저장소입니다. 데이터 폴더를 정하지 못하면 명령이 그 오류를 돌려줍니다.
pub struct RecentState(Result<Arc<RecentStore>, String>);

impl RecentState {
    /// 앱 데이터 디렉터리 아래 저장 파일을 쓰는 저장소를 만듭니다.
    pub fn init<R: Runtime>(app: &AppHandle<R>) -> Self {
        let result = app
            .path()
            .app_data_dir()
            .map(|dir| Arc::new(RecentStore::new(dir.join(STORE_FILE_NAME))))
            .map_err(|error| format!("앱 데이터 디렉터리를 정하지 못했습니다: {error}"));
        if let Err(message) = &result {
            eprintln!("[mpdf] 최근 파일 저장소 준비 실패: {message}");
        }
        Self(result)
    }

    /// 저장소를 반환합니다.
    pub fn store(&self) -> Result<Arc<RecentStore>, String> {
        self.0.clone()
    }
}

/// 최근 순 목록에서 즐겨찾기가 아닌 기록을 앞에서부터 [`MAX_RECENT`] 개만 남깁니다.
fn trim_unpinned(files: &mut Vec<RecentFile>) {
    let mut unpinned = 0;
    files.retain(|entry| {
        if entry.pinned {
            return true;
        }
        unpinned += 1;
        unpinned <= MAX_RECENT
    });
}

/// 목록에 보일 이름(파일 이름)을 만듭니다. 파일 이름이 없으면 경로 전체를 씁니다.
fn display_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_owned())
}

/// 현재 시각을 유닉스 밀리초로 반환합니다. 시계가 1970년 이전이면 0 입니다.
fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    /// 임시 폴더에 저장소와, 실제로 존재하는 PDF 파일 `count` 개를 만듭니다.
    fn fixture(count: usize) -> (tempfile::TempDir, RecentStore, Vec<String>) {
        let dir = tempfile::tempdir().expect("임시 폴더");
        let store = RecentStore::new(dir.path().join("data").join(STORE_FILE_NAME));
        let files = (0..count)
            .map(|index| {
                let path = dir.path().join(format!("문서-{index}.pdf"));
                fs::write(&path, b"%PDF-1.7").expect("시험 파일");
                path.to_string_lossy().into_owned()
            })
            .collect();
        (dir, store, files)
    }

    /// 목록의 경로만 순서대로 뽑습니다.
    fn paths(store: &RecentStore) -> Vec<String> {
        store.list().into_iter().map(|entry| entry.path).collect()
    }

    /// 시험에 쓰는 보기 상태입니다.
    fn sample_view() -> SavedView {
        SavedView {
            page: 12,
            page_offset: 0.25,
            zoom_mode: ZoomMode::FitWidth,
            zoom: 1.5,
            saved_at: Some(1_766_600_000_000),
        }
    }

    /// 최근에 연 문서가 맨 앞에 오고, 다시 열면 앞으로 옮깁니다.
    #[test]
    fn touch_moves_document_to_front() {
        let (_dir, store, files) = fixture(3);
        store.touch_at(&files[0], None, 100).unwrap();
        store.touch_at(&files[1], None, 200).unwrap();
        store.touch_at(&files[2], None, 300).unwrap();
        assert_eq!(
            paths(&store),
            vec![files[2].clone(), files[1].clone(), files[0].clone()]
        );

        store.touch_at(&files[0], None, 400).unwrap();
        let list = store.list();
        assert_eq!(
            list.iter().map(|e| &e.path).collect::<Vec<_>>(),
            vec![&files[0], &files[2], &files[1]]
        );
        assert_eq!(list[0].last_opened, 400);
        assert_eq!(list[0].name, "문서-0.pdf");
    }

    /// 스무 개를 넘으면 가장 오래된 문서부터 뺍니다.
    #[test]
    fn keeps_only_most_recent_twenty() {
        let (_dir, store, files) = fixture(MAX_RECENT + 3);
        for (index, path) in files.iter().enumerate() {
            store.touch_at(path, None, index as u64).unwrap();
        }
        let list = paths(&store);
        assert_eq!(list.len(), MAX_RECENT);
        assert_eq!(list.first(), files.last());
        // 가장 먼저 연 세 개가 빠졌습니다.
        assert!(!list.contains(&files[0]));
        assert!(!list.contains(&files[2]));
        assert!(list.contains(&files[3]));
    }

    /// 디스크에 없는 파일은 목록에서 빼되 기록은 남깁니다.
    #[test]
    fn hides_missing_files_but_keeps_records() {
        let (dir, store, files) = fixture(2);
        store.touch_at(&files[0], None, 1).unwrap();
        store.touch_at(&files[1], None, 2).unwrap();
        let missing = dir.path().join("없는-문서.pdf");
        store.touch_at(&missing.to_string_lossy(), None, 3).unwrap();

        fs::remove_file(&files[1]).unwrap();
        assert_eq!(paths(&store), vec![files[0].clone()]);

        // 파일이 돌아오면(외장 디스크 재연결 등) 다시 보입니다.
        fs::write(&files[1], b"%PDF-1.7").unwrap();
        assert_eq!(paths(&store), vec![files[1].clone(), files[0].clone()]);
    }

    /// 보기 상태를 저장하고, 다시 만든 저장소에서 복원합니다.
    #[test]
    fn saved_view_survives_restart_and_retouch() {
        let (dir, store, files) = fixture(2);
        store.touch_at(&files[0], None, 1).unwrap();
        store.touch_at(&files[1], None, 2).unwrap();
        store.save_view(&files[0], sample_view()).unwrap();

        // 앱을 다시 띄운 것처럼 같은 파일로 새 저장소를 만듭니다.
        let reopened = RecentStore::new(dir.path().join("data").join(STORE_FILE_NAME));
        let list = reopened.list();
        assert_eq!(list[1].path, files[0]);
        assert_eq!(list[1].view, Some(sample_view()));
        assert_eq!(list[0].view, None);

        // 다시 열어도 보기 상태는 유지됩니다.
        reopened.touch_at(&files[0], None, 3).unwrap();
        assert_eq!(reopened.list()[0].view, Some(sample_view()));
    }

    /// 기록을 비우면 목록과 보기 상태가 모두 사라지고, 이후 기록은 다시 쌓입니다.
    #[test]
    fn clear_removes_all_records() {
        let (_dir, store, files) = fixture(2);
        store.touch_at(&files[0], None, 1).unwrap();
        store.touch_at(&files[1], None, 2).unwrap();
        store.save_view(&files[0], sample_view()).unwrap();

        store.clear().unwrap();
        assert!(store.list().is_empty());

        store.touch_at(&files[0], None, 3).unwrap();
        let list = store.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].view, None, "지운 보기 상태가 되살아나면 안 됩니다");
    }

    /// 즐겨찾기는 스무 개 제한에서 빠지고, 해제하면 다시 제한을 받아 오래된 기록부터 빠집니다.
    #[test]
    fn pinned_files_are_exempt_from_limit_until_unpinned() {
        let (_dir, store, files) = fixture(MAX_RECENT + 3);
        for (index, path) in files.iter().enumerate() {
            store.touch_at(path, None, index as u64).unwrap();
            if index < 2 {
                store.set_pinned(path, true).unwrap();
            }
        }
        // 즐겨찾기 0·1 과 그 밖의 최근 스무 개(3~22)가 남고 2 만 밀려났습니다.
        let list = paths(&store);
        assert_eq!(list.len(), MAX_RECENT + 2);
        assert!(list.contains(&files[0]) && list.contains(&files[1]));
        assert!(!list.contains(&files[2]));

        // 가장 오래된 0 을 해제하면 0 이 제한에 걸립니다.
        store.set_pinned(&files[0], false).unwrap();
        let list = paths(&store);
        assert_eq!(list.len(), MAX_RECENT + 1);
        assert!(!list.contains(&files[0]) && list.contains(&files[1]));

        // 다시 열어 맨 앞으로 온 1 을 해제하면 1 은 남고 가장 오래된 3 이 빠집니다.
        store.touch_at(&files[1], None, 100).unwrap();
        store.set_pinned(&files[1], false).unwrap();
        let list = paths(&store);
        assert_eq!(list.len(), MAX_RECENT);
        assert_eq!(list[0], files[1]);
        assert!(!list.contains(&files[3]) && list.contains(&files[4]));
    }

    /// 기록을 비워도 즐겨찾기는 보기 상태까지 남습니다.
    #[test]
    fn clear_keeps_pinned_files() {
        let (_dir, store, files) = fixture(3);
        for (index, path) in files.iter().enumerate() {
            store.touch_at(path, Some(30), index as u64).unwrap();
        }
        store.save_view(&files[1], sample_view()).unwrap();
        store.set_pinned(&files[1], true).unwrap();

        store.clear().unwrap();
        let list = store.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].path, files[1]);
        assert_eq!(list[0].view, Some(sample_view()));
        assert_eq!(list[0].page_count, Some(30));
        assert!(list[0].pinned);
    }

    /// 한 건을 즐겨찾기여도 지우고, 기록에 없는 경로는 저장 파일을 만들지 않고 무시합니다.
    #[test]
    fn remove_and_pin_ignore_unknown_paths() {
        let (_dir, store, files) = fixture(2);
        store.remove(&files[0]).unwrap();
        store.set_pinned(&files[0], true).unwrap();
        store.clear().unwrap();
        assert!(!store.file.exists());

        store.touch_at(&files[0], None, 1).unwrap();
        store.touch_at(&files[1], None, 2).unwrap();
        store.set_pinned(&files[0], true).unwrap();
        assert!(store.contains(&files[0]));
        store.remove(&files[0]).unwrap();
        assert!(!store.contains(&files[0]));
        assert_eq!(paths(&store), vec![files[1].clone()]);
    }

    /// 다시 열어도 즐겨찾기와 쪽 수를 유지하고, 새 쪽 수를 받으면 바꿉니다.
    #[test]
    fn touch_keeps_pinned_and_page_count() {
        let (_dir, store, files) = fixture(1);
        store.touch_at(&files[0], Some(120), 1).unwrap();
        store.set_pinned(&files[0], true).unwrap();

        store.touch_at(&files[0], None, 2).unwrap();
        let entry = store.list().remove(0);
        assert!(entry.pinned);
        assert_eq!(entry.page_count, Some(120));

        store.touch_at(&files[0], Some(121), 3).unwrap();
        let entry = store.list().remove(0);
        assert!(entry.pinned);
        assert_eq!(entry.page_count, Some(121));
    }

    /// 목록에 없는 문서의 보기 상태는 무시합니다.
    #[test]
    fn ignores_view_for_unknown_document() {
        let (_dir, store, files) = fixture(1);
        store.save_view(&files[0], sample_view()).unwrap();
        assert!(store.list().is_empty());
        assert!(!store.file.exists());
    }

    /// 손상된 저장 파일은 비우고 다음 기록에서 교체합니다.
    #[test]
    fn recovers_from_corrupt_store() {
        let (_dir, store, files) = fixture(1);
        fs::create_dir_all(store.file.parent().unwrap()).unwrap();
        fs::write(&store.file, b"{ not json").unwrap();
        assert!(store.list().is_empty());

        store.touch_at(&files[0], None, 1).unwrap();
        assert_eq!(paths(&store), vec![files[0].clone()]);
    }

    /// `savedAt`·`pinned`·`pageCount` 가 생기기 전의 저장 파일을 그대로 읽고, 다시 쓸 때 없는 값을 지어내지 않습니다.
    #[test]
    fn reads_views_saved_before_saved_at_existed() {
        let (_dir, store, files) = fixture(1);
        fs::create_dir_all(store.file.parent().unwrap()).unwrap();
        let old = serde_json::json!({
            "version": 1,
            "files": [{
                "path": files[0],
                "name": "문서-0.pdf",
                "lastOpened": 7,
                "view": { "page": 12, "pageOffset": 0.25, "zoomMode": "fit-width", "zoom": 1.5 }
            }]
        });
        fs::write(&store.file, serde_json::to_vec(&old).unwrap()).unwrap();
        let expected = SavedView {
            saved_at: None,
            ..sample_view()
        };
        let entry = store.list().remove(0);
        assert_eq!(entry.view, Some(expected));
        // 즐겨찾기·쪽 수가 생기기 전의 기록이기도 합니다.
        assert!(!entry.pinned);
        assert_eq!(entry.page_count, None);

        store.touch_at(&files[0], None, 8).unwrap();
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert!(json["files"][0]["view"].get("savedAt").is_none());
        assert!(json["files"][0].get("pageCount").is_none());
        store.save_view(&files[0], sample_view()).unwrap();
        assert_eq!(store.list()[0].view, Some(sample_view()));
    }

    /// 저장 파일은 프런트와 같은 필드 이름을 쓰고 임시 파일을 남기지 않습니다.
    #[test]
    fn store_uses_camel_case_and_leaves_no_temp_file() {
        let (_dir, store, files) = fixture(1);
        store.touch_at(&files[0], Some(300), 42).unwrap();
        store.set_pinned(&files[0], true).unwrap();
        store.save_view(&files[0], sample_view()).unwrap();

        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert_eq!(json["version"], STORE_VERSION);
        let entry = &json["files"][0];
        assert_eq!(entry["lastOpened"], 42);
        assert_eq!(entry["pinned"], true);
        assert_eq!(entry["pageCount"], 300);
        assert_eq!(entry["view"]["pageOffset"], 0.25);
        assert_eq!(entry["view"]["zoomMode"], "fit-width");
        assert_eq!(entry["view"]["savedAt"], 1_766_600_000_000_u64);

        let leftovers: Vec<_> = fs::read_dir(store.file.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(leftovers, vec![std::ffi::OsString::from(STORE_FILE_NAME)]);
    }
}
