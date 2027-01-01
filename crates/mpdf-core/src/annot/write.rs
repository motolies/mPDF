//! 저장 전용 핸들에 주석 연산을 기록합니다.
//!
//! 절차(쪽마다):
//! 1. 남의 주석 상태(외형 유무, `/Rect`)를 기록합니다.
//! 2. 지울 주석과 다시 쓸 주석의 기존 객체를 `/NM` 으로 찾아 지웁니다(우리 주석만).
//! 3. 새 주석을 만들고 표준 키 → 사용자 키 → 외형 순서로 씁니다. 외형이 생긴 뒤에는 PDFium 이
//!    색 쓰기를 거부하고, `FPDFAnnot_SetBorder` 는 외형을 지우기 때문입니다.
//!    자유·영역 형광펜은 곱하기 혼합 경로 객체를 넣어 외형을 만듭니다(`write_marker`, `write_area_highlight`,
//!    렌더하지 않음).
//! 4. 글줄 형광펜이 있으면 그 외형은 PDFium 생성기에 맡깁니다(곱하기 혼합 `/BM /Multiply`).
//!    외형이 없는 다른 주석을 잠시 숨기고 8×8 렌더한 뒤 플래그를 되돌립니다.
//!    숨긴 주석에는 PDFium 이 외형을 만들지 않습니다(M2 실험). 숨길 수 없는 경우는
//!    `generate_highlight_aps` 를 봅니다.
//! 5. 남의 주석이 1에서 기록한 상태와 다르면 되돌립니다. 4 의 숨김 때문에 바뀔 일이 없어야 하지만,
//!    PDFium 이 다른 경로로 외형을 끼워 넣는 경우에 대비한 안전장치입니다.

use std::collections::{BTreeMap, HashSet};
use std::os::raw::c_int;

use pdfium_render::prelude::{FPDF_DOCUMENT, FPDF_PAGE, FPDF_PAGEOBJECT, PdfiumLibraryBindings};

use crate::CoreError;
use crate::types::{AnnotKind, AnnotOp, Annotation, PdfPoint, PdfRect};

use super::appearance;
use super::ffi::{self, Annot};
use super::font::{self, LoadedFont};
use super::geometry;
use super::keys;
use super::read;

/// 같은 id 의 연산을 합친 최종 동작입니다. 연산 목록을 빌려 씁니다.
#[derive(Debug, Clone, Copy)]
enum Final<'o> {
    /// 새로 쓰거나 바꿉니다. `must_exist` 이면 파일에 이미 있을 때만 바꿉니다(`Update`).
    Upsert {
        annotation: &'o Annotation,
        must_exist: bool,
    },
    /// 지웁니다.
    Delete { id: &'o str, page: u32 },
}

impl Final<'_> {
    /// 동작이 걸린 쪽입니다.
    fn page(&self) -> u32 {
        match self {
            Final::Upsert { annotation, .. } => annotation.page,
            Final::Delete { page, .. } => *page,
        }
    }
}

/// 연산 목록을 id 별 마지막 동작으로 합칩니다. 처음 나온 순서를 유지합니다.
///
/// - 만들고(Create) 지운(Delete) 주석은 파일에 있던 것이 아니므로 지우기만 남습니다
///   (파일에 없으면 아무 일도 하지 않습니다).
/// - Create 뒤 Update 는 만들기로, Update 뒤 Update 는 마지막 값으로 합칩니다.
/// - 쪽을 옮기는 Update 는 지원하지 않습니다. 프런트는 옛 쪽 Delete + 새 쪽 Create 로 보냅니다.
fn compact(ops: &[AnnotOp]) -> Vec<Final<'_>> {
    let mut order: Vec<&str> = Vec::new();
    let mut state: BTreeMap<&str, Final<'_>> = BTreeMap::new();
    for op in ops {
        let (id, next) = match op {
            AnnotOp::Create { annotation } | AnnotOp::Update { annotation } => {
                // Create 는 새로 쓰고, Update 는 파일에 있을 때만 바꿉니다. 앞선 동작이
                // 이 묶음 안에서 만든 것이면 그 성격(must_exist)을 이어받습니다.
                let is_update = matches!(op, AnnotOp::Update { .. });
                let must_exist = match state.get(annotation.id.as_str()) {
                    Some(Final::Upsert { must_exist, .. }) => *must_exist,
                    _ => is_update,
                };
                (
                    annotation.id.as_str(),
                    Final::Upsert {
                        annotation,
                        must_exist,
                    },
                )
            }
            AnnotOp::Delete { id, page } => (id.as_str(), Final::Delete { id, page: *page }),
        };
        if !state.contains_key(id) {
            order.push(id);
        }
        state.insert(id, next);
    }
    order
        .into_iter()
        .filter_map(|id| state.remove(id))
        .collect()
}

