//! 코어와 앱 셸, 프런트엔드가 주고받는 값의 계약입니다.
//!
//! 프런트의 `src/ipc/types.ts` 와 필드 이름·의미가 1:1 로 대응합니다(JSON 은 camelCase).
//! 좌표는 모두 PDF 사용자 공간(pt, 좌하단 원점)이며 회전·CropBox 변환은 프런트의
//! `src/lib/coords.ts` 한 곳에서만 처리합니다.

use serde::{Deserialize, Serialize};

/// 열린 문서 세션의 식별자입니다. `open_document` 가 발급합니다.
pub type DocId = u32;

/// `open_document` 의 응답입니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInfo {
    pub doc_id: DocId,
    pub path: String,
    pub page_count: u32,
    pub file_size: u64,
    /// 암호 없이 열려도 소유자 암호로 보호된 문서일 수 있습니다.
    pub encrypted: bool,
    /// 지난 실행에서 저장하지 못하고 저널에 남은 변경 수입니다(주석 연산과 문서 상태 묶음 항목의 합).
    pub recoverable_ops: u32,
    /// 파일에 저장돼 있는 문서 상태 묶음입니다(미저장 변경은 반영하지 않습니다). 없으면 `None` 입니다.
    pub doc_state: Option<DocState>,
}

/// 화면에 보이는 쪽 크기(pt)입니다. 회전과 CropBox 가 이미 반영된 값이라 배치 계산에 바로 씁니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSize {
    pub width: f32,
    pub height: f32,
}

/// PDF 사용자 공간의 사각형입니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfRect {
    pub left: f32,
    pub bottom: f32,
    pub right: f32,
    pub top: f32,
}

/// PDF 사용자 공간의 점입니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPoint {
    pub x: f32,
    pub y: f32,
}

/// 좌표 변환에 필요한 쪽 정보입니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageInfo {
    pub index: u32,
    /// 화면에 보이는 크기(회전·CropBox 반영)입니다.
    pub size: PageSize,
    /// 쪽 회전 각도입니다. 0, 90, 180, 270 중 하나입니다.
    pub rotation: u16,
    pub media_box: PdfRect,
    /// CropBox 가 없으면 MediaBox 와 같습니다.
    pub crop_box: PdfRect,
    /// 텍스트 레이어에 글자가 하나라도 있는지 여부입니다.
    pub has_text: bool,
}

/// 타일 렌더 요청입니다.
///
/// 쪽 전체를 `scale` 배(1.0 = 72dpi, 즉 1pt 가 1 장치 픽셀)로 그린 뒤 시계 방향으로 `rotate` 만큼 더
/// 돌렸다고 할 때, 그 그림의 좌상단 기준 `(x, y)` 에서 `width × height` 장치 픽셀 영역을 잘라 반환합니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileRequest {
    pub doc_id: DocId,
    pub page: u32,
    pub scale: f32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    /// 취소에 쓰는 요청 번호입니다. 프런트가 문서 안에서 유일하게 발급합니다.
    pub request_id: u64,
    /// 기존 주석을 함께 그릴지 여부입니다.
    pub with_annotations: bool,
    /// 보기 회전(시계 방향, 파일은 바꾸지 않음)입니다. 0, 90, 180, 270 중 하나이고 생략하면 0 입니다.
    /// 쪽의 /Rotate 에 더해지며, 90·270 이면 그림의 폭과 높이가 서로 바뀝니다.
    #[serde(default)]
    pub rotate: u16,
}

/// 링크가 가리키는 곳입니다. JSON 은 `{ type: 'page', page, point }` 또는 `{ type: 'uri', uri }` 입니다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LinkTarget {
    /// 같은 문서의 쪽(0부터)입니다. `point` 는 도착 위치(PDF 사용자 공간)이며 없으면 쪽 맨 위입니다.
    Page { page: u32, point: Option<PdfPoint> },
    /// 바깥 주소입니다(http, https, mailto 등).
    Uri { uri: String },
}

