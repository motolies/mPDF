//! 쪽의 주석을 `Annotation` 으로 읽고, 보기용 핸들에서 우리 주석을 숨깁니다.

use std::collections::HashSet;
use std::os::raw::c_int;

use pdfium_render::prelude::{FPDF_PAGE, PdfiumLibraryBindings};

use crate::types::{AnnotKind, AnnotStyle, Annotation, PdfPoint, PdfRect};

use super::ffi::{self, Annot};
use super::keys;

/// 남의 주석을 목록에서 뺄지, 어떤 종류로 보여 줄지 정합니다.
///
/// - 뺌: Popup(다른 주석에 딸린 창이라 따로 보이면 중복), Link(탐색용 영역. 책 PDF 에 수백 개가
///   있어 주석 목록을 덮음), Widget·XFA Widget(양식 필드, 스펙 4.5 비목표).
/// - Squiggly → 밑줄, Polygon·PolyLine → 펜(꼭짓점을 획으로), Text → 메모.
/// - 그 밖의 종류(Stamp, Caret, FileAttachment, Sound, Redact, Watermark 등)는 `/Rect` 상자가
///   유일한 공통 위치 정보라 사각형으로 보여 줍니다.
pub(super) fn foreign_kind(subtype: c_int) -> Option<AnnotKind> {
    Some(match subtype {
        ffi::SUBTYPE_POPUP | ffi::SUBTYPE_LINK | ffi::SUBTYPE_WIDGET | ffi::SUBTYPE_XFAWIDGET => {
            return None;
        }
        ffi::SUBTYPE_HIGHLIGHT => AnnotKind::Highlight,
        ffi::SUBTYPE_UNDERLINE | ffi::SUBTYPE_SQUIGGLY => AnnotKind::Underline,
        ffi::SUBTYPE_STRIKEOUT => AnnotKind::Strikeout,
        ffi::SUBTYPE_FREETEXT => AnnotKind::FreeText,
        ffi::SUBTYPE_SQUARE => AnnotKind::Square,
        ffi::SUBTYPE_CIRCLE => AnnotKind::Circle,
        ffi::SUBTYPE_LINE => AnnotKind::Line,
        ffi::SUBTYPE_INK | ffi::SUBTYPE_POLYGON | ffi::SUBTYPE_POLYLINE => AnnotKind::Ink,
        ffi::SUBTYPE_TEXT => AnnotKind::Note,
        _ => AnnotKind::Square,
    })
}

/// `/NM` 과 알아볼 수 있는 `/MPDFKind` 가 모두 있으면 우리 주석의 (id, 종류)입니다.
pub(super) fn ours(a: &Annot<'_>) -> Option<(String, AnnotKind)> {
    let id = a.get_str(keys::NM)?;
    let kind = keys::parse_kind(&a.get_str(keys::KIND)?)?;
    Some((id, kind))
}

/// 남의 주석의 id 입니다. 문서 전체에서 겹치지 않도록 항상 쪽 번호를 넣습니다.
///
/// 다른 프로그램의 `/NM` 은 쪽 안에서만 고유한 경우가 많습니다(쪽마다 같은 이름을 다시 씀). 그대로 id 로 쓰면
/// 여러 쪽의 주석이 같은 id 를 가져 목록·선택이 섞입니다. `/NM` 이 없거나 같은 쪽에서 이미 나왔으면 순번을 씁니다.
/// 순번 id 는 숫자만, `/NM` id 는 `nm-` 을 앞에 붙이므로 서로 겹치지 않습니다.
pub(super) fn foreign_id(
    page_index: u32,
    ordinal: u32,
    nm: Option<String>,
    seen_ids: &HashSet<String>,
) -> String {
    nm.filter(|nm| !nm.is_empty())
        .map(|nm| format!("foreign-{page_index}-nm-{nm}"))
        .filter(|id| !seen_ids.contains(id))
        .unwrap_or_else(|| format!("foreign-{page_index}-{ordinal}"))
}

