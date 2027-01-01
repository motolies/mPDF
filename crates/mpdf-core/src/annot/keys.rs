//! mPDF 가 주석 사전에 넣는 키 이름과 값 변환(종류 이름, 색, 날짜, 숫자, 봉인)입니다.
//!
//! 우리 주석의 원래 값은 다음 키에서 복원합니다. 표준 키(`/C`, `/CA`, `/Border`, `/QuadPoints`,
//! `/InkList`, `/M` 등)는 다른 뷰어를 위해 함께 쓰지만, 외형 스트림이 있으면 PDFium 이 색을 읽지 못하고
//! 일부 값은 양자화되므로(불투명도 1/255) 읽을 때는 아래 사용자 키를 우선합니다.
//!
//! 다만 다른 프로그램이 우리 주석을 고쳤으면 표준 키가 맞는 값입니다. 그래서 기록할 때 표준 키의
//! 상태를 `/MPDFSeal`(봉인)로 함께 남기고, 읽을 때 현재 표준 키와 대조해 바뀐 필드만 표준 키에서
//! 읽습니다(`read.rs`).

use serde::{Deserialize, Serialize};

use crate::types::{AnnotKind, AnnotStyle, PdfPoint, PdfRect};

use super::ffi::Rgba;

/// 주석 식별자(표준 키)입니다.
pub(super) const NM: &str = "NM";
/// mPDF 주석 종류입니다. 이 키와 `/NM` 이 함께 있으면 우리 주석입니다.
pub(super) const KIND: &str = "MPDFKind";
/// 모양(`AnnotStyle`) JSON 입니다.
pub(super) const STYLE: &str = "MPDFStyle";
/// 선·화살표 끝점 `"x1 y1 x2 y2"` 입니다.
pub(super) const GEOM: &str = "MPDFGeom";
/// 텍스트 박스 줄 목록 JSON 배열입니다.
pub(super) const LINES: &str = "MPDFLines";
/// 프런트가 준 `rect` `"l b r t"` 입니다. Ink 로 기록하는 종류에만 씁니다
/// (선·화살표·펜·자유 형광펜은 외형이 잘리지 않게 `/Rect` 를 넓히고, 영역 형광펜은 `/Rect` 와 같습니다).
pub(super) const RECT: &str = "MPDFRect";
/// 프런트가 준 수정 시각(ISO 8601) 원문입니다. `/M` 은 PDF 날짜로 바꿔 함께 씁니다.
pub(super) const MODIFIED: &str = "MPDFModified";
/// 수정 시각(PDF 날짜, 표준 키)입니다.
pub(super) const M: &str = "M";
/// 내용(표준 키)입니다.
pub(super) const CONTENTS: &str = "Contents";
/// 기록 당시 표준 키 상태(봉인) JSON 입니다.
pub(super) const SEAL: &str = "MPDFSeal";

/// 기록 당시 표준 키의 상태입니다. 다른 프로그램이 고친 필드를 가려내는 데 씁니다.
///
/// 관찰(M2, PDFKit 으로 편집 후 저장): PDFKit 은 `/M` 을 갱신하지 않습니다. 옮기면 `/Rect` 를 바꾸고
/// 외형을 새로 만들며(Ink 는 `/InkList` 를 그대로 둠), 색을 바꾸면 `/C` 와 외형을 새로 씁니다.
/// 손대지 않은 주석도 실수 값을 1e-4 수준으로 다시 쓰므로 좌표는 허용 오차로 비교합니다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Seal {
    /// 봉인 형식 버전입니다.
    pub(super) v: u32,
    /// 기록한 `/Rect` `[l, b, r, t]` 입니다.
    pub(super) rect: [f32; 4],
    /// 기록한 외형 내용(`FPDFAnnot_GetAP`)의 FNV-1a 해시(16진)입니다.
    pub(super) ap: String,
    /// 기록한 `/CA` 의 알파 바이트(0~255)입니다.
    pub(super) alpha: u8,
    /// 기록한 `/Border` 굵기입니다. 쓰지 않은 종류는 `None` 입니다.
    pub(super) border: Option<f32>,
    /// 기록한 `/Contents` 의 FNV-1a 해시(16진)입니다.
    pub(super) contents: String,
    /// 기록한 `/M` 입니다(없으면 빈 문자열).
    pub(super) m: String,
    /// 기록한 `/InkList` 전체의 경계 `[l, b, r, t]` 입니다(Ink 로 기록하는 선·화살표·펜·자유 형광펜·영역 형광펜만).
    /// PDFKit 처럼 `/Rect` 만 옮기고 `/InkList` 는 그대로 두는 프로그램을 가려내는 데 씁니다.
    pub(super) ink: Option<[f32; 4]>,
}

