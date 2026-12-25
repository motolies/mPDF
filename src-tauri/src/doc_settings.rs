//! 파일(책) 경로별 보기 설정을 앱 데이터 디렉터리의 JSON 파일 하나(`doc-settings.json`)에 보관합니다.
//!
//! - PDF 파일은 바꾸지 않습니다. 최근 파일 기록과 따로 두므로 기록을 지워도(`clear_recent`) 남습니다.
//! - 값의 모양은 프런트 `DocSettings`(`src/ipc/types.ts`)와 같습니다. null 은 '따로 정하지 않음'입니다.
//! - 읽고 쓸 때 값 범위를 정리합니다. 여백 비율은 0~0.5, 쪽 번호는 0 이상의 정수(소수는 버림), 예외 쪽은
//!   오름차순·중복 없음, 모르는 `layoutMode` 는 null 입니다. 정리할 수 없을 만큼 깨진 항목은 그 경로만
//!   빈 설정으로 보고, 다른 경로의 설정은 그대로 읽습니다(경로별로 따로 해석).
//! - 모두 비어 있는 값(`EMPTY_DOC_SETTINGS`)을 쓰면 그 경로 항목을 지웁니다. `cropMargins: false` 는 책에
//!   정한 값(끔)이라 비어 있지 않습니다.
//! - 경로 키 규칙은 책갈피·최근 파일과 같습니다(프런트가 넘긴 문자열 그대로, 정규화하지 않음).
//! - 쓰기는 임시 파일 후 교체, 깨진 파일은 빈 상태로 시작합니다(`json_store`).

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime};

use crate::json_store;

/// 앱 데이터 디렉터리 안의 저장 파일 이름입니다.
const STORE_FILE_NAME: &str = "doc-settings.json";

/// 저장 파일 형식의 버전입니다.
const STORE_VERSION: u32 = 1;

/// 여백 비율의 최댓값입니다. 한 변에서 쪽의 절반을 넘게 자를 수는 없습니다.
const MAX_INSET: f64 = 0.5;

/// 쪽 배치 방식입니다. 프런트 `DocSettings.layoutMode` 의 값과 같습니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LayoutMode {
    Continuous,
    Single,
    Spread,
}

/// 쪽의 네 변에서 잘라 낼 비율입니다. 프런트 `PageInsets` 와 짝을 이룹니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PageInsets {
    #[serde(deserialize_with = "inset")]
    pub left: f64,
    #[serde(deserialize_with = "inset")]
    pub top: f64,
    #[serde(deserialize_with = "inset")]
    pub right: f64,
    #[serde(deserialize_with = "inset")]
    pub bottom: f64,
}

/// 여백 잘라 보기의 계산 결과입니다. 프런트 `CropBoxes` 와 짝을 이룹니다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CropBoxes {
    #[serde(deserialize_with = "page_number")]
    pub page_count: u32,
    pub odd_pages: PageInsets,
    pub even_pages: PageInsets,
    #[serde(default, deserialize_with = "page_numbers")]
    pub exceptions: Vec<u32>,
    #[serde(default)]
    pub complete: bool,
    /// 이 결과를 만든 판정 기준 번호입니다. 프런트는 지금 기준과 다르면 다시 잽니다. 없으면 0(번호를 두기
    /// 전의 옛 결과)이고, 쓸 때는 늘 냅니다. 값 정리는 `pageCount` 와 같습니다(음수는 0, 소수는 버림,
    /// 숫자가 아니면 해석 오류).
    #[serde(default, deserialize_with = "page_number")]
    pub version: u32,
}

/// 파일(책)별 보기 설정입니다. 프런트 `DocSettings` 와 짝을 이루며 기본값이 `EMPTY_DOC_SETTINGS` 입니다.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocSettings {
    #[serde(default, deserialize_with = "layout_mode")]
    pub layout_mode: Option<LayoutMode>,
    #[serde(default)]
    pub cover_alone: Option<bool>,
    /// 여백 잘라 보기입니다. null(`None`)이면 따로 정하지 않아 프런트가 설정의 기본값을 따릅니다.
    /// 불리언이 아닌 값은 `coverAlone` 처럼 해석 오류(그 경로는 빈 설정)입니다.
    #[serde(default)]
    pub crop_margins: Option<bool>,
    #[serde(default)]
    pub crop: Option<CropBoxes>,
    #[serde(default, deserialize_with = "optional_page_number")]
    pub book_page_start: Option<u32>,
}

