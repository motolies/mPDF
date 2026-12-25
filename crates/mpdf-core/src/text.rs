//! 텍스트 레이어 검색과 두 점 사이 텍스트 선택, 사각형 안의 글자 읽기입니다.
//!
//! PDFium 텍스트 쪽(`FPDF_TEXTPAGE`)의 글자 순번에는 PDFium 이 만든 공백·줄바꿈도 들어 있습니다.
//! 사각형은 `FPDFText_CountRects`/`FPDFText_GetRect` 로 얻으며, PDFium 이 같은 줄·같은 글꼴의
//! 글자 상자를 합쳐 줍니다. 좌표는 모두 PDF 사용자 공간(pt, 좌하단 원점)입니다.

use std::os::raw::{c_double, c_int, c_ulong};

use pdfium_render::prelude::{FPDF_TEXTPAGE, FS_RECTF, PdfiumLibraryBindings};

use crate::types::{PdfPoint, PdfRect, SearchHit, SearchOptions, TextSelection};

/// fpdf_text.h `FPDF_MATCHCASE`
const FPDF_MATCHCASE: c_ulong = 0x1;
/// fpdf_text.h `FPDF_MATCHWHOLEWORD`
const FPDF_MATCHWHOLEWORD: c_ulong = 0x2;

/// 발췌문에 일치 부분 앞뒤로 붙일 글자 수입니다.
const SNIPPET_CONTEXT: c_int = 30;
/// 한 쪽에서 돌려줄 검색 결과 수 상한입니다(비정상 문서에서 무한히 늘지 않게 합니다).
const MAX_HITS_PER_PAGE: usize = 10_000;
/// 점 위에 글자가 없을 때 PDFium 에 주는 1차 허용 오차(pt)입니다.
const HIT_TOLERANCE: c_double = 2.0;

/// 검색어를 PDFium 에 넘길 NUL 종료 UTF-16 으로 바꿉니다.
pub(crate) fn to_wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 검색 옵션을 PDFium 검색 플래그로 바꿉니다.
pub(crate) fn search_flags(options: SearchOptions) -> c_ulong {
    let mut flags = 0;
    if options.match_case {
        flags |= FPDF_MATCHCASE;
    }
    if options.whole_word {
        flags |= FPDF_MATCHWHOLEWORD;
    }
    flags
}

/// 텍스트 쪽의 글자 수입니다. 오류면 0 입니다.
pub(crate) fn char_count(bindings: &dyn PdfiumLibraryBindings, text: FPDF_TEXTPAGE) -> c_int {
    unsafe { bindings.FPDFText_CountChars(text) }.max(0)
}

/// 한 쪽에서 검색어를 모두 찾아 결과마다 사각형과 발췌문을 채웁니다.
///
/// `query` 는 [`to_wide`] 로 만든 NUL 종료 UTF-16 이어야 합니다.
pub(crate) fn search_page(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    page: u32,
    query: &[u16],
    flags: c_ulong,
) -> Vec<SearchHit> {
    let total = char_count(bindings, text);
    let mut hits = Vec::new();
    if total == 0 {
        return hits;
    }
    unsafe {
        let handle = bindings.FPDFText_FindStart(text, query.as_ptr(), flags, 0);
        if handle.is_null() {
            return hits;
        }
        while hits.len() < MAX_HITS_PER_PAGE && bindings.FPDFText_FindNext(handle) != 0 {
            let start = bindings.FPDFText_GetSchResultIndex(handle);
            let count = bindings.FPDFText_GetSchCount(handle);
            if start < 0 || count <= 0 {
                continue;
            }
            hits.push(SearchHit {
                page,
                snippet: snippet(bindings, text, start, count, total),
                rects: range_rects(bindings, text, start, count),
            });
        }
        bindings.FPDFText_FindClose(handle);
    }
    hits
}

/// 두 점에 가장 가까운 글자 사이의 텍스트와 줄 단위 사각형을 돌려줍니다.
///
/// 텍스트 레이어에 글자가 없으면 빈 결과입니다. 두 점의 순서는 상관없습니다.
pub(crate) fn select(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    from: PdfPoint,
    to: PdfPoint,
) -> TextSelection {
    let empty = TextSelection {
        text: String::new(),
        rects: Vec::new(),
    };
    let total = char_count(bindings, text);
    if total == 0 {
        return empty;
    }
    let (Some(a), Some(b)) = (
        nearest_char(bindings, text, total, from),
        nearest_char(bindings, text, total, to),
    ) else {
        return empty;
    };
    let (start, end) = (a.min(b), a.max(b));
    let count = end - start + 1;
    let raw = get_text(bindings, text, start, count);
    TextSelection {
        text: raw.replace("\r\n", "\n").replace('\r', "\n"),
        rects: range_rects(bindings, text, start, count),
    }
}