/// 점들의 경계 사각형입니다. 점이 없으면 `None` 입니다.
pub(super) fn points_bounds(strokes: &[Vec<PdfPoint>]) -> Option<PdfRect> {
    let mut points = strokes.iter().flatten();
    let first = points.next()?;
    let mut r = PdfRect {
        left: first.x,
        bottom: first.y,
        right: first.x,
        top: first.y,
    };
    for p in points {
        r.left = r.left.min(p.x);
        r.bottom = r.bottom.min(p.y);
        r.right = r.right.max(p.x);
        r.top = r.top.max(p.y);
    }
    Some(r)
}

/// 문자열의 FNV-1a 64비트 해시를 16진 문자열로 돌려줍니다(봉인 비교용, 암호학적 용도 아님).
pub(super) fn fnv1a(text: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        h ^= u64::from(*byte);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// 봉인을 `/MPDFSeal` JSON 으로 바꿉니다.
pub(super) fn seal_json(seal: &Seal) -> String {
    serde_json::to_string(seal).unwrap_or_default()
}

/// `/MPDFSeal` JSON 을 읽습니다. 형식이 틀리면 `None` 입니다.
pub(super) fn parse_seal(json: &str) -> Option<Seal> {
    serde_json::from_str(json).ok()
}

/// 종류를 `/MPDFKind` 값으로 바꿉니다(프런트 `AnnotKind` 문자열과 같습니다).
pub(super) fn kind_name(kind: AnnotKind) -> &'static str {
    match kind {
        AnnotKind::Highlight => "highlight",
        AnnotKind::Underline => "underline",
        AnnotKind::Strikeout => "strikeout",
        AnnotKind::AreaHighlight => "areaHighlight",
        AnnotKind::FreeText => "freeText",
        AnnotKind::Square => "square",
        AnnotKind::Circle => "circle",
        AnnotKind::Line => "line",
        AnnotKind::Arrow => "arrow",
        AnnotKind::Ink => "ink",
        AnnotKind::Marker => "marker",
        AnnotKind::Note => "note",
    }
}

/// `/MPDFKind` 값을 종류로 바꿉니다. 모르는 값이면 `None` 입니다.
pub(super) fn parse_kind(name: &str) -> Option<AnnotKind> {
    Some(match name {
        "highlight" => AnnotKind::Highlight,
        "underline" => AnnotKind::Underline,
        "strikeout" => AnnotKind::Strikeout,
        "areaHighlight" => AnnotKind::AreaHighlight,
        "freeText" => AnnotKind::FreeText,
        "square" => AnnotKind::Square,
        "circle" => AnnotKind::Circle,
        "line" => AnnotKind::Line,
        "arrow" => AnnotKind::Arrow,
        "ink" => AnnotKind::Ink,
        "marker" => AnnotKind::Marker,
        "note" => AnnotKind::Note,
        _ => return None,
    })
}

/// `#rrggbb` 를 RGB 로 바꿉니다. 형식이 틀리면 검정입니다.
pub(super) fn parse_hex(color: &str) -> [u8; 3] {
    let hex = color.trim().trim_start_matches('#');
    let byte = |i: usize| {
        hex.get(i..i + 2)
            .and_then(|s| u8::from_str_radix(s, 16).ok())
    };
    match (hex.len(), byte(0), byte(2), byte(4)) {
        (6, Some(r), Some(g), Some(b)) => [r, g, b],
        _ => [0, 0, 0],
    }
}

/// RGB 를 `#rrggbb`(소문자)로 바꿉니다.
pub(super) fn to_hex(c: Rgba) -> String {
    format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])
}

/// 불투명도(0~1)를 PDFium 색 API 의 알파(0~255)로 바꿉니다.
pub(super) fn alpha_byte(opacity: f32) -> u8 {
    (opacity.clamp(0.0, 1.0) * 255.0).round() as u8
}

/// 색 문자열과 불투명도로 RGBA 를 만듭니다.
pub(super) fn rgba(color: &str, opacity: f32) -> Rgba {
    let [r, g, b] = parse_hex(color);
    [r, g, b, alpha_byte(opacity)]
}

