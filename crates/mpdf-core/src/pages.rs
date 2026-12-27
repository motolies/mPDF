//! 쪽 작업(M3)의 PDFium 쪽 구현입니다. PDFium 을 부르는 함수는 모두 워커 스레드에서만 부릅니다.
//!
//! # 쪽 편집(순서 변경·삭제·회전·빈 쪽 끼우기)
//!
//! 저장 전용 핸들에서 `FPDFPage_Delete`·`FPDF_MovePages`·`FPDFPage_SetRotation` 으로 쪽 트리를 바꾸고
//! 저장 모듈(`save_document`)로 임시 파일에 기록한 뒤 제자리에 옮깁니다. 쪽 객체를 그대로 두고 쪽 트리만
//! 바꾸므로 주석·책갈피·링크 대상은 옮긴 쪽을 따라가고 증분 저장을 쓸 수 있습니다. 지운 쪽을 가리키던
//! 책갈피·링크는 갈 곳이 없어지고(대상 쪽 번호 없음), 증분 저장이면 지운 쪽의 바이트도 파일에 남습니다.
//!
//! `FPDF_MovePages` 는 쪽을 다른 쪽 트리 노드로 옮기면서 중간 노드에서 물려받던 속성(`/Rotate`·
//! `/MediaBox`·`/CropBox`·`/Resources`)을 챙기지 않습니다(실측, `test_pdf::nested_tree_pdf`). 그래서
//! - 옮길 쪽을 최소로 고르고(가장 긴 증가 부분 수열에 든 쪽은 제자리에 둡니다),
//! - 옮기기 전에 옮길 쪽의 회전·상자를 쪽 사전에 직접 적어 두고(자원은 PDFium API 로 적을 수 없음),
//! - 옮긴 뒤 모든 쪽의 표시 크기와 옮긴 쪽의 내용 지문(회전·표시 상자·객체 종류·이미지 크기·글꼴 이름)을
//!   옮기기 전과 비교해, 다르면 원본을 바꾸지 않고 실패합니다.
//!
//! 빈 쪽은 지우기·옮기기를 마친 뒤 결과 번호 오름차순으로 `FPDFPage_New` 로 끼웁니다. 작은 번호부터 끼우면
//! 앞서 끼운 빈 쪽은 뒤의 끼우기에 밀리지 않으므로 모든 빈 쪽이 요청한 번호에 놓입니다. 새 쪽은 쪽 트리의
//! 중간 노드에 들어갈 수 있으므로, PDFium 이 적어 주는 MediaBox·/Rotate·/Resources 에 더해 CropBox 도 쪽
//! 사전에 적어 물려받은 CropBox 가 크기를 바꾸지 않게 합니다. 원래 쪽의 쪽 객체는 건드리지 않습니다.
//!
//! 쪽을 불러오면(회전·고정·지문) PDFium 이 그 쪽 객체를 핸들이 닫힐 때까지 쥐므로(실제 책에서 쪽당 약
//! 0.6MB), 한 번의 저장 단계에서 불러오는 쪽 수를 `Tuning::pass_page_loads` 로 제한하고 넘치면 임시
//! 파일에 여러 번 나눠 기록합니다.
//!
//! # 새 파일 만들기(추출·나누기·합치기)
//!
//! 새 문서에 `FPDF_ImportPagesByIndex` 로 쪽을 가져와 씁니다(실측: 원본 쪽을 지우고 전체 저장하면
//! 책갈피·링크가 가리키는 다른 쪽까지 파일에 남아 크기가 커지고 빼려던 쪽 내용이 새어 나갑니다).
//! 가져오기는 쪽이 쓰는 객체를 깊이 복사하고(스트림은 메모리로 읽음) 물려받은 속성을 쪽에 적어 주며,
//! 다른 쪽을 가리키는 참조는 같은 가져오기에서 이미 가져온 쪽이면 새 쪽으로 바꾸고 아니면 그 항목을
//! 지웁니다. 책갈피와 이름 붙은 대상은 옮기지 않습니다.
//!
//! 복사본이 메모리에 쌓이므로(실측: 출력 크기의 약 2배) 추정 크기 `Tuning::chunk_bytes` 만큼씩 가져와
//! 임시 파일에 쓰고, 다음 묶음은 그 임시 파일에 PDFium 증분 저장 출력을 흘려 덧붙입니다(저장 모듈처럼
//! 증분 구간을 메모리에 모으지 않음). 원본 핸들도 묶음마다 새로 열어 원본 쪽 객체가 쌓이지 않게 합니다.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::os::raw::{c_int, c_uint, c_ulong, c_void};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

use pdfium_render::prelude::{
    FPDF_DOCUMENT, FPDF_FILEWRITE, FPDF_FONT, FPDF_PAGE, FS_RECTF, FS_SIZEF, Pdfium,
    PdfiumLibraryBindings, PdfiumLibraryBindingsAccessor,
};

use crate::CoreError;
use crate::annot_backend::{ApplyOps, SaveDocument, WriteState};
use crate::document::{Document, FileSnapshot};
use crate::queue::{ExportOutput, ExportProgress, PageSel};
use crate::types::{BlankPage, DocState, PageEdit, PageEditEntry, PageSize, SaveMode};

/// 한 번의 저장 단계에서 불러올 쪽 수의 기본 상한입니다(실제 스캔 책에서 약 40MB).
///
/// 실제 책 958쪽 순서 뒤집기(옮긴 쪽 957)에서 32·64·128 이면 10.1·6.0·4.2초, footprint 최댓값
/// 622·653·692MB 였습니다(2026-12-24). 최댓값은 단계 크기가 아니라 저장 경로가 해제한 큰 버퍼를 libmalloc 이
/// 캐시로 쥐는 양(Malloc Large (empty))이라 단계마다 늘고, 쪽 편집이 끝나 옛 보기용 핸들을 닫으면 풀립니다
/// (끝 footprint 25MB). 몇 쪽만 옮기는 보통 편집은 0.25초·80MB 입니다.
pub(crate) const PASS_PAGE_LOADS: usize = 64;
/// 내보내기 한 묶음에서 가져올 원본 쪽 데이터의 기본 추정 크기입니다.
///
/// 실제 책(526MB) 전체 추출에서 16·32·48·96MB 이면 3.1·1.7·1.4·0.9초, footprint 최댓값
/// 119·204·189·288MB 였습니다(100쪽씩 나누기는 1.8·1.3·1.1·0.9초, 116·152·177·225MB, 2026-12-24).
/// 250MB 안에서 빠른 48MB 를 씁니다.
pub(crate) const CHUNK_BYTES: u64 = 48 << 20;
/// 내보내기 한 묶음에서 가져올 쪽 수의 상한입니다(작은 쪽이 많은 문서에서 묶음이 끝없이 커지지 않게).
const MAX_CHUNK_PAGES: usize = 512;
/// 쪽 크기 비교 허용 오차(pt)입니다.
const SIZE_TOLERANCE: f32 = 0.01;
/// 빈 쪽 한 변의 상한(pt)입니다. PDF 1.7 부록 C 의 쪽 크기 한계(200인치)입니다.
const MAX_BLANK_SIDE: f32 = 14_400.0;

/// fpdf_edit.h `FPDF_PAGEOBJ_TEXT`
const OBJ_TEXT: c_int = 1;
/// fpdf_edit.h `FPDF_PAGEOBJ_IMAGE`
const OBJ_IMAGE: c_int = 3;
/// fpdf_edit.h `FPDF_PAGEOBJ_FORM`
const OBJ_FORM: c_int = 5;

