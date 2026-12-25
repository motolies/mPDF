//! 썸네일 디스크 캐시입니다.
//!
//! 배치: `<cache_dir>/thumbnails/<문서 키>/<쪽>-<긴 변>.jpg`
//!
//! 문서 키는 (정규화한 파일 경로, 파일 크기, 수정 시각)의 128비트 FNV-1a 해시입니다. 파일이 바뀌면
//! 크기나 수정 시각이 달라져 키가 바뀌므로 옛 썸네일은 자연히 쓰이지 않습니다. 쪽 번호와 긴 변
//! 길이는 파일 이름에 들어갑니다. 형식은 JPEG(품질 85)입니다. 원시 RGBA 보다 디스크를 10배 이상
//! 덜 쓰고, 썸네일에는 손실 압축이 눈에 띄지 않습니다.
//!
//! 읽기·쓰기는 PDFium 워커가 아니라 호출 스레드에서 합니다. 같은 폴더에 임시 파일로 쓴 뒤
//! 이름을 바꾸므로 동시에 읽는 쪽이 반쯤 쓰인 파일을 보지 않습니다. 캐시 쓰기에 실패해도
//! 썸네일 요청 자체는 성공으로 처리합니다(캐시는 최적화일 뿐입니다).

use std::fs;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use image::ImageFormat;
use image::codecs::jpeg::JpegEncoder;

use crate::types::Bitmap;

/// 캐시 형식이 바뀌면 올려서 옛 파일을 무효로 만듭니다.
const FORMAT_VERSION: &str = "v1";
/// JPEG 품질입니다.
const JPEG_QUALITY: u8 = 85;

/// 임시 파일 이름을 겹치지 않게 만드는 일련번호입니다.
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 썸네일 디스크 캐시입니다.
pub(crate) struct ThumbCache {
    root: PathBuf,
}

impl ThumbCache {
    /// `cache_dir/thumbnails` 를 루트로 쓰는 캐시를 만듭니다. 폴더는 처음 쓸 때 만듭니다.
    pub(crate) fn new(cache_dir: &Path) -> Self {
        Self {
            root: cache_dir.join("thumbnails"),
        }
    }

    /// 문서 키를 만듭니다. 파일 경로·크기·수정 시각 중 하나라도 바뀌면 다른 키가 됩니다.
    pub(crate) fn doc_key(path: &Path, file_size: u64, modified: Option<SystemTime>) -> String {
        let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let modified_ns = match modified.map(|time| time.duration_since(UNIX_EPOCH)) {
            Some(Ok(after)) => after.as_nanos() as i128,
            Some(Err(before)) => -(before.duration().as_nanos() as i128),
            None => 0,
        };
        let material = format!(
            "{FORMAT_VERSION}\u{0}{}\u{0}{file_size}\u{0}{modified_ns}",
            canonical.to_string_lossy()
        );
        format!("{:032x}", fnv1a_128(material.as_bytes()))
    }

    /// (문서 키, 쪽, 긴 변) 썸네일 파일 경로입니다.
    pub(crate) fn entry_path(&self, doc_key: &str, page: u32, max_size: u32) -> PathBuf {
        self.root
            .join(doc_key)
            .join(format!("{page}-{max_size}.jpg"))
    }

    /// 캐시 파일을 읽어 RGBA 로 풉니다. 없거나 깨졌거나 크기가 기대와 다르면 `None` 입니다.
    pub(crate) fn load(&self, path: &Path, width: u32, height: u32) -> Option<Bitmap> {
        self.load_any_size(path)
            .filter(|bitmap| bitmap.width == width && bitmap.height == height)
    }

    /// 캐시 파일을 크기 대조 없이 읽어 RGBA 로 풉니다. 없거나 깨졌으면 `None` 입니다.
    /// 문서를 열지 않아 쪽 크기를 모르는 표지 썸네일이 씁니다.
    pub(crate) fn load_any_size(&self, path: &Path) -> Option<Bitmap> {
        let bytes = fs::read(path).ok()?;
        let image = image::load_from_memory_with_format(&bytes, ImageFormat::Jpeg).ok()?;
        Some(Bitmap {
            width: image.width(),
            height: image.height(),
            rgba: image.into_rgba8().into_raw(),
        })
    }