/// 한 쪽의 주석을 모두 읽습니다.
pub(super) fn read_page(
    b: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    page_index: u32,
) -> Vec<Annotation> {
    let mut out = Vec::new();
    let mut seen_ids = HashSet::new();
    // 남의 주석 순번은 우리 주석을 세지 않으므로, 우리 주석을 더하거나 지워도 바뀌지 않습니다.
    let mut foreign_ordinal = 0u32;
    for index in 0..ffi::count(b, page) {
        let Some(a) = ffi::get(b, page, index) else {
            continue;
        };
        // 같은 /NM 이 두 번 나오면(다른 프로그램이 복제) 뒤의 것은 남의 주석으로 다룹니다.
        if let Some((id, kind)) = ours(&a)
            && seen_ids.insert(id.clone())
        {
            out.push(read_ours(&a, id, kind, page_index));
            continue;
        }
        let ordinal = foreign_ordinal;
        foreign_ordinal += 1;
        let Some(kind) = foreign_kind(a.subtype()) else {
            continue;
        };
        let mut annotation = read_foreign(&a, kind, page_index);
        annotation.id = foreign_id(page_index, ordinal, a.get_str(keys::NM), &seen_ids);
        seen_ids.insert(annotation.id.clone());
        out.push(annotation);
    }
    out
}

/// 우리 주석을 저장 때 넣은 키에서 복원합니다. 사용자 키가 없거나 깨졌으면 표준 키로 짐작합니다.
fn read_ours(a: &Annot<'_>, id: String, kind: AnnotKind, page: u32) -> Annotation {
    let style = a
        .get_str(keys::STYLE)
        .and_then(|json| keys::parse_style(&json))
        .unwrap_or_else(|| guess_style(a, kind));
    let contents = a.get_str(keys::CONTENTS).unwrap_or_default();
    let modified = a
        .get_str(keys::MODIFIED)
        .or_else(|| a.get_str(keys::M).map(|m| keys::pdf_date_to_iso(&m)))
        .unwrap_or_default();
    let stored_rect = a.get_str(keys::RECT).and_then(|t| keys::parse_rect(&t));
    let rect = stored_rect.or_else(|| a.rect()).unwrap_or(ZERO_RECT);

    let mut annotation = blank(id, page, kind, rect, style, contents, modified, false);
    match kind {
        AnnotKind::Highlight | AnnotKind::Underline | AnnotKind::Strikeout => {
            annotation.quads = a.quads()
        }
        // Ink 로 기록해 쿼드포인트가 없습니다. 사각형 하나가 곧 위치입니다.
        AnnotKind::AreaHighlight => annotation.quads = vec![rect],
        AnnotKind::Line | AnnotKind::Arrow => {
            annotation.points = match a.get_str(keys::GEOM).and_then(|t| keys::parse_geom(&t)) {
                Some(ends) => vec![ends.to_vec()],
                // 사용자 키가 없으면 첫 잉크 획(본선)을 씁니다.
                None => a.ink_strokes().into_iter().take(1).collect(),
            };
        }
        AnnotKind::Ink | AnnotKind::Marker => annotation.points = a.ink_strokes(),
        AnnotKind::FreeText => {
            annotation.text_lines = a
                .get_str(keys::LINES)
                .and_then(|json| keys::parse_lines(&json))
                .unwrap_or_else(|| annotation.contents.lines().map(str::to_owned).collect());
        }
        AnnotKind::Square | AnnotKind::Circle | AnnotKind::Note => {}
    }
    if let Some(seal) = a.get_str(keys::SEAL).and_then(|t| keys::parse_seal(&t)) {
        apply_external_changes(a, &seal, &mut annotation);
    }
    annotation
}

/// 좌표 비교 허용 오차(pt)입니다. PDFKit 은 손대지 않은 주석의 실수도 1e-4 수준으로 다시 씁니다.
const SEAL_EPS: f32 = 0.01;

/// 봉인과 현재 표준 키를 대조한 결과입니다. 참이면 다른 프로그램이 그 필드를 바꾼 것입니다.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Changes {
    pub(super) rect: bool,
    pub(super) appearance: bool,
    pub(super) alpha: bool,
    pub(super) border: bool,
    pub(super) contents: bool,
    pub(super) m: bool,
}

