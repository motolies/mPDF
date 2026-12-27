//! PDF 출력 해상도와 독립적으로 원본의 필요한 영역만 인식용으로 그립니다.
use image::{DynamicImage, Rgba, RgbaImage};
/// 출력 용지의 왼쪽 위 기준 영역을 원본의 픽셀 좌표로 역변환합니다.
pub fn render(
    im: &DynamicImage,
    paper: [f64; 2],
    matrix: [f64; 6],
    clip: [f64; 4],
    area: [f32; 4],
    dpi: f64,
) -> RgbaImage {
    // mm와 pt 변환 오차로 정수 픽셀 경계의 샘플이 바뀌지 않게 합니다.
    let point = |v: f64| (v * 1e8).round() / 1e8;
    let [a, b, c, d, e, f] = matrix.map(point);
    let det = a * d - b * c;
    let [x, y, w, h] = clip.map(point);
    let [pw, ph] = paper.map(point);
    let [l, t, r, s] = area.map(f64::from);
    let (width, height) = (pw * (r - l), ph * (s - t));
    let scale = (dpi / 72.)
        .min(4096. / width.max(height))
        .min(im.width() as f64 / a.hypot(b))
        .min(im.height() as f64 / c.hypot(d));
    let (cols, rows) = (
        (width * scale).round().max(1.) as u32,
        (height * scale).round().max(1.) as u32,
    );
    let pixels = im.to_rgba8();
    let sx = im.width() as f64 / det;
    let sy = im.height() as f64 / det;
    RgbaImage::from_fn(cols, rows, |col, row| {
        let px = l * pw + (col as f64 + 0.5) * width / cols as f64;
        let py = (1. - t) * ph - (row as f64 + 0.5) * height / rows as f64;
        let u = ((px - e) * d - (py - f) * c) * sx;
        let v = im.height() as f64 - ((py - f) * a - (px - e) * b) * sy;
        if px < x
            || px > x + w
            || py < y
            || py > y + h
            || u < 0.
            || v < 0.
            || u >= im.width() as f64
            || v >= im.height() as f64
        {
            return Rgba([255; 4]);
        }
        pixels[(u as u32, v as u32)]
    })
}

#[test]
fn equivalent_paper_units_sample_identical_pixels() {
    let im = DynamicImage::ImageRgba8(RgbaImage::from_fn(80, 240, |x, y| {
        Rgba([x as u8, y as u8, 0, 255])
    }));
    let sample = |h| {
        render(
            &im,
            [14.4, h],
            [14.4, 0., 0., h, 0., 0.],
            [0., 0., 14.4, h],
            [0., 0., 1., 1.],
            300.,
        )
    };
    assert_eq!(sample(43.2), sample(43.2 + 1e-13));
}