/// 쪽 안의 링크 하나입니다. 대상이 없는 링크는 목록에 넣지 않습니다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageLink {
    /// 누를 수 있는 영역입니다(PDF 사용자 공간).
    pub rect: PdfRect,
    pub target: LinkTarget,
}

/// 렌더 결과입니다. `rgba` 는 행 우선, 픽셀당 R·G·B·A 4바이트이며 길이는 `width * height * 4` 입니다.
#[derive(Debug, Clone)]
pub struct Bitmap {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

impl Bitmap {
    /// IPC 로 보낼 바이트열을 만듭니다.
    /// 앞 8바이트는 너비·높이(u32 리틀 엔디언)이고 그 뒤에 RGBA 가 이어집니다.
    pub fn into_wire(self) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + self.rgba.len());
        out.extend_from_slice(&self.width.to_le_bytes());
        out.extend_from_slice(&self.height.to_le_bytes());
        out.extend_from_slice(&self.rgba);
        out
    }
}

/// 목차(책갈피) 항목입니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineNode {
    pub title: String,
    /// 이동할 쪽 번호(0부터)입니다. 대상이 없으면 `None` 입니다.
    pub page: Option<u32>,
    pub children: Vec<OutlineNode>,
}

/// 검색 옵션입니다.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    pub match_case: bool,
    pub whole_word: bool,
}

/// 검색 결과 한 건입니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub page: u32,
    /// 일치한 글 주변의 짧은 발췌문입니다.
    pub snippet: String,
    /// 일치한 글자들을 덮는 사각형 목록입니다(줄이 바뀌면 여러 개).
    pub rects: Vec<PdfRect>,
}

/// 쪽 범위를 나눠 검색한 한 묶음의 결과입니다. 프런트가 `next_page` 로 이어서 요청합니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchChunk {
    pub hits: Vec<SearchHit>,
    /// 다음에 검색할 쪽 번호입니다. 문서 끝까지 검색했으면 `None` 입니다.
    pub next_page: Option<u32>,
}

/// 두 점 사이에서 선택된 텍스트입니다. 텍스트 선택 형광펜과 복사에 씁니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSelection {
    pub text: String,
    /// 줄·글꼴 단위로 나뉜 사각형 목록입니다.
    pub rects: Vec<PdfRect>,
}

// ---------------------------------------------------------------------------
// 주석 (M2)
// ---------------------------------------------------------------------------
//
// 원칙
// - 편집 중인 주석의 원본은 프런트의 주석 스토어입니다. 코어는 미저장 연산을 순서대로 쌓아 두고
//   (저널에도 남기고), 저장할 때 새로 연 저장 전용 핸들에 한꺼번에 기록합니다.
// - mPDF 가 만든 주석은 보기용 핸들에서 숨겨 타일에 그려지지 않게 합니다(화면에는 프런트의
//   SVG 오버레이가 그립니다). 다른 프로그램이 만든 주석은 타일에 그대로 그려집니다.
// - 보기용 핸들에는 주석을 쓰지 않습니다. PDFium 으로 주석을 기록하는 곳은 저장 경로뿐입니다.

/// 주석 종류입니다. 저장 형식은 스펙 4.2절을 따릅니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AnnotKind {
    /// 텍스트 선택 형광펜 (Highlight)
    Highlight,
    /// 텍스트 선택 밑줄 (Underline)
    Underline,
    /// 텍스트 선택 취소선 (StrikeOut)
    Strikeout,
    /// 영역 형광펜 (Ink + 사용자 키, 곱하기 혼합으로 채운 사각형 하나)
    AreaHighlight,
    /// 텍스트 박스 (Stamp + 서브셋 글꼴)
    FreeText,
    /// 사각형 (Square)
    Square,
    /// 타원 (Circle)
    Circle,
    /// 선 (Ink + 사용자 키)
    Line,
    /// 화살표 (Ink + 사용자 키)
    Arrow,
    /// 자유 곡선 펜 (Ink)
    Ink,
    /// 자유 긋기 형광펜 (Ink + 사용자 키, 곱하기 혼합 외형)
    Marker,
    /// 메모 (Text)
    Note,
}