impl Changes {
    /// 주석의 현재 표준 키를 봉인과 대조합니다.
    pub(super) fn detect(a: &Annot<'_>, seal: &keys::Seal) -> Self {
        let sealed_rect = rect_of(seal.rect);
        let border = a.border();
        Self {
            rect: a.rect().is_some_and(|r| !rect_close(r, sealed_rect)),
            appearance: keys::fnv1a(&a.appearance_text()) != seal.ap,
            alpha: a
                .get_number("CA")
                .map(keys::alpha_byte)
                .is_some_and(|v| v != seal.alpha),
            border: match (border, seal.border) {
                (Some(now), Some(then)) => (now - then).abs() > SEAL_EPS,
                (Some(_), None) => true,
                _ => false,
            },
            contents: keys::fnv1a(&a.get_str(keys::CONTENTS).unwrap_or_default()) != seal.contents,
            m: a.get_str(keys::M).unwrap_or_default() != seal.m,
        }
    }

    /// 바뀐 필드가 하나도 없으면 true 입니다.
    pub(super) fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// 바뀐 필드 이름 목록입니다(시험·진단용).
    #[cfg(test)]
    pub(super) fn names(&self) -> Vec<&'static str> {
        [
            (self.rect, "rect"),
            (self.appearance, "appearance"),
            (self.alpha, "alpha"),
            (self.border, "border"),
            (self.contents, "contents"),
            (self.m, "m"),
        ]
        .into_iter()
        .filter_map(|(on, name)| on.then_some(name))
        .collect()
    }
}

/// 쪽의 우리 주석마다 다른 프로그램이 바꾼 필드 이름을 돌려줍니다(봉인이 없으면 빼고, 시험·진단용).
#[cfg(test)]
pub(super) fn external_changes(
    b: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
) -> Vec<(String, Vec<&'static str>)> {
    (0..ffi::count(b, page))
        .filter_map(|index| ffi::get(b, page, index))
        .filter_map(|a| {
            let (id, _) = ours(&a)?;
            let seal = keys::parse_seal(&a.get_str(keys::SEAL)?)?;
            Some((id, Changes::detect(&a, &seal).names()))
        })
        .collect()
}

/// 두 사각형이 허용 오차 안에서 같은지 확인합니다.
fn rect_close(a: PdfRect, b: PdfRect) -> bool {
    (a.left - b.left).abs() <= SEAL_EPS
        && (a.bottom - b.bottom).abs() <= SEAL_EPS
        && (a.right - b.right).abs() <= SEAL_EPS
        && (a.top - b.top).abs() <= SEAL_EPS
}

/// `[l, b, r, t]` 를 사각형으로 바꿉니다.
fn rect_of(v: [f32; 4]) -> PdfRect {
    PdfRect {
        left: v[0],
        bottom: v[1],
        right: v[2],
        top: v[3],
    }
}

/// 점을 사각형 `from` 기준 위치에서 사각형 `to` 의 같은 상대 위치로 옮깁니다(이동·크기 조절).
fn map_point(p: PdfPoint, from: PdfRect, to: PdfRect) -> PdfPoint {
    let scale = |a0: f32, a1: f32, b0: f32, b1: f32, v: f32| {
        let span = a1 - a0;
        if span.abs() < f32::EPSILON {
            v - a0 + b0
        } else {
            b0 + (v - a0) * (b1 - b0) / span
        }
    };
    PdfPoint {
        x: scale(from.left, from.right, to.left, to.right, p.x),
        y: scale(from.bottom, from.top, to.bottom, to.top, p.y),
    }
}