/// 사각형(PDF 사용자 공간) 안의 글자를 돌려줍니다(`FPDFText_GetBoundedText`). 글자가 없으면 빈 문자열입니다.
///
/// PDFium 은 글자 상자가 사각형과 겹치는 글자를 쪽의 글자 순서대로 잇고, 줄이 바뀌면 `\r\n` 을 넣습니다.
/// 줄바꿈은 [`select`] 와 같이 `\n` 으로 맞춥니다.
pub(crate) fn bounded(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    rect: PdfRect,
) -> String {
    let (left, right) = (rect.left.min(rect.right), rect.left.max(rect.right));
    let (bottom, top) = (rect.bottom.min(rect.top), rect.bottom.max(rect.top));
    let (left, top, right, bottom) = (
        left as c_double,
        top as c_double,
        right as c_double,
        bottom as c_double,
    );
    let needed = unsafe {
        bindings.FPDFText_GetBoundedText(text, left, top, right, bottom, std::ptr::null_mut(), 0)
    };
    if needed <= 0 {
        return String::new();
    }
    // 헤더 규약: 반환값은 종료 문자를 뺀 UTF-16 값 수이므로 하나 더 크게 잡아 종료 문자 자리를 둡니다.
    let mut buffer = vec![0_u16; needed as usize + 1];
    let written = unsafe {
        bindings.FPDFText_GetBoundedText(
            text,
            left,
            top,
            right,
            bottom,
            buffer.as_mut_ptr(),
            buffer.len() as c_int,
        )
    };
    let len = (written.max(0) as usize).min(buffer.len());
    let units = &buffer[..len];
    let units = units.strip_suffix(&[0]).unwrap_or(units);
    String::from_utf16_lossy(units)
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

/// 점에 가장 가까운 글자 순번을 찾습니다.
///
/// 먼저 PDFium 의 적중 판정(작은 허용 오차)을 쓰고, 점 근처에 글자가 없으면 PDFium 이 만든 글자를
/// 뺀 모든 글자의 느슨한 상자까지 거리를 재서 가장 가까운 글자를 고릅니다.
fn nearest_char(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    total: c_int,
    point: PdfPoint,
) -> Option<c_int> {
    let (x, y) = (point.x as c_double, point.y as c_double);
    let hit =
        unsafe { bindings.FPDFText_GetCharIndexAtPos(text, x, y, HIT_TOLERANCE, HIT_TOLERANCE) };
    if hit >= 0 && hit < total {
        return Some(hit);
    }

    let mut best: Option<(f64, c_int)> = None;
    for index in 0..total {
        if unsafe { bindings.FPDFText_IsGenerated(text, index) } == 1 {
            continue;
        }
        let mut rect = FS_RECTF {
            left: 0.0,
            top: 0.0,
            right: 0.0,
            bottom: 0.0,
        };
        if unsafe { bindings.FPDFText_GetLooseCharBox(text, index, &mut rect) } == 0 {
            continue;
        }
        let (left, right) = (rect.left.min(rect.right), rect.left.max(rect.right));
        let (bottom, top) = (rect.bottom.min(rect.top), rect.bottom.max(rect.top));
        if right - left <= 0.0 && top - bottom <= 0.0 {
            continue;
        }
        let dx = (left as f64 - x).max(0.0).max(x - right as f64);
        let dy = (bottom as f64 - y).max(0.0).max(y - top as f64);
        let distance = dx * dx + dy * dy;
        if best.is_none_or(|(current, _)| distance < current) {
            best = Some((distance, index));
        }
    }
    best.map(|(_, index)| index)
}

/// 글자 범위를 덮는 사각형 목록입니다. PDFium 이 줄·글꼴 단위로 합쳐 줍니다.
fn range_rects(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    start: c_int,
    count: c_int,
) -> Vec<PdfRect> {
    // 글꼴 메트릭 기반의 느슨한 글자 상자를 먼저 씁니다. OCR 텍스트 레이어처럼 글리프 윤곽이 없는
    // 글꼴은 PDFium 의 윤곽 기준 사각형(`FPDFText_GetRect`)이 넓이 0 이거나 아예 빠지기 때문입니다
    // (실제 스캔 책에서 한글 구간만 빠지는 것을 확인). 느슨한 상자를 못 얻으면 윤곽 기준으로 돌아갑니다.
    let loose = loose_line_rects(bindings, text, start, count);
    if !loose.is_empty() {
        return loose;
    }
    merged_rects(bindings, text, start, count)
        .into_iter()
        .filter(|rect| !is_degenerate(rect))
        .collect()
}

/// 이보다 짧은 변(pt)을 가진 사각형은 강조로 보이지 않으므로 넓이가 없는 것으로 봅니다.
/// 윤곽 없는 OCR 글꼴에서 PDFium 윤곽 기준 사각형은 높이 0.024pt 처럼 실 같은 상자가 됩니다.
const MIN_RECT_SIDE: f32 = 0.1;

/// 넓이가 없는(한 변이 [`MIN_RECT_SIDE`] 보다 짧은) 사각형인지 확인합니다.
fn is_degenerate(rect: &PdfRect) -> bool {
    (rect.right - rect.left).abs() < MIN_RECT_SIDE || (rect.top - rect.bottom).abs() < MIN_RECT_SIDE
}

/// PDFium 이 줄·글꼴 단위로 합쳐 주는 사각형 목록입니다(글리프 윤곽 기준).
pub(crate) fn merged_rects(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    start: c_int,
    count: c_int,
) -> Vec<PdfRect> {
    let n = unsafe { bindings.FPDFText_CountRects(text, start, count) };
    let mut rects = Vec::with_capacity(n.max(0) as usize);
    for index in 0..n.max(0) {
        let (mut left, mut top, mut right, mut bottom) = (0.0, 0.0, 0.0, 0.0);
        let ok = unsafe {
            bindings.FPDFText_GetRect(text, index, &mut left, &mut top, &mut right, &mut bottom)
        };
        if ok != 0 {
            rects.push(PdfRect {
                left: left as f32,
                bottom: bottom as f32,
                right: right as f32,
                top: top as f32,
            });
        }
    }
    rects
}

/// 같은 줄의 두 상자를 합칠 수 있는 가로 간격의 상한(상자 높이 배수)입니다. 단어 사이 공백(약 0.3em)과
/// 양쪽 정렬 간격은 이보다 작고, 표의 칸·단 사이처럼 멀리 떨어진 글자는 따로 둡니다.
const MAX_LINE_GAP: f32 = 2.0;

/// 글자마다의 느슨한 상자(글꼴 메트릭 기준)를 같은 줄끼리 합친 사각형 목록입니다.
///
/// PDFium 이 만든 글자(공백·줄바꿈)와 넓이 없는 상자는 건너뜁니다. 앞 상자와 세로로 절반 넘게
/// 겹치고 가로 간격이 [`MAX_LINE_GAP`] 배 높이 이하이면 같은 줄로 보고 합칩니다.
fn loose_line_rects(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    start: c_int,
    count: c_int,
) -> Vec<PdfRect> {
    let mut rects: Vec<PdfRect> = Vec::new();
    for index in start..start + count {
        if unsafe { bindings.FPDFText_IsGenerated(text, index) } == 1 {
            continue;
        }
        let mut raw = FS_RECTF {
            left: 0.0,
            top: 0.0,
            right: 0.0,
            bottom: 0.0,
        };
        if unsafe { bindings.FPDFText_GetLooseCharBox(text, index, &mut raw) } == 0 {
            continue;
        }
        let char_box = PdfRect {
            left: raw.left.min(raw.right),
            bottom: raw.bottom.min(raw.top),
            right: raw.left.max(raw.right),
            top: raw.bottom.max(raw.top),
        };
        if is_degenerate(&char_box) {
            continue;
        }
        if let Some(line) = rects.last_mut() {
            let overlap = line.top.min(char_box.top) - line.bottom.max(char_box.bottom);
            let shorter = (line.top - line.bottom).min(char_box.top - char_box.bottom);
            let taller = (line.top - line.bottom).max(char_box.top - char_box.bottom);
            let gap = (char_box.left - line.right).max(line.left - char_box.right);
            if overlap > shorter * 0.5 && gap <= taller * MAX_LINE_GAP {
                line.left = line.left.min(char_box.left);
                line.right = line.right.max(char_box.right);
                line.bottom = line.bottom.min(char_box.bottom);
                line.top = line.top.max(char_box.top);
                continue;
            }
        }
        rects.push(char_box);
    }
    rects
}

/// 일치 부분 앞뒤를 붙인 발췌문을 만듭니다. 줄바꿈·탭은 공백 하나로 줄입니다.
fn snippet(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    start: c_int,
    count: c_int,
    total: c_int,
) -> String {
    let from = (start - SNIPPET_CONTEXT).max(0);
    let to = (start + count + SNIPPET_CONTEXT).min(total);
    let raw = get_text(bindings, text, from, to - from);
    let mut out = String::with_capacity(raw.len());
    let mut last_space = false;
    for ch in raw.chars() {
        let ch = if ch.is_whitespace() { ' ' } else { ch };
        if ch == ' ' && last_space {
            continue;
        }
        last_space = ch == ' ';
        out.push(ch);
    }
    out.trim().to_owned()
}

/// 글자 범위의 텍스트를 UTF-16 으로 받아 문자열로 바꿉니다.
fn get_text(
    bindings: &dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    start: c_int,
    count: c_int,
) -> String {
    if count <= 0 {
        return String::new();
    }
    // 헤더 규약: 버퍼는 count 개 UCS-2 값과 종료 문자를 담을 수 있어야 합니다.
    let mut buffer = vec![0_u16; count as usize + 1];
    let written = unsafe { bindings.FPDFText_GetText(text, start, count, buffer.as_mut_ptr()) };
    let len = (written.max(0) as usize).min(buffer.len());
    let units = &buffer[..len];
    let units = units.strip_suffix(&[0]).unwrap_or(units);
    String::from_utf16_lossy(units)
}
