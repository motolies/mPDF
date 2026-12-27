//! 북스캔 원본은 읽기만 하고 설정과 재사용할 결과는 프로젝트에 따로 기록합니다.
use image::{DynamicImage, GrayImage, RgbImage, imageops::FilterType};
pub use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::BufReader,
    path::{Path, PathBuf},
    sync::{Condvar, LazyLock, Mutex},
};
use tiff::{
    decoder::{Decoder, DecodingResult},
    tags::Tag,
};
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub static POOL: LazyLock<rayon::ThreadPool> = LazyLock::new(|| {
    rayon::ThreadPoolBuilder::new()
        .num_threads(4)
        .build()
        .unwrap()
});

/// 픽셀 버퍼와 리사이즈 중간 버퍼까지 감안해 동시 디코딩 양을 제한합니다.
static MEMORY: (Mutex<u64>, Condvar) = (Mutex::new(0), Condvar::new());
struct Permit(u64);
impl Drop for Permit {
    fn drop(&mut self) {
        *MEMORY.0.lock().unwrap() -= self.0;
        MEMORY.1.notify_all()
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Source {
    pub path: PathBuf,
    pub frame: usize,
    pub w: u32,
    pub h: u32,
    pub dpi: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated: Option<bool>,
    pub stamp: String,
    pub bytes: u64,
    pub pdf: bool,
    pub error: Option<String>,
}
pub fn key(value: &impl Serialize) -> Result<String> {
    Ok(digest(&serde_json::to_vec(value)?))
}
/// 같은 폴더의 임시 파일을 모두 쓴 뒤에만 기존 설정을 바꿉니다.
pub fn save(file: &Path, value: &impl Serialize) -> Result<()> {
    let dir = file.parent().ok_or("저장 폴더가 없습니다")?;
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut tmp, value)?;
    tmp.as_file().sync_all()?;
    tmp.persist(file)?;
    Ok(())
}
pub fn stamp(path: &Path) -> Result<String> {
    let m = fs::metadata(path)?;
    Ok(format!(
        "{}-{}",
        m.len(),
        m.modified()?
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos()
    ))
}
fn ext(p: &Path) -> String {
    p.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
}
fn natural(path: &Path) -> String {
    let mut out = String::new();
    let mut digits = String::new();
    for c in path.to_string_lossy().to_lowercase().chars().chain(['\0']) {
        if c.is_ascii_digit() {
            digits.push(c)
        } else {
            if !digits.is_empty() {
                out.push_str(&format!("{digits:0>24}"));
                digits.clear()
            }
            out.push(c)
        }
    }
    out
}
pub fn expand(input: Vec<PathBuf>) -> Result<Vec<PathBuf>> {
    let mut files = vec![];
    for p in input {
        if p.is_dir() {
            for entry in fs::read_dir(p)? {
                let f = entry?.path();
                if f.is_file()
                    && matches!(ext(&f).as_str(), "jpg" | "jpeg" | "png" | "tif" | "tiff")
                {
                    files.push(f)
                }
            }
        } else {
            files.push(p)
        }
    }
    files.sort_by_cached_key(|p| natural(p));
    if files.is_empty() {
        return Err("가져올 이미지가 없습니다".into());
    }
    Ok(files)
}
fn decoder(path: &Path) -> Result<Decoder<BufReader<fs::File>>> {
    Ok(Decoder::new(BufReader::new(fs::File::open(path)?))?)
}
/// JFIF와 PNG의 물리 해상도를 우선합니다.
fn density(path: &Path) -> Option<f64> {
    use std::io::Read;
    let mut data = vec![];
    fs::File::open(path)
        .ok()?
        .take(65536)
        .read_to_end(&mut data)
        .ok()?;
    if data.get(6..11) == Some(b"JFIF\0") {
        let unit = match *data.get(13)? {
            1 => 1.,
            2 => 2.54,
            _ => return None,
        };
        return Some(u16::from_be_bytes(data.get(14..16)?.try_into().ok()?) as f64 * unit);
    }
    if data.starts_with(b"\x89PNG") {
        let i = data.windows(4).position(|s| s == b"pHYs")? + 4;
        if *data.get(i + 8)? == 1 {
            return Some(u32::from_be_bytes(data.get(i..i + 4)?.try_into().ok()?) as f64 * 0.0254);
        }
    }
    None
}
pub fn metadata(path: &Path) -> Result<Vec<Source>> {
    let mut src = Source {
        path: path.into(),
        bytes: fs::metadata(path)?.len(),
        stamp: stamp(path)?,
        pdf: ext(path) == "pdf",
        dpi: 400.,
        ..Default::default()
    };
    if src.pdf {
        return Ok(vec![src]);
    }
    if matches!(ext(path).as_str(), "tiff" | "tif") {
        let mut d = decoder(path)?;
        let mut pages = vec![];
        loop {
            (src.w, src.h) = d.dimensions()?;
            let unit = match d.get_tag_u32(Tag::ResolutionUnit).unwrap_or(2) {
                3 => 2.54,
                2 => 1.,
                _ => 0.,
            };
            src.estimated = Some(false);
            src.dpi = match d.get_tag(Tag::XResolution) {
                Ok(tiff::decoder::ifd::Value::Rational(n, q)) if q > 0 && unit > 0. && n > 0 => {
                    unit * n as f64 / q as f64
                }
                _ => {
                    src.estimated = Some(true);
                    400.
                }
            };
            pages.push(src.clone());
            if !d.more_images() {
                break;
            }
            d.next_image()?;
            src.frame += 1;
        }
        return Ok(pages);
    }
    (src.w, src.h) = image::image_dimensions(path)?;
    let value = density(path).filter(|d| *d >= 1.);
    src.estimated = Some(value.is_none());
    src.dpi = value.unwrap_or(400.);
    Ok(vec![src])
}
impl Source {
    pub fn check(&self) -> Result<()> {
        if self.path.as_os_str().is_empty() {
            return Ok(());
        }
        if stamp(&self.path)? != self.stamp {
            return Err(format!("원본 변경 · 다시 연결하세요 {}", self.path.display()).into());
        }
        Ok(())
    }
    /// 다중 TIFF는 요청한 프레임만 풉니다.
    fn decode(&self) -> Result<DynamicImage> {
        self.check()?;
        if !matches!(ext(&self.path).as_str(), "tif" | "tiff") {
            return Ok(image::open(&self.path)?);
        }
        let mut d = decoder(&self.path)?;
        d.seek_to_image(self.frame)?;
        let (w, h) = d.dimensions()?;
        let color = d.colortype()?;
        let data = match d.read_image()? {
            DecodingResult::U8(v) => v,
            DecodingResult::U16(v) => v.into_iter().map(|x| (x >> 8) as u8).collect(),
            _ => return Err("지원하지 않는 TIFF 표본입니다".into()),
        };
        use tiff::ColorType::*;
        let invalid = "잘못된 TIFF 크기";
        Ok(match color {
            Gray(bits @ (1 | 2 | 4)) => {
                let mut im = GrayImage::new(w, h);
                let b = bits as usize;
                let mask = (1usize << b) - 1;
                for (x, y, p) in im.enumerate_pixels_mut() {
                    let i = x as usize * b;
                    let byte = data[y as usize * (w as usize * b).div_ceil(8) + i / 8];
                    p[0] = (((byte as usize >> (8 - b - i % 8)) & mask) * 255 / mask) as u8
                }
                im.into()
            }
            Gray(_) => GrayImage::from_raw(w, h, data).ok_or(invalid)?.into(),
            RGB(_) => RgbImage::from_raw(w, h, data).ok_or(invalid)?.into(),
            RGBA(_) => image::RgbaImage::from_raw(w, h, data)
                .ok_or(invalid)?
                .into(),
            GrayA(_) => image::GrayAlphaImage::from_raw(w, h, data)
                .ok_or(invalid)?
                .into(),
            _ => return Err("지원하지 않는 TIFF 색상입니다".into()),
        })
    }
    pub fn process<T>(&self, op: impl FnOnce(DynamicImage) -> Result<T>) -> Result<T> {
        let cost = self.w as u64 * self.h as u64;
        if cost == 0 || cost > 48_000_000 {
            return Err("이미지 크기 제한을 초과했습니다".into());
        }
        let mut held = MEMORY.0.lock().unwrap();
        while *held + cost > 48_000_000 {
            held = MEMORY.1.wait(held).unwrap()
        }
        *held += cost;
        drop(held);
        let _guard = Permit(cost);
        let mut im = self.decode()?;
        if (im.width(), im.height()) != (self.w, self.h) {
            return Err("원본 크기가 변경되었습니다".into());
        }
        if im.color().has_alpha() {
            let mut rgba = im.into_rgba8();
            for p in rgba.pixels_mut() {
                let a = p[3] as u16;
                for c in &mut p.0[..3] {
                    *c = 255 - (((255 - *c as u16) * a) / 255) as u8
                }
            }
            im = DynamicImage::ImageRgba8(rgba).into_rgb8().into()
        }
        op(im)
    }
}
pub fn jpeg(im: &DynamicImage, q: u8) -> Result<Vec<u8>> {
    let mut buf = vec![];
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, q).encode_image(im)?;
    Ok(buf)
}
pub struct Encoded {
    pub data: Vec<u8>,
    pub w: u32,
    pub h: u32,
    pub gray: bool,
    pub lossless: bool,
}
/// 0 dpi는 원본 유지입니다. 이진 쪽은 보간하지 않습니다.
pub fn encode(src: &Source, limit: u32, quality: u8) -> Result<Encoded> {
    src.process(|mut im| {
        let gray = !im.color().has_color();
        let binary = gray && im.as_bytes().iter().all(|&x| x == 0 || x == 255);
        let resize = limit > 0 && src.w.max(src.h) > limit && !binary;
        if resize {
            im = im.resize(limit, limit, FilterType::Triangle)
        }
        let lossless = binary || (limit == 0 && !matches!(ext(&src.path).as_str(), "jpeg" | "jpg"));
        let data = if lossless {
            let samples = if gray {
                im.to_luma8().into_raw()
            } else {
                im.to_rgb8().into_raw()
            };
            miniz_oxide::deflate::compress_to_vec_zlib(&samples, 6)
        } else if !resize && matches!(ext(&src.path).as_str(), "jpeg" | "jpg") {
            fs::read(&src.path)?
        } else {
            jpeg(&im, quality)?
        };
        Ok(Encoded {
            data,
            w: im.width(),
            h: im.height(),
            gray,
            lossless,
        })
    })
}
pub mod analysis;
fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect()
}
pub fn rayon_pool(workers: usize) -> Result<rayon::ThreadPool> {
    let n = match workers {
        0 => 2,
        1..=4 | 6 | 8 => workers,
        _ => return Err("OCR 동시 처리 수 오류".into()),
    };
    Ok(rayon::ThreadPoolBuilder::new().num_threads(n).build()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_and_frames() -> Result<()> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp/scan");
        fs::create_dir_all(&root)?;
        let dir = tempfile::tempdir_in(root)?;
        let p = dir.path().join("10.tif");
        {
            let mut file = fs::File::create_new(&p)?;
            let mut t = tiff::encoder::TiffEncoder::new(&mut file)?;
            t.write_image::<tiff::encoder::colortype::Gray8>(16, 16, &[255; 256])?;
            t.write_image::<tiff::encoder::colortype::RGB8>(12, 8, &[10; 288])?;
        }
        let before = (digest(&fs::read(&p)?), stamp(&p)?);
        let sources = metadata(&p)?;
        assert_eq!(sources.len(), 2);
        assert!(sources[0].process(|im| Ok(analysis::analyze(&im).blank))?);
        assert_eq!(
            sources[1].process(|im| Ok(im.to_rgb8()[(0, 0)].0))?,
            [10; 3]
        );
        let jpg = dir.path().join("2.jpg");
        RgbImage::new(18, 18).save(&jpg)?;
        assert_eq!(expand(vec![dir.path().into()])?, [jpg.clone(), p.clone()]);
        let s = metadata(&jpg)?.remove(0);
        assert_eq!(encode(&s, 40, 90)?.data, fs::read(&jpg)?);
        assert_eq!((digest(&fs::read(&p)?), stamp(&p)?), before);
        fs::write(&jpg, b"damaged")?;
        assert!(s.check().is_err());
        assert!(metadata(&jpg).is_err());
        Ok(())
    }
    #[test]
    fn skew_and_bounds() {
        let mut im = GrayImage::from_pixel(640, 880, image::Luma([249]));
        for line in 0..36 {
            for x in 70..560 {
                if x % 16 < 12 {
                    for dy in 0..4 {
                        im[(x, 60 + line * 21 + x / 57 + dy)] = image::Luma([20])
                    }
                }
            }
        }
        let a = analysis::analyze(&im.into());
        assert!(!a.blank && !a.review, "{a:?}");
        assert!((a.angle + 1.).abs() < 0.3);
        assert!(a.crop[0] < 70. / 640. && a.crop[2] > 560. / 640.);
    }
}
pub mod raster;