/// 다른 프로그램이 우리 주석을 고쳤으면 바뀐 필드만 표준 키에서 다시 읽습니다.
///
/// 기록할 때 남긴 봉인(`/MPDFSeal`)과 현재 표준 키를 대조합니다.
/// - `/Rect` 가 바뀜(이동·크기 조절): 사각형 계열은 이미 `/Rect` 를 읽습니다. 선·화살표·펜·자유 형광펜은
///   `/InkList` 가 기록 때 그대로면(PDFKit) 기록한 점을 옛 `/Rect` → 새 `/Rect` 로 옮기고,
///   `/InkList` 도 바뀌었으면 그 값을 씁니다(선·화살표는 첫 획의 양 끝). `rect` 는 점의 경계입니다.
///   영역 형광펜은 `/InkList` 가 바뀌었으면 그 경계를, 그대로면 새 `/Rect` 를 `rect`·`quads` 로 씁니다.
/// - 외형이 바뀜: 색을 외형에서 읽습니다(PDFium 은 외형이 있으면 `/C` 를 읽지 못합니다).
///   형광펜·메모는 채움(영역 형광펜은 채움이 없으면 선), 텍스트 박스는 글자, 그 밖은 선 색이고, 사각형·타원은 채움 색도 다시 읽습니다.
/// - `/CA`·`/Border` 가 바뀜: 불투명도·선 굵기를 그 값으로 바꿉니다.
/// - `/Contents` 가 바뀜: 텍스트 박스 줄 목록을 내용의 줄바꿈으로 다시 나눕니다.
/// - `/M` 이 바뀜: 수정 시각을 `/M` 으로 바꿉니다(PDFKit 은 `/M` 을 갱신하지 않습니다).
///
/// 종류(`/MPDFKind`)와 표준 키로 정할 수 없는 값(글꼴 크기, 텍스트 박스의 채움·굵기 등)은 그대로 둡니다.
fn apply_external_changes(a: &Annot<'_>, seal: &keys::Seal, ann: &mut Annotation) {
    let sealed_rect = rect_of(seal.rect);
    let current_rect = a.rect().unwrap_or(sealed_rect);
    let alpha = a.get_number("CA").map(keys::alpha_byte);
    let border = a.border();
    let m = a.get_str(keys::M).unwrap_or_default();
    let changed = Changes::detect(a, seal);
    if changed.is_empty() {
        return;
    }
    let Changes {
        rect: rect_changed,
        appearance: ap_changed,
        alpha: alpha_changed,
        border: border_changed,
        contents: contents_changed,
        m: m_changed,
    } = changed;

    if rect_changed {
        let ink = a.ink_strokes();
        let ink_bounds = keys::points_bounds(&ink);
        let ink_untouched = match (ink_bounds, seal.ink) {
            (Some(now), Some(then)) => rect_close(now, rect_of(then)),
            _ => true,
        };
        match ann.kind {
            AnnotKind::Line | AnnotKind::Arrow | AnnotKind::Ink | AnnotKind::Marker => {
                ann.points = if ink_untouched {
                    ann.points
                        .iter()
                        .map(|s| {
                            s.iter()
                                .map(|p| map_point(*p, sealed_rect, current_rect))
                                .collect()
                        })
                        .collect()
                } else if matches!(ann.kind, AnnotKind::Ink | AnnotKind::Marker) {
                    ink
                } else {
                    ink.into_iter()
                        .next()
                        .filter(|s| s.len() >= 2)
                        .map(|s| vec![vec![s[0], s[s.len() - 1]]])
                        .unwrap_or_else(|| ann.points.clone())
                };
                if let Some(bounds) = keys::points_bounds(&ann.points) {
                    ann.rect = bounds;
                }
            }
            AnnotKind::AreaHighlight => {
                ann.rect = match ink_bounds {
                    Some(bounds) if !ink_untouched => bounds,
                    _ => current_rect,
                };
                ann.quads = vec![ann.rect];
            }
            _ => ann.rect = current_rect,
        }
    }
    if ap_changed {
        let paint = a.appearance_paint();
        let color = match ann.kind {
            AnnotKind::Highlight | AnnotKind::Note => paint.fill,
            // PDFKit 은 Ink 의 색을 바꾸면 채움을 버리고 `/InkList` 둘레만 새 색으로 긋습니다.
            AnnotKind::AreaHighlight => paint.fill.or(paint.stroke),
            AnnotKind::FreeText => paint.text,
            _ => paint.stroke,
        };
        if let Some(c) = color {
            ann.style.color = keys::to_hex(c);
        }
        if matches!(
            ann.kind,
            AnnotKind::Square | AnnotKind::Circle | AnnotKind::FreeText
        ) {
            ann.style.fill_color = paint.fill.map(keys::to_hex);
        }
    }
    if alpha_changed {
        // 불투명한 주석은 /CA 를 254/255 로 기록합니다(write.rs). 그 이상은 1 로 봅니다.
        ann.style.opacity = match alpha {
            Some(v) if v >= 254 => 1.0,
            Some(v) => f32::from(v) / 255.0,
            None => ann.style.opacity,
        };
    }
    if border_changed && let Some(width) = border {
        ann.style.stroke_width = width;
    }
    if contents_changed && ann.kind == AnnotKind::FreeText {
        ann.text_lines = ann.contents.lines().map(str::to_owned).collect();
    }
    if m_changed && !m.is_empty() {
        ann.modified = keys::pdf_date_to_iso(&m);
    }
}