/// 임시 파일 이름을 겹치지 않게 만드는 일련번호입니다.
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

// ---------------------------------------------------------------------------
// 쪽 편집 계획
// ---------------------------------------------------------------------------

/// 구조를 바꾸기 전에 불러올 쪽 하나와 그 쪽에 할 일입니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PageLoad {
    /// 원래 쪽 번호
    pub(crate) page: u32,
    /// 옮길 쪽이면 참입니다(회전·상자를 쪽 사전에 적고 지문을 남깁니다).
    pub(crate) pin: bool,
    /// 더할 시계 방향 90도 회전 수(0~3)
    pub(crate) turns: i32,
}

/// 쪽 편집 계획입니다. 쪽 번호는 모두 0부터입니다.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct EditPlan {
    /// 구조를 바꾸기 전에 원래 번호로 불러올 쪽(번호 오름차순)
    pub(crate) loads: Vec<PageLoad>,
    /// 지울 쪽(원래 번호, 내림차순)
    pub(crate) delete: Vec<u32>,
    /// 지운 뒤 차례로 할 옮기기(지금 위치, 옮길 위치). 한 번에 한 쪽씩 옮깁니다. 위치는 빈 쪽을 끼우기 전 기준입니다.
    pub(crate) moves: Vec<(u32, u32)>,
    /// 옮기기를 마친 뒤 끼울 빈 쪽(결과 번호 오름차순)
    pub(crate) blanks: Vec<BlankPage>,
    /// 결과 문서의 쪽마다 기대하는 표시 크기(빈 쪽 포함)
    pub(crate) sizes: Vec<PageSize>,
    /// 옮긴 쪽(결과 번호, 원래 번호). 결과 번호는 빈 쪽을 끼운 뒤 기준입니다.
    pub(crate) moved: Vec<(u32, u32)>,
}

impl EditPlan {
    /// 파일을 바꿀 일이 없으면 참입니다(순서 그대로, 삭제·회전·빈 쪽 없음).
    pub(crate) fn is_noop(&self) -> bool {
        self.loads.is_empty()
            && self.delete.is_empty()
            && self.moves.is_empty()
            && self.blanks.is_empty()
    }

    /// 빈 쪽을 끼우기 전, 지우기·옮기기를 마친 문서의 쪽 수입니다.
    fn kept(&self) -> usize {
        self.sizes.len() - self.blanks.len()
    }
}

/// 쪽 편집 값을 검사합니다(빈 목록·범위·중복·회전 각도, 빈 쪽의 번호·크기).
pub(crate) fn validate_edit(page_count: u32, edit: &PageEdit) -> Result<(), CoreError> {
    let pages = &edit.pages;
    if pages.is_empty() {
        return Err(CoreError::InvalidArgument(
            "쪽 목록이 비었습니다(모든 쪽을 지울 수는 없습니다)".into(),
        ));
    }
    let mut seen = vec![false; page_count as usize];
    for (index, entry) in pages.iter().enumerate() {
        if entry.source >= page_count {
            return Err(CoreError::InvalidArgument(format!(
                "{index}번째 쪽 번호가 범위를 벗어났습니다: {} (전체 {page_count}쪽)",
                entry.source
            )));
        }
        if std::mem::replace(&mut seen[entry.source as usize], true) {
            return Err(CoreError::InvalidArgument(format!(
                "같은 쪽이 두 번 있습니다: {}",
                entry.source
            )));
        }
        if !matches!(entry.rotate_by, 0 | 90 | 180 | 270) {
            return Err(CoreError::InvalidArgument(format!(
                "회전 각도는 0, 90, 180, 270 중 하나여야 합니다: {}",
                entry.rotate_by
            )));
        }
    }
    validate_blanks(pages.len(), &edit.blanks)
}

/// 빈 쪽 값을 검사합니다. 번호는 결과 문서 범위(`kept + blanks.len()` 미만) 안이고 서로 겹치지 않아야 하며,
/// 크기는 양수이고 [`MAX_BLANK_SIDE`] 이하여야 합니다.
fn validate_blanks(kept: usize, blanks: &[BlankPage]) -> Result<(), CoreError> {
    let total = kept + blanks.len();
    let mut taken = vec![false; total];
    for (order, blank) in blanks.iter().enumerate() {
        let index = blank.index as usize;
        if index >= total {
            return Err(CoreError::InvalidArgument(format!(
                "{order}번째 빈 쪽의 자리가 범위를 벗어났습니다: {} (결과 {total}쪽)",
                blank.index
            )));
        }
        if std::mem::replace(&mut taken[index], true) {
            return Err(CoreError::InvalidArgument(format!(
                "빈 쪽 두 개가 같은 자리에 있습니다: {}",
                blank.index
            )));
        }
        let side_ok = |side: f32| side.is_finite() && side > 0.0 && side <= MAX_BLANK_SIDE;
        if !side_ok(blank.width) || !side_ok(blank.height) {
            return Err(CoreError::InvalidArgument(format!(
                "빈 쪽 크기는 0보다 크고 {MAX_BLANK_SIDE}pt 이하여야 합니다: {}×{}",
                blank.width, blank.height
            )));
        }
    }
    Ok(())
}

/// 쪽 편집 계획을 세웁니다. `sizes` 는 지금 문서의 쪽별 표시 크기입니다.
///
/// 지운 뒤 남은 쪽의 결과 순서에서 가장 긴 증가 부분 수열에 든 쪽은 제자리에 두고, 나머지 쪽만 결과
/// 순서대로 하나씩 "결과에서 바로 앞에 올 쪽" 뒤로 옮깁니다. 옮긴 쪽은 언제나 앞 쪽 바로 뒤에 놓이고
/// 제자리 쪽은 서로의 순서가 맞으므로 끝나면 결과 순서가 됩니다. 빈 쪽은 그 뒤에 결과 번호 오름차순으로
/// 끼우므로, 원래 쪽의 결과 번호는 빈 쪽이 차지하지 않은 번호를 차례로 받습니다.
pub(crate) fn plan_edit(sizes: &[PageSize], edit: &PageEdit) -> Result<EditPlan, CoreError> {
    let count = sizes.len() as u32;
    validate_edit(count, edit)?;
    let pages = &edit.pages;
    let mut entry_of: Vec<Option<&PageEditEntry>> = vec![None; count as usize];
    for entry in pages {
        entry_of[entry.source as usize] = Some(entry);
    }
    let delete: Vec<u32> = (0..count)
        .rev()
        .filter(|&page| entry_of[page as usize].is_none())
        .collect();

    // 남은 쪽의 원래 순서상 위치(순위)로 결과 순서를 나타냅니다.
    let mut rank = vec![u32::MAX; count as usize];
    let mut next = 0;
    for page in 0..count {
        if entry_of[page as usize].is_some() {
            rank[page as usize] = next;
            next += 1;
        }
    }
    let target: Vec<u32> = pages.iter().map(|e| rank[e.source as usize]).collect();
    let stay = longest_increasing(&target);

    let mut current: Vec<u32> = (0..target.len() as u32).collect();
    let mut moves = Vec::new();
    let mut moved = Vec::new();
    for (j, &value) in target.iter().enumerate() {
        if stay[j] {
            continue;
        }
        let from = position(&current, value);
        current.remove(from);
        let to = if j == 0 {
            0
        } else {
            position(&current, target[j - 1]) + 1
        };
        current.insert(to, value);
        moves.push((from as u32, to as u32));
        moved.push((j as u32, pages[j].source));
    }
    debug_assert_eq!(current, target, "옮기기 계획이 결과 순서와 달라졌습니다");

    let mut blanks = edit.blanks.clone();
    blanks.sort_by_key(|blank| blank.index);
    // 빈 쪽이 차지하지 않은 결과 번호를 차례로 원래 쪽에 줍니다.
    let total = pages.len() + blanks.len();
    let mut is_blank = vec![false; total];
    for blank in &blanks {
        is_blank[blank.index as usize] = true;
    }
    let slots: Vec<u32> = (0..total as u32)
        .filter(|&index| !is_blank[index as usize])
        .collect();
    let moved: Vec<(u32, u32)> = moved
        .into_iter()
        .map(|(result, page)| (slots[result as usize], page))
        .collect();

    let pinned: std::collections::HashSet<u32> = moved.iter().map(|&(_, page)| page).collect();
    let loads: Vec<PageLoad> = (0..count)
        .filter_map(|page| {
            let entry = entry_of[page as usize]?;
            let load = PageLoad {
                page,
                pin: pinned.contains(&page),
                turns: i32::from(entry.rotate_by / 90),
            };
            (load.pin || load.turns != 0).then_some(load)
        })
        .collect();
    let mut kept_sizes = pages.iter().map(|entry| {
        let size = sizes[entry.source as usize];
        if entry.rotate_by % 180 == 90 {
            PageSize {
                width: size.height,
                height: size.width,
            }
        } else {
            size
        }
    });
    let mut blank_sizes = blanks.iter().map(|blank| PageSize {
        width: blank.width,
        height: blank.height,
    });
    let sizes = is_blank
        .iter()
        .map(|&blank| {
            let next = if blank {
                blank_sizes.next()
            } else {
                kept_sizes.next()
            };
            next.expect("결과 쪽 수는 원래 쪽과 빈 쪽의 합입니다")
        })
        .collect();
    Ok(EditPlan {
        loads,
        delete,
        moves,
        blanks,
        sizes,
        moved,
    })
}