/// 저장 전용 핸들에 연산을 적용하고 실제로 바뀐 주석 수를 돌려줍니다.
pub(super) fn apply_ops(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    ops: &[AnnotOp],
) -> Result<u32, CoreError> {
    let page_count = ffi::page_count(b, doc);
    let mut by_page: BTreeMap<u32, Vec<Final<'_>>> = BTreeMap::new();
    for action in compact(ops) {
        // 남의 주석 값으로 만든 연산과 없는 쪽을 가리키는 연산은 건너뜁니다.
        if matches!(action, Final::Upsert { annotation, .. } if annotation.foreign) {
            continue;
        }
        if action.page() >= page_count {
            continue;
        }
        by_page.entry(action.page()).or_default().push(action);
    }

    let mut font: Option<LoadedFont> = None;
    let mut changed = 0;
    for (page_index, actions) in by_page {
        let page = ffi::load_page(b, doc, page_index).ok_or(CoreError::PageOutOfRange {
            page: page_index,
            page_count,
        })?;
        let before = snapshot_foreign(b, page.h);
        let mut pending: Vec<&Annotation> = Vec::new();
        for action in &actions {
            let (n, needs_generated) = apply_one(b, doc, page.h, action, &mut font)?;
            changed += n;
            if let (Some(a), Final::Upsert { annotation, .. }) = (needs_generated, action) {
                debug_assert!(std::ptr::eq(a, *annotation));
                pending.push(a);
            }
        }
        generate_highlight_aps(b, page.h, &pending)?;
        restore_foreign(b, page.h, &before);
    }
    Ok(changed)
}

/// 동작 하나를 적용하고 (바뀐 주석 수 0 또는 1, 외형을 PDFium 생성기에 맡길 형광펜)을 돌려줍니다.
fn apply_one<'o>(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    action: &Final<'o>,
    font: &mut Option<LoadedFont>,
) -> Result<(u32, Option<&'o Annotation>), CoreError> {
    match *action {
        Final::Delete { id, .. } => Ok((remove_ours(b, page, id) as u32, None)),
        Final::Upsert {
            annotation,
            must_exist,
        } => {
            validate(annotation)?;
            let existed = remove_ours(b, page, &annotation.id);
            if must_exist && !existed {
                return Ok((0, None));
            }
            let needs_generated = write_annotation(b, doc, page, annotation, font)?;
            Ok((1, needs_generated.then_some(annotation)))
        }
    }
}

