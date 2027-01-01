//! 우리 주석의 외형 스트림(`/AP /N`) 내용을 만듭니다(텍스트 박스 제외).
//!
//! PDFium 의 자동 생성 대신 직접 만드는 이유(M2 판단):
//! - 자동 생성은 주석 포함 렌더에서만 일어나고, 그 렌더는 같은 쪽의 남의 주석에도 외형과
//!   `/PDFIUM_HasGeneratedAP` 를 끼워 넣습니다(M0 스파이크 q6). 직접 쓰면 저장 경로에서 렌더하지 않습니다.
//! - 자동 생성은 Text 의 `/C` 를 무시하고(항상 노랑) Ink·Text 의 `/Rect` 를 바꿉니다.
//!
//! 예외: 글줄 형광펜은 곱하기 혼합이 필요해 PDFium 생성기를 씁니다(`write.rs` 의 쪽 렌더).
//! 자유·영역 형광펜은 곱하기 혼합 경로 객체를 주석에 넣어 만듭니다(`write.rs` 의 `write_marker`, `write_area_highlight`).
//! 여기의 `highlight` 는 렌더할 수 없는 쪽에서 쓰는 Normal 혼합 대체 외형입니다.
//!
//! 모양 수치는 `geometry.rs` 한 곳에 두고 프런트 오버레이(`src/annot/geometry.ts`, `render.tsx`)와
//! 대조합니다. 화면에서 편집하던 모양과 저장한 파일이 같아야 하기 때문입니다: 선은 PDF 기본(butt 끝, miter 이음, miter 한계 10),
//! 밑줄·취소선은 1pt, 밑줄은 쿼드 아래 변 + 1pt, 화살촉은 반각 25°·길이 `min(max(8, 6 + 3w), 선 길이/2)`,
//! 메모 아이콘은 20pt 기준 같은 경로입니다.
//!
//! 좌표는 쪽 사용자 공간 그대로입니다. `FPDFAnnot_SetAP` 가 `/BBox` 를 `/Rect` 로 잡으므로(행렬 없음)
//! 내용이 `/Rect` 밖으로 나가면 잘립니다. 불투명도는 `/CA` 로 기록하고, 1 미만이면 PDFium 이 붙이는
//! `/ExtGState /GS`(혼합 Normal, 채움·선 모두)를 내용 첫머리 `/GS gs` 로 적용합니다.

use crate::types::{PdfPoint, PdfRect};

use super::geometry::{
    ARROW_HALF_ANGLE_DEG, MARKUP_LINE_WIDTH, NOTE_BODY, NOTE_LINES, NOTE_SIZE, NOTE_STROKE_WIDTH,
    UNDERLINE_OFFSET, arrow_wing_length,
};
use super::keys::{num, unit};

/// 타원을 베지어 곡선 4개로 근사할 때의 제어점 비율입니다.
const KAPPA: f32 = 0.552_284_8;

/// 내용 스트림 첫머리입니다. 불투명도가 1 미만이면 `/GS gs` 를 넣습니다.
fn prologue(translucent: bool) -> String {
    if translucent {
        "/GS gs\n".to_owned()
    } else {
        String::new()
    }
}

/// RGB 를 채움 색 연산자로 씁니다.
fn fill_op(c: [u8; 3]) -> String {
    format!("{} {} {} rg\n", unit(c[0]), unit(c[1]), unit(c[2]))
}

/// RGB 를 선 색 연산자로 씁니다.
fn stroke_op(c: [u8; 3]) -> String {
    format!("{} {} {} RG\n", unit(c[0]), unit(c[1]), unit(c[2]))
}

/// 사각형 경로 연산자입니다.
fn rect_op(r: PdfRect) -> String {
    format!(
        "{} {} {} {} re\n",
        num(r.left),
        num(r.bottom),
        num(r.right - r.left),
        num(r.top - r.bottom)
    )
}

/// 글줄 형광펜: 사각형마다 색을 채웁니다.
pub(super) fn highlight(quads: &[PdfRect], color: [u8; 3], translucent: bool) -> String {
    let mut s = prologue(translucent);
    s.push_str(&fill_op(color));
    for q in quads {
        s.push_str(&rect_op(*q));
    }
    s.push_str("f\n");
    s
}

/// 밑줄: 쿼드 아래 변에서 1pt 위에 1pt 수평선을 긋습니다.
pub(super) fn underline(quads: &[PdfRect], color: [u8; 3], translucent: bool) -> String {
    markup_lines(quads, color, translucent, |q| q.bottom + UNDERLINE_OFFSET)
}

/// 취소선: 쿼드 세로 가운데에 1pt 수평선을 긋습니다.
pub(super) fn strikeout(quads: &[PdfRect], color: [u8; 3], translucent: bool) -> String {
    markup_lines(quads, color, translucent, |q| (q.bottom + q.top) / 2.0)
}