/// 값 목록에서 가장 긴 (엄격) 증가 부분 수열에 든 위치를 표시합니다. O(n log n) 입니다.
fn longest_increasing(values: &[u32]) -> Vec<bool> {
    let mut tails: Vec<usize> = Vec::new();
    let mut previous: Vec<Option<usize>> = vec![None; values.len()];
    for (index, &value) in values.iter().enumerate() {
        let at = tails.partition_point(|&tail| values[tail] < value);
        if at > 0 {
            previous[index] = Some(tails[at - 1]);
        }
        if at == tails.len() {
            tails.push(index);
        } else {
            tails[at] = index;
        }
    }
    let mut keep = vec![false; values.len()];
    let mut cursor = tails.last().copied();
    while let Some(index) = cursor {
        keep[index] = true;
        cursor = previous[index];
    }
    keep
}

/// 목록에서 값의 위치입니다(계획 안에서만 쓰므로 언제나 있습니다).
fn position(list: &[u32], value: u32) -> usize {
    list.iter()
        .position(|&v| v == value)
        .expect("계획한 쪽은 목록에 있습니다")
}

// ---------------------------------------------------------------------------
// 쪽 편집 실행
// ---------------------------------------------------------------------------

/// 옮긴 쪽이 옮기기 전과 같게 그려지는지 비교하는 지문입니다.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Signature {
    rotation: c_int,
    /// 표시 상자(0.01pt 단위로 반올림)
    bbox: [i64; 4],
    /// (객체 종류, 세부: 글꼴 이름·이미지 픽셀 크기·폼 객체 수) → 개수
    objects: BTreeMap<(c_int, String), u32>,
}

/// 불러온 쪽입니다. drop 될 때 닫습니다.
struct LoadedPage<'b> {
    bindings: &'b dyn PdfiumLibraryBindings,
    raw: FPDF_PAGE,
}

impl<'b> LoadedPage<'b> {
    /// 쪽을 불러옵니다.
    fn open(
        bindings: &'b dyn PdfiumLibraryBindings,
        doc: FPDF_DOCUMENT,
        index: u32,
    ) -> Result<Self, CoreError> {
        let raw = unsafe { bindings.FPDF_LoadPage(doc, index as c_int) };
        if raw.is_null() {
            return Err(io::Error::other(format!("{index}쪽을 불러오지 못했습니다")).into());
        }
        Ok(Self { bindings, raw })
    }
}

impl Drop for LoadedPage<'_> {
    /// 쪽을 닫습니다.
    fn drop(&mut self) {
        unsafe { self.bindings.FPDF_ClosePage(self.raw) };
    }
}

/// 쪽 편집을 `temp` 에 기록합니다. `source` 는 바꾸지 않습니다. 실패하면 `temp` 를 지우지 않으므로
/// 호출자가 지웁니다. 모든 단계가 증분 저장이었으면 `Incremental` 입니다.
///
/// 불러올 쪽을 `pass_loads` 개씩 나눠 단계마다 저장하고, 마지막 단계에서 삭제·옮기기와 크기 검사를
/// 합니다. `state`(쓰는 함수, 새 쪽 번호의 문서 상태 묶음)가 있으면 그 뒤에 같은 단계에서 기록합니다.
/// 끝나면 옮긴 쪽의 지문을 새 핸들로 다시 확인합니다.
pub(crate) fn write_edit(
    pdfium: &Pdfium,
    save: SaveDocument,
    source: &Path,
    temp: &Path,
    plan: &EditPlan,
    pass_loads: usize,
    state: Option<(WriteState, &DocState)>,
) -> Result<SaveMode, CoreError> {
    let mut signatures: HashMap<u32, Signature> = HashMap::new();
    let batches: Vec<&[PageLoad]> = if plan.loads.is_empty() {
        vec![&[]]
    } else {
        plan.loads.chunks(pass_loads.max(1)).collect()
    };
    let last = batches.len() - 1;
    let mut mode = SaveMode::Incremental;
    for (index, batch) in batches.iter().enumerate() {
        let from = if index == 0 { source } else { temp };
        let mut mutate = |b: &dyn PdfiumLibraryBindings, raw: FPDF_DOCUMENT| {
            for load in *batch {
                prepare_page(b, raw, *load, &mut signatures)?;
            }
            if index == last {
                restructure(b, raw, plan)?;
                if let Some((write_state, state)) = state {
                    write_state(b, raw, state)?;
                }
            }
            Ok(())
        };
        let report = save(pdfium, from, temp, &mut mutate)?;
        if report.mode == SaveMode::Full {
            mode = SaveMode::Full;
        }
    }
    verify_moved(pdfium, temp, plan, &signatures, pass_loads)?;
    Ok(mode)
}

/// 구조를 바꾸기 전에 쪽 하나를 불러와 회전을 더하고, 옮길 쪽이면 회전·상자를 쪽 사전에 적은 뒤 지문을 남깁니다.
fn prepare_page(
    b: &dyn PdfiumLibraryBindings,
    raw: FPDF_DOCUMENT,
    load: PageLoad,
    signatures: &mut HashMap<u32, Signature>,
) -> Result<(), CoreError> {
    let page = LoadedPage::open(b, raw, load.page)?;
    if load.pin {
        pin_boxes(b, page.raw);
    }
    let rotation = unsafe { b.FPDFPage_GetRotation(page.raw) }.clamp(0, 3);
    if load.pin || load.turns != 0 {
        unsafe { b.FPDFPage_SetRotation(page.raw, (rotation + load.turns) % 4) };
    }
    if load.pin {
        signatures.insert(load.page, signature(b, page.raw));
    }
    Ok(())
}