/// 외형 없이 기록한 형광펜의 외형을 PDFium 생성기로 만듭니다(곱하기 혼합).
///
/// 외형이 없고 PDFium 이 외형을 만드는 종류인 다른 주석은 잠시 숨겨 PDFium 이 손대지 못하게 하고,
/// 8×8 렌더 뒤 플래그를 원래 값으로 되돌립니다. 그런 주석 중 `/F` 키가 아예 없는 것이 있으면, 숨기는 순간 그 주석에 키가 생기므로
/// 렌더하지 않습니다. 이때와 생성이 실패한 형광펜은 직접 만든 외형(혼합 Normal)으로 대신합니다.
///
/// 알려진 한계(M2 채택 판단, 실제 526MB 스캔 책 실측):
/// - (a) 형광펜이 있는 쪽마다 저장이 약 30~45ms 더 듭니다(쪽 렌더 비용). 한 번에 형광펜 쪽이
///   20~30쪽을 넘으면 저장이 1초를 넘을 수 있습니다. 10쪽은 약 440ms 입니다.
/// - (b) 같은 쪽에 외형도 `/F` 도 없는 남의 주석이 있으면 그 쪽의 형광펜만 Normal 혼합으로 쓰여,
///   화면 오버레이(곱하기)와 달라집니다(글자가 형광색 아래로 덮여 보임).
fn generate_highlight_aps(
    b: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    pending: &[&Annotation],
) -> Result<(), CoreError> {
    if pending.is_empty() {
        return Ok(());
    }
    let ids: HashSet<&str> = pending.iter().map(|a| a.id.as_str()).collect();
    let annots: Vec<Annot<'_>> = (0..ffi::count(b, page))
        .filter_map(|index| ffi::get(b, page, index))
        .collect();
    let target_id = |a: &Annot<'_>| {
        read::ours(a)
            .map(|(nm, _)| nm)
            .filter(|nm| ids.contains(nm.as_str()))
    };
    let others: Vec<&Annot<'_>> = annots
        .iter()
        .filter(|a| {
            target_id(a).is_none() && !a.has_appearance() && ffi::pdfium_generates_ap(a.subtype())
        })
        .collect();
    if others.iter().all(|a| a.has_key("F")) {
        let saved: Vec<(&Annot<'_>, c_int)> = others.iter().map(|a| (*a, a.flags())).collect();
        for (a, flags) in &saved {
            if flags & ffi::FLAG_HIDDEN == 0 {
                a.set_flags(flags | ffi::FLAG_HIDDEN);
            }
        }
        ffi::render_tiny(b, page);
        for (a, flags) in &saved {
            if a.flags() != *flags {
                a.set_flags(*flags);
            }
        }
    }
    for a in &annots {
        let Some(id) = target_id(a) else {
            continue;
        };
        if !a.has_appearance() {
            let annotation = pending
                .iter()
                .find(|p| p.id == id)
                .expect("대상 id 는 pending 에서 왔습니다");
            write_own_highlight_ap(a, annotation)?;
        }
        write_seal(a);
    }
    Ok(())
}

/// 형광펜 외형을 직접 씁니다(혼합 Normal). PDFium 생성기를 쓸 수 없을 때의 대안입니다.
fn write_own_highlight_ap(annot: &Annot<'_>, a: &Annotation) -> Result<(), CoreError> {
    let stroke = keys::rgba(&a.style.color, a.style.opacity);
    let translucent = stroke[3] < 255;
    let rgb = [stroke[0], stroke[1], stroke[2]];
    if !translucent {
        // `/Resources` 를 갖추려고 254/255 로 다시 씁니다(write_annotation 의 설명 참고).
        annot.set_stroke_color([rgb[0], rgb[1], rgb[2], 254]);
    }
    if annot.set_appearance(&appearance::highlight(&a.quads, rgb, translucent)) {
        Ok(())
    } else {
        Err(CoreError::InvalidArgument(format!(
            "형광펜 외형을 쓰지 못했습니다: {}",
            a.id
        )))
    }
}

/// 쪽에서 `/NM` 이 같은 우리 주석을 모두 지웁니다. 하나라도 지웠으면 true 입니다.
fn remove_ours(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE, id: &str) -> bool {
    let mut removed = false;
    let mut index = 0;
    while index < ffi::count(b, page) {
        let is_target = ffi::get(b, page, index)
            .and_then(|a| read::ours(&a))
            .is_some_and(|(nm, _)| nm == id);
        if is_target && ffi::remove(b, page, index) {
            removed = true;
        } else {
            index += 1;
        }
    }
    removed
}

/// 남의 주석 하나의 기록 상태입니다.
#[derive(Debug, Clone, Copy, PartialEq)]
struct ForeignState {
    had_appearance: bool,
    rect: Option<PdfRect>,
}

/// 쪽의 남의 주석 상태를 순서대로 기록합니다(우리 주석은 세지 않습니다).
fn snapshot_foreign(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) -> Vec<ForeignState> {
    (0..ffi::count(b, page))
        .filter_map(|index| ffi::get(b, page, index))
        .filter(|a| read::ours(a).is_none())
        .map(|a| ForeignState {
            had_appearance: a.has_appearance(),
            rect: a.rect(),
        })
        .collect()
}

