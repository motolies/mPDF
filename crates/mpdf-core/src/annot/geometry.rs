//! 화면 오버레이(프런트)와 저장 외형(코어)이 같아야 하는 모양 수치를 한 곳에 둡니다.
//!
//! 프런트의 같은 값은 `src/annot/geometry.ts`(밑줄·화살촉·메모 크기·miter 한계),
//! `src/annot/render.tsx`(`NOTE_ICON`), `src/annot/text-box.ts`(텍스트 박스 여백·대체 줄 높이)에 있습니다.
//! 아래 테스트가 그 TS 파일을 읽어 값이 같은지 확인하므로, 한쪽을 바꾸면 다른 쪽도 함께 바꿔야 합니다.

/// 밑줄·취소선 굵기(pt)입니다(TS `MARKUP_LINE_WIDTH`).
pub(super) const MARKUP_LINE_WIDTH: f32 = 1.0;
/// 밑줄 높이입니다. 쿼드 아래 변에서 이만큼 위에 긋습니다(TS `UNDERLINE_OFFSET`).
pub(super) const UNDERLINE_OFFSET: f32 = 1.0;
/// PDF 기본 miter 한계입니다. 외형에는 쓰지 않고(PDF 기본값) 오버레이가 SVG 에 명시합니다(TS `PDF_MITER_LIMIT`).
/// `/Rect` 여유 계산(꺾인 곳에서 선이 튀어나오는 길이)에 씁니다.
pub(super) const PDF_MITER_LIMIT: f32 = 10.0;
/// 화살촉 반각(도)입니다(TS `ARROW_HALF_ANGLE_DEG`).
pub(super) const ARROW_HALF_ANGLE_DEG: f32 = 25.0;
/// 화살촉 날개 최소 길이(pt)입니다(TS `arrowWingLength` 의 `Math.max(8, …)`).
pub(super) const ARROW_WING_MIN: f32 = 8.0;
/// 화살촉 날개 기본 길이(pt)입니다(TS `arrowWingLength` 의 `6 + …`).
pub(super) const ARROW_WING_BASE: f32 = 6.0;
/// 화살촉 날개 길이의 선 굵기 배수입니다(TS `arrowWingLength` 의 `3 * …`).
pub(super) const ARROW_WING_PER_WIDTH: f32 = 3.0;
/// 메모 아이콘 한 변(pt)입니다(TS `NOTE_SIZE`).
pub(super) const NOTE_SIZE: f32 = 20.0;
/// 메모 아이콘 선 굵기(아이콘 20pt 기준)입니다(TS `NOTE_ICON.strokeWidth`). 선 색은 검정입니다.
pub(super) const NOTE_STROKE_WIDTH: f32 = 1.0;
/// 메모 아이콘 몸통(말풍선) 꼭짓점, 20pt 기준·아이콘 좌하단 원점입니다(TS `NOTE_ICON.body`).
pub(super) const NOTE_BODY: [(f32, f32); 7] = [
    (0.5, 4.5),
    (0.5, 19.5),
    (19.5, 19.5),
    (19.5, 4.5),
    (8.5, 4.5),
    (6.5, 0.5),
    (4.5, 4.5),
];
/// 메모 아이콘 글줄 세 개, 20pt 기준입니다(TS `NOTE_ICON.lines`).
pub(super) const NOTE_LINES: [((f32, f32), (f32, f32)); 3] = [
    ((3.5, 15.5), (16.5, 15.5)),
    ((3.5, 12.5), (16.5, 12.5)),
    ((3.5, 9.5), (12.5, 9.5)),
];
/// 텍스트 박스 글자 안쪽 여백(pt)입니다(TS `TEXT_BOX_PADDING`).
pub(super) const TEXT_BOX_PADDING: f32 = 4.0;
/// 텍스트 박스 줄 높이 배수입니다. `text_box_font()` 로 프런트에 알려 주며, TS 의 대체값
/// (`FALLBACK_TEXT_BOX_FONT.lineHeight`)과도 같게 둡니다.
pub(super) const LINE_HEIGHT: f32 = 1.3;

/// 자유 형광펜 외형이 잘리지 않게 `/Rect` 를 점 경계보다 넓히는 길이(pt)입니다. 끝·이음이 둥글어 선이
/// 점에서 굵기 절반보다 멀리 나가지 않으므로, 그만큼에 1pt(안티에일리어싱 몫)를 더합니다.
pub(super) fn round_stroke_pad(stroke_width: f32) -> f32 {
    stroke_width.max(0.0) / 2.0 + 1.0
}