/// 물려받았을 수 있는 표시 상자를 쪽 사전에 직접 적습니다. 보이는 영역(`FPDF_GetPageBoundingBox`)은 그대로입니다.
///
/// MediaBox 가 쪽 사전에 없으면 보이는 영역으로 적고, CropBox 는 쪽 사전에 없고 보이는 영역이 MediaBox 와
/// 다를 수 있으면(물려받은 CropBox 가 있을 수 있음) 보이는 영역으로 적습니다.
fn pin_boxes(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) {
    let mut bbox = FS_RECTF {
        left: 0.0,
        top: 0.0,
        right: 0.0,
        bottom: 0.0,
    };
    if unsafe { b.FPDF_GetPageBoundingBox(page, &mut bbox) } == 0 {
        return;
    }
    let (mut l, mut bo, mut r, mut t) = (0.0, 0.0, 0.0, 0.0);
    let media = unsafe { b.FPDFPage_GetMediaBox(page, &mut l, &mut bo, &mut r, &mut t) } != 0;
    let same_as_media = media && [l, bo, r, t] == [bbox.left, bbox.bottom, bbox.right, bbox.top];
    let (mut cl, mut cb, mut cr, mut ct) = (0.0, 0.0, 0.0, 0.0);
    let crop = unsafe { b.FPDFPage_GetCropBox(page, &mut cl, &mut cb, &mut cr, &mut ct) } != 0;
    unsafe {
        if !media {
            b.FPDFPage_SetMediaBox(page, bbox.left, bbox.bottom, bbox.right, bbox.top);
        }
        if !crop && !same_as_media {
            b.FPDFPage_SetCropBox(page, bbox.left, bbox.bottom, bbox.right, bbox.top);
        }
    }
}

/// 쪽의 지문을 만듭니다.
fn signature(b: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) -> Signature {
    let mut bbox = FS_RECTF {
        left: 0.0,
        top: 0.0,
        right: 0.0,
        bottom: 0.0,
    };
    unsafe { b.FPDF_GetPageBoundingBox(page, &mut bbox) };
    let round = |v: f32| (f64::from(v) * 100.0).round() as i64;
    let mut objects = BTreeMap::new();
    let count = unsafe { b.FPDFPage_CountObjects(page) };
    for index in 0..count {
        let object = unsafe { b.FPDFPage_GetObject(page, index) };
        if object.is_null() {
            continue;
        }
        let kind = unsafe { b.FPDFPageObj_GetType(object) };
        let detail = match kind {
            OBJ_TEXT => font_name(b, unsafe { b.FPDFTextObj_GetFont(object) }),
            OBJ_IMAGE => {
                let (mut width, mut height): (c_uint, c_uint) = (0, 0);
                unsafe { b.FPDFImageObj_GetImagePixelSize(object, &mut width, &mut height) };
                format!("{width}x{height}")
            }
            OBJ_FORM => unsafe { b.FPDFFormObj_CountObjects(object) }.to_string(),
            _ => String::new(),
        };
        *objects.entry((kind, detail)).or_insert(0) += 1;
    }
    Signature {
        rotation: unsafe { b.FPDFPage_GetRotation(page) },
        bbox: [
            round(bbox.left),
            round(bbox.bottom),
            round(bbox.right),
            round(bbox.top),
        ],
        objects,
    }
}

/// 글꼴의 기본 이름(`/BaseFont`)입니다. 없으면 빈 문자열입니다.
fn font_name(b: &dyn PdfiumLibraryBindings, font: FPDF_FONT) -> String {
    if font.is_null() {
        return String::new();
    }
    let needed = unsafe { b.FPDFFont_GetBaseFontName(font, std::ptr::null_mut(), 0) };
    if needed == 0 {
        return String::new();
    }
    let mut buffer = vec![0_u8; needed];
    unsafe { b.FPDFFont_GetBaseFontName(font, buffer.as_mut_ptr().cast(), needed) };
    let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    String::from_utf8_lossy(&buffer[..end]).into_owned()
}

/// 지우기·옮기기·빈 쪽 끼우기를 하고 모든 쪽의 표시 크기가 계획과 같은지 확인합니다.
fn restructure(
    b: &dyn PdfiumLibraryBindings,
    raw: FPDF_DOCUMENT,
    plan: &EditPlan,
) -> Result<(), CoreError> {
    for &page in &plan.delete {
        unsafe { b.FPDFPage_Delete(raw, page as c_int) };
    }
    let count = unsafe { b.FPDF_GetPageCount(raw) }.max(0) as usize;
    if count != plan.kept() {
        return Err(io::Error::other(format!(
            "쪽을 지우지 못했습니다(남은 쪽 {count}, 기대 {})",
            plan.kept()
        ))
        .into());
    }
    for &(from, to) in &plan.moves {
        let indices = [from as c_int];
        if unsafe { b.FPDF_MovePages(raw, indices.as_ptr(), 1, to as c_int) } == 0 {
            return Err(
                io::Error::other(format!("{from}쪽을 {to}번 자리로 옮기지 못했습니다")).into(),
            );
        }
    }
    for blank in &plan.blanks {
        insert_blank(b, raw, *blank)?;
    }
    let count = unsafe { b.FPDF_GetPageCount(raw) }.max(0) as usize;
    if count != plan.sizes.len() {
        return Err(io::Error::other(format!(
            "빈 쪽을 끼우지 못했습니다(쪽 {count}, 기대 {})",
            plan.sizes.len()
        ))
        .into());
    }
    for (index, want) in plan.sizes.iter().enumerate() {
        let mut got = FS_SIZEF {
            width: 0.0,
            height: 0.0,
        };
        unsafe { b.FPDF_GetPageSizeByIndexF(raw, index as c_int, &mut got) };
        if (got.width - want.width).abs() > SIZE_TOLERANCE
            || (got.height - want.height).abs() > SIZE_TOLERANCE
        {
            return Err(structure_error(index as u32));
        }
    }
    Ok(())
}

/// 빈 쪽 하나를 `blank.index` 자리에 끼웁니다. 물려받은 CropBox 가 크기를 바꾸지 않게 CropBox 도 적습니다.
fn insert_blank(
    b: &dyn PdfiumLibraryBindings,
    raw: FPDF_DOCUMENT,
    blank: BlankPage,
) -> Result<(), CoreError> {
    let (width, height) = (f64::from(blank.width), f64::from(blank.height));
    let page = unsafe { b.FPDFPage_New(raw, blank.index as c_int, width, height) };
    if page.is_null() {
        return Err(io::Error::other(format!(
            "빈 쪽을 {}번 자리에 끼우지 못했습니다",
            blank.index
        ))
        .into());
    }
    unsafe {
        b.FPDFPage_SetCropBox(page, 0.0, 0.0, blank.width, blank.height);
        b.FPDF_ClosePage(page);
    }
    Ok(())
}

