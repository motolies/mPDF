//! 최근에 그린 쪽 핸들을 열어 두는 LRU 캐시입니다.
//!
//! PDFium 은 디코딩한 이미지를 쪽 객체의 이미지 캐시에 보관합니다. 쪽을 닫으면 디코딩 결과도
//! 사라지므로, 스캔 책처럼 이미지 디코딩이 비싼 문서는 쪽 핸들을 열어 두는 것이 곧 이미지 캐시입니다.
//! 대신 열어 둔 쪽마다 디코딩 결과가 메모리에 남으므로 개수를 상수로 묶습니다.
//!
//! 캐시는 문서별이 아니라 엔진 전체에서 하나입니다. 탭을 여러 개 열어도 화면에 보이는 문서가
//! 자리를 차지하고, 뒤에 있는 탭의 쪽은 자연히 밀려나 메모리 상한이 문서 수에 비례해 늘지 않습니다.
//!
//! 검색·썸네일처럼 한 번 쓰고 마는 쪽은 캐시에 넣지 않고 열었다가 바로 닫습니다(`borrow_or_open`).
//! 그래야 사이드바 썸네일 생성이 화면에 보이는 쪽의 디코딩 결과를 밀어내지 않습니다.
//!
//! 쪽을 새로 불러올 때(캐시에 없던 쪽)는 호출자가 준 `prepare` 를 불러온 직후 한 번 부릅니다.
//! 워커는 여기서 주석을 읽고 mPDF 주석을 숨기므로, 밀려났다가 다시 불러온 쪽도 다시 숨겨집니다.
//!
//! 모든 호출은 워커 스레드에서만 합니다. 쪽은 반드시 소속 문서보다 먼저 닫아야 하므로
//! 워커는 문서를 닫기 전에 `remove_doc` 을 부릅니다.

use std::os::raw::c_int;

use pdfium_render::prelude::{
    FPDF_DOCUMENT, FPDF_PAGE, FPDF_TEXTPAGE, PdfiumError, PdfiumInternalError,
    PdfiumLibraryBindings,
};

use crate::CoreError;
use crate::types::DocId;

/// 엔진 전체에서 열어 둘 쪽 핸들 수의 기본값입니다.
///
/// 실제 526MB 스캔 책(JPEG2000, 958쪽)을 1600px 너비 맞춤·1024 타일로 잰 값(`measure` 테스트,
/// macOS arm64)에 근거합니다.
/// - 하한: 두 쪽에 걸친 화면에서 타일 12개를 번갈아 그리면 캐시 1쪽은 1042~1060ms, 2쪽 이상은
///   264~284ms 입니다(2026-12-24 M1). 동시에 보이는 쪽 수(너비 맞춤에서 2쪽)보다 작으면 쪽을 오갈 때마다
///   다시 디코딩합니다.
/// - 메모리(2026-12-24 M2, 문서 핸들 갈아 끼우기 적용 뒤): 캐시 한 쪽이 디코딩한 스캔 이미지로 약 20~40MB를
///   쥡니다. 열기 직후 주석 목록 → 전체 검색 → 958쪽을 차례로 그린 뒤 코어 footprint 는 캐시 6쪽 370MB
///   (피크 441MB), 3쪽 276MB(피크 361MB), 2쪽 294MB(피크 429MB) 였습니다. 3쪽 아래에서는 할당기가 쥐는
///   빈 영역(실행마다 100~200MB)이 값을 좌우해 더 줄여도 이득이 없습니다.
/// - 3쪽이면 보이는 2쪽 + 방금 떠난 1쪽을 담습니다. 두 쪽 이상 되돌아가면 쪽당 약 116ms 로 다시
///   디코딩합니다(6쪽일 때는 5쪽까지 21ms).
pub(crate) const PAGE_CACHE_CAPACITY: usize = 3;

/// 캐시에 들어 있는 쪽 하나입니다.
pub(crate) struct CachedPage {
    doc: DocId,
    /// 이 쪽을 연 문서 핸들입니다. 보기용 핸들을 갈아 끼운 뒤에도 옛 핸들의 쪽이 남을 수 있습니다.
    raw: FPDF_DOCUMENT,
    index: u32,
    page: FPDF_PAGE,
    text: Option<FPDF_TEXTPAGE>,
    last_used: u64,
}

/// 캐시에 넣지 않고 연 쪽입니다. drop 될 때 텍스트 쪽과 쪽을 닫습니다.
pub(crate) struct OwnedPage {
    bindings: &'static dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    text: Option<FPDF_TEXTPAGE>,
}

