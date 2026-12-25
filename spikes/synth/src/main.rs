//! 합성 스캔 문서 생성기 (M0 측정용, 버려도 되는 코드)
//!
//! 쪽마다 A4 300dpi(2480x3508) RGB JPEG 한 장이 쪽 전체를 덮는 PDF를 만듭니다.
//! 텍스트 레이어는 없습니다. 그림은 종이 질감 잡음 + 글줄 무늬로 만들어
//! 실제 스캔과 비슷한 압축률이 나오게 하고, 그림 변형 여러 종을 돌려 쓰되
//! 쪽마다 서로 다른 이미지 스트림 객체로 기록합니다.
//!
//! 사용법:
//!   synth --out <경로> --target-mb <MB>      # 총 크기 목표로 쪽 수 결정
//!   synth --out <경로> --pages <N>           # 쪽 수 고정
//!   [--variants <K>] [--quality <Q>] [--seed <S>] [--noise-div <D>]

use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use image::codecs::jpeg::JpegEncoder;
use image::ExtendedColorType;

const W: u32 = 2480;
const H: u32 = 3508;
/// A4 크기(pt)
const PAGE_W_PT: f32 = 595.276;
const PAGE_H_PT: f32 = 841.89;

/// 명령행 인자를 담습니다.
struct Args {
    out: PathBuf,
    target_mb: Option<f64>,
    pages: Option<usize>,
    variants: usize,
    quality: u8,
    seed: u64,
    noise_div: i32,
}

/// 명령행 인자를 해석합니다. 잘못된 인자는 즉시 종료합니다.
fn parse_args() -> Args {
    let mut it = std::env::args().skip(1);
    let mut a = Args {
        out: PathBuf::new(),
        target_mb: None,
        pages: None,
        variants: 40,
        // 실제 스캔 책(958쪽, 쪽당 약 549KB)과 비슷한 쪽당 크기(약 566KB)가 나오도록 맞춘 기본값
        quality: 55,
        seed: 0x5eed_1234,
        noise_div: 50,
    };
    while let Some(k) = it.next() {
        let v = it.next().unwrap_or_else(|| panic!("{k} 값이 없습니다"));
        match k.as_str() {
            "--out" => a.out = PathBuf::from(v),
            "--target-mb" => a.target_mb = Some(v.parse().expect("target-mb")),
            "--pages" => a.pages = Some(v.parse().expect("pages")),
            "--variants" => a.variants = v.parse().expect("variants"),
            "--quality" => a.quality = v.parse().expect("quality"),
            "--seed" => a.seed = v.parse().expect("seed"),
            "--noise-div" => a.noise_div = v.parse().expect("noise-div"),
            _ => panic!("알 수 없는 인자: {k}"),
        }
    }
    assert!(!a.out.as_os_str().is_empty(), "--out 이 필요합니다");
    assert!(a.target_mb.is_some() ^ a.pages.is_some(), "--target-mb 또는 --pages 중 하나만 지정합니다");
    a
}

/// 결정적 의사난수 생성기(xorshift64*)입니다. 외부 의존 없이 재현 가능한 그림을 만듭니다.
struct Rng(u64);