impl DocSettings {
    /// 아무것도 정하지 않은 값인지 봅니다.
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// 여백 비율을 0~0.5 로 맞춥니다. 숫자가 아니면 해석 오류입니다.
fn inset<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    let value = f64::deserialize(deserializer)?;
    Ok(if value.is_nan() {
        0.0
    } else {
        value.clamp(0.0, MAX_INSET)
    })
}

/// 쪽 번호로 맞춥니다. 음수는 0, 소수는 버립니다.
fn to_page(value: f64) -> u32 {
    if value.is_nan() {
        0
    } else {
        // `as` 는 범위를 넘는 값을 끝값으로 맞춥니다.
        value.floor().max(0.0) as u32
    }
}

/// 쪽 번호 하나를 받습니다. 숫자가 아니면 해석 오류입니다.
fn page_number<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u32, D::Error> {
    f64::deserialize(deserializer).map(to_page)
}

/// 없을 수 있는(null) 쪽 번호를 받습니다.
fn optional_page_number<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u32>, D::Error> {
    Option::<f64>::deserialize(deserializer).map(|value| value.map(to_page))
}

/// 쪽 번호 목록을 받아 오름차순·중복 없이 맞춥니다. 음수는 버립니다.
fn page_numbers<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u32>, D::Error> {
    let values = Vec::<f64>::deserialize(deserializer)?;
    let mut pages: Vec<u32> = values
        .into_iter()
        .filter(|value| *value >= 0.0)
        .map(to_page)
        .collect();
    pages.sort_unstable();
    pages.dedup();
    Ok(pages)
}