impl Drop for OwnedPage {
    /// 텍스트 쪽을 먼저 닫고 쪽을 닫습니다(PDFium 이 요구하는 순서).
    fn drop(&mut self) {
        close_page(self.bindings, self.page, self.text.take());
    }
}

/// 작업 하나가 쓰는 쪽 핸들입니다. 캐시에 있는 쪽이거나 이번 작업만 쓰고 닫을 쪽입니다.
pub(crate) enum PageAccess<'c> {
    Cached(&'c mut CachedPage, &'static dyn PdfiumLibraryBindings),
    Owned(OwnedPage),
}

impl PageAccess<'_> {
    /// 원시 쪽 핸들입니다. 이 값보다 오래 보관하지 마세요.
    pub(crate) fn handle(&self) -> FPDF_PAGE {
        match self {
            PageAccess::Cached(entry, _) => entry.page,
            PageAccess::Owned(owned) => owned.page,
        }
    }

    /// 텍스트 쪽 핸들을 처음 요청할 때 불러와 함께 보관합니다. 불러오지 못하면 `None` 입니다.
    pub(crate) fn text(&mut self) -> Option<FPDF_TEXTPAGE> {
        let (slot, page, bindings) = match self {
            PageAccess::Cached(entry, bindings) => (&mut entry.text, entry.page, *bindings),
            PageAccess::Owned(owned) => (&mut owned.text, owned.page, owned.bindings),
        };
        if slot.is_none() {
            let text = unsafe { bindings.FPDFText_LoadPage(page) };
            #[cfg(test)]
            if !text.is_null() {
                live::TEXT_PAGES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            if !text.is_null() {
                *slot = Some(text);
            }
        }
        *slot
    }
}

/// 엔진 전체 쪽 핸들 LRU 캐시입니다.
pub(crate) struct PageCache {
    bindings: &'static dyn PdfiumLibraryBindings,
    capacity: usize,
    tick: u64,
    entries: Vec<CachedPage>,
}

impl PageCache {
    /// 최대 `capacity` 쪽을 열어 두는 캐시를 만듭니다. 0 이면 캐시하지 않습니다.
    pub(crate) fn new(bindings: &'static dyn PdfiumLibraryBindings, capacity: usize) -> Self {
        Self {
            bindings,
            capacity,
            tick: 0,
            entries: Vec::with_capacity(capacity),
        }
    }

    /// 다시 쓸 쪽(화면에 보이는 쪽)을 얻습니다. 캐시에 있으면 최근 사용으로 표시하고,
    /// 없으면 열어서 캐시에 넣습니다. 자리가 없으면 가장 오래 안 쓴 쪽을 닫습니다.
    ///
    /// `prepare` 는 쪽을 새로 불러왔을 때만(캐시에 없던 쪽) 불러온 직후 한 번 불립니다.
    /// 워커는 여기서 주석을 읽고 mPDF 주석을 숨깁니다.
    pub(crate) fn acquire(
        &mut self,
        doc: DocId,
        raw: FPDF_DOCUMENT,
        index: u32,
        prepare: &mut dyn FnMut(FPDF_PAGE),
    ) -> Result<PageAccess<'_>, CoreError> {
        self.tick += 1;
        let tick = self.tick;
        if let Some(position) = self.position(doc, index) {
            let entry = &mut self.entries[position];
            entry.last_used = tick;
            return Ok(PageAccess::Cached(entry, self.bindings));
        }