impl Rng {
    /// 0이 아닌 시드로 초기화합니다.
    fn new(seed: u64) -> Self {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    /// 다음 64비트 값을 반환합니다.
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    /// [lo, hi) 범위 정수를 반환합니다.
    fn range(&mut self, lo: i32, hi: i32) -> i32 {
        lo + (self.next() % (hi - lo) as u64) as i32
    }
}

/// 스캔한 책 한 쪽을 흉내 낸 RGB 픽셀 버퍼를 만듭니다.
///
/// 1) 종이 바탕색 + 저주파 얼룩 + 픽셀 단위 잡음(종이 질감)
/// 2) 여백 안쪽에 글줄을 배치하고, 글줄마다 단어 덩어리와 글자 획(가로·세로·사선 막대)을 그림
/// 3) 가장자리 그림자(스캔 시 책 제본부 어두움)를 더함
fn make_page_pixels(seed: u64, noise_div: i32) -> Vec<u8> {
    let mut rng = Rng::new(seed);
    let (w, h) = (W as usize, H as usize);
    // 잉크 농도 맵(0=종이, 255=잉크)
    let mut ink = vec![0u8; w * h];

    let margin_x = 260 + rng.range(-30, 30) as usize;
    let margin_top = 300 + rng.range(-30, 30) as usize;
    let margin_bottom = 320;
    let line_h = 62 + rng.range(-4, 5) as usize; // 약 10.5pt 본문 + 행간
    let glyph_h = 34usize;
    let mut y = margin_top;
    // 쪽 머리말(작은 글줄 하나)
    draw_words(&mut ink, w, &mut rng, margin_x, w / 2, y, 24);
    y += line_h * 2;
    while y + glyph_h < h - margin_bottom {
        // 문단 끝 줄은 짧게, 가끔 빈 줄(문단 간격)
        let r = rng.range(0, 100);
        if r < 6 {
            y += line_h;
            continue;
        }
        let right = if r < 18 {
            margin_x + (w - 2 * margin_x) * rng.range(20, 80) as usize / 100
        } else {
            w - margin_x
        };
        let indent = if r < 25 { 70 } else { 0 };
        draw_words(&mut ink, w, &mut rng, margin_x + indent, right, y, glyph_h);
        y += line_h;
    }
    // 쪽 번호
    draw_words(&mut ink, w, &mut rng, w / 2 - 40, w / 2 + 40, h - 200, 26);

    // 잉크 가장자리를 부드럽게(스캔 광학 번짐) — 가로·세로 3탭 상자 필터 1회
    let ink = blur3(&ink, w, h);

    // 종이 바탕 + 잡음 합성
    let base = [236i32 + rng.range(-4, 4), 230i32 + rng.range(-4, 4), 214i32 + rng.range(-6, 6)];
    let ink_rgb = [38i32, 36, 40];
    let mut px = vec![0u8; w * h * 3];
    // 저주파 얼룩: 64px 격자 값을 쌍선형 보간
    let gw = w / 64 + 2;
    let gh = h / 64 + 2;
    let grid: Vec<i32> = (0..gw * gh).map(|_| rng.range(-7, 8)).collect();
    for yy in 0..h {
        let gy = yy / 64;
        let fy = (yy % 64) as i32;
        // 제본부 그림자(왼쪽 가장자리)와 아래쪽 약간 어두움
        for xx in 0..w {
            let gx = xx / 64;
            let fx = (xx % 64) as i32;
            let g00 = grid[gy * gw + gx];
            let g10 = grid[gy * gw + gx + 1];
            let g01 = grid[(gy + 1) * gw + gx];
            let g11 = grid[(gy + 1) * gw + gx + 1];
            let mottle = (g00 * (64 - fx) * (64 - fy) + g10 * fx * (64 - fy) + g01 * (64 - fx) * fy + g11 * fx * fy) / 4096;
            let shade = if xx < 120 { -((120 - xx) as i32) / 4 } else { 0 };
            // 잡음: 두 난수 합(삼각 분포)을 noise_div로 나눈 값. 클수록 잡음이 약하고 JPEG가 작아짐
            let r = rng.next();
            let n = ((r & 0xff) as i32 + ((r >> 8) & 0xff) as i32 - 255) / noise_div;
            let nc = (((r >> 16) & 0x7) as i32) - 3; // 채널별 미세 색잡음
            let a = ink[yy * w + xx] as i32;
            let o = (yy * w + xx) * 3;
            for c in 0..3 {
                let paper = base[c] + mottle + shade + n + if c == 2 { nc } else { -nc / 2 };
                let v = (paper * (255 - a) + (ink_rgb[c] + n / 2) * a) / 255;
                px[o + c] = v.clamp(0, 255) as u8;
            }
        }
    }
    px
}

/// 한 글줄 [x0, x1) 구간에 단어 덩어리와 글자 획을 그립니다.
fn draw_words(ink: &mut [u8], w: usize, rng: &mut Rng, x0: usize, x1: usize, y: usize, gh: usize) {
    let mut x = x0;
    while x + 20 < x1 {
        let n_glyph = rng.range(1, 9) as usize;
        for _ in 0..n_glyph {
            let gw = (gh as i32 * rng.range(55, 95) / 100) as usize;
            if x + gw >= x1 {
                return;
            }
            draw_glyph(ink, w, rng, x, y, gw, gh);
            x += gw + rng.range(2, 6) as usize;
        }
        x += rng.range(14, 26) as usize; // 낱말 간격
    }
}

/// 글자 칸 하나에 한글·라틴 글자처럼 보이는 획 몇 개를 그립니다.
fn draw_glyph(ink: &mut [u8], w: usize, rng: &mut Rng, gx: usize, gy: usize, gw: usize, gh: usize) {
    let strokes = rng.range(2, 6);
    let t = rng.range(3, 6) as usize; // 획 굵기
    for _ in 0..strokes {
        let kind = rng.range(0, 3);
        let (sx, sy) = (gx + rng.range(0, (gw / 2) as i32) as usize, gy + rng.range(0, (gh / 2) as i32) as usize);
        let len = rng.range((gh / 3) as i32, gh as i32) as usize;
        for i in 0..len {
            let (px, py) = match kind {
                0 => (sx + i.min(gw - 1), sy),         // 가로획
                1 => (sx, sy + i.min(gh - 1)),         // 세로획
                _ => (sx + i * gw / gh / 2, sy + i / 2), // 사선획
            };
            for d in 0..t {
                let (qx, qy) = if kind == 0 { (px, py + d) } else { (px + d, py) };
                if qx < gx + gw && qy < gy + gh {
                    let v = 200 + (rng.next() & 0x37) as u8;
                    let p = &mut ink[qy * w + qx];
                    *p = (*p).max(v);
                }
            }
        }
    }
}

/// 3x3 상자 필터로 잉크 맵을 흐리게 합니다(스캐너 광학 번짐 흉내).
fn blur3(src: &[u8], w: usize, h: usize) -> Vec<u8> {
    let mut tmp = vec![0u16; w * h];
    for y in 0..h {
        for x in 1..w - 1 {
            let i = y * w + x;
            tmp[i] = src[i - 1] as u16 + src[i] as u16 + src[i + 1] as u16;
        }
    }
    let mut out = vec![0u8; w * h];
    for y in 1..h - 1 {
        for x in 0..w {
            let i = y * w + x;
            out[i] = ((tmp[i - w] + tmp[i] + tmp[i + w]) / 9) as u8;
        }
    }
    out
}

/// 변형 K종의 JPEG를 병렬로 인코딩해 반환합니다.
fn encode_variants(k: usize, quality: u8, seed: u64, noise_div: i32) -> Vec<Vec<u8>> {
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let mut out: Vec<Option<Vec<u8>>> = vec![None; k];
    std::thread::scope(|s| {
        let chunks: Vec<_> = out.chunks_mut(k.div_ceil(threads)).enumerate().collect();
        let per = k.div_ceil(threads);
        for (ci, chunk) in chunks {
            s.spawn(move || {
                for (j, slot) in chunk.iter_mut().enumerate() {
                    let idx = ci * per + j;
                    let pixels = make_page_pixels(seed ^ (idx as u64 * 0x1000_0001), noise_div);
                    let mut buf = Vec::with_capacity(700_000);
                    JpegEncoder::new_with_quality(&mut buf, quality)
                        .encode(&pixels, W, H, ExtendedColorType::Rgb8)
                        .expect("jpeg encode");
                    *slot = Some(buf);
                }
            });
        }
    });
    out.into_iter().map(|v| v.unwrap()).collect()
}

/// 오프셋을 세면서 쓰는 래퍼입니다. xref 표의 객체 위치 계산에 씁니다.
struct CountingWriter<W: Write> {
    inner: W,
    pos: u64,
}

impl<W: Write> Write for CountingWriter<W> {
    /// 기록한 바이트 수만큼 위치를 늘립니다.
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.pos += n as u64;
        Ok(n)
    }
    /// 내부 writer를 비웁니다.
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// PDF를 `<out>.part`에 기록하고 fsync 후 최종 이름으로 rename합니다.
///
/// 객체 번호: 1=Catalog, 2=Pages, 3=Info, 쪽 i(0부터)마다 Page=4+3i, Contents=5+3i, Image=6+3i
fn write_pdf(out: &Path, pages: usize, jpegs: &[Vec<u8>]) -> std::io::Result<u64> {
    let part = out.with_extension("pdf.part");
    let f = File::create(&part)?;
    let mut wr = CountingWriter { inner: BufWriter::with_capacity(8 << 20, f), pos: 0 };
    let n_obj = 3 + pages * 3;
    let mut offsets = vec![0u64; n_obj + 1];

    wr.write_all(b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n")?;
    offsets[1] = wr.pos;
    write!(wr, "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")?;
    offsets[2] = wr.pos;
    let kids: Vec<String> = (0..pages).map(|i| format!("{} 0 R", 4 + 3 * i)).collect();
    write!(wr, "2 0 obj\n<< /Type /Pages /Count {} /Kids [{}] >>\nendobj\n", pages, kids.join(" "))?;
    offsets[3] = wr.pos;
    write!(wr, "3 0 obj\n<< /Producer (mPDF synth spike) /Title (synthetic scan {} pages) >>\nendobj\n", pages)?;

    let content = format!("q\n{PAGE_W_PT} 0 0 {PAGE_H_PT} 0 0 cm\n/Im0 Do\nQ\n");
    for i in 0..pages {
        let (po, co, io) = (4 + 3 * i, 5 + 3 * i, 6 + 3 * i);
        offsets[po] = wr.pos;
        write!(
            wr,
            "{po} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {PAGE_W_PT} {PAGE_H_PT}] \
             /Resources << /XObject << /Im0 {io} 0 R >> /ProcSet [/PDF /ImageC] >> /Contents {co} 0 R >>\nendobj\n"
        )?;
        offsets[co] = wr.pos;
        write!(wr, "{co} 0 obj\n<< /Length {} >>\nstream\n{content}endstream\nendobj\n", content.len())?;
        offsets[io] = wr.pos;
        let jpg = &jpegs[i % jpegs.len()];
        write!(
            wr,
            "{io} 0 obj\n<< /Type /XObject /Subtype /Image /Width {W} /Height {H} /ColorSpace /DeviceRGB \
             /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
            jpg.len()
        )?;
        wr.write_all(jpg)?;
        wr.write_all(b"\nendstream\nendobj\n")?;
    }

    let xref_pos = wr.pos;
    write!(wr, "xref\n0 {}\n0000000000 65535 f \n", n_obj + 1)?;
    for off in &offsets[1..] {
        write!(wr, "{:010} 00000 n \n", off)?;
    }
    write!(wr, "trailer\n<< /Size {} /Root 1 0 R /Info 3 0 R >>\nstartxref\n{}\n%%EOF\n", n_obj + 1, xref_pos)?;
    wr.flush()?;
    let total = wr.pos;
    let f = wr.inner.into_inner().map_err(|e| e.into_error())?;
    f.sync_all()?;
    drop(f);
    fs::rename(&part, out)?;
    Ok(total)
}

/// 변형 JPEG를 만들고 목표 크기에 맞는 쪽 수를 정해 PDF를 기록합니다.
fn main() {
    let a = parse_args();
    let t0 = Instant::now();
    let jpegs = encode_variants(a.variants, a.quality, a.seed, a.noise_div);
    let avg = jpegs.iter().map(|j| j.len() as f64).sum::<f64>() / jpegs.len() as f64;
    let min = jpegs.iter().map(|j| j.len()).min().unwrap();
    let max = jpegs.iter().map(|j| j.len()).max().unwrap();
    eprintln!(
        "변형 {}종 인코딩 {:.1}s, JPEG 평균 {:.0}KB (최소 {}KB, 최대 {}KB)",
        jpegs.len(),
        t0.elapsed().as_secs_f64(),
        avg / 1024.0,
        min / 1024,
        max / 1024
    );
    let pages = a.pages.unwrap_or_else(|| {
        let target = a.target_mb.unwrap() * 1024.0 * 1024.0;
        (target / (avg + 600.0)).round() as usize
    });
    let t1 = Instant::now();
    let total = write_pdf(&a.out, pages, &jpegs).expect("PDF 기록 실패");
    eprintln!(
        "{} 쪽, {:.1}MB ({} bytes) 기록 {:.1}s -> {}",
        pages,
        total as f64 / 1048576.0,
        total,
        t1.elapsed().as_secs_f64(),
        a.out.display()
    );
}