/// 남의 주석이 기록한 상태와 다르면 되돌립니다(끼워 넣어진 외형 제거, `/Rect` 복원).
fn restore_foreign(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE, before: &[ForeignState]) {
    let foreign: Vec<Annot<'_>> = (0..ffi::count(b, page))
        .filter_map(|index| ffi::get(b, page, index))
        .filter(|a| read::ours(a).is_none())
        .collect();
    for (a, state) in foreign.iter().zip(before) {
        if !state.had_appearance && a.has_appearance() {
            a.clear_appearance();
        }
        if let Some(rect) = state.rect
            && a.rect() != Some(rect)
        {
            a.set_rect(rect);
        }
    }
}

/// 종류별로 꼭 있어야 하는 위치 값을 확인합니다.
fn validate(a: &Annotation) -> Result<(), CoreError> {
    let bad = |what: &str| {
        Err(CoreError::InvalidArgument(format!(
            "주석 {} ({}): {what}",
            a.id,
            keys::kind_name(a.kind)
        )))
    };
    if a.id.is_empty() {
        return bad("id 가 비어 있습니다");
    }
    match a.kind {
        AnnotKind::Highlight | AnnotKind::Underline | AnnotKind::Strikeout
            if a.quads.is_empty() =>
        {
            bad("쿼드포인트가 하나 이상 필요합니다")
        }
        AnnotKind::Line | AnnotKind::Arrow if a.points.first().is_none_or(|s| s.len() != 2) => {
            bad("끝점 두 개짜리 획 하나가 필요합니다")
        }
        AnnotKind::Ink | AnnotKind::Marker if a.points.iter().all(|s| s.is_empty()) => {
            bad("획이 하나 이상 필요합니다")
        }
        _ => Ok(()),
    }
}

/// 종류별 PDF 주석 종류 번호입니다(스펙 4.2).
fn subtype_of(kind: AnnotKind) -> c_int {
    match kind {
        AnnotKind::Highlight => ffi::SUBTYPE_HIGHLIGHT,
        AnnotKind::Underline => ffi::SUBTYPE_UNDERLINE,
        AnnotKind::Strikeout => ffi::SUBTYPE_STRIKEOUT,
        AnnotKind::FreeText => ffi::SUBTYPE_STAMP,
        AnnotKind::Square => ffi::SUBTYPE_SQUARE,
        AnnotKind::Circle => ffi::SUBTYPE_CIRCLE,
        AnnotKind::Line
        | AnnotKind::Arrow
        | AnnotKind::Ink
        | AnnotKind::Marker
        | AnnotKind::AreaHighlight => ffi::SUBTYPE_INK,
        AnnotKind::Note => ffi::SUBTYPE_TEXT,
    }
}

/// 사각형의 네 모서리를 돌아 처음 점으로 닫은 획입니다(점 5개).
fn rect_outline(r: PdfRect) -> Vec<PdfPoint> {
    [
        (r.left, r.bottom),
        (r.right, r.bottom),
        (r.right, r.top),
        (r.left, r.top),
        (r.left, r.bottom),
    ]
    .map(|(x, y)| PdfPoint { x, y })
    .to_vec()
}

/// Ink 로 기록하는 종류의 `/InkList` 획입니다(화살표는 화살촉 획이 더해지고, 영역 형광펜은 사각형 둘레입니다).
fn drawn_strokes(a: &Annotation) -> Vec<Vec<PdfPoint>> {
    match a.kind {
        AnnotKind::Line => vec![a.points[0].clone()],
        AnnotKind::Arrow => {
            let (start, end) = (a.points[0][0], a.points[0][1]);
            vec![
                a.points[0].clone(),
                appearance::arrow_head(start, end, a.style.stroke_width),
            ]
        }
        AnnotKind::AreaHighlight => vec![rect_outline(a.rect)],
        _ => a.points.iter().filter(|s| !s.is_empty()).cloned().collect(),
    }
}