/// 주석 모양 속성입니다. 종류에 따라 쓰지 않는 값은 무시합니다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotStyle {
    /// 선·글자·형광펜 색입니다. `#rrggbb` 소문자입니다.
    pub color: String,
    /// 사각형·타원의 채움 색 또는 텍스트 상자의 배경색입니다.
    pub fill_color: Option<String>,
    /// 불투명도(0~1)입니다.
    pub opacity: f32,
    /// 선 굵기(pt)입니다.
    pub stroke_width: f32,
    /// 글꼴 크기(pt)입니다. 텍스트 박스에만 씁니다.
    pub font_size: f32,
}

/// 주석 하나입니다. 종류별로 쓰는 위치 값은 프런트 `src/ipc/types.ts` 의 `Annotation` 주석과 같습니다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    /// 주석 식별자입니다(PDF `/NM`).
    pub id: String,
    pub page: u32,
    pub kind: AnnotKind,
    pub rect: PdfRect,
    pub quads: Vec<PdfRect>,
    pub points: Vec<Vec<PdfPoint>>,
    pub style: AnnotStyle,
    pub contents: String,
    /// 텍스트 박스의 줄 목록입니다. 프런트가 나눈 그대로 그립니다.
    pub text_lines: Vec<String>,
    /// 수정 시각(ISO 8601)입니다.
    pub modified: String,
    /// 다른 프로그램이 만든 주석이면 true 입니다. 읽기 전용입니다.
    pub foreign: bool,
}

/// 주석 연산입니다. `Update` 는 같은 id 의 주석 전체를 새 값으로 바꿉니다.
///
/// `Update` 로 쪽을 옮길 수는 없습니다. 다른 쪽으로 옮기려면 옛 쪽의 `Delete` 와 새 쪽의 `Create` 를 함께 보냅니다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AnnotOp {
    Create { annotation: Annotation },
    Update { annotation: Annotation },
    Delete { id: String, page: u32 },
}

// ---------------------------------------------------------------------------
// 문서 상태 묶음 (책갈피·책 쪽 번호 맞춤·마지막 읽던 자리)
// ---------------------------------------------------------------------------
//
// 원칙
// - PDF 안에 함께 저장해 파일과 같이 옮겨 다닙니다. 배율·보기 방식처럼 PC마다 다른 값은 넣지 않습니다.
// - 주석 연산처럼 미저장 변경으로 쌓고(저널에도 남기고) 저장할 때 기록합니다. 언제나 값 전체를 바꿔 쓰므로
//   여러 번 쌓여도 마지막 것만 파일에 들어갑니다.

/// 책갈피 한 건입니다. 한 쪽에 하나이고 쪽 순서로 둡니다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    /// 쪽 번호(0부터)입니다.
    pub page: u32,
    /// 사용자가 붙인 이름입니다. 비어 있으면 화면이 'N쪽' 으로 보여 줍니다.
    pub label: String,
    /// 만든 시각(유닉스 밀리초)입니다.
    pub created_at: u64,
}

/// 마지막 읽던 자리입니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateView {
    /// 쪽 번호(0부터)입니다.
    pub page: u32,
    /// 쪽 높이에 대한 세로 위치 비율(0~1)입니다.
    pub page_offset: f64,
    /// 기록한 시각(유닉스 밀리초)입니다.
    pub saved_at: u64,
}