/// 옮긴 쪽을 결과 파일에서 다시 불러와 지문이 옮기기 전과 같은지 확인합니다.
/// 쪽을 `pass_loads` 개 불러올 때마다 핸들을 새로 엽니다.
fn verify_moved(
    pdfium: &Pdfium,
    temp: &Path,
    plan: &EditPlan,
    signatures: &HashMap<u32, Signature>,
    pass_loads: usize,
) -> Result<(), CoreError> {
    let b = pdfium.bindings();
    let mut doc: Option<Document<'_>> = None;
    let mut loaded = 0;
    for &(result, original) in &plan.moved {
        if doc.is_none() || loaded >= pass_loads.max(1) {
            // 옛 핸들을 먼저 닫아 두 핸들의 쪽 객체를 함께 쥐지 않게 합니다.
            drop(doc.take());
            doc = Some(Document::open(pdfium, temp)?);
            loaded = 0;
        }
        let raw = doc.as_ref().map(Document::raw).expect("방금 열었습니다");
        let page = LoadedPage::open(b, raw, result)?;
        loaded += 1;
        if signatures.get(&original) != Some(&signature(b, page.raw)) {
            return Err(structure_error(result));
        }
    }
    Ok(())
}

/// 쪽 트리 구조 때문에 옮긴 쪽의 모양이 달라졌다는 오류입니다.
fn structure_error(result_page: u32) -> CoreError {
    io::Error::other(format!(
        "이 문서는 쪽 트리 구조(중간 노드가 물려주는 속성) 때문에 쪽 순서를 안전하게 바꿀 수 없어 파일을 \
         바꾸지 않았습니다(결과 {result_page}쪽의 모양이 달라짐). 쪽 추출로 새 파일을 만들어 주세요."
    ))
    .into()
}

// ---------------------------------------------------------------------------
// 새 파일 만들기
// ---------------------------------------------------------------------------

/// 새로 만든 빈 문서입니다. drop 될 때 닫습니다.
struct NewDocument<'b> {
    bindings: &'b dyn PdfiumLibraryBindings,
    raw: FPDF_DOCUMENT,
}

impl<'b> NewDocument<'b> {
    /// 빈 문서를 만듭니다.
    fn create(bindings: &'b dyn PdfiumLibraryBindings) -> Result<Self, CoreError> {
        let raw = unsafe { bindings.FPDF_CreateNewDocument() };
        if raw.is_null() {
            return Err(io::Error::other("새 문서를 만들지 못했습니다").into());
        }
        Ok(Self { bindings, raw })
    }
}

impl Drop for NewDocument<'_> {
    /// 문서를 닫습니다.
    fn drop(&mut self) {
        unsafe { self.bindings.FPDF_CloseDocument(self.raw) };
    }
}

/// `FPDF_SaveAsCopy` 출력을 파일에 쓰는 구조체입니다. 첫 필드가 `FPDF_FILEWRITE` 여야 합니다.
#[repr(C)]
struct FileSink<'w> {
    fw: FPDF_FILEWRITE,
    writer: &'w mut BufWriter<File>,
    error: Option<io::Error>,
}

/// PDFium `WriteBlock` 콜백입니다. 성공하면 1, 오류면 0 입니다.
unsafe extern "C" fn write_block(
    this: *mut FPDF_FILEWRITE,
    data: *const c_void,
    size: c_ulong,
) -> c_int {
    if this.is_null() || (data.is_null() && size > 0) {
        return 0;
    }
    // SAFETY: this 는 FileSink 의 첫 필드 주소이고 FPDF_SaveAsCopy 호출 동안 살아 있습니다.
    let sink = unsafe { &mut *(this as *mut FileSink<'_>) };
    if sink.error.is_some() {
        return 0;
    }
    if size == 0 {
        return 1;
    }
    // SAFETY: PDFium 이 넘긴 data 는 size 바이트를 읽을 수 있는 버퍼입니다.
    let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) };
    match sink.writer.write_all(bytes) {
        Ok(()) => 1,
        Err(error) => {
            sink.error = Some(error);
            0
        }
    }
}

/// fpdf_save.h `FPDF_INCREMENTAL`
const FPDF_INCREMENTAL: pdfium_render::prelude::FPDF_DWORD = 1;
/// 덧붙이기에서 PDFium 이 원본 구간을 그대로 냈는지 비교할 앞·뒤 표본 길이입니다.
const PREFIX_SAMPLE: u64 = 4096;

/// PDFium 증분 저장 출력에서 원본 길이(`skip`)만큼은 버리고(앞·뒤 표본만 모음) 나머지를 파일에 덧붙이는
/// 쓰기 구조체입니다. 첫 필드가 `FPDF_FILEWRITE` 여야 합니다.
#[repr(C)]
struct AppendSink<'w> {
    fw: FPDF_FILEWRITE,
    writer: &'w mut BufWriter<File>,
    skip: u64,
    passed: u64,
    /// 버린 구간의 처음 `PREFIX_SAMPLE` 바이트와 마지막 `PREFIX_SAMPLE` 바이트
    head: Vec<u8>,
    tail: Vec<u8>,
    error: Option<io::Error>,
}

/// PDFium `WriteBlock` 콜백(덧붙이기)입니다. 성공하면 1, 오류면 0 입니다.
unsafe extern "C" fn append_block(
    this: *mut FPDF_FILEWRITE,
    data: *const c_void,
    size: c_ulong,
) -> c_int {
    if this.is_null() || (data.is_null() && size > 0) {
        return 0;
    }
    // SAFETY: this 는 AppendSink 의 첫 필드 주소이고 FPDF_SaveAsCopy 호출 동안 살아 있습니다.
    let sink = unsafe { &mut *(this as *mut AppendSink<'_>) };
    if sink.error.is_some() {
        return 0;
    }
    if size == 0 {
        return 1;
    }
    // SAFETY: PDFium 이 넘긴 data 는 size 바이트를 읽을 수 있는 버퍼입니다.
    let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) };
    let start = sink.passed;
    let end = start + bytes.len() as u64;
    sink.passed = end;
    let skip = sink.skip;
    // 버리는 구간의 앞·뒤 표본을 모읍니다.
    let head_end = PREFIX_SAMPLE.min(skip);
    if start < head_end {
        let to = end.min(head_end);
        sink.head.extend_from_slice(&bytes[..(to - start) as usize]);
    }
    let tail_start = skip.saturating_sub(PREFIX_SAMPLE);
    if end > tail_start && start < skip {
        let from = start.max(tail_start);
        let to = end.min(skip);
        sink.tail
            .extend_from_slice(&bytes[(from - start) as usize..(to - start) as usize]);
    }
    if end > skip {
        let from = skip.saturating_sub(start) as usize;
        if let Err(error) = sink.writer.write_all(&bytes[from..]) {
            sink.error = Some(error);
            return 0;
        }
    }
    1
}

/// `path` 의 `at` 위치에서 `len` 바이트를 읽습니다.
fn read_at(file: &File, at: u64, len: usize) -> io::Result<Vec<u8>> {
    let mut buffer = vec![0_u8; len];
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.read_exact_at(&mut buffer, at)?;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        let mut done = 0;
        while done < len {
            match file.seek_read(&mut buffer[done..], at + done as u64)? {
                0 => return Err(io::ErrorKind::UnexpectedEof.into()),
                n => done += n,
            }
        }
    }
    Ok(buffer)
}