/// 밑줄·취소선 공통: 쿼드마다 `y` 위치에 수평선을 긋습니다.
fn markup_lines(
    quads: &[PdfRect],
    color: [u8; 3],
    translucent: bool,
    y: impl Fn(PdfRect) -> f32,
) -> String {
    let mut s = prologue(translucent);
    s.push_str(&stroke_op(color));
    s.push_str(&format!("{} w\n", num(MARKUP_LINE_WIDTH)));
    for q in quads {
        let yy = y(*q);
        s.push_str(&format!(
            "{} {} m {} {} l S\n",
            num(q.left),
            num(yy),
            num(q.right),
            num(yy)
        ));
    }
    s
}

/// 테두리가 상자 안쪽에 들어오도록 가운데를 기준으로 굵기 절반만큼 줄인 사각형입니다(프런트 `insetRect`).
fn inset(r: PdfRect, width: f32) -> PdfRect {
    let (cx, cy) = ((r.left + r.right) / 2.0, (r.bottom + r.top) / 2.0);
    let half_w = ((r.right - r.left) / 2.0 - width / 2.0).max(0.0);
    let half_h = ((r.top - r.bottom) / 2.0 - width / 2.0).max(0.0);
    PdfRect {
        left: cx - half_w,
        bottom: cy - half_h,
        right: cx + half_w,
        top: cy + half_h,
    }
}

/// 채움·선 유무에 맞는 경로 그리기 연산자입니다.
fn paint_op(fill: bool, stroke: bool) -> &'static str {
    match (fill, stroke) {
        (true, true) => "B\n",
        (true, false) => "f\n",
        (false, true) => "S\n",
        (false, false) => "n\n",
    }
}

/// 도형 공통 첫머리: 채움 색과(있으면) 선 색·굵기를 정합니다.
fn shape_prologue(stroke: [u8; 3], fill: Option<[u8; 3]>, width: f32, translucent: bool) -> String {
    let mut s = prologue(translucent);
    if let Some(f) = fill {
        s.push_str(&fill_op(f));
    }
    if width > 0.0 {
        s.push_str(&stroke_op(stroke));
        s.push_str(&format!("{} w\n", num(width)));
    }
    s
}

/// 사각형: 테두리를 상자 안쪽에 긋고 채움 색이 있으면 칠합니다.
pub(super) fn square(
    rect: PdfRect,
    stroke: [u8; 3],
    fill: Option<[u8; 3]>,
    width: f32,
    translucent: bool,
) -> String {
    let mut s = shape_prologue(stroke, fill, width, translucent);
    s.push_str(&rect_op(inset(rect, width)));
    s.push_str(paint_op(fill.is_some(), width > 0.0));
    s
}

/// 타원: 상자 안쪽에 내접하는 타원을 베지어 곡선 4개로 그립니다.
pub(super) fn circle(
    rect: PdfRect,
    stroke: [u8; 3],
    fill: Option<[u8; 3]>,
    width: f32,
    translucent: bool,
) -> String {
    let mut s = shape_prologue(stroke, fill, width, translucent);
    let r = inset(rect, width);
    let (cx, cy) = ((r.left + r.right) / 2.0, (r.bottom + r.top) / 2.0);
    let (rx, ry) = ((r.right - r.left) / 2.0, (r.top - r.bottom) / 2.0);
    let (kx, ky) = (rx * KAPPA, ry * KAPPA);
    let p = |x: f32, y: f32| format!("{} {}", num(x), num(y));
    s.push_str(&format!("{} m\n", p(cx + rx, cy)));
    for (c1, c2, end) in [
        ((cx + rx, cy + ky), (cx + kx, cy + ry), (cx, cy + ry)),
        ((cx - kx, cy + ry), (cx - rx, cy + ky), (cx - rx, cy)),
        ((cx - rx, cy - ky), (cx - kx, cy - ry), (cx, cy - ry)),
        ((cx + kx, cy - ry), (cx + rx, cy - ky), (cx + rx, cy)),
    ] {
        s.push_str(&format!(
            "{} {} {} c\n",
            p(c1.0, c1.1),
            p(c2.0, c2.1),
            p(end.0, end.1)
        ));
    }
    s.push_str("h\n");
    s.push_str(paint_op(fill.is_some(), width > 0.0));
    s
}

/// 펜·선·화살표: 획마다 꺾은선을 PDF 기본 선 속성(butt 끝, miter 이음)으로 긋습니다.
/// 점 하나인 획은 같은 점으로 잇습니다(butt 끝이라 다른 뷰어에서 보이지 않을 수 있습니다).
pub(super) fn polylines(
    strokes: &[Vec<PdfPoint>],
    color: [u8; 3],
    width: f32,
    translucent: bool,
) -> String {
    let mut s = prologue(translucent);
    s.push_str(&stroke_op(color));
    s.push_str(&format!("{} w\n", num(width.max(0.0))));
    for stroke in strokes {
        let Some(first) = stroke.first() else {
            continue;
        };
        s.push_str(&format!("{} {} m\n", num(first.x), num(first.y)));
        if stroke.len() == 1 {
            s.push_str(&format!("{} {} l\n", num(first.x), num(first.y)));
        }
        for p in &stroke[1..] {
            s.push_str(&format!("{} {} l\n", num(p.x), num(p.y)));
        }
        s.push_str("S\n");
    }
    s
}