/// 모양을 `/MPDFStyle` JSON 으로 바꿉니다.
pub(super) fn style_json(style: &AnnotStyle) -> String {
    serde_json::to_string(style).unwrap_or_default()
}

/// `/MPDFStyle` JSON 을 읽습니다. 형식이 틀리면 `None` 입니다.
pub(super) fn parse_style(json: &str) -> Option<AnnotStyle> {
    serde_json::from_str(json).ok()
}

/// 줄 목록을 `/MPDFLines` JSON 으로 바꿉니다.
pub(super) fn lines_json(lines: &[String]) -> String {
    serde_json::to_string(lines).unwrap_or_default()
}

/// `/MPDFLines` JSON 을 읽습니다.
pub(super) fn parse_lines(json: &str) -> Option<Vec<String>> {
    serde_json::from_str(json).ok()
}

/// 숫자 목록을 공백으로 이은 문자열로 바꿉니다. Rust 의 `f32` 표시는 다시 읽으면 같은 값이 됩니다.
pub(super) fn join_numbers(values: &[f32]) -> String {
    values
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join(" ")
}

/// 공백으로 이은 숫자를 `N` 개 읽습니다.
pub(super) fn parse_numbers<const N: usize>(text: &str) -> Option<[f32; N]> {
    let values: Vec<f32> = text
        .split_whitespace()
        .map(|s| s.parse().ok())
        .collect::<Option<_>>()?;
    values.try_into().ok()
}

/// 선·화살표 끝점을 `/MPDFGeom` 값으로 바꿉니다.
pub(super) fn geom_text(a: PdfPoint, b: PdfPoint) -> String {
    join_numbers(&[a.x, a.y, b.x, b.y])
}

/// `/MPDFGeom` 값을 끝점 두 개로 읽습니다.
pub(super) fn parse_geom(text: &str) -> Option<[PdfPoint; 2]> {
    let [x1, y1, x2, y2] = parse_numbers::<4>(text)?;
    Some([PdfPoint { x: x1, y: y1 }, PdfPoint { x: x2, y: y2 }])
}

/// 사각형을 `/MPDFRect` 값으로 바꿉니다.
pub(super) fn rect_text(r: PdfRect) -> String {
    join_numbers(&[r.left, r.bottom, r.right, r.top])
}

/// `/MPDFRect` 값을 읽습니다.
pub(super) fn parse_rect(text: &str) -> Option<PdfRect> {
    let [left, bottom, right, top] = parse_numbers::<4>(text)?;
    Some(PdfRect {
        left,
        bottom,
        right,
        top,
    })
}

/// ISO 8601(`YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]`)을 PDF 날짜(`D:YYYYMMDDHHmmSS±HH'mm'`)로 바꿉니다.
/// 형식이 맞지 않으면 `None` 입니다.
pub(super) fn iso_to_pdf_date(iso: &str) -> Option<String> {
    let s = iso.trim();
    let digits = |range: std::ops::Range<usize>| -> Option<&str> {
        let part = s.get(range)?;
        part.bytes().all(|c| c.is_ascii_digit()).then_some(part)
    };
    let (year, month, day) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    if s.as_bytes().get(4) != Some(&b'-') || s.as_bytes().get(7) != Some(&b'-') {
        return None;
    }
    let (hour, minute, second) = if matches!(s.as_bytes().get(10), Some(b'T' | b' ')) {
        (
            digits(11..13)?,
            digits(14..16)?,
            digits(17..19).unwrap_or("00"),
        )
    } else {
        ("00", "00", "00")
    };
    // 소수 초를 건너뛰고 시간대를 찾습니다.
    let mut rest = s.get(19..).unwrap_or("");
    if let Some(stripped) = rest.strip_prefix('.') {
        rest = stripped.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    let zone = if rest.is_empty() {
        String::new()
    } else if rest == "Z" || rest == "z" {
        "Z".to_owned()
    } else {
        let sign = rest.get(0..1).filter(|c| *c == "+" || *c == "-")?;
        let hh = rest.get(1..3)?;
        let mm = rest.get(4..6).or_else(|| rest.get(3..5)).unwrap_or("00");
        format!("{sign}{hh}'{mm}'")
    };
    Some(format!("D:{year}{month}{day}{hour}{minute}{second}{zone}"))
}

/// PDF 날짜(`D:YYYY[MM[DD[HH[mm[SS[Z|±HH'mm']]]]]]`)를 ISO 8601 로 바꿉니다. 읽지 못하면 빈 문자열입니다.
pub(super) fn pdf_date_to_iso(pdf: &str) -> String {
    let s = pdf.trim();
    let s = s.strip_prefix("D:").unwrap_or(s);
    let digit_count = s.bytes().take_while(|c| c.is_ascii_digit()).count();
    if digit_count < 4 {
        return String::new();
    }
    let field = |start: usize, len: usize, default: &'static str| -> String {
        if start + len <= digit_count {
            s[start..start + len].to_owned()
        } else {
            default.to_owned()
        }
    };
    let date = format!(
        "{}-{}-{}T{}:{}:{}",
        field(0, 4, "0000"),
        field(4, 2, "01"),
        field(6, 2, "01"),
        field(8, 2, "00"),
        field(10, 2, "00"),
        field(12, 2, "00")
    );
    let zone_text = &s[digit_count..];
    let zone = match zone_text.chars().next() {
        Some('Z') => "Z".to_owned(),
        Some(sign @ ('+' | '-')) => {
            let nums: String = zone_text[1..]
                .chars()
                .filter(|c| c.is_ascii_digit())
                .collect();
            let hh = nums.get(0..2).unwrap_or("00");
            let mm = nums.get(2..4).unwrap_or("00");
            format!("{sign}{hh}:{mm}")
        }
        _ => String::new(),
    };
    format!("{date}{zone}")
}