/// 남의 주석을 읽습니다. 모양은 표준 키, 없으면 외형 스트림 경로에서 짐작합니다.
fn read_foreign(a: &Annot<'_>, kind: AnnotKind, page: u32) -> Annotation {
    let style = guess_style(a, kind);
    let contents = a.get_str(keys::CONTENTS).unwrap_or_default();
    let modified = a
        .get_str(keys::M)
        .map(|m| keys::pdf_date_to_iso(&m))
        .unwrap_or_default();
    let rect = a.rect().unwrap_or(ZERO_RECT);
    let subtype = a.subtype();
    let mut annotation = blank(
        String::new(),
        page,
        kind,
        rect,
        style,
        contents,
        modified,
        true,
    );
    match subtype {
        ffi::SUBTYPE_HIGHLIGHT
        | ffi::SUBTYPE_UNDERLINE
        | ffi::SUBTYPE_SQUIGGLY
        | ffi::SUBTYPE_STRIKEOUT => annotation.quads = a.quads(),
        ffi::SUBTYPE_INK => annotation.points = a.ink_strokes(),
        ffi::SUBTYPE_LINE => {
            annotation.points = a.line().map(|l| vec![l.to_vec()]).unwrap_or_default()
        }
        ffi::SUBTYPE_POLYLINE => annotation.points = vec![a.vertices()],
        ffi::SUBTYPE_POLYGON => {
            let mut v = a.vertices();
            if let Some(first) = v.first().copied() {
                v.push(first);
            }
            annotation.points = vec![v];
        }
        ffi::SUBTYPE_FREETEXT => {
            annotation.text_lines = annotation.contents.lines().map(str::to_owned).collect();
        }
        _ => {}
    }
    annotation
}

const ZERO_RECT: PdfRect = PdfRect {
    left: 0.0,
    bottom: 0.0,
    right: 0.0,
    top: 0.0,
};

/// 위치 배열이 비어 있는 주석 값을 만듭니다.
#[allow(clippy::too_many_arguments)]
fn blank(
    id: String,
    page: u32,
    kind: AnnotKind,
    rect: PdfRect,
    style: AnnotStyle,
    contents: String,
    modified: String,
    foreign: bool,
) -> Annotation {
    Annotation {
        id,
        page,
        kind,
        rect,
        quads: Vec::new(),
        points: Vec::<Vec<PdfPoint>>::new(),
        style,
        contents,
        text_lines: Vec::new(),
        modified,
        foreign,
    }
}

/// 표준 키와 외형 스트림으로 모양을 짐작합니다.
///
/// 색: `/C`(외형이 없을 때만 읽힘) → 외형 경로 색(형광펜은 채움, 그 밖은 선 먼저) → 기본색.
/// 선 굵기: `/Border` → 외형 경로 선 굵기 → 1. `/BS /W` 는 PDFium 공개 API 로 읽을 수 없습니다.
fn guess_style(a: &Annot<'_>, kind: AnnotKind) -> AnnotStyle {
    let paint = if a.has_appearance() {
        a.appearance_paint()
    } else {
        ffi::ApPaint::default()
    };
    let fill_first = matches!(kind, AnnotKind::Highlight | AnnotKind::AreaHighlight);
    let painted = if fill_first {
        paint.fill.or(paint.stroke)
    } else {
        paint.stroke.or(paint.fill)
    };
    let color = a
        .stroke_color()
        .or(painted)
        .map(keys::to_hex)
        .unwrap_or_else(|| {
            if fill_first {
                "#ffff00".to_owned()
            } else {
                "#000000".to_owned()
            }
        });
    let fill_color = match kind {
        AnnotKind::Square | AnnotKind::Circle => a
            .interior_color()
            .or(if paint.stroke.is_some() {
                paint.fill
            } else {
                None
            })
            .map(keys::to_hex),
        _ => None,
    };
    let font_size = if kind == AnnotKind::FreeText {
        a.get_str("DA")
            .and_then(|da| da_font_size(&da))
            .unwrap_or(12.0)
    } else {
        0.0
    };
    AnnotStyle {
        color,
        fill_color,
        opacity: a.get_number("CA").unwrap_or(1.0),
        stroke_width: a.border().or(paint.stroke_width).unwrap_or(1.0),
        font_size,
    }
}