/// 쪽 배치 방식을 받습니다. 모르는 값(다른 판의 앱이 쓴 값 등)은 null 로 봅니다.
fn layout_mode<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<LayoutMode>, D::Error> {
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

/// 디스크에 쓰는 문서 전체입니다. 경로별 값은 따로 해석하도록 JSON 값 그대로 둡니다.
#[derive(Debug, Serialize, Deserialize)]
struct StoreDocument {
    version: u32,
    files: BTreeMap<String, Value>,
}

/// 보기 설정 저장소입니다. 책갈피 저장소처럼 매번 파일을 읽어 고치고, 같은 프로세스 안의 동시 호출은
/// 잠금으로 직렬화합니다.
pub struct DocSettingsStore {
    file: PathBuf,
    lock: Mutex<()>,
}

impl DocSettingsStore {
    /// 주어진 파일 경로를 쓰는 저장소를 만듭니다. 파일은 처음 기록할 때 만듭니다.
    pub fn new(file: PathBuf) -> Self {
        Self {
            file,
            lock: Mutex::new(()),
        }
    }

    /// 경로의 보기 설정을 돌려줍니다. 없거나 깨졌으면 빈 설정입니다.
    pub fn get(&self, path: &str) -> DocSettings {
        let _guard = json_store::lock(&self.lock);
        self.load()
            .remove(path)
            .map(|value| parse_entry(path, value))
            .unwrap_or_default()
    }

    /// 경로의 보기 설정 전체를 바꿔 씁니다. 빈 설정이면 그 경로 항목을 지웁니다.
    /// 값 범위를 정리한 뒤 저장하며, 내용이 그대로면 파일을 다시 쓰지 않습니다.
    pub fn set(&self, path: &str, settings: DocSettings) -> io::Result<()> {
        let _guard = json_store::lock(&self.lock);
        let mut files = self.load();
        let previous = if settings.is_empty() {
            files.remove(path)
        } else {
            let value = serde_json::to_value(&settings).map_err(io::Error::other)?;
            files.insert(path.to_owned(), value)
        };
        let unchanged = match previous {
            Some(previous) => parse_entry(path, previous) == settings,
            None => settings.is_empty(),
        };
        if unchanged {
            return Ok(());
        }
        self.store(files)
    }

    /// 저장 파일을 읽습니다. 없거나 깨졌거나 모르는 버전이면 빈 상태입니다.
    fn load(&self) -> BTreeMap<String, Value> {
        match json_store::read::<StoreDocument>(&self.file, "보기 설정") {
            Some(document) if document.version == STORE_VERSION => document.files,
            Some(document) => {
                eprintln!(
                    "[mpdf] 보기 설정 형식 버전 {} 을(를) 알 수 없어 비우고 시작합니다",
                    document.version
                );
                BTreeMap::new()
            }
            None => BTreeMap::new(),
        }
    }

    /// 전체 목록을 저장 파일에 원자적으로 씁니다.
    fn store(&self, files: BTreeMap<String, Value>) -> io::Result<()> {
        json_store::write(
            &self.file,
            &StoreDocument {
                version: STORE_VERSION,
                files,
            },
        )
    }
}

/// 경로 하나의 저장 값을 해석합니다. 깨졌으면 기록을 남기고 빈 설정으로 봅니다.
fn parse_entry(path: &str, value: Value) -> DocSettings {
    serde_json::from_value(value).unwrap_or_else(|error| {
        eprintln!("[mpdf] '{path}' 의 보기 설정이 손상돼 비워 읽습니다: {error}");
        DocSettings::default()
    })
}

/// 앱 상태로 보관하는 저장소입니다. 데이터 폴더를 정하지 못하면 명령이 그 오류를 돌려줍니다.
pub struct DocSettingsState(Result<Arc<DocSettingsStore>, String>);

impl DocSettingsState {
    /// 앱 데이터 디렉터리 아래 저장 파일을 쓰는 저장소를 만듭니다.
    pub fn init<R: Runtime>(app: &AppHandle<R>) -> Self {
        let result = app
            .path()
            .app_data_dir()
            .map(|dir| Arc::new(DocSettingsStore::new(dir.join(STORE_FILE_NAME))))
            .map_err(|error| format!("앱 데이터 디렉터리를 정하지 못했습니다: {error}"));
        if let Err(message) = &result {
            eprintln!("[mpdf] 보기 설정 저장소 준비 실패: {message}");
        }
        Self(result)
    }

    /// 저장소를 반환합니다.
    pub fn store(&self) -> Result<Arc<DocSettingsStore>, String> {
        self.0.clone()
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;

    use super::*;

    /// 임시 폴더에 저장소를 만듭니다.
    fn fixture() -> (tempfile::TempDir, DocSettingsStore) {
        let dir = tempfile::tempdir().expect("임시 폴더");
        let store = DocSettingsStore::new(dir.path().join("data").join(STORE_FILE_NAME));
        (dir, store)
    }

    /// 여백 비율입니다.
    fn insets(left: f64, top: f64, right: f64, bottom: f64) -> PageInsets {
        PageInsets {
            left,
            top,
            right,
            bottom,
        }
    }

    /// 모든 칸을 채운 시험용 설정입니다.
    fn full() -> DocSettings {
        DocSettings {
            layout_mode: Some(LayoutMode::Spread),
            cover_alone: Some(false),
            crop_margins: Some(true),
            crop: Some(CropBoxes {
                page_count: 320,
                odd_pages: insets(0.1, 0.05, 0.08, 0.06),
                even_pages: insets(0.08, 0.05, 0.1, 0.06),
                exceptions: vec![0, 1, 57],
                complete: false,
                version: 2,
            }),
            book_page_start: Some(14),
        }
    }

    /// 쓴 설정을 그대로 읽고, 다시 만든 저장소(앱 재시작)에서도 같습니다.
    #[test]
    fn set_then_get_survives_restart() {
        let (dir, store) = fixture();
        store.set("/docs/책.pdf", full()).unwrap();
        assert_eq!(store.get("/docs/책.pdf"), full());

        let reopened = DocSettingsStore::new(dir.path().join("data").join(STORE_FILE_NAME));
        assert_eq!(reopened.get("/docs/책.pdf"), full());
    }

    /// 프런트와 같은 camelCase 모양이고, 정하지 않은 칸은 null 로 씁니다.
    #[test]
    fn serializes_like_the_frontend_contract() {
        assert_eq!(
            serde_json::to_value(DocSettings::default()).unwrap(),
            json!({
                "layoutMode": null, "coverAlone": null, "cropMargins": null,
                "crop": null, "bookPageStart": null
            })
        );
        let value = serde_json::to_value(full()).unwrap();
        assert_eq!(value["layoutMode"], "spread");
        assert_eq!(value["cropMargins"], true);
        assert_eq!(value["bookPageStart"], 14);
        assert_eq!(value["crop"]["pageCount"], 320);
        assert_eq!(value["crop"]["oddPages"]["left"], 0.1);
        assert_eq!(value["crop"]["evenPages"]["right"], 0.1);
        assert_eq!(value["crop"]["exceptions"], json!([0, 1, 57]));
        assert_eq!(value["crop"]["complete"], false);
        assert_eq!(value["crop"]["version"], 2);
        let mut keys: Vec<&str> = value["crop"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "complete",
                "evenPages",
                "exceptions",
                "oddPages",
                "pageCount",
                "version"
            ]
        );
    }

    /// 빈 설정을 쓰면 그 경로만 지우고, 없는 경로에 빈 설정을 쓰면 파일을 만들지 않습니다.
    #[test]
    fn empty_settings_remove_only_that_path() {
        let (_dir, store) = fixture();
        store.set("/none.pdf", DocSettings::default()).unwrap();
        assert!(!store.file.exists());

        store.set("/a.pdf", full()).unwrap();
        store.set("/b.pdf", full()).unwrap();
        store.set("/a.pdf", DocSettings::default()).unwrap();
        assert!(store.get("/a.pdf").is_empty());
        assert_eq!(store.get("/b.pdf"), full());
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert!(json["files"].get("/a.pdf").is_none());
    }

    /// 없는 경로는 빈 설정이고, 경로는 문자열 그대로 키로 씁니다.
    #[test]
    fn missing_paths_are_empty_and_keys_are_exact() {
        let (_dir, store) = fixture();
        assert!(store.get("/none.pdf").is_empty());
        store.set("/docs/a.pdf", full()).unwrap();
        assert!(store.get("/docs/./a.pdf").is_empty());
        assert!(store.get("/DOCS/a.pdf").is_empty());
    }

    /// 범위를 벗어난 값은 정리해 읽습니다(여백 0~0.5, 쪽 번호 0 이상, 예외 정렬·중복 제거, 모르는 배치 null).
    #[test]
    fn read_clamps_values_into_range() {
        let parsed: DocSettings = serde_json::from_value(json!({
            "layoutMode": "book",
            "coverAlone": true,
            "cropMargins": true,
            "crop": {
                "pageCount": 12.7,
                "oddPages": { "left": -0.2, "top": 0.9, "right": 0.25, "bottom": 0 },
                "evenPages": { "left": 0.1, "top": 0.1, "right": 0.1, "bottom": 0.1 },
                "exceptions": [5, -1, 2, 5, 3.9],
                "complete": true
            },
            "bookPageStart": -3
        }))
        .unwrap();
        assert_eq!(parsed.layout_mode, None);
        assert_eq!(parsed.cover_alone, Some(true));
        assert_eq!(parsed.crop_margins, Some(true));
        assert_eq!(parsed.book_page_start, Some(0));
        let crop = parsed.crop.unwrap();
        assert_eq!(crop.page_count, 12);
        assert_eq!(crop.odd_pages, insets(0.0, 0.5, 0.25, 0.0));
        assert_eq!(crop.exceptions, vec![2, 3, 5]);
        assert!(crop.complete);

        let layout: DocSettings = serde_json::from_value(json!({ "layoutMode": 7 })).unwrap();
        assert_eq!(layout.layout_mode, None);
        let known: DocSettings = serde_json::from_value(json!({ "layoutMode": "single" })).unwrap();
        assert_eq!(known.layout_mode, Some(LayoutMode::Single));
    }

    /// 깨진 항목은 그 경로만 빈 설정으로 읽고, 다른 경로는 그대로 읽습니다.
    #[test]
    fn corrupt_entry_does_not_hide_other_paths() {
        let (_dir, store) = fixture();
        store.set("/good.pdf", full()).unwrap();
        let mut json: serde_json::Value =
            serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        json["files"]["/bad.pdf"] = json!({ "cropMargins": "예", "crop": { "pageCount": "x" } });
        fs::write(&store.file, serde_json::to_vec(&json).unwrap()).unwrap();

        assert!(store.get("/bad.pdf").is_empty());
        assert_eq!(store.get("/good.pdf"), full());
    }

    /// 깨진 파일은 빈 상태로 시작하고 다음 기록에서 교체하며, 모르는 버전은 비우고 시작합니다.
    #[test]
    fn recovers_from_corrupt_store_and_checks_version() {
        let (_dir, store) = fixture();
        fs::create_dir_all(store.file.parent().unwrap()).unwrap();
        fs::write(&store.file, b"{ broken").unwrap();
        assert!(store.get("/a.pdf").is_empty());
        store.set("/a.pdf", full()).unwrap();
        assert_eq!(store.get("/a.pdf"), full());

        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert_eq!(json["version"], STORE_VERSION);
        fs::write(
            &store.file,
            br#"{"version":99,"files":{"/a.pdf":{"cropMargins":true}}}"#,
        )
        .unwrap();
        assert!(store.get("/a.pdf").is_empty());
    }

    /// 같은 내용을 다시 쓰면 파일을 건드리지 않습니다.
    #[test]
    fn unchanged_settings_skip_the_write() {
        let (_dir, store) = fixture();
        store.set("/a.pdf", full()).unwrap();
        fs::write(
            &store.file,
            br#"{"version":1,"files":{"/a.pdf":{"cropMargins":true}}}"#,
        )
        .unwrap();
        let only_crop = DocSettings {
            crop_margins: Some(true),
            ..DocSettings::default()
        };
        store.set("/a.pdf", only_crop.clone()).unwrap();
        // 파일이 그대로면 다른 칸을 null 로 채워 다시 쓰지 않았습니다.
        let text = fs::read_to_string(&store.file).unwrap();
        assert!(!text.contains("layoutMode"), "{text}");
        assert_eq!(store.get("/a.pdf"), only_crop);
    }

    /// 여백 잘라 보기는 없는 칸·null 을 '정하지 않음'(`None`), 불리언을 책에 정한 값으로 읽습니다. 다시 쓰면
    /// 칸을 빼지 않고 null·true·false 로 내며, 그 값을 다시 읽어도 같습니다.
    #[test]
    fn crop_margins_distinguishes_unset_from_booleans() {
        let cases = [
            (json!({}), None, Value::Null),
            (json!({ "cropMargins": null }), None, Value::Null),
            (json!({ "cropMargins": true }), Some(true), json!(true)),
            (json!({ "cropMargins": false }), Some(false), json!(false)),
        ];
        for (input, expected, written) in cases {
            let parsed: DocSettings = serde_json::from_value(input.clone()).unwrap();
            assert_eq!(parsed.crop_margins, expected, "{input}");
            let value = serde_json::to_value(&parsed).unwrap();
            assert!(
                value.as_object().unwrap().contains_key("cropMargins"),
                "{value}"
            );
            assert_eq!(value["cropMargins"], written, "{input}");
            assert_eq!(
                serde_json::from_value::<DocSettings>(value).unwrap(),
                parsed
            );
        }
    }

    /// 끔(false)·켬(true)으로 정한 값은 빈 설정이 아니어서 저장에 남고, 정하지 않음(null)으로 되돌리면 그
    /// 경로 항목을 지웁니다.
    #[test]
    fn decided_crop_margins_are_kept_and_unset_is_removed() {
        let with = |crop_margins| DocSettings {
            crop_margins,
            ..DocSettings::default()
        };
        assert!(DocSettings::default().is_empty());
        assert!(!with(Some(false)).is_empty());
        assert!(!with(Some(true)).is_empty());

        let (_dir, store) = fixture();
        store.set("/a.pdf", with(Some(false))).unwrap();
        assert_eq!(store.get("/a.pdf"), with(Some(false)));
        let json: Value = serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert_eq!(json["files"]["/a.pdf"]["cropMargins"], false);

        store.set("/a.pdf", with(None)).unwrap();
        assert!(store.get("/a.pdf").is_empty());
        let json: Value = serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert!(json["files"].get("/a.pdf").is_none());
    }

    /// 이전 판이 불리언으로 저장한 값은 옮김 없이 그대로 책에 정한 값으로 읽습니다(형식 버전도 그대로).
    #[test]
    fn stored_booleans_read_as_decided_values() {
        let (_dir, store) = fixture();
        fs::create_dir_all(store.file.parent().unwrap()).unwrap();
        fs::write(
            &store.file,
            br#"{"version":1,"files":{
                "/off.pdf":{"layoutMode":null,"coverAlone":null,"cropMargins":false,"crop":null,"bookPageStart":7},
                "/on.pdf":{"cropMargins":true}
            }}"#,
        )
        .unwrap();
        assert_eq!(
            store.get("/off.pdf"),
            DocSettings {
                crop_margins: Some(false),
                book_page_start: Some(7),
                ..DocSettings::default()
            }
        );
        assert_eq!(store.get("/on.pdf").crop_margins, Some(true));
    }

    /// 불리언이 아닌 값은 `coverAlone` 과 같이 해석 오류로 보고, 그 경로만 빈 설정으로 읽습니다.
    #[test]
    fn non_boolean_crop_margins_empties_only_that_path() {
        for broken in [json!("true"), json!(1), json!({}), json!([])] {
            assert!(
                serde_json::from_value::<DocSettings>(json!({ "cropMargins": broken.clone() }))
                    .is_err(),
                "{broken}"
            );
            assert!(
                serde_json::from_value::<DocSettings>(json!({ "coverAlone": broken.clone() }))
                    .is_err(),
                "{broken}"
            );
        }

        let (_dir, store) = fixture();
        store.set("/good.pdf", full()).unwrap();
        let mut json: Value = serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        json["files"]["/bad.pdf"] = json!({ "cropMargins": "예", "bookPageStart": 3 });
        fs::write(&store.file, serde_json::to_vec(&json).unwrap()).unwrap();
        assert!(store.get("/bad.pdf").is_empty());
        assert_eq!(store.get("/good.pdf"), full());
    }

    /// 여백 계산 결과 하나를 담은 설정 JSON 입니다. `version` 이 `None` 이면 번호 칸을 뺍니다(옛 결과).
    fn crop_json(version: Option<Value>) -> Value {
        let mut crop = json!({
            "pageCount": 958,
            "oddPages": { "left": 0.0084, "top": 0.028, "right": 0.0501, "bottom": 0.0104 },
            "evenPages": { "left": 0.0449, "top": 0.0358, "right": 0.0241, "bottom": 0.0084 },
            "exceptions": [0, 5],
            "complete": true
        });
        if let Some(version) = version {
            crop["version"] = version;
        }
        json!({ "crop": crop })
    }

    /// 판정 기준 번호는 읽고 다시 써도 그대로이고, 번호가 없는 옛 결과는 0 으로 읽어 0 을 냅니다.
    #[test]
    fn crop_version_round_trips_and_old_results_read_as_zero() {
        for (input, expected) in [(Some(json!(3)), 3), (None, 0)] {
            let parsed: DocSettings = serde_json::from_value(crop_json(input)).unwrap();
            assert_eq!(parsed.crop.as_ref().unwrap().version, expected);
            let value = serde_json::to_value(&parsed).unwrap();
            assert_eq!(value["crop"]["version"], expected);
            assert_eq!(
                serde_json::from_value::<DocSettings>(value).unwrap(),
                parsed
            );
        }

        // 저장 파일에 남은 옛 결과도 0 으로 읽고, 그대로 다시 쓰면 번호 칸이 생깁니다.
        let (_dir, store) = fixture();
        fs::create_dir_all(store.file.parent().unwrap()).unwrap();
        let document =
            json!({ "version": STORE_VERSION, "files": { "/old.pdf": crop_json(None) } });
        fs::write(&store.file, serde_json::to_vec(&document).unwrap()).unwrap();
        let old = store.get("/old.pdf");
        assert_eq!(old.crop.as_ref().unwrap().version, 0);
        let mut bumped = old.clone();
        bumped.crop.as_mut().unwrap().version = 1;
        store.set("/old.pdf", bumped.clone()).unwrap();
        assert_eq!(store.get("/old.pdf"), bumped);
        let json: Value = serde_json::from_slice(&fs::read(&store.file).unwrap()).unwrap();
        assert_eq!(json["files"]["/old.pdf"]["crop"]["version"], 1);
    }

    /// 깨진 판정 기준 번호는 `pageCount` 와 같은 규칙으로 정리합니다. 음수는 0, 소수는 버리고, 숫자가
    /// 아니면(null 포함) 해석 오류라 그 경로는 빈 설정입니다.
    #[test]
    fn crop_version_cleans_like_page_count() {
        let with_page_count = |raw: Value| {
            let mut value = crop_json(None);
            value["crop"]["pageCount"] = raw;
            value
        };
        for (raw, cleaned) in [(json!(-4), 0), (json!(2.9), 2), (json!(7), 7)] {
            let parsed: DocSettings = serde_json::from_value(crop_json(Some(raw.clone()))).unwrap();
            assert_eq!(parsed.crop.unwrap().version, cleaned, "{raw}");
            let parsed: DocSettings = serde_json::from_value(with_page_count(raw.clone())).unwrap();
            assert_eq!(parsed.crop.unwrap().page_count, cleaned, "{raw}");
        }
        for broken in [json!("2"), Value::Null, json!(true), json!([])] {
            assert!(
                serde_json::from_value::<DocSettings>(crop_json(Some(broken.clone()))).is_err(),
                "{broken}"
            );
            assert!(
                serde_json::from_value::<DocSettings>(with_page_count(broken.clone())).is_err(),
                "{broken}"
            );
        }
    }
}