    /// 썸네일을 JPEG 로 저장합니다. 임시 파일에 쓴 뒤 이름을 바꿉니다.
    pub(crate) fn store(&self, path: &Path, bitmap: &Bitmap) -> io::Result<()> {
        let dir = path.parent().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "캐시 경로에 폴더가 없습니다")
        })?;
        fs::create_dir_all(dir)?;

        let rgb: Vec<u8> = bitmap
            .rgba
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
            .collect();
        let temp = dir.join(format!(
            ".tmp-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let result = (|| {
            let mut writer = BufWriter::new(fs::File::create(&temp)?);
            JpegEncoder::new_with_quality(&mut writer, JPEG_QUALITY)
                .encode(
                    &rgb,
                    bitmap.width,
                    bitmap.height,
                    image::ExtendedColorType::Rgb8,
                )
                .map_err(io::Error::other)?;
            writer.flush()?;
            drop(writer);
            fs::rename(&temp, path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }

    /// 캐시가 디스크에 차지하는 바이트 수입니다. 지우다 남은 폴더(`thumbnails.trash-*`)도 셉니다.
    ///
    /// 다른 스레드가 동시에 쓰거나 지우는 중이어도 됩니다(그사이 사라진 파일은 세지 않습니다).
    pub(crate) fn total_bytes(&self) -> u64 {
        let mut total = tree_bytes(&self.root);
        for trash in self.trash_dirs() {
            total += tree_bytes(&trash);
        }
        total
    }

    /// 캐시를 모두 지우고 지운 바이트 수를 돌려줍니다.
    ///
    /// 루트 폴더를 먼저 다른 이름(`thumbnails.trash-*`)으로 바꾼 뒤 지우므로, 동시에 들어온 썸네일 쓰기는
    /// 새 루트에 쓰이거나(지운 뒤의 새 캐시) 옮기기 단계에서 실패할 뿐 반쯤 지운 폴더에 섞이지 않습니다
    /// (`store` 의 실패는 썸네일 요청 결과에 영향이 없습니다). 이름을 바꾸지 못하면(Windows 에서 열린
    /// 파일이 있는 경우 등) 그 자리에서 파일을 하나씩 지우고, 지우지 못한 파일은 남깁니다.
    pub(crate) fn clear(&self) -> io::Result<u64> {
        let mut freed = 0;
        let trash = self.root.with_file_name(format!(
            "thumbnails.trash-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        match fs::rename(&self.root, &trash) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => freed += remove_tree_files(&self.root),
        }
        // 이번에 옮긴 폴더와 지난번에 지우다 남은 폴더를 함께 지웁니다.
        for dir in self.trash_dirs() {
            let bytes = tree_bytes(&dir);
            if fs::remove_dir_all(&dir).is_ok() {
                freed += bytes;
            } else {
                freed += remove_tree_files(&dir);
            }
        }
        Ok(freed)
    }

    /// 문서 키 하나의 썸네일을 지웁니다(제자리 저장·쪽 편집으로 그 키의 파일 내용이 사라졌을 때).
    /// 실패는 무시합니다(캐시는 최적화일 뿐입니다).
    pub(crate) fn remove_doc(&self, doc_key: &str) {
        if doc_key.is_empty() || doc_key.contains(['/', '\\', '.']) {
            return;
        }
        let _ = fs::remove_dir_all(self.root.join(doc_key));
    }

    /// 루트와 같은 폴더에 있는 지우는 중 폴더들입니다.
    fn trash_dirs(&self) -> Vec<PathBuf> {
        let Some(parent) = self.root.parent() else {
            return Vec::new();
        };
        let Ok(entries) = fs::read_dir(parent) else {
            return Vec::new();
        };
        entries
            .filter_map(|entry| entry.ok())
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("thumbnails.trash-")
            })
            .map(|entry| entry.path())
            .collect()
    }
}