/// 화살촉 획(날개 - 끝 - 날개)을 계산합니다(프런트 `arrowWings`). 날개 길이는 선 길이의 절반을 넘지 않습니다.
pub(super) fn arrow_head(start: PdfPoint, end: PdfPoint, width: f32) -> Vec<PdfPoint> {
    let (dx, dy) = (end.x - start.x, end.y - start.y);
    let len = arrow_wing_length(width).min(dx.hypot(dy) / 2.0);
    let angle = dy.atan2(dx);
    let half = ARROW_HALF_ANGLE_DEG.to_radians();
    let wing = |a: f32| PdfPoint {
        x: end.x - len * a.cos(),
        y: end.y - len * a.sin(),
    };
    vec![wing(angle - half), end, wing(angle + half)]
}

/// 메모 아이콘: 색을 채운 말풍선에 검은 1pt 테두리와 글줄 세 개를 그립니다. `rect` 너비에 맞춰 늘립니다.
pub(super) fn note(rect: PdfRect, color: [u8; 3], translucent: bool) -> String {
    let mut s = prologue(translucent);
    let scale = (rect.right - rect.left) / NOTE_SIZE;
    let p = |(x, y): (f32, f32)| {
        format!(
            "{} {}",
            num(rect.left + x * scale),
            num(rect.bottom + y * scale)
        )
    };
    s.push_str(&fill_op(color));
    s.push_str(&format!("0 0 0 RG {} w\n", num(NOTE_STROKE_WIDTH * scale)));
    s.push_str(&format!("{} m\n", p(NOTE_BODY[0])));
    for point in &NOTE_BODY[1..] {
        s.push_str(&format!("{} l\n", p(*point)));
    }
    s.push_str("h B\n");
    for (a, b) in NOTE_LINES {
        s.push_str(&format!("{} m {} l S\n", p(a), p(b)));
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 불투명할 때는 `/GS gs` 를 넣지 않는지 확인합니다(리소스가 없는데 참조하면 안 됩니다).
    #[test]
    fn prologue_only_when_translucent() {
        let r = PdfRect {
            left: 0.0,
            bottom: 0.0,
            right: 10.0,
            top: 10.0,
        };
        assert!(!square(r, [0, 0, 0], None, 1.0, false).contains("/GS"));
        assert!(square(r, [0, 0, 0], None, 1.0, true).starts_with("/GS gs"));
    }

    /// 화살촉 날개가 끝점 뒤쪽 양옆에 생기고, 길이가 프런트 규칙과 같은지 확인합니다.
    #[test]
    fn arrow_head_matches_overlay_rule() {
        let head = arrow_head(
            PdfPoint { x: 0.0, y: 0.0 },
            PdfPoint { x: 100.0, y: 0.0 },
            2.0,
        );
        assert_eq!(head[1], PdfPoint { x: 100.0, y: 0.0 });
        assert!(head[0].x < 100.0 && head[2].x < 100.0);
        assert!(
            head[0].y * head[2].y < 0.0,
            "날개는 선의 양쪽에 있어야 합니다: {head:?}"
        );
        // 굵기 2pt → max(8, 6 + 6) = 12pt (스파이크 값).
        assert!(((100.0 - head[0].x).hypot(head[0].y) - 12.0).abs() < 1e-3);
        // 짧은 선은 선 길이의 절반으로 줄입니다.
        let short = arrow_head(
            PdfPoint { x: 0.0, y: 0.0 },
            PdfPoint { x: 6.0, y: 0.0 },
            2.0,
        );
        assert!(((6.0 - short[0].x).hypot(short[0].y) - 3.0).abs() < 1e-3);
        // 길이가 0 이면 날개가 끝점에 겹칩니다.
        let zero = arrow_head(
            PdfPoint { x: 5.0, y: 5.0 },
            PdfPoint { x: 5.0, y: 5.0 },
            2.0,
        );
        assert!(
            zero.iter()
                .all(|p| (p.x - 5.0).abs() < 1e-6 && (p.y - 5.0).abs() < 1e-6)
        );
    }

    /// 밑줄이 쿼드 아래 변 + 1pt 에 1pt 굵기로 그어지는지 확인합니다.
    #[test]
    fn underline_follows_overlay_offsets() {
        let q = PdfRect {
            left: 10.0,
            bottom: 100.0,
            right: 50.0,
            top: 112.0,
        };
        let s = underline(&[q], [0, 0, 0], false);
        assert!(s.contains("1 w\n10 101 m 50 101 l S"), "{s}");
        let s = strikeout(&[q], [0, 0, 0], false);
        assert!(s.contains("10 106 m 50 106 l S"), "{s}");
    }
}