        let page = load_page(self.bindings, raw, index)?;
        prepare(page);
        if self.capacity == 0 {
            return Ok(PageAccess::Owned(OwnedPage {
                bindings: self.bindings,
                page,
                text: None,
            }));
        }
        if self.entries.len() >= self.capacity {
            self.evict_oldest();
        }
        self.entries.push(CachedPage {
            doc,
            raw,
            index,
            page,
            text: None,
            last_used: tick,
        });
        let entry = self
            .entries
            .last_mut()
            .expect("방금 넣은 쪽이 있어야 합니다");
        Ok(PageAccess::Cached(entry, self.bindings))
    }

    /// 한 번 쓰고 말 쪽(검색·썸네일)을 얻습니다. 캐시에 있으면 사용 순서를 바꾸지 않고 빌려 주고,
    /// 없으면 캐시에 넣지 않고 열어서 작업이 끝나면 닫히게 합니다.
    ///
    /// `prepare` 는 쪽을 새로 열었을 때만 연 직후 한 번 불립니다([`PageCache::acquire`] 와 같음).
    pub(crate) fn borrow_or_open(
        &mut self,
        doc: DocId,
        raw: FPDF_DOCUMENT,
        index: u32,
        prepare: &mut dyn FnMut(FPDF_PAGE),
    ) -> Result<PageAccess<'_>, CoreError> {
        if let Some(position) = self.position(doc, index) {
            return Ok(PageAccess::Cached(
                &mut self.entries[position],
                self.bindings,
            ));
        }
        let page = load_page(self.bindings, raw, index)?;
        prepare(page);
        Ok(PageAccess::Owned(OwnedPage {
            bindings: self.bindings,
            page,
            text: None,
        }))
    }

    /// 캐시에 (문서, 쪽)이 있는지 확인합니다. 사용 순서는 바꾸지 않습니다.
    pub(crate) fn contains(&self, doc: DocId, index: u32) -> bool {
        self.position(doc, index).is_some()
    }

    /// 이 문서 핸들에서 연 쪽이 캐시에 남아 있는지 확인합니다. 없으면 그 핸들을 닫아도 됩니다.
    pub(crate) fn holds_handle(&self, raw: FPDF_DOCUMENT) -> bool {
        self.entries.iter().any(|entry| entry.raw == raw)
    }

    /// 한 문서의 쪽을 모두 닫습니다. 문서를 닫기 전에 반드시 불러야 합니다.
    pub(crate) fn remove_doc(&mut self, doc: DocId) {
        let bindings = self.bindings;
        self.entries.retain_mut(|entry| {
            if entry.doc != doc {
                return true;
            }
            close_page(bindings, entry.page, entry.text.take());
            false
        });
    }

    /// 캐시의 쪽을 모두 닫습니다. 워커가 끝날 때 문서보다 먼저 부릅니다.
    pub(crate) fn clear(&mut self) {
        for mut entry in self.entries.drain(..) {
            close_page(self.bindings, entry.page, entry.text.take());
        }
    }

    /// 지금 열어 둔 쪽 수입니다.
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    /// 캐시에서 (문서, 쪽) 항목의 위치를 찾습니다.
    fn position(&self, doc: DocId, index: u32) -> Option<usize> {
        self.entries
            .iter()
            .position(|entry| entry.doc == doc && entry.index == index)
    }

    /// 가장 오래 안 쓴 쪽을 닫고 캐시에서 뺍니다.
    fn evict_oldest(&mut self) {
        let Some(oldest) = self
            .entries
            .iter()
            .enumerate()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(position, _)| position)
        else {
            return;
        };
        let mut entry = self.entries.swap_remove(oldest);
        close_page(self.bindings, entry.page, entry.text.take());
    }
}

impl Drop for PageCache {
    /// 남은 쪽을 닫습니다. 워커는 문서보다 먼저 이 캐시를 정리합니다.
    fn drop(&mut self) {
        self.clear();
    }
}

/// 쪽을 엽니다. PDFium 이 실패하면 쪽 오류로 바꿉니다.
fn load_page(
    bindings: &dyn PdfiumLibraryBindings,
    raw: FPDF_DOCUMENT,
    index: u32,
) -> Result<FPDF_PAGE, CoreError> {
    let index = c_int::try_from(index)
        .map_err(|_| CoreError::InvalidArgument(format!("쪽 번호가 너무 큽니다: {index}")))?;
    let page = unsafe { bindings.FPDF_LoadPage(raw, index) };
    if page.is_null() {
        return Err(CoreError::Pdfium(PdfiumError::PdfiumLibraryInternalError(
            PdfiumInternalError::PageError,
        )));
    }
    #[cfg(test)]
    live::PAGES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    Ok(page)
}

/// 텍스트 쪽(있으면)을 닫고 쪽을 닫습니다.
fn close_page(bindings: &dyn PdfiumLibraryBindings, page: FPDF_PAGE, text: Option<FPDF_TEXTPAGE>) {
    unsafe {
        if let Some(text) = text {
            bindings.FPDFText_ClosePage(text);
            #[cfg(test)]
            live::TEXT_PAGES.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        }
        bindings.FPDF_ClosePage(page);
    }
    #[cfg(test)]
    live::PAGES.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
}

/// 테스트 전용: 지금 열려 있는 쪽·텍스트 쪽 핸들 수입니다. 열고 닫는 짝이 맞는지(우리 쪽 누수가
/// 없는지) 확인하는 데 씁니다.
#[cfg(test)]
pub(crate) mod live {
    use std::sync::atomic::AtomicI64;

    /// 열려 있는 `FPDF_PAGE` 수
    pub(crate) static PAGES: AtomicI64 = AtomicI64::new(0);
    /// 열려 있는 `FPDF_TEXTPAGE` 수
    pub(crate) static TEXT_PAGES: AtomicI64 = AtomicI64::new(0);
}