/// 이 작업이 PDFium 으로 쓴 임시 파일에 쪽을 더 가져와 PDFium 증분 저장 출력을 파일 끝에 바로 덧붙입니다.
///
/// 저장 모듈(`save_document`)은 사용자 파일을 위해 증분 구간 전체를 메모리에 모아 교차 참조를 다시 쓰고
/// 원본을 복제한 임시 파일에 쓰지만, 여기서는 PDFium 이 만든 고전 교차 참조표 파일에만 덧붙이므로
/// (xref 스트림 문제 없음) 흘려 씁니다. 그래서 묶음 크기만큼의 버퍼를 두 번 더 쥐지 않습니다.
/// PDFium 이 원본 구간을 그대로 냈는지 앞·뒤 표본으로 확인하고, 실패하면 파일이 반쯤 덧붙은 채 남으므로
/// 호출자가 임시 파일을 버립니다.
fn append_increment(
    pdfium: &Pdfium,
    temp: &Path,
    import: impl FnOnce(FPDF_DOCUMENT) -> Result<(), CoreError>,
) -> Result<(), CoreError> {
    let b = pdfium.bindings();
    let base = Document::open(pdfium, temp)?;
    let len = base.file_size();
    import(base.raw())?;
    let file = OpenOptions::new().append(true).open(temp)?;
    let mut writer = BufWriter::with_capacity(1 << 20, file);
    let mut sink = Box::new(AppendSink {
        fw: FPDF_FILEWRITE {
            version: 1,
            WriteBlock: Some(append_block),
        },
        writer: &mut writer,
        skip: len,
        passed: 0,
        head: Vec::with_capacity(PREFIX_SAMPLE as usize),
        tail: Vec::with_capacity(PREFIX_SAMPLE as usize),
        error: None,
    });
    let ok = unsafe { b.FPDF_SaveAsCopy(base.raw(), &mut sink.fw, FPDF_INCREMENTAL) };
    let (passed, head, tail, error) = (
        sink.passed,
        std::mem::take(&mut sink.head),
        std::mem::take(&mut sink.tail),
        sink.error.take(),
    );
    drop(sink);
    drop(base);
    if let Some(error) = error {
        return Err(error.into());
    }
    if ok == 0 || passed <= len {
        return Err(io::Error::other("PDFium 이 덧붙일 증분 구간을 내지 못했습니다").into());
    }
    writer.flush()?;
    let file = writer.into_inner().map_err(|e| e.into_error())?;
    file.sync_all()?;
    let check = File::open(temp)?;
    let head_len = head.len();
    let tail_at = len - tail.len() as u64;
    if read_at(&check, 0, head_len)? != head || read_at(&check, tail_at, tail.len())? != tail {
        return Err(
            io::Error::other("PDFium 이 원본 구간을 다르게 출력해 덧붙이지 않았습니다").into(),
        );
    }
    Ok(())
}

/// 문서 전체를 `path` 에 새 파일로 씁니다(전체 저장, 동기화까지). 파일이 이미 있으면 실패합니다.
fn write_new(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    path: &Path,
) -> Result<(), CoreError> {
    let file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let mut writer = BufWriter::with_capacity(1 << 20, file);
    let mut sink = Box::new(FileSink {
        fw: FPDF_FILEWRITE {
            version: 1,
            WriteBlock: Some(write_block),
        },
        writer: &mut writer,
        error: None,
    });
    let ok = unsafe { b.FPDF_SaveAsCopy(doc, &mut sink.fw, 0) };
    let error = sink.error.take();
    drop(sink);
    if let Some(error) = error {
        return Err(error.into());
    }
    if ok == 0 {
        return Err(io::Error::other("PDFium 이 새 파일을 쓰지 못했습니다").into());
    }
    writer.flush()?;
    let file = writer.into_inner().map_err(|e| e.into_error())?;
    file.sync_all()?;
    Ok(())
}

/// 내보내기 한 묶음을 처리합니다. 모든 출력을 끝냈으면 `Ok(true)` 입니다.
///
/// 지금 출력의 남은 쪽을 추정 크기 `chunk_bytes`(원본 파일 크기 ÷ 쪽 수로 추정)까지 가져옵니다.
/// 출력의 첫 묶음은 새 문서에 가져와 임시 파일에 쓰고, 다음 묶음은 그 임시 파일에 증분으로 덧붙입니다
/// ([`append_increment`]).
/// 출력을 다 채우면 쪽 수를 확인하고 제자리에 옮깁니다(`no_clobber` 면 덮어쓰지 않음). 원본 핸들은 이
/// 묶음 안에서만 열어 둡니다. 실패하면 지금 출력의 임시 파일은 호출자가 지웁니다.
#[allow(clippy::too_many_arguments)]
pub(crate) fn export_step(
    pdfium: &Pdfium,
    apply_ops: ApplyOps,
    progress: &mut ExportProgress,
    outputs: &mut [ExportOutput],
    no_clobber: bool,
    committed: &Mutex<Vec<PathBuf>>,
    chunk_bytes: u64,
) -> Result<bool, CoreError> {
    let b = pdfium.bindings();
    let mut handles: HashMap<usize, Document<'_>> = HashMap::new();
    let mut budget = chunk_bytes.max(1);
    while progress.output < outputs.len() && budget > 0 {
        let output = &mut outputs[progress.output];
        let pages = flatten(output, &progress.sources);
        if pages.is_empty() {
            return Err(CoreError::InvalidArgument("내보낼 쪽이 없습니다".into()));
        }
        let mut end = progress.done;
        let mut cost = 0_u64;
        while end < pages.len()
            && (end == progress.done || (cost < budget && end - progress.done < MAX_CHUNK_PAGES))
        {
            cost += page_cost(&progress.sources[pages[end].0]);
            end += 1;
        }
        let chunk = &pages[progress.done..end];
        let at = progress.done as u32;
        let mut import = |raw| {
            import_chunk(pdfium, &mut handles, &progress.sources, raw, at, chunk)?;
            if !output.annotations.is_empty() {
                let ops: Vec<_> = (at..end as u32)
                    .filter_map(|page| output.annotations.remove(&page))
                    .flatten()
                    .collect();
                if !ops.is_empty() {
                    apply_ops(b, raw, &ops)?;
                }
            }
            Ok(())
        };
        if progress.started {
            append_increment(pdfium, &output.temp, import)?;
        } else {
            let dest = NewDocument::create(b)?;
            import(dest.raw)?;
            write_new(b, dest.raw, &output.temp)?;
            progress.started = true;
        }
        progress.done = end;
        budget = budget.saturating_sub(cost);
        if progress.done == pages.len() {
            let written = Document::open(pdfium, &output.temp)?.page_count() as usize;
            if written != pages.len() {
                return Err(io::Error::other(format!(
                    "쓴 파일의 쪽 수({written})가 기대({})와 다릅니다",
                    pages.len()
                ))
                .into());
            }
            commit(&output.temp, &output.target, no_clobber)?;
            committed
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(output.target.clone());
            progress.counts.push(pages.len() as u32);
            progress.output += 1;
            progress.done = 0;
            progress.started = false;
        }
    }
    Ok(progress.output == outputs.len())
}

/// 출력 하나에 넣을 (원본 번호, 쪽 번호) 를 순서대로 펼칩니다.
fn flatten(output: &ExportOutput, sources: &[FileSnapshot]) -> Vec<(usize, u32)> {
    let mut pages = Vec::new();
    for (source, selection) in &output.parts {
        match selection {
            PageSel::All => pages.extend((0..sources[*source].page_count()).map(|p| (*source, p))),
            PageSel::List(list) => pages.extend(list.iter().map(|&p| (*source, p))),
        }
    }
    pages
}

/// 원본 쪽 하나의 추정 데이터 크기(원본 파일 크기 ÷ 쪽 수)입니다.
fn page_cost(source: &FileSnapshot) -> u64 {
    (source.len() / u64::from(source.page_count().max(1))).max(1)
}