/// 화살촉 날개 길이(pt)입니다(TS `arrowWingLength`).
pub(super) fn arrow_wing_length(stroke_width: f32) -> f32 {
    (ARROW_WING_BASE + ARROW_WING_PER_WIDTH * stroke_width.max(0.0)).max(ARROW_WING_MIN)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// 프런트 소스 파일을 읽습니다(저장소의 `src/annot/` 기준).
    fn front(file: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../src/annot")
            .join(file);
        std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("프런트 파일을 읽지 못했습니다({}): {e}", path.display()))
    }

    /// `export const NAME = 값;` 의 값을 숫자로 읽습니다.
    fn ts_number(src: &str, name: &str) -> f32 {
        let key = format!("export const {name} = ");
        let start = src
            .find(&key)
            .unwrap_or_else(|| panic!("TS 에 {name} 이 없습니다"))
            + key.len();
        let end = start + src[start..].find(';').expect("세미콜론");
        src[start..end]
            .trim()
            .parse()
            .unwrap_or_else(|_| panic!("{name} 이 숫자가 아닙니다"))
    }

    /// `key: '값'` 의 따옴표 안 값을 읽습니다.
    fn ts_quoted(src: &str, key: &str) -> String {
        let pat = format!("{key}: '");
        let start = src
            .find(&pat)
            .unwrap_or_else(|| panic!("TS 에 {key} 가 없습니다"))
            + pat.len();
        let end = start + src[start..].find('\'').expect("닫는 따옴표");
        src[start..end].to_owned()
    }

    /// 숫자를 TS 표기(정수면 소수점 없이)로 씁니다.
    fn ts_num(v: f32) -> String {
        if v.fract() == 0.0 {
            format!("{}", v as i64)
        } else {
            format!("{v}")
        }
    }

    /// geometry.ts 의 상수와 화살촉 식이 코어와 같은지 확인합니다.
    #[test]
    fn matches_frontend_geometry_ts() {
        let src = front("geometry.ts");
        assert_eq!(ts_number(&src, "MARKUP_LINE_WIDTH"), MARKUP_LINE_WIDTH);
        assert_eq!(ts_number(&src, "UNDERLINE_OFFSET"), UNDERLINE_OFFSET);
        assert_eq!(ts_number(&src, "PDF_MITER_LIMIT"), PDF_MITER_LIMIT);
        assert_eq!(
            ts_number(&src, "ARROW_HALF_ANGLE_DEG"),
            ARROW_HALF_ANGLE_DEG
        );
        assert_eq!(ts_number(&src, "NOTE_SIZE"), NOTE_SIZE);
        let formula = format!(
            "Math.max({}, {} + {} * Math.max(0, strokeWidth))",
            ts_num(ARROW_WING_MIN),
            ts_num(ARROW_WING_BASE),
            ts_num(ARROW_WING_PER_WIDTH)
        );
        assert!(
            src.contains(&formula),
            "geometry.ts 의 arrowWingLength 가 코어 식 `{formula}` 과 달라졌습니다"
        );
    }

    /// render.tsx 의 메모 아이콘 경로·선 속성이 코어와 같은지 확인합니다.
    #[test]
    fn matches_frontend_note_icon() {
        let src = front("render.tsx");
        let p = |(x, y): (f32, f32)| format!("{} {}", ts_num(x), ts_num(y));
        let body = format!(
            "M{} {} Z",
            p(NOTE_BODY[0]),
            NOTE_BODY[1..]
                .iter()
                .map(|pt| format!("L{}", p(*pt)))
                .collect::<Vec<_>>()
                .join(" ")
        );
        let lines = NOTE_LINES
            .iter()
            .map(|(a, b)| format!("M{} L{}", p(*a), p(*b)))
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(ts_quoted(&src, "body"), body);
        assert_eq!(ts_quoted(&src, "lines"), lines);
        assert_eq!(ts_quoted(&src, "strokeColor"), "#000000");
        assert!(
            src.contains(&format!("strokeWidth: {},", ts_num(NOTE_STROKE_WIDTH))),
            "render.tsx 의 NOTE_ICON.strokeWidth 가 달라졌습니다"
        );
    }

    /// text-box.ts 의 여백·대체 줄 높이가 코어와 같은지 확인합니다.
    #[test]
    fn matches_frontend_text_box_ts() {
        let src = front("text-box.ts");
        assert_eq!(ts_number(&src, "TEXT_BOX_PADDING"), TEXT_BOX_PADDING);
        assert!(
            src.contains(&format!("lineHeight: {}", LINE_HEIGHT)),
            "text-box.ts 의 FALLBACK_TEXT_BOX_FONT.lineHeight 가 {LINE_HEIGHT} 와 달라졌습니다"
        );
    }
}