/// 내용 스트림용 숫자 표기입니다(소수 셋째 자리까지, 뒤쪽 0 제거).
pub(super) fn num(v: f32) -> String {
    let text = format!("{:.3}", v);
    let text = text.trim_end_matches('0').trim_end_matches('.');
    if text == "-0" || text.is_empty() {
        "0".to_owned()
    } else {
        text.to_owned()
    }
}

/// 0~255 색 성분을 내용 스트림 색 값(0~1)으로 바꿉니다.
pub(super) fn unit(c: u8) -> String {
    num(c as f32 / 255.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ISO 8601 과 PDF 날짜가 서로 바뀌는지 확인합니다.
    #[test]
    fn dates_convert_both_ways() {
        assert_eq!(
            iso_to_pdf_date("2026-12-24T10:30:05.123Z").as_deref(),
            Some("D:20261224103005Z")
        );
        assert_eq!(
            iso_to_pdf_date("2026-12-24T10:30:05+09:00").as_deref(),
            Some("D:20261224103005+09'00'")
        );
        assert_eq!(iso_to_pdf_date("어제"), None);
        assert_eq!(
            pdf_date_to_iso("D:20261224103005+09'00'"),
            "2026-12-24T10:30:05+09:00"
        );
        assert_eq!(
            pdf_date_to_iso("D:20261224011536Z00'00'"),
            "2026-12-24T01:15:36Z"
        );
        assert_eq!(pdf_date_to_iso("D:2026"), "2026-01-01T00:00:00");
        assert_eq!(pdf_date_to_iso("garbage"), "");
    }

    /// 색·숫자 표기와 사용자 키 값이 왕복하는지 확인합니다.
    #[test]
    fn values_round_trip() {
        assert_eq!(parse_hex("#FF8000"), [255, 128, 0]);
        assert_eq!(parse_hex("oops"), [0, 0, 0]);
        assert_eq!(to_hex([255, 128, 0, 10]), "#ff8000");
        assert_eq!(num(1.0), "1");
        assert_eq!(num(0.1234), "0.123");
        assert_eq!(num(-0.0001), "0");
        let a = PdfPoint {
            x: 10.123_457,
            y: -3.5,
        };
        let b = PdfPoint { x: 600.0, y: 1e-3 };
        assert_eq!(parse_geom(&geom_text(a, b)), Some([a, b]));
        for kind in [
            AnnotKind::Highlight,
            AnnotKind::Underline,
            AnnotKind::Strikeout,
            AnnotKind::AreaHighlight,
            AnnotKind::FreeText,
            AnnotKind::Square,
            AnnotKind::Circle,
            AnnotKind::Line,
            AnnotKind::Arrow,
            AnnotKind::Ink,
            AnnotKind::Marker,
            AnnotKind::Note,
        ] {
            assert_eq!(parse_kind(kind_name(kind)), Some(kind));
            // 프런트 JSON 이름과 같아야 합니다.
            assert_eq!(
                serde_json::to_string(&kind).unwrap(),
                format!("\"{}\"", kind_name(kind))
            );
        }
    }
}
