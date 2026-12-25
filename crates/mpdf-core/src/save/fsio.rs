//! 임시 파일·복제·동기화·교체를 다룹니다.
//!
//! - 임시 파일은 `target` 과 같은 폴더에 만듭니다(같은 볼륨이어야 `rename` 이 원자적입니다).
//! - 원본 사본은 `std::fs::copy` 로 만듭니다. macOS 에서는 표준 라이브러리가 먼저 `fclonefileat`
//!   (APFS 복제, 데이터 블록 공유)을 시도하고, 다른 볼륨이거나 복제를 지원하지 않는 파일 시스템이면
//!   `fcopyfile` 로 실제 복사합니다. Windows 는 `CopyFileExW` 로 복사합니다(미검증).
//! - `File::sync_all` 은 macOS 에서 `F_FULLFSYNC`(장치 캐시까지 비움)를 씁니다.
//! - 교체는 `rename` 후 폴더를 동기화합니다. Windows 는 폴더 동기화를 하지 않으며, 다른 핸들이
//!   `target` 을 연 상태면 교체가 실패할 수 있어 호출자가 먼저 닫습니다(`needs_exclusive_target`, 미검증).

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// 임시 파일 이름의 접두어입니다. 실패 시 남은 파일을 찾는 시험에서도 씁니다.
pub(crate) const TEMP_MARKER: &str = ".mpdf-save-";

/// 실패하면 지워지는 임시 파일 경로입니다. `commit` 으로 교체에 성공하면 지우지 않습니다.
pub(super) struct TempFile {
    path: PathBuf,
    armed: bool,
}

impl TempFile {
    /// `target` 과 같은 폴더에 아직 없는 임시 파일 이름을 잡습니다(파일은 만들지 않습니다).
    pub(super) fn reserve(target: &Path) -> io::Result<Self> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let dir = parent_dir(target);
        let name = target
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "document".into());
        for _ in 0..64 {
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let candidate = dir.join(format!(
                ".{name}{TEMP_MARKER}{}-{n}.tmp",
                std::process::id()
            ));
            if !candidate.exists() {
                return Ok(Self {
                    path: candidate,
                    armed: true,
                });
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "임시 파일 이름을 잡지 못했습니다",
        ))
    }

    /// 임시 파일 경로입니다.
    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    /// 임시 파일을 `target` 으로 교체하고 폴더를 동기화합니다. 성공하면 더는 지우지 않습니다.
    pub(super) fn commit(mut self, target: &Path) -> io::Result<()> {
        fs::rename(&self.path, target)?;
        self.armed = false;
        sync_dir(&parent_dir(target))
    }
}

impl Drop for TempFile {
    /// 교체하지 못한 임시 파일을 지웁니다.
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// 경로의 부모 폴더입니다. 부모가 비어 있으면 현재 폴더입니다.
pub(super) fn parent_dir(path: &Path) -> PathBuf {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

/// `source` 를 `dest` 로 복제(가능하면) 또는 복사합니다. 권한 비트도 함께 옮깁니다.
pub(super) fn clone_or_copy(source: &Path, dest: &Path) -> io::Result<u64> {
    fs::copy(source, dest)
}

/// `path` 끝(`expected_len` 위치)에 `bytes` 를 덧붙이고 동기화합니다.
///
/// 복사본 길이가 원본 길이와 다르면(복사 도중 원본이 바뀐 경우 등) 쓰지 않고 실패합니다.
pub(super) fn append_and_sync(path: &Path, expected_len: u64, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new().append(true).open(path)?;
    let len = file.metadata()?.len();
    if len != expected_len {
        return Err(io::Error::other(format!(
            "원본 사본 길이 {len} 가 원본 길이 {expected_len} 와 다릅니다"
        )));
    }
    file.write_all(bytes)?;
    file.sync_all()
}

/// 새 파일을 만들어 쓰기용으로 엽니다. 이미 있으면 실패합니다.
pub(super) fn create_new(path: &Path) -> io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(path)
}

/// 폴더 항목(이름 교체)을 동기화합니다. Windows 는 폴더를 이렇게 열 수 없어 건너뜁니다.
fn sync_dir(dir: &Path) -> io::Result<()> {
    if cfg!(windows) {
        return Ok(());
    }
    File::open(dir)?.sync_all()
}