/// 묶음의 쪽을 `dest` 의 `at` 위치부터 가져옵니다. 같은 원본의 이어진 쪽은 한 번에 가져옵니다.
fn import_chunk<'a>(
    pdfium: &'a Pdfium,
    handles: &mut HashMap<usize, Document<'a>>,
    sources: &[FileSnapshot],
    dest: FPDF_DOCUMENT,
    at: u32,
    chunk: &[(usize, u32)],
) -> Result<(), CoreError> {
    let b = pdfium.bindings();
    let mut offset = at;
    for run in chunk.chunk_by(|x, y| x.0 == y.0) {
        let source = run[0].0;
        let handle = match handles.entry(source) {
            std::collections::hash_map::Entry::Occupied(slot) => slot.into_mut(),
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(Document::open_snapshot(pdfium, &sources[source])?)
            }
        };
        let indices: Vec<c_int> = run.iter().map(|&(_, page)| page as c_int).collect();
        let ok = unsafe {
            b.FPDF_ImportPagesByIndex(
                dest,
                handle.raw(),
                indices.as_ptr(),
                indices.len() as c_ulong,
                offset as c_int,
            )
        };
        if ok == 0 {
            return Err(io::Error::other("원본에서 쪽을 가져오지 못했습니다").into());
        }
        offset += run.len() as u32;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 파일 경로
// ---------------------------------------------------------------------------

/// `target` 과 같은 폴더의 숨은 임시 파일 경로를 만듭니다(아직 만들지 않음).
pub(crate) fn temp_path(target: &Path) -> PathBuf {
    let dir = target
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "pages".into());
    dir.join(format!(
        ".{name}.mpdf-{}-{}.tmp",
        std::process::id(),
        TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ))
}

/// 써 넣을 실제 경로를 정합니다. 심볼릭 링크면 가리키는 파일을 쓰고, 폴더·읽기 전용 파일·없는 폴더는
/// 거절합니다(저장 모듈과 같은 규칙).
pub(crate) fn resolve_output(target: &Path) -> Result<PathBuf, CoreError> {
    match fs::symlink_metadata(target) {
        Ok(meta) if meta.file_type().is_symlink() => resolve_output(&fs::canonicalize(target)?),
        Ok(meta) if meta.is_dir() => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("저장 위치가 폴더입니다: {}", target.display()),
        )
        .into()),
        Ok(meta) if meta.permissions().readonly() => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "읽기 전용 파일에는 저장할 수 없습니다: {}",
                target.display()
            ),
        )
        .into()),
        Ok(_) => Ok(target.to_path_buf()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let parent = target
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            if !parent.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("저장할 폴더가 없습니다: {}", parent.display()),
                )
                .into());
            }
            Ok(target.to_path_buf())
        }
        Err(error) => Err(error.into()),
    }
}

/// 이미 있는 파일이라 쓰지 않았다는 오류입니다.
pub(crate) fn already_exists(path: &Path) -> io::Error {
    io::Error::new(
        io::ErrorKind::AlreadyExists,
        format!("같은 이름의 파일이 이미 있습니다: {}", path.display()),
    )
}