/// PDF 안에 저장하는 문서 상태 묶음입니다.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocState {
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    /// 책의 1쪽에 해당하는 PDF 쪽 번호(0부터)입니다. 맞추지 않았으면 `None` 입니다.
    #[serde(default)]
    pub book_page_start: Option<u32>,
    /// 마지막 읽던 자리입니다. 기록한 적이 없으면 `None` 입니다.
    #[serde(default)]
    pub view: Option<StateView>,
}

impl DocState {
    /// 받아들일 값인지 검사합니다. 쪽 번호가 문서 밖이거나 쪽 안 위치가 0~1 이 아니면 이유를 돌려줍니다.
    pub(crate) fn validate(&self, page_count: u32) -> Result<(), String> {
        let pages = self
            .bookmarks
            .iter()
            .map(|bookmark| ("책갈피", bookmark.page))
            .chain(self.book_page_start.map(|page| ("책 쪽 번호 맞춤", page)))
            .chain(self.view.map(|view| ("읽던 자리", view.page)));
        for (what, page) in pages {
            if page >= page_count {
                return Err(format!(
                    "{what}의 쪽 번호가 범위를 벗어났습니다: {page} (전체 {page_count}쪽)"
                ));
            }
        }
        // 범위 검사는 NaN 과 무한대도 거릅니다.
        if let Some(view) = self.view
            && !(0.0..=1.0).contains(&view.page_offset)
        {
            return Err(format!(
                "쪽 안 위치는 0~1 이어야 합니다: {}",
                view.page_offset
            ));
        }
        Ok(())
    }

    /// 파일에서 읽은 값을 쪽 수에 맞춥니다. 다른 프로그램이 쪽을 지웠을 수 있으므로 거절하지 않고 쓸 수 있는
    /// 값만 남깁니다: 쪽 수를 넘는 책갈피와 책 쪽 번호 맞춤은 버리고, 읽던 자리는 마지막 쪽·0~1 로 당깁니다.
    /// 결과는 언제나 [`DocState::validate`] 를 통과합니다.
    pub(crate) fn fitted(mut self, page_count: u32) -> Self {
        self.bookmarks.retain(|bookmark| bookmark.page < page_count);
        self.book_page_start = self.book_page_start.filter(|&page| page < page_count);
        self.view = self
            .view
            .filter(|view| page_count > 0 && view.page_offset.is_finite())
            .map(|view| StateView {
                page: view.page.min(page_count - 1),
                page_offset: view.page_offset.clamp(0.0, 1.0),
                saved_at: view.saved_at,
            });
        self
    }
}

/// `take_recovered_ops` 의 응답입니다. 지난 실행에서 저장하지 못한 변경입니다.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredEdits {
    /// 주석 연산입니다(적용 순서).
    pub ops: Vec<AnnotOp>,
    /// 저장하지 못한 문서 상태 묶음 가운데 마지막 것입니다. 없으면 `None` 입니다.
    pub doc_state: Option<DocState>,
}

/// 쪽 범위를 나눠 읽은 주석 묶음입니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationChunk {
    pub annotations: Vec<Annotation>,
    /// 다음에 읽을 쪽 번호입니다. 끝까지 읽었으면 `None` 입니다.
    pub next_page: Option<u32>,
}

/// 저장 방식입니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SaveMode {
    /// 변경분만 원본 뒤에 덧붙였습니다.
    Incremental,
    /// 문서 전체를 다시 썼습니다(증분 저장을 쓸 수 없는 문서).
    Full,
}

/// 저장 결과입니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOutcome {
    pub file_size: u64,
    pub mode: SaveMode,
    pub applied_ops: u32,
}

/// 텍스트 박스에 쓰는 글꼴 정보입니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextBoxFont {
    /// CSS `font-family` 로 쓸 글꼴 이름입니다. PDF 에 넣는 글꼴과 같습니다.
    pub family: String,
    /// 줄 높이 배수입니다(줄 간격 = 글꼴 크기 × 이 값).
    pub line_height: f32,
}

