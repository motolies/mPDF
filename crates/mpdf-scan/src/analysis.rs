use super::*;
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Analysis {
    pub crop: [f64; 4],
    pub angle: f64,
    pub blank: bool,
    pub review: bool,
    pub fingerprint: String,
}
/// 종이 밝기를 추정하고 고립된 점을 제외한 잉크의 외곽을 구합니다.
pub fn analyze(im: &DynamicImage) -> Analysis {
    let gray = im.thumbnail(1800, 1800).into_luma8();
    let (w, h) = gray.dimensions();
    let mut paper: Vec<u8> = gray.as_raw().iter().step_by(71).copied().collect();
    paper.sort_unstable();
    let threshold = paper[paper.len() * 3 / 4].saturating_sub(42).max(65);
    let (mut l, mut t, mut r, mut b) = (w, h, 0, 0);
    let mut count = 0;
    let mut bottom_ink = 0;
    for (x, y, p) in gray.enumerate_pixels() {
        if p[0] >= threshold || x == 0 || y == 0 || x + 1 >= w || y + 1 >= h {
            continue;
        }
        if gray[(x + 1, y)][0] >= threshold && gray[(x, y + 1)][0] >= threshold {
            continue;
        }
        count += 1;
        if y + 3 >= h {
            bottom_ink += 1;
        }
        l = l.min(x);
        r = r.max(x);
        t = t.min(y);
        b = b.max(y);
    }
    let ratio = count as f64 / (w * h) as f64;
    let blank = count == 0;
    let mut crop = [0., 0., 1., 1.];
    if !blank {
        crop = [
            l as f64 / w as f64 - 0.015,
            t as f64 / h as f64 - 0.015,
            r as f64 / w as f64 + 0.015,
            b as f64 / h as f64 + 0.015,
        ]
        .map(|v| v.clamp(0., 1.))
    }
    let mut angle = 0.;
    // 여백만 가장자리에 닿으면 그대로 보존하고 실제 잉크가 잘릴 때만 검수합니다.
    let footer = !blank && b + 3 >= h;
    let edge = !blank && (l <= 2 || t <= 2 || r + 3 >= w || bottom_ink > w / 5);
    let mut review = !blank && (!(0.002..=0.35).contains(&ratio) || edge);
    if (0.002..0.35).contains(&ratio) {
        let small = im.thumbnail(720, 720).into_luma8();
        let mut halves = [vec![], vec![]];
        for (x, y, p) in small.enumerate_pixels() {
            if p[0] < threshold {
                halves[(y >= small.height() / 2) as usize].push((x as f32, y as f32))
            }
        }
        let (a, ca) = skew(&halves[0]);
        let (b, cb) = skew(&halves[1]);
        angle = ((a + b) * 5.).round() / 10.;
        if ca.min(cb) < 1.15 && a.abs().max(b.abs()) <= 0.4 {
            angle = 0.;
        } else {
            review |= (a - b).abs() > 0.4 || ca.min(cb) < 1.15 || angle.abs() > 2.;
        }
        // 아래 끝의 작은 쪽 번호를 보존하려고 기울기가 작으면 회전을 생략합니다.
        if footer {
            review |= angle.abs() > 0.4;
            angle = 0.;
        }
        if !review {
            let pad = angle.to_radians().sin().abs() * 0.8;
            crop = [
                (crop[0] - pad).max(0.),
                (crop[1] - pad).max(0.),
                (crop[2] + pad).min(1.),
                (crop[3] + pad).min(1.),
            ]
        }
    }
    Analysis {
        crop,
        angle,
        blank,
        review,
        fingerprint: digest(gray.as_raw()),
    }
}
/// 행별 투영값의 제곱합이 가장 큰 보정 각도와 중앙값 대비 점수입니다.
fn skew(points: &[(f32, f32)]) -> (f64, f64) {
    if points.len() < 100 {
        return (0., 0.);
    }
    let mut scores = vec![];
    for j in -50..=50 {
        let slope = (j as f32 * 0.1).to_radians().tan();
        let mut rows = [0u32; 900];
        for &(x, y) in points.iter().step_by(points.len().div_ceil(9000)) {
            rows[(y + slope * x + 80.).round() as usize] += 1
        }
        scores.push((rows.iter().map(|v| v * v).sum::<u32>(), j));
    }
    scores.sort_unstable();
    (
        scores[100].1 as f64 / 10.,
        scores[100].0 as f64 / scores[50].0 as f64,
    )
}
