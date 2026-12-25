//! 앱 데이터 폴더의 작은 JSON 파일(최근 파일, 책갈피)을 읽고 쓰는 공통 도구입니다.
//! 원자적 쓰기([`write_bytes`])는 사용자가 고른 텍스트 파일 내보내기에도 씁니다.
//!
//! - 읽기: 파일이 없으면 `None` 입니다. 읽지 못했거나 깨졌으면 기록을 남기고 `None` 을 돌려주어 호출자가
//!   빈 상태로 시작하게 합니다(다음 기록 때 새 파일로 교체됩니다).
//! - 쓰기: 같은 폴더의 임시 파일에 쓰고 디스크에 반영한 뒤 이름 바꾸기로 교체해, 쓰는 도중 멈춰도 기존
//!   파일이 남습니다. 임시 파일 이름에 프로세스 번호를 넣어 두 프로세스가 같은 임시 파일을 쓰지 않게 합니다.

use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;
use serde::de::DeserializeOwned;

/// JSON 파일을 읽어 값으로 풉니다. 없으면 `None`, 읽기·해석에 실패하면 `label` 과 함께 기록하고 `None` 입니다.
pub fn read<T: DeserializeOwned>(file: &Path, label: &str) -> Option<T> {
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
        Err(error) => {
            eprintln!(
                "[mpdf] {label}을(를) 읽지 못했습니다({}): {error}",
                file.display()
            );
            return None;
        }
    };
    match serde_json::from_slice(&bytes) {
        Ok(value) => Some(value),
        Err(error) => {
            eprintln!("[mpdf] {label}이(가) 손상돼 비우고 시작합니다: {error}");
            None
        }
    }
}

/// 값을 JSON 으로 임시 파일에 쓰고 디스크에 반영한 뒤 `file` 과 바꿉니다. 폴더가 없으면 만듭니다.
pub fn write<T: Serialize>(file: &Path, value: &T) -> io::Result<()> {
    let bytes = serde_json::to_vec_pretty(value).map_err(io::Error::other)?;
    write_bytes(file, &bytes)
}

/// 바이트열을 임시 파일에 쓰고 디스크에 반영한 뒤 `file` 과 바꿉니다(같은 경로의 파일은 덮어씀).
/// 폴더가 없으면 만듭니다.
pub fn write_bytes(file: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = file.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir)?;

    let mut temp_name = file.file_name().unwrap_or_default().to_os_string();
    temp_name.push(format!(".{}.tmp", std::process::id()));
    let temp_path = dir.join(temp_name);

    let result = (|| {
        let mut temp = fs::File::create(&temp_path)?;
        temp.write_all(bytes)?;
        temp.sync_all()?;
        drop(temp);
        // Windows 에서도 std 의 rename 은 기존 파일을 바꿔치기합니다(MOVEFILE_REPLACE_EXISTING).
        fs::rename(&temp_path, file)
    })();

    if result.is_err() {
        // 교체에 실패했으면 임시 파일만 치웁니다. 원래 오류를 돌려주는 것이 중요하므로 치우기 실패는 무시합니다.
        let _ = fs::remove_file(&temp_path);
    }
    result
}

/// 잠금을 얻습니다. 다른 스레드가 잠금을 쥔 채 패닉했어도 파일은 교체 방식으로만 바뀌므로 이어서 씁니다.
pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 쓴 값을 그대로 읽고, 임시 파일을 남기지 않습니다.
    #[test]
    fn writes_atomically_and_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("nested").join("store.json");
        write(&file, &vec![1, 2, 3]).unwrap();
        assert_eq!(read::<Vec<u32>>(&file, "시험"), Some(vec![1, 2, 3]));

        let names: Vec<_> = fs::read_dir(file.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from("store.json")]);
    }

    /// 바이트 쓰기는 기존 파일을 통째로 바꿉니다(이어 쓰지 않음).
    #[test]
    fn write_bytes_replaces_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("요약.txt");
        write_bytes(&file, "첫 내용이 더 깁니다".as_bytes()).unwrap();
        write_bytes(&file, "둘째".as_bytes()).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "둘째");
    }

    /// 없는 파일과 깨진 파일은 `None` 입니다.
    #[test]
    fn missing_or_corrupt_files_read_as_none() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("store.json");
        assert_eq!(read::<Vec<u32>>(&file, "시험"), None);

        fs::write(&file, b"{ not json").unwrap();
        assert_eq!(read::<Vec<u32>>(&file, "시험"), None);
    }
}