/// 임시 파일을 `target` 으로 옮깁니다. `no_clobber` 면 그사이 생긴 파일을 덮어쓰지 않고 실패합니다
/// (하드 링크로 옮기고, 하드 링크를 못 쓰는 파일 시스템이면 확인 후 이름 바꾸기).
pub(crate) fn commit(temp: &Path, target: &Path, no_clobber: bool) -> io::Result<()> {
    if no_clobber {
        match fs::hard_link(temp, target) {
            Ok(()) => {
                let _ = fs::remove_file(temp);
                return Ok(());
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                return Err(already_exists(target));
            }
            Err(_) if fs::symlink_metadata(target).is_ok() => return Err(already_exists(target)),
            Err(_) => {}
        }
    }
    fs::rename(temp, target)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 시험용 쪽 크기입니다(쪽마다 다르게 해서 크기 검사가 순서를 가려내게 합니다).
    fn sizes(count: u32) -> Vec<PageSize> {
        (0..count)
            .map(|i| PageSize {
                width: 100.0 + i as f32,
                height: 200.0,
            })
            .collect()
    }

    /// 편집 항목 목록입니다(빈 쪽 없음).
    fn entries(order: &[(u32, u16)]) -> PageEdit {
        PageEdit {
            pages: order
                .iter()
                .map(|&(source, rotate_by)| PageEditEntry { source, rotate_by })
                .collect(),
            blanks: Vec::new(),
        }
    }

    /// 빈 쪽 목록을 더한 편집입니다. 빈 쪽은 (자리, 너비, 높이) 입니다.
    fn with_blanks(order: &[(u32, u16)], blanks: &[(u32, f32, f32)]) -> PageEdit {
        PageEdit {
            blanks: blanks
                .iter()
                .map(|&(index, width, height)| BlankPage {
                    index,
                    width,
                    height,
                })
                .collect(),
            ..entries(order)
        }
    }

    /// 계획의 삭제·옮기기를 목록에 흉내 내어 결과 순서를 만듭니다(`FPDF_MovePages` 와 같은 의미).
    fn simulate(count: u32, plan: &EditPlan) -> Vec<u32> {
        let mut pages: Vec<u32> = (0..count).collect();
        for &page in &plan.delete {
            pages.remove(page as usize);
        }
        for &(from, to) in &plan.moves {
            let page = pages.remove(from as usize);
            pages.insert(to as usize, page);
        }
        pages
    }

    /// [`simulate`] 뒤에 빈 쪽을 계획 순서대로 끼운 결과입니다(`FPDFPage_New` 와 같은 의미). 빈 쪽은 `None` 입니다.
    fn simulate_with_blanks(count: u32, plan: &EditPlan) -> Vec<Option<u32>> {
        let mut pages: Vec<Option<u32>> = simulate(count, plan).into_iter().map(Some).collect();
        for blank in &plan.blanks {
            pages.insert(blank.index as usize, None);
        }
        pages
    }

    /// 빈 목록·범위 밖·중복·잘못된 회전을 거절하는지 확인합니다.
    #[test]
    fn rejects_bad_edits() {
        let s = sizes(3);
        for bad in [
            entries(&[]),
            entries(&[(3, 0)]),
            entries(&[(0, 0), (0, 0)]),
            entries(&[(0, 45)]),
        ] {
            assert!(
                matches!(plan_edit(&s, &bad), Err(CoreError::InvalidArgument(_))),
                "{bad:?}"
            );
        }
    }

    /// 순서 그대로·회전 없음은 할 일이 없고, 삭제·회전은 옮기기 없이 계획되는지 확인합니다.
    #[test]
    fn identity_and_delete_need_no_moves() {
        let s = sizes(4);
        assert!(
            plan_edit(&s, &entries(&[(0, 0), (1, 0), (2, 0), (3, 0)]))
                .unwrap()
                .is_noop()
        );
        let plan = plan_edit(&s, &entries(&[(0, 0), (2, 90), (3, 0)])).unwrap();
        assert_eq!(plan.delete, vec![1]);
        assert!(plan.moves.is_empty());
        assert_eq!(
            plan.loads,
            vec![PageLoad {
                page: 2,
                pin: false,
                turns: 1
            }]
        );
        assert_eq!(
            plan.sizes[1],
            PageSize {
                width: 200.0,
                height: 102.0
            },
            "90도면 가로·세로가 바뀝니다"
        );
    }

    /// 한 쪽을 끝으로 보내면 그 쪽만 옮기는지(가장 긴 증가 부분 수열), 거꾸로 뒤집으면 n-1 쪽을 옮기는지 확인합니다.
    #[test]
    fn moves_only_pages_outside_longest_run() {
        let s = sizes(5);
        let plan = plan_edit(&s, &entries(&[(1, 0), (2, 0), (3, 0), (4, 0), (0, 0)])).unwrap();
        assert_eq!(plan.moves.len(), 1);
        assert_eq!(plan.moved, vec![(4, 0)]);
        assert!(plan.loads.iter().all(|l| l.pin && l.page == 0));
        let reversed = plan_edit(&s, &entries(&[(4, 0), (3, 0), (2, 0), (1, 0), (0, 0)])).unwrap();
        assert_eq!(reversed.moves.len(), 4);
        assert_eq!(simulate(5, &reversed), vec![4, 3, 2, 1, 0]);
    }

    /// 여러 순열·삭제 조합에서 계획대로 옮기면 언제나 요청한 순서가 되는지 확인합니다.
    #[test]
    fn plans_reach_requested_order() {
        // 결정적인 의사 난수(선형 합동)로 순열을 만듭니다.
        let mut seed = 12345_u64;
        let mut next = || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) as u32
        };
        for count in 1..12_u32 {
            for _ in 0..50 {
                let mut order: Vec<u32> = (0..count).collect();
                for i in (1..order.len()).rev() {
                    order.swap(i, next() as usize % (i + 1));
                }
                let keep = 1 + next() as usize % order.len();
                order.truncate(keep);
                let list: Vec<(u32, u16)> = order.iter().map(|&p| (p, 0)).collect();
                let plan = plan_edit(&sizes(count), &entries(&list)).unwrap();
                assert_eq!(simulate(count, &plan), order, "{count}쪽 {order:?}");
                let lis = {
                    let mut kept = order.clone();
                    kept.sort_unstable();
                    let ranks: Vec<u32> = order
                        .iter()
                        .map(|p| kept.iter().position(|k| k == p).unwrap() as u32)
                        .collect();
                    longest_increasing(&ranks).iter().filter(|&&k| k).count()
                };
                assert_eq!(
                    plan.moves.len(),
                    order.len() - lis,
                    "옮기는 쪽 수는 최소여야 합니다"
                );
            }
        }
    }

    /// 빈 쪽은 요청한 결과 번호에 놓이고, 원래 쪽은 남은 번호를 순서대로 받으며, 크기·옮긴 쪽 번호가
    /// 빈 쪽만큼 보정되는지 확인합니다(맨 앞·가운데·맨 끝·여러 개, 순서를 섞어 넣어도 같음).
    #[test]
    fn blanks_land_at_requested_indices() {
        let s = sizes(3);
        let plan = plan_edit(
            &s,
            &with_blanks(
                &[(2, 0), (0, 90), (1, 0)],
                &[(5, 50.0, 60.0), (0, 10.0, 20.0), (3, 30.0, 40.0)],
            ),
        )
        .unwrap();
        assert!(!plan.is_noop());
        assert_eq!(
            plan.blanks.iter().map(|b| b.index).collect::<Vec<_>>(),
            vec![0, 3, 5],
            "끼우는 순서는 결과 번호 오름차순입니다"
        );
        assert_eq!(
            simulate_with_blanks(3, &plan),
            vec![None, Some(2), Some(0), None, Some(1), None]
        );
        let dims: Vec<(f32, f32)> = plan.sizes.iter().map(|s| (s.width, s.height)).collect();
        assert_eq!(
            dims,
            vec![
                (10.0, 20.0),
                (102.0, 200.0),
                (200.0, 100.0),
                (30.0, 40.0),
                (101.0, 200.0),
                (50.0, 60.0)
            ]
        );
        // 2쪽을 맨 앞으로 옮기면(옮기기 전 결과 0번) 빈 쪽 하나가 앞에 있어 결과 1번입니다.
        for &(result, original) in &plan.moved {
            assert_eq!(
                simulate_with_blanks(3, &plan)[result as usize],
                Some(original)
            );
        }
        assert!(!plan.moved.is_empty());
    }

    /// 빈 쪽만 넣는 편집은 지우기·옮기기·불러오기 없이 끼우기만 하고, 빈 쪽이 없으면 기존 계획과 같은지 확인합니다.
    #[test]
    fn blanks_only_edit_and_empty_blanks_match_old_plan() {
        let s = sizes(4);
        let plan = plan_edit(
            &s,
            &with_blanks(&[(0, 0), (1, 0), (2, 0), (3, 0)], &[(4, 300.0, 400.0)]),
        )
        .unwrap();
        assert!(plan.loads.is_empty() && plan.delete.is_empty() && plan.moves.is_empty());
        assert!(!plan.is_noop(), "빈 쪽을 끼우면 파일을 바꿉니다");
        assert_eq!(plan.sizes.len(), 5);
        assert_eq!(
            plan.sizes[4],
            PageSize {
                width: 300.0,
                height: 400.0
            }
        );
        let order = [(3, 0), (0, 90), (2, 0)];
        let old = plan_edit(&s, &entries(&order)).unwrap();
        assert!(old.blanks.is_empty());
        assert_eq!(plan_edit(&s, &with_blanks(&order, &[])).unwrap(), old);
    }

    /// 빈 쪽의 잘못된 자리(범위 밖·중복)와 크기(0·음수·무한·한계 초과)를 거절하는지 확인합니다.
    #[test]
    fn rejects_bad_blanks() {
        let s = sizes(2);
        let keep = [(0, 0), (1, 0)];
        for bad in [
            with_blanks(&keep, &[(3, 10.0, 10.0)]),
            with_blanks(&keep, &[(1, 10.0, 10.0), (1, 20.0, 20.0)]),
            with_blanks(&keep, &[(0, 0.0, 10.0)]),
            with_blanks(&keep, &[(0, 10.0, -1.0)]),
            with_blanks(&keep, &[(0, f32::INFINITY, 10.0)]),
            with_blanks(&keep, &[(0, f32::NAN, 10.0)]),
            with_blanks(&keep, &[(0, 14_400.5, 10.0)]),
            with_blanks(&[], &[(0, 10.0, 10.0)]),
        ] {
            assert!(
                matches!(plan_edit(&s, &bad), Err(CoreError::InvalidArgument(_))),
                "{bad:?}"
            );
        }
        assert!(
            plan_edit(
                &s,
                &with_blanks(&keep, &[(3, 14_400.0, 1.0), (2, 1.0, 1.0)])
            )
            .is_ok()
        );
    }

    /// 임시 경로가 같은 폴더의 숨은 파일이고 매번 다른지 확인합니다.
    #[test]
    fn temp_paths_are_hidden_siblings() {
        let target = Path::new("/tmp/out/doc.pdf");
        let (a, b) = (temp_path(target), temp_path(target));
        assert_ne!(a, b);
        assert_eq!(a.parent(), target.parent());
        assert!(
            a.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".doc.pdf.mpdf-")
        );
    }

    /// 덮어쓰지 않는 옮기기는 이미 있는 파일을 그대로 두고 실패하는지 확인합니다.
    #[test]
    fn no_clobber_commit_keeps_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let temp = dir.path().join("t.tmp");
        let target = dir.path().join("a.pdf");
        fs::write(&temp, b"new").unwrap();
        fs::write(&target, b"old").unwrap();
        let error = commit(&temp, &target, true).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&target).unwrap(), b"old");
        fs::remove_file(&target).unwrap();
        commit(&temp, &target, true).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert!(!temp.exists(), "임시 파일은 남지 않아야 합니다");
    }
}