/// `/DA`(예: `/Helv 12 Tf 0 g`)에서 글꼴 크기를 읽습니다. PDFKit 처럼 이름 객체로 저장해 `#20`
/// 으로 이어진 값도 받아들입니다.
fn da_font_size(da: &str) -> Option<f32> {
    let text = da.replace("#20", " ");
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let tf = tokens.iter().position(|t| *t == "Tf")?;
    tokens.get(tf.checked_sub(1)?)?.parse().ok()
}

/// 보기용 핸들의 쪽에서 우리 주석에 숨김 플래그를 켭니다. 이미 숨긴 것도 셉니다.
///
/// 숨김 플래그(`/F` 2번 비트)를 켠 주석은 PDFium 주석 포함 렌더에서 그려지지 않고, 외형이 없어도
/// 렌더 때 외형을 만들지 않습니다(M2 실험). 주석을 지우지 않으므로 같은 쪽에 여러 번 불러도 됩니다.
pub(super) fn hide_native(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) -> u32 {
    let mut hidden = 0;
    for index in 0..ffi::count(b, page) {
        let Some(a) = ffi::get(b, page, index) else {
            continue;
        };
        if ours(&a).is_none() {
            continue;
        }
        let flags = a.flags();
        if flags & ffi::FLAG_HIDDEN != 0 || a.set_flags(flags | ffi::FLAG_HIDDEN) {
            hidden += 1;
        }
    }
    hidden
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `/DA` 글꼴 크기를 문자열·이름 표기 모두에서 읽는지 확인합니다.
    #[test]
    fn reads_font_size_from_da() {
        assert_eq!(da_font_size("/Helv 12 Tf 0 g"), Some(12.0));
        assert_eq!(
            da_font_size("AppleSDGothicNeo-Regular#2014#20Tf#201.000#200.259#200.271#20rg"),
            Some(14.0)
        );
        assert_eq!(da_font_size("0 g"), None);
    }

    /// 목록에서 빼는 종류와 가장 가까운 종류 대응을 확인합니다.
    #[test]
    fn foreign_ids_are_unique_across_pages() {
        let none = HashSet::new();
        // 쪽마다 같은 /NM 을 다시 쓰는 프로그램의 주석도 쪽이 다르면 id 가 다릅니다.
        let first = foreign_id(0, 0, Some("fitz-A0".into()), &none);
        let second = foreign_id(1, 0, Some("fitz-A0".into()), &none);
        assert_eq!(first, "foreign-0-nm-fitz-A0");
        assert_ne!(first, second);
        // /NM 이 없거나 비었거나 같은 쪽에서 이미 나왔으면 순번을 씁니다.
        assert_eq!(foreign_id(2, 3, None, &none), "foreign-2-3");
        assert_eq!(foreign_id(2, 3, Some(String::new()), &none), "foreign-2-3");
        let seen = HashSet::from([first.clone()]);
        assert_eq!(
            foreign_id(0, 4, Some("fitz-A0".into()), &seen),
            "foreign-0-4"
        );
        // 숫자뿐인 /NM 도 순번 id 와 겹치지 않습니다.
        assert_ne!(foreign_id(0, 9, Some("1".into()), &none), "foreign-0-1");
    }

    #[test]
    fn maps_foreign_subtypes() {
        assert_eq!(foreign_kind(ffi::SUBTYPE_POPUP), None);
        assert_eq!(foreign_kind(ffi::SUBTYPE_LINK), None);
        assert_eq!(
            foreign_kind(ffi::SUBTYPE_SQUIGGLY),
            Some(AnnotKind::Underline)
        );
        assert_eq!(foreign_kind(ffi::SUBTYPE_POLYGON), Some(AnnotKind::Ink));
        assert_eq!(foreign_kind(ffi::SUBTYPE_STAMP), Some(AnnotKind::Square));
        assert_eq!(foreign_kind(ffi::SUBTYPE_TEXT), Some(AnnotKind::Note));
    }
}
