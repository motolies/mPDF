//! 파일 경로별 책갈피를 앱 데이터 디렉터리의 JSON 파일 하나(`bookmarks.json`)에 보관합니다.
//!
//! - PDF 파일은 바꾸지 않으므로 저장·미저장 상태와 무관하고, 다른 뷰어에서는 보이지 않습니다.
//! - 한 쪽에 책갈피는 하나입니다. 같은 쪽이 여러 번 오면 뒤의 것을 남기고 쪽 순서로 정렬해 보관합니다.
//! - 빈 목록을 쓰면 그 경로 항목을 지웁니다.
//! - 경로 키 규칙은 최근 파일과 같습니다(프런트가 넘긴 문자열 그대로, 정규화하지 않음).
//! - 쓰기는 임시 파일 후 교체, 깨진 파일은 빈 상태로 시작합니다(`json_store`).

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::json_store;

/// 앱 데이터 디렉터리 안의 저장 파일 이름입니다.
const STORE_FILE_NAME: &str = "bookmarks.json";

/// 저장 파일 형식의 버전입니다.
const STORE_VERSION: u32 = 1;

/// 책갈피 한 건입니다. 프런트의 `Bookmark` 와 짝을 이룹니다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    /// 쪽 번호(0부터)입니다.
    pub page: u32,
    /// 사용자가 붙인 이름입니다. 비어 있으면 화면이 'N쪽' 으로 보여 줍니다.
    pub label: String,
    /// 만든 시각(유닉스 밀리초)입니다.
    pub created_at: u64,
}

/// 디스크에 쓰는 문서 전체입니다. 경로 순으로 쓰이도록 `BTreeMap` 을 씁니다.
#[derive(Debug, Serialize, Deserialize)]
struct StoreDocument {
    version: u32,
    files: BTreeMap<String, Vec<Bookmark>>,
}

/// 책갈피 저장소입니다. 최근 파일 저장소처럼 매번 파일을 읽어 고치고, 같은 프로세스 안의 동시 호출은
/// 잠금으로 직렬화합니다.
pub struct BookmarkStore {
    file: PathBuf,
    lock: Mutex<()>,
}

impl BookmarkStore {
    /// 주어진 파일 경로를 쓰는 저장소를 만듭니다. 파일은 처음 기록할 때 만듭니다.
    pub fn new(file: PathBuf) -> Self {
        Self {
            file,
            lock: Mutex::new(()),
        }
    }

    /// 경로의 책갈피를 쪽 순서로 돌려줍니다. 없으면 빈 목록입니다.
    pub fn get(&self, path: &str) -> Vec<Bookmark> {
        let _guard = json_store::lock(&self.lock);
        self.load().remove(path).map(normalize).unwrap_or_default()
    }

    /// 경로의 책갈피 전체를 바꿔 씁니다. 빈 목록이면 그 경로 항목을 지웁니다.
    /// 내용이 그대로면 파일을 다시 쓰지 않습니다.
    pub fn set(&self, path: &str, bookmarks: Vec<Bookmark>) -> io::Result<()> {
        let _guard = json_store::lock(&self.lock);
        let mut files = self.load();
        let bookmarks = normalize(bookmarks);
        let previous = if bookmarks.is_empty() {
            files.remove(path)
        } else {
            files.insert(path.to_owned(), bookmarks.clone())
        };
        let unchanged = match &previous {
            Some(previous) => *previous == bookmarks,
            None => bookmarks.is_empty(),
        };
        if unchanged {
            return Ok(());
        }
        self.store(files)
    }

    /// 저장 파일을 읽습니다. 없거나 깨졌거나 모르는 버전이면 빈 상태입니다.
    fn load(&self) -> BTreeMap<String, Vec<Bookmark>> {
        match json_store::read::<StoreDocument>(&self.file, "책갈피 목록") {
            Some(document) if document.version == STORE_VERSION => document.files,
            Some(document) => {
                eprintln!(
                    "[mpdf] 책갈피 목록 형식 버전 {} 을(를) 알 수 없어 비우고 시작합니다",
                    document.version
                );
                BTreeMap::new()
            }
            None => BTreeMap::new(),
        }
    }

    /// 전체 목록을 저장 파일에 원자적으로 씁니다.
    fn store(&self, files: BTreeMap<String, Vec<Bookmark>>) -> io::Result<()> {
        json_store::write(
            &self.file,
            &StoreDocument {
                version: STORE_VERSION,
                files,
            },
        )
    }
}

/// 같은 쪽이 여러 번이면 뒤의 것을 남기고 쪽 순서로 정렬합니다.
fn normalize(bookmarks: Vec<Bookmark>) -> Vec<Bookmark> {
    let by_page: BTreeMap<u32, Bookmark> = bookmarks
        .into_iter()
        .map(|bookmark| (bookmark.page, bookmark))
        .collect();
    by_page.into_values().collect()
}

/// 앱 상태로 보관하는 저장소입니다. 데이터 폴더를 정하지 못하면 명령이 그 오류를 돌려줍니다.
pub struct BookmarkState(Result<Arc<BookmarkStore>, String>);