/// 폴더 아래 파일 크기의 합입니다. 심볼릭 링크는 따라가지 않고, 읽지 못한 항목은 건너뜁니다.
fn tree_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(|entry| entry.ok())
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => tree_bytes(&entry.path()),
            Ok(kind) if kind.is_file() => entry.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// 폴더 아래 파일을 하나씩 지우고(빈 폴더도 지움) 지운 바이트 수를 돌려줍니다. 실패한 항목은 남깁니다.
fn remove_tree_files(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut freed = 0;
    for entry in entries.filter_map(|entry| entry.ok()) {
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => {
                freed += remove_tree_files(&path);
                let _ = fs::remove_dir(&path);
            }
            Ok(_) => {
                let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                if fs::remove_file(&path).is_ok() {
                    freed += bytes;
                }
            }
            Err(_) => {}
        }
    }
    freed
}

/// 128비트 FNV-1a 해시입니다. 실행·컴파일러 버전과 무관하게 같은 입력에 같은 값을 냅니다.
fn fnv1a_128(bytes: &[u8]) -> u128 {
    const OFFSET: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    const PRIME: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013b;
    bytes.iter().fold(OFFSET, |hash, &byte| {
        (hash ^ byte as u128).wrapping_mul(PRIME)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// 단색 비트맵을 만듭니다.
    fn solid(width: u32, height: u32, rgb: [u8; 3]) -> Bitmap {
        let rgba = (0..width * height)
            .flat_map(|_| [rgb[0], rgb[1], rgb[2], 255])
            .collect();
        Bitmap {
            width,
            height,
            rgba,
        }
    }

    /// 파일 크기·수정 시각·경로가 바뀌면 문서 키가 달라지고, 같으면 같은지 확인합니다.
    #[test]
    fn doc_key_changes_with_file_identity() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.pdf");
        fs::write(&file, b"x").unwrap();
        let t0 = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let t1 = t0 + Duration::from_nanos(1);
        let base = ThumbCache::doc_key(&file, 10, Some(t0));
        assert_eq!(base, ThumbCache::doc_key(&file, 10, Some(t0)));
        assert_ne!(base, ThumbCache::doc_key(&file, 11, Some(t0)));
        assert_ne!(base, ThumbCache::doc_key(&file, 10, Some(t1)));
        assert_ne!(
            base,
            ThumbCache::doc_key(&dir.path().join("b.pdf"), 10, Some(t0))
        );
        assert_eq!(base.len(), 32);
    }

    /// 저장한 썸네일을 같은 크기로 다시 읽을 수 있고, 크기가 다르면 적중하지 않는지 확인합니다.
    #[test]
    fn store_then_load_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let cache = ThumbCache::new(dir.path());
        let path = cache.entry_path("k", 3, 64);
        assert!(
            cache.load(&path, 40, 64).is_none(),
            "없는 파일은 적중하지 않아야 합니다"
        );

        cache.store(&path, &solid(40, 64, [200, 30, 30])).unwrap();
        let loaded = cache
            .load(&path, 40, 64)
            .expect("저장한 썸네일이 적중해야 합니다");
        assert_eq!((loaded.width, loaded.height), (40, 64));
        let center = ((32 * 40 + 20) * 4) as usize;
        let pixel = &loaded.rgba[center..center + 4];
        assert!(
            pixel[0] > 180 && pixel[1] < 60 && pixel[2] < 60,
            "{pixel:?}"
        );
        assert_eq!(pixel[3], 255);
        assert!(
            cache.load(&path, 41, 64).is_none(),
            "크기가 다르면 무효여야 합니다"
        );
        let any = cache
            .load_any_size(&path)
            .expect("크기를 몰라도 읽을 수 있어야 합니다");
        assert_eq!((any.width, any.height), (40, 64));

        // 임시 파일이 남지 않아야 합니다.
        let leftovers: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());
    }

    /// 깨진 캐시 파일은 적중하지 않는지 확인합니다.
    #[test]
    fn corrupt_file_is_a_miss() {
        let dir = tempfile::tempdir().unwrap();
        let cache = ThumbCache::new(dir.path());
        let path = cache.entry_path("k", 0, 64);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"not a jpeg").unwrap();
        assert!(cache.load(&path, 10, 10).is_none());
        assert!(cache.load_any_size(&path).is_none());
    }
}