/// miter 이음으로 긋는 획(선·화살표·펜)의 `/Rect` 여유(pt)입니다. 꺾인 곳에서 선이
/// 최대 `miter 한계(10) × 굵기 / 2 = 5 × 굵기` 만큼 튀어나오므로 그만큼과 1pt 를 더합니다.
fn miter_stroke_pad(width: f32) -> f32 {
    width.max(0.0) * geometry::PDF_MITER_LIMIT / 2.0 + 1.0
}

/// 획 전체를 감싸고 사방으로 `pad` 만큼 넓힌 사각형입니다(외형이 잘리지 않게).
fn padded_bounds(strokes: &[Vec<PdfPoint>], pad: f32) -> PdfRect {
    let mut r = PdfRect {
        left: f32::MAX,
        bottom: f32::MAX,
        right: f32::MIN,
        top: f32::MIN,
    };
    for p in strokes.iter().flatten() {
        r.left = r.left.min(p.x);
        r.bottom = r.bottom.min(p.y);
        r.right = r.right.max(p.x);
        r.top = r.top.max(p.y);
    }
    PdfRect {
        left: r.left - pad,
        bottom: r.bottom - pad,
        right: r.right + pad,
        top: r.top + pad,
    }
}

/// 주석 하나를 새로 만듭니다. 외형을 PDFium 생성기에 맡겨야 하면(글줄 형광펜) true 입니다.
fn write_annotation(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    a: &Annotation,
    font: &mut Option<LoadedFont>,
) -> Result<bool, CoreError> {
    let annot = ffi::create(b, page, subtype_of(a.kind)).ok_or_else(|| {
        CoreError::InvalidArgument(format!("PDFium 이 주석을 만들지 못했습니다: {}", a.id))
    })?;
    let style = &a.style;
    let stroke = keys::rgba(&style.color, style.opacity);
    let translucent = stroke[3] < 255;
    let rgb = [stroke[0], stroke[1], stroke[2]];
    let fill = style.fill_color.as_deref().map(keys::parse_hex);
    // 형광펜 외형은 PDFium 생성기가 /C·/CA 로 만들므로(항상 /ExtGState 를 붙임) 실제 불투명도를 씁니다.
    // 자유·영역 형광펜도 넣은 경로 객체 때문에 외형에 항상 `/Resources` 가 생겨 같습니다.
    let generated = matches!(
        a.kind,
        AnnotKind::Highlight | AnnotKind::AreaHighlight | AnnotKind::Marker
    );
    // PDFKit(CoreGraphics)은 `/Resources` 가 없는 외형 스트림의 색 연산자를 무시하고 검정으로 그립니다
    // (M2 실험: 빈 /Resources 만 붙여도 정상). `FPDFAnnot_SetAP` 는 `/CA < 1` 일 때만 `/Resources`
    // (`/ExtGState /GS`)를 붙이므로, 불투명한 주석은 `/CA` 를 254/255 로 기록해 리소스를 갖추게 하고
    // 내용에서는 `/GS gs` 를 쓰지 않아 완전 불투명으로 그립니다. 원래 불투명도는 `/MPDFStyle` 에 있습니다.
    let written_alpha = if translucent || generated {
        stroke[3]
    } else {
        254
    };

    // 1) 위치와 표준 키(다른 뷰어용). 외형보다 먼저 씁니다.
    let strokes = drawn_strokes(a);
    let pdf_rect = match a.kind {
        AnnotKind::Line | AnnotKind::Arrow | AnnotKind::Ink => {
            padded_bounds(&strokes, miter_stroke_pad(style.stroke_width))
        }
        AnnotKind::Marker => {
            padded_bounds(&strokes, geometry::round_stroke_pad(style.stroke_width))
        }
        _ => a.rect,
    };
    annot.set_rect(pdf_rect);
    match a.kind {
        AnnotKind::Highlight | AnnotKind::Underline | AnnotKind::Strikeout => {
            for q in &a.quads {
                annot.append_quad(*q);
            }
        }
        AnnotKind::Line
        | AnnotKind::Arrow
        | AnnotKind::Ink
        | AnnotKind::Marker
        | AnnotKind::AreaHighlight => {
            for s in &strokes {
                annot.add_ink_stroke(s);
            }
        }
        _ => {}
    }
    annot.set_stroke_color([rgb[0], rgb[1], rgb[2], written_alpha]);
    if let (AnnotKind::Square | AnnotKind::Circle, Some(f)) = (a.kind, fill) {
        annot.set_interior_color([f[0], f[1], f[2], written_alpha]);
    }
    if matches!(
        a.kind,
        AnnotKind::Square
            | AnnotKind::Circle
            | AnnotKind::Line
            | AnnotKind::Arrow
            | AnnotKind::Ink
            | AnnotKind::Marker
    ) {
        annot.set_border(style.stroke_width.max(0.0));
    } else if a.kind == AnnotKind::AreaHighlight {
        // 채움만 있고 테두리가 없습니다. 키가 없으면 다른 뷰어가 기본 굵기 1 로 볼 수 있어 0 을 씁니다.
        annot.set_border(0.0);
    }
    annot.set_flags(ffi::FLAG_PRINT);

    // 2) 사용자 키(읽을 때 원래 값을 복원).
    annot.set_str(keys::NM, &a.id);
    annot.set_str(keys::KIND, keys::kind_name(a.kind));
    annot.set_str(keys::STYLE, &keys::style_json(style));
    annot.set_str(keys::MODIFIED, &a.modified);
    if let Some(date) = keys::iso_to_pdf_date(&a.modified) {
        annot.set_str(keys::M, &date);
    }
    if !a.contents.is_empty() {
        annot.set_str(keys::CONTENTS, &a.contents);
    }
    match a.kind {
        AnnotKind::Line | AnnotKind::Arrow => {
            annot.set_str(keys::GEOM, &keys::geom_text(a.points[0][0], a.points[0][1]));
            annot.set_str(keys::RECT, &keys::rect_text(a.rect));
        }
        AnnotKind::Ink | AnnotKind::Marker | AnnotKind::AreaHighlight => {
            annot.set_str(keys::RECT, &keys::rect_text(a.rect));
        }
        AnnotKind::FreeText => {
            annot.set_str(keys::LINES, &keys::lines_json(&a.text_lines));
        }
        _ => {}
    }

    // 3) 외형. 글줄 형광펜은 쪽의 모든 연산이 끝난 뒤 generate_highlight_aps 가 만듭니다.
    let width = style.stroke_width;
    let content = match a.kind {
        AnnotKind::Highlight => return Ok(true),
        AnnotKind::Underline => appearance::underline(&a.quads, rgb, translucent),
        AnnotKind::Strikeout => appearance::strikeout(&a.quads, rgb, translucent),
        AnnotKind::Square => appearance::square(a.rect, rgb, fill, width, translucent),
        AnnotKind::Circle => appearance::circle(a.rect, rgb, fill, width, translucent),
        AnnotKind::Line | AnnotKind::Arrow | AnnotKind::Ink => {
            appearance::polylines(&strokes, rgb, width, translucent)
        }
        AnnotKind::Marker => {
            write_marker(b, &annot, a, &strokes)?;
            write_seal(&annot);
            return Ok(false);
        }
        AnnotKind::AreaHighlight => {
            write_area_highlight(b, &annot, a)?;
            write_seal(&annot);
            return Ok(false);
        }
        AnnotKind::Note => appearance::note(a.rect, rgb, translucent),
        AnnotKind::FreeText => {
            write_text_box(b, doc, &annot, a, font)?;
            write_seal(&annot);
            return Ok(false);
        }
    };
    if !annot.set_appearance(&content) {
        return Err(CoreError::InvalidArgument(format!(
            "외형 스트림을 쓰지 못했습니다: {}",
            a.id
        )));
    }
    write_seal(&annot);
    Ok(false)
}