// ---------------------------------------------------------------------------
// 쪽 작업 (M3)
// ---------------------------------------------------------------------------
//
// 원칙
// - 쪽 편집은 저장 전용 핸들에서 하고 기존 저장 절차(임시 파일 후 교체)로 기록합니다.
// - 나누기·합치기는 항상 새 파일을 만들며 원본과 보기용 핸들은 바꾸지 않습니다.
// - 주석(남의 것 포함)은 쪽과 함께 옮겨져야 합니다.

/// 편집 결과 문서의 한 쪽입니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageEditEntry {
    /// 원래 문서에서의 쪽 번호(0부터)입니다. 같은 쪽을 두 번 넣을 수는 없습니다.
    pub source: u32,
    /// 시계 방향으로 더 돌릴 각도입니다. 0, 90, 180, 270 중 하나입니다.
    pub rotate_by: u16,
}

/// 새로 끼워 넣을 빈 쪽입니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlankPage {
    /// 끼운 뒤 결과 문서에서의 쪽 번호(0부터)입니다. `0 <= index < pages.len() + blanks.len()` 이고
    /// 서로 겹치지 않습니다.
    pub index: u32,
    /// 쪽 크기(pt)입니다. 양수이고 PDF 한계(14400pt) 이하여야 합니다.
    pub width: f32,
    pub height: f32,
}

/// 쪽 편집 내용입니다. `pages` 의 순서가 원래 쪽들의 결과 순서이고, 빠진 쪽은 삭제됩니다.
/// `pages` 가 비면(모든 쪽 삭제) 허용하지 않습니다.
/// `blanks` 가 있으면 `pages` 를 순서대로 놓은 뒤 빈 쪽을 `index` 자리에 끼웁니다(결과 쪽 수 = 둘의 합).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageEdit {
    pub pages: Vec<PageEditEntry>,
    /// 끼워 넣을 빈 쪽입니다. 생략하면 없습니다.
    #[serde(default)]
    pub blanks: Vec<BlankPage>,
}

/// 쪽 범위입니다. 0부터 세고 양 끝을 포함합니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRange {
    pub first: u32,
    pub last: u32,
}