impl BookmarkState {
    /// 앱 데이터 디렉터리 아래 저장 파일을 쓰는 저장소를 만듭니다.
    pub fn init<R: Runtime>(app: &AppHandle<R>) -> Self {
        let result = app
            .path()
            .app_data_dir()
            .map(|dir| Arc::new(BookmarkStore::new(dir.join(STORE_FILE_NAME))))
            .map_err(|error| format!("앱 데이터 디렉터리를 정하지 못했습니다: {error}"));
        if let Err(message) = &result {
            eprintln!("[mpdf] 책갈피 저장소 준비 실패: {message}");
        }
        Self(result)
    }

    /// 저장소를 반환합니다.
    pub fn store(&self) -> Result<Arc<BookmarkStore>, String> {
        self.0.clone()
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    /// 임시 폴더에 저장소를 만듭니다.
    fn fixture() -> (tempfile::TempDir, BookmarkStore) {
        let dir = tempfile::tempdir().expect("임시 폴더");
        let store = BookmarkStore::new(dir.path().join("data").join(STORE_FILE_NAME));
        (dir, store)
    }

    /// 시험용 책갈피입니다.
    fn mark(page: u32, label: &str, created_at: u64) -> Bookmark {
        Bookmark {
            page,
            label: label.to_owned(),
            created_at,
        }
    }

    /// 쓴 책갈피를 쪽 순서로 읽고, 다시 만든 저장소(앱 재시작)에서도 그대로입니다.
    #[test]
    fn set_then_get_survives_restart_in_page_order() {
        let (dir, store) = fixture();
        store
            .set(
                "/docs/책.pdf",
                vec![mark(12, "3장", 3), mark(0, "", 1), mark(5, "표 2", 2)],
            )
            .unwrap();
        let expected = vec![mark(0, "", 1), mark(5, "표 2", 2), mark(12, "3장", 3)];
        assert_eq!(store.get("/docs/책.pdf"), expected);

        let reopened = BookmarkStore::new(dir.path().join("data").join(STORE_FILE_NAME));
        assert_eq!(reopened.get("/docs/책.pdf"), expected);
    }

    /// 같은 쪽이 두 번 오면 뒤의 것을 남깁니다.
    #[test]
    fn duplicate_pages_keep_the_last() {
        let (_dir, store) = fixture();
        store
            .set(
                "/a.pdf",
                vec![mark(3, "처음", 1), mark(1, "", 2), mark(3, "나중", 3)],
            )
            .unwrap();
        assert_eq!(
            store.get("/a.pdf"),
            vec![mark(1, "", 2), mark(3, "나중", 3)]
        );
    }

    /// 빈 목록을 쓰면 그 경로만 지우고 다른 경로는 남깁니다.
    #[test]
    fn empty_list_removes_only_that_path() {
        let (_dir, store) = fixture();
        store.set("/a.pdf", vec![mark(0, "a", 1)]).unwrap();
        store.set("/b.pdf", vec![mark(1, "b", 2)]).unwrap();
        store.set("/a.pdf", Vec::new()).unwrap();

        assert!(store.get("/a.pdf").is_empty());
        assert_eq!(store.get("/b.pdf"), vec![mark(1, "b", 2)]);
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert!(json["files"].get("/a.pdf").is_none());
    }

    /// 경로는 문자열 그대로 키로 씁니다(최근 파일과 같은 규칙, 정규화하지 않음).
    #[test]
    fn paths_are_exact_string_keys() {
        let (_dir, store) = fixture();
        store.set("/docs/a.pdf", vec![mark(0, "", 1)]).unwrap();
        assert!(store.get("/docs/./a.pdf").is_empty());
        assert!(store.get("/DOCS/a.pdf").is_empty());
        assert_eq!(store.get("/docs/a.pdf").len(), 1);
    }

    /// 없는 경로·없는 파일은 빈 목록이고, 빈 목록 쓰기는 파일을 만들지 않습니다.
    #[test]
    fn missing_entries_are_empty_and_noop_writes_skip_file() {
        let (_dir, store) = fixture();
        assert!(store.get("/none.pdf").is_empty());
        store.set("/none.pdf", Vec::new()).unwrap();
        assert!(!store.file.exists());
    }

    /// 깨진 파일은 빈 상태로 시작하고 다음 기록에서 교체합니다.
    #[test]
    fn recovers_from_corrupt_store() {
        let (_dir, store) = fixture();
        fs::create_dir_all(store.file.parent().unwrap()).unwrap();
        fs::write(&store.file, b"{ broken").unwrap();
        assert!(store.get("/a.pdf").is_empty());

        store.set("/a.pdf", vec![mark(2, "", 1)]).unwrap();
        assert_eq!(store.get("/a.pdf"), vec![mark(2, "", 1)]);
    }

    /// 저장 파일은 프런트와 같은 camelCase 필드를 쓰고, 모르는 버전은 비우고 시작합니다.
    #[test]
    fn store_format_uses_camel_case_and_checks_version() {
        let (_dir, store) = fixture();
        store.set("/a.pdf", vec![mark(4, "그림", 42)]).unwrap();
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert_eq!(json["version"], STORE_VERSION);
        assert_eq!(json["files"]["/a.pdf"][0]["createdAt"], 42);
        assert_eq!(json["files"]["/a.pdf"][0]["label"], "그림");

        fs::write(&store.file, br#"{"version":99,"files":{"/a.pdf":[]}}"#).unwrap();
        assert!(store.get("/a.pdf").is_empty());
    }
}