/// 기록을 마친 주석의 표준 키 상태를 `/MPDFSeal` 로 남깁니다(외형이 확정된 뒤에 부릅니다).
///
/// 값은 PDFium 게터로 다시 읽어 만들므로, 읽을 때(`read.rs`) 같은 게터로 얻은 값과 같은 기준으로 비교됩니다.
fn write_seal(annot: &Annot<'_>) {
    let rect = annot.rect().unwrap_or(PdfRect {
        left: 0.0,
        bottom: 0.0,
        right: 0.0,
        top: 0.0,
    });
    let seal = keys::Seal {
        v: 1,
        rect: [rect.left, rect.bottom, rect.right, rect.top],
        ap: keys::fnv1a(&annot.appearance_text()),
        alpha: annot.get_number("CA").map(keys::alpha_byte).unwrap_or(255),
        border: annot.border(),
        contents: keys::fnv1a(&annot.get_str(keys::CONTENTS).unwrap_or_default()),
        m: annot.get_str(keys::M).unwrap_or_default(),
        ink: keys::points_bounds(&annot.ink_strokes()).map(|r| [r.left, r.bottom, r.right, r.top]),
    };
    annot.set_str(keys::SEAL, &keys::seal_json(&seal));
}

/// 자유 형광펜(Ink)의 외형을 획마다 곱하기 혼합 경로 객체 하나로 만듭니다.
///
/// 한 획 안에서 겹친 곳은 한 번만 칠해지고, 획끼리 겹친 곳은 두 번 칠해져 진해집니다(오버레이와 같음).
fn write_marker(
    b: &dyn PdfiumLibraryBindings,
    annot: &Annot<'_>,
    a: &Annotation,
    strokes: &[Vec<PdfPoint>],
) -> Result<(), CoreError> {
    let color = keys::rgba(&a.style.color, a.style.opacity);
    let width = a.style.stroke_width.max(0.0);
    for points in strokes {
        let obj = ffi::new_marker_stroke(b, points, width, color);
        if obj.is_null() || !annot.append_object(obj) {
            ffi::destroy_object(b, obj);
            return Err(CoreError::InvalidArgument(format!(
                "자유 형광펜 외형을 만들지 못했습니다: {}",
                a.id
            )));
        }
    }
    Ok(())
}