/// 앱이 디스크에 쌓아 둔 데이터의 크기입니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheInfo {
    /// 썸네일 캐시 크기(바이트)입니다.
    pub thumbnail_bytes: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 링크의 JSON 모양이 프런트 `src/ipc/types.ts` 의 `PageLink`/`LinkTarget` 과 같은지 확인합니다.
    #[test]
    fn page_links_serialize_like_frontend_contract() {
        let rect = PdfRect {
            left: 1.0,
            bottom: 2.0,
            right: 3.0,
            top: 4.0,
        };
        let page = PageLink {
            rect,
            target: LinkTarget::Page {
                page: 2,
                point: None,
            },
        };
        assert_eq!(
            serde_json::to_value(&page).unwrap(),
            serde_json::json!({
                "rect": { "left": 1.0, "bottom": 2.0, "right": 3.0, "top": 4.0 },
                "target": { "type": "page", "page": 2, "point": null }
            })
        );
        let located = LinkTarget::Page {
            page: 0,
            point: Some(PdfPoint { x: 5.0, y: 6.0 }),
        };
        assert_eq!(
            serde_json::to_value(&located).unwrap(),
            serde_json::json!({ "type": "page", "page": 0, "point": { "x": 5.0, "y": 6.0 } })
        );
        let uri = LinkTarget::Uri {
            uri: "https://example.com/".into(),
        };
        assert_eq!(
            serde_json::to_value(&uri).unwrap(),
            serde_json::json!({ "type": "uri", "uri": "https://example.com/" })
        );
    }

    /// 문서 상태 묶음의 JSON 모양이 프런트 `DocState`·`RecoveredEdits` 와 같고, 빠진 필드는 빈 값으로
    /// 읽는지 확인합니다.
    #[test]
    fn doc_state_serializes_like_frontend_contract() {
        let state = DocState {
            bookmarks: vec![Bookmark {
                page: 12,
                label: "3장".into(),
                created_at: 7,
            }],
            book_page_start: None,
            view: Some(StateView {
                page: 3,
                page_offset: 0.25,
                saved_at: 9,
            }),
        };
        let json = serde_json::json!({
            "bookmarks": [{ "page": 12, "label": "3장", "createdAt": 7 }],
            "bookPageStart": null,
            "view": { "page": 3, "pageOffset": 0.25, "savedAt": 9 }
        });
        assert_eq!(serde_json::to_value(&state).unwrap(), json);
        assert_eq!(serde_json::from_value::<DocState>(json).unwrap(), state);
        assert_eq!(
            serde_json::from_str::<DocState>("{}").unwrap(),
            DocState::default()
        );
        assert_eq!(
            serde_json::to_value(RecoveredEdits::default()).unwrap(),
            serde_json::json!({ "ops": [], "docState": null })
        );
    }

    /// 묶음 검사가 쪽 범위와 쪽 안 위치를 거르고, 읽은 값 정리는 언제나 검사를 통과하는 값을 내는지 확인합니다.
    #[test]
    fn doc_state_validates_and_fits_page_count() {
        let mark = |page| Bookmark {
            page,
            label: String::new(),
            created_at: 1,
        };
        let state = |pages: &[u32], start, view: Option<(u32, f64)>| DocState {
            bookmarks: pages.iter().map(|&page| mark(page)).collect(),
            book_page_start: start,
            view: view.map(|(page, page_offset)| StateView {
                page,
                page_offset,
                saved_at: 1,
            }),
        };
        assert!(DocState::default().validate(1).is_ok());
        for ok in [0.0, 1.0] {
            assert!(state(&[0, 4], Some(4), Some((4, ok))).validate(5).is_ok());
        }
        for bad in [
            state(&[0, 5], None, None),
            state(&[], Some(5), None),
            state(&[], None, Some((5, 0.0))),
            state(&[], None, Some((0, 1.01))),
            state(&[], None, Some((0, -0.01))),
            state(&[], None, Some((0, f64::NAN))),
            state(&[], None, Some((0, f64::INFINITY))),
        ] {
            assert!(bad.validate(5).is_err(), "{bad:?}");
            assert!(bad.clone().fitted(5).validate(5).is_ok(), "{bad:?}");
        }
        assert_eq!(
            state(&[1, 9], Some(9), Some((9, 2.0))).fitted(3),
            state(&[1], None, Some((2, 1.0)))
        );
        assert_eq!(
            state(&[0], Some(0), Some((0, 0.0))).fitted(0),
            DocState::default()
        );
    }

    /// `blanks` 가 없는 예전 형식의 쪽 편집은 빈 쪽 없음으로, 있으면 camelCase 그대로 읽는지 확인합니다.
    #[test]
    fn page_edit_blanks_default_to_empty() {
        let old: PageEdit = serde_json::from_value(
            serde_json::json!({ "pages": [{ "source": 0, "rotateBy": 90 }] }),
        )
        .unwrap();
        assert!(old.blanks.is_empty());
        assert_eq!(old.pages[0].rotate_by, 90);
        let new: PageEdit = serde_json::from_value(serde_json::json!({
            "pages": [{ "source": 0, "rotateBy": 0 }],
            "blanks": [{ "index": 1, "width": 595.0, "height": 842.0 }]
        }))
        .unwrap();
        assert_eq!(
            new.blanks,
            vec![BlankPage {
                index: 1,
                width: 595.0,
                height: 842.0
            }]
        );
    }
}

/// OCR 낱말의 표시 쪽 기준 위치입니다. 왼쪽 위 원점, 가로·세로 각각 0~1입니다.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrWord {
    pub text: String,
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}