/// 영역 형광펜(Ink)의 외형을 곱하기 혼합으로 채운 사각형 객체 하나로 만듭니다.
fn write_area_highlight(
    b: &dyn PdfiumLibraryBindings,
    annot: &Annot<'_>,
    a: &Annotation,
) -> Result<(), CoreError> {
    let color = keys::rgba(&a.style.color, a.style.opacity);
    let obj = ffi::new_area_highlight(b, a.rect, color);
    if obj.is_null() || !annot.append_object(obj) {
        ffi::destroy_object(b, obj);
        return Err(CoreError::InvalidArgument(format!(
            "영역 형광펜 외형을 만들지 못했습니다: {}",
            a.id
        )));
    }
    Ok(())
}

/// 텍스트 박스(Stamp)의 외형을 줄마다 텍스트 객체로 만듭니다.
///
/// 배치 규칙은 프런트 오버레이(`src/annot/text-box.ts`, `render.tsx`)와 같습니다: 글자는 상자 네 변에서
/// `TEXT_BOX_PADDING` 안쪽에 쓰고, i 번째 줄의 기준선은
/// `top - (여백 + (줄 간격 - 글꼴 높이) / 2 + 오름) - i × 줄 간격` 입니다(CSS 반행간 모델,
/// 줄 간격 = 글꼴 크기 × LINE_HEIGHT). 배경색이 있으면 상자 전체를 먼저 채우고 그 위에 글자를 씁니다.
fn write_text_box(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    annot: &Annot<'_>,
    a: &Annotation,
    font: &mut Option<LoadedFont>,
) -> Result<(), CoreError> {
    let style = &a.style;
    let color = keys::rgba(&style.color, style.opacity);
    let mut appended = 0;

    let mut append = |obj: FPDF_PAGEOBJECT| -> Result<(), CoreError> {
        if obj.is_null() {
            return Err(CoreError::InvalidArgument(format!(
                "텍스트 박스 외형 객체를 만들지 못했습니다: {}",
                a.id
            )));
        }
        if !annot.append_object(obj) {
            ffi::destroy_object(b, obj);
            return Err(CoreError::InvalidArgument(format!(
                "텍스트 박스 외형을 만들지 못했습니다: {}",
                a.id
            )));
        }
        appended += 1;
        Ok(())
    };

    if let Some(fill) = &style.fill_color {
        append(ffi::new_text_background(
            b,
            a.rect,
            keys::rgba(fill, style.opacity),
        ))?;
    }

    let has_text = a
        .text_lines
        .iter()
        .any(|l| l.chars().any(|c| !c.is_control()));
    if has_text {
        if font.is_none() {
            *font = Some(LoadedFont::load(&font::locate()?)?);
        }
        let loaded = font.as_ref().expect("방금 불러왔습니다");
        let subset = loaded.subset(&a.text_lines)?;
        let handle =
            ffi::load_cid_font(b, doc, &subset.data, &subset.to_unicode, &subset.cid_to_gid)
                .ok_or_else(|| {
                    CoreError::InvalidArgument(format!(
                        "텍스트 박스 글꼴을 넣지 못했습니다: {}",
                        a.id
                    ))
                })?;
        let size = style.font_size.max(1.0);
        let line_gap = size * geometry::LINE_HEIGHT;
        let first_baseline =
            a.rect.top - geometry::TEXT_BOX_PADDING - size * loaded.baseline_offset();
        for (i, codes) in subset.codes.iter().enumerate() {
            if codes.is_empty() {
                continue;
            }
            let run = ffi::TextRun {
                size,
                codes,
                x: a.rect.left + geometry::TEXT_BOX_PADDING,
                baseline: first_baseline - i as f32 * line_gap,
                color,
            };
            append(ffi::new_text_object(b, doc, handle.h, &run))?;
        }
    }

    // 그릴 글자가 없어도 외형 스트림은 있어야 다른 뷰어가 기본 도장 그림을 그리지 않습니다.
    if appended == 0 && !annot.set_appearance("") {
        return Err(CoreError::InvalidArgument(format!(
            "텍스트 박스 외형을 쓰지 못했습니다: {}",
            a.id
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::AnnotStyle;

    /// 시험용 사각형 주석입니다.
    fn square(id: &str) -> Annotation {
        Annotation {
            id: id.into(),
            page: 0,
            kind: AnnotKind::Square,
            rect: PdfRect {
                left: 0.0,
                bottom: 0.0,
                right: 10.0,
                top: 10.0,
            },
            quads: vec![],
            points: vec![],
            style: AnnotStyle {
                color: "#ff0000".into(),
                fill_color: None,
                opacity: 1.0,
                stroke_width: 1.0,
                font_size: 0.0,
            },
            contents: String::new(),
            text_lines: vec![],
            modified: String::new(),
            foreign: false,
        }
    }

    /// 같은 id 의 연산이 마지막 상태 하나로 합쳐지는지 확인합니다.
    #[test]
    fn compacts_ops_per_id() {
        let mut moved = square("a");
        moved.rect.right = 20.0;
        let ops = vec![
            AnnotOp::Create {
                annotation: square("a"),
            },
            AnnotOp::Update {
                annotation: moved.clone(),
            },
            AnnotOp::Update {
                annotation: square("b"),
            },
            AnnotOp::Create {
                annotation: square("c"),
            },
            AnnotOp::Delete {
                id: "c".into(),
                page: 0,
            },
        ];
        let out = compact(&ops);
        assert_eq!(out.len(), 3);
        assert!(
            matches!(out[0], Final::Upsert { annotation, must_exist: false } if annotation.rect.right == 20.0)
        );
        assert!(matches!(
            &out[1],
            Final::Upsert {
                must_exist: true,
                ..
            }
        ));
        assert!(matches!(out[2], Final::Delete { id: "c", .. }));
    }

    /// 위치 값이 빠진 주석을 거절하는지 확인합니다.
    #[test]
    fn rejects_missing_geometry() {
        let mut line = square("l");
        line.kind = AnnotKind::Line;
        assert!(validate(&line).is_err());
        line.points = vec![vec![
            PdfPoint { x: 0.0, y: 0.0 },
            PdfPoint { x: 1.0, y: 1.0 },
        ]];
        assert!(validate(&line).is_ok());
    }
}
