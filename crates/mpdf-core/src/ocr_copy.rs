//! 원본을 덮어쓰지 않고 OCR 글자층을 붙입니다. 저장 한 묶음마다 워커를 돌려줍니다.

use crate::{
    CoreError, Engine,
    document::Document,
    engine::lock,
    pages,
    queue::{Job, Priority},
    save,
    types::{DocId, OcrWord},
};
use pdfium_render::prelude::{
    FPDF_DOCUMENT, FPDF_FONT, FPDF_PAGE, Pdfium, PdfiumLibraryBindings,
    PdfiumLibraryBindingsAccessor,
};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

type Layer = Vec<(u32, Vec<OcrWord>)>;

pub(crate) struct Batch {
    temp: PathBuf,
    first: bool,
    pages: Layer,
    cancelled: Arc<AtomicBool>,
}

impl Engine {
    /// 시작 시 원본을 검사하고 저장 때 비교할 파일 키를 돌려줍니다.
    pub fn ocr_source(&self, doc: DocId) -> Result<String, CoreError> {
        let entry = self.entry(doc)?;
        self.call(Priority::Control, Some(doc), None, |reply| Job::OcrCopy {
            doc,
            batch: None,
            reply,
        })?;
        Ok(entry.thumb_key.clone())
    }

    /// 사본에만 글자층을 추가합니다. 다른 탭이나 기존 파일을 덮어쓰지 않습니다.
    pub fn write_ocr_copy(
        &self,
        doc: DocId,
        target: &Path,
        mut layer: Layer,
        cancelled: Arc<AtomicBool>,
        source_key: &str,
    ) -> Result<(), CoreError> {
        let entry = self.entry(doc)?;
        let _saving = lock(&entry.save_lock);
        if self.entry(doc)?.thumb_key != source_key {
            return Err(CoreError::FileChanged);
        }
        let target = self.output_target(target)?;
        if target.try_exists()? {
            return Err(pages::already_exists(&target).into());
        }
        layer.sort_by_key(|(page, _)| *page);
        if layer.windows(2).any(|w| w[0].0 == w[1].0) {
            return Err(CoreError::InvalidArgument("OCR 쪽이 중복되었습니다".into()));
        }
        validate_layer(&layer, entry.page_sizes.len())?;
        check(&cancelled)?;
        let temp = pages::temp_path(&target);
        std::fs::File::create_new(&temp)?;
        let result = (|| {
            let mut first = true;
            let mut iter = layer
                .into_iter()
                .filter(|(_, words)| !words.is_empty())
                .peekable();
            loop {
                check(&cancelled)?;
                let pages = iter.by_ref().take(pages::PASS_PAGE_LOADS).collect();
                let batch = Batch {
                    temp: temp.clone(),
                    first,
                    pages,
                    cancelled: cancelled.clone(),
                };
                self.call(Priority::Search, Some(doc), None, |reply| Job::OcrCopy {
                    doc,
                    batch: Some(batch),
                    reply,
                })?;
                first = false;
                if iter.peek().is_none() {
                    break;
                }
            }
            check(&cancelled)?;
            Ok(pages::commit(&temp, &target, true)?)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(temp);
        }
        result
    }
}

/// 새 이미지 PDF와 기존 PDF에 같은 글자 위치 검증을 적용합니다.
pub(crate) fn validate_layer(layer: &[(u32, Vec<OcrWord>)], count: usize) -> Result<(), CoreError> {
    for (page, words) in layer {
        if *page as usize >= count
            || words.iter().any(|w| {
                !(0.0 <= w.left
                    && w.left < w.right
                    && w.right <= 1.0
                    && 0.0 <= w.top
                    && w.top < w.bottom
                    && w.bottom <= 1.0)
                    || w.text.is_empty()
                    || w.text.chars().any(char::is_control)
            })
        {
            return Err(CoreError::InvalidArgument(
                "OCR 쪽 또는 글자 위치가 잘못되었습니다".into(),
            ));
        }
    }
    Ok(())
}

/// 인식 작업 취소 확인입니다.
fn check(flag: &AtomicBool) -> Result<(), CoreError> {
    if flag.load(Ordering::Relaxed) {
        Err(CoreError::Cancelled)
    } else {
        Ok(())
    }
}

/// 워커의 별도 저장 핸들에만 씁니다. 앞 묶음의 결과를 다음 묶음 입력으로 씁니다.
pub(crate) fn process(
    pdfium: &Pdfium,
    view: &Document<'_>,
    source: &Path,
    batch: Option<Batch>,
) -> Result<(), CoreError> {
    if view.changed_on_disk(source)? {
        return Err(CoreError::FileChanged);
    }
    let b = pdfium.bindings();
    if unsafe {
        b.FPDF_GetSecurityHandlerRevision(view.raw()) != -1
            || b.FPDF_GetSignatureCount(view.raw()) != 0
    } {
        return Err(CoreError::Unsupported(
            "암호화되거나 서명된 문서는 글자를 인식할 수 없습니다".into(),
        ));
    }
    let Some(batch) = batch else { return Ok(()) };
    check(&batch.cancelled)?;
    let input = if batch.first { source } else { &batch.temp };
    save::save_document(pdfium, input, &batch.temp, &mut |b, doc| {
        insert(b, doc, &batch)
    })?;
    if view.changed_on_disk(source)? {
        return Err(CoreError::FileChanged);
    }
    let result = Document::open(pdfium, &batch.temp)?;
    if result.page_sizes() != view.page_sizes() {
        return Err(CoreError::FileStructureChanged);
    }
    Ok(())
}

/// PDFium이 글자 객체를 쓰지 못한 경우입니다.
fn failed() -> CoreError {
    CoreError::InvalidArgument("OCR 글자층을 기록하지 못했습니다".into())
}

/// 보이지 않는 단일폭 글꼴을 묶음 안에서 공유합니다. ToUnicode만으로 원문을 복원합니다.
fn insert(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    batch: &Batch,
) -> Result<(), CoreError> {
    let mut ids = BTreeMap::new();
    for (_, words) in &batch.pages {
        for c in words.iter().flat_map(|w| w.text.chars()) {
            let id = u16::try_from(ids.len() + 1).map_err(|_| failed())?;
            ids.entry(c).or_insert(id);
        }
    }
    if ids.is_empty() {
        return Ok(());
    }
    let cmap = crate::annot::font::to_unicode_cmap(&ids.iter().map(|(&c, &id)| (id, c)).collect());
    let count = u16::try_from(ids.len() + 1).map_err(|_| failed())?;
    let ttf = crate::ocr_font::ocr_ttf(None);
    let map: Vec<_> = (0..count).flat_map(|id| id.min(1).to_be_bytes()).collect();
    let font = unsafe {
        b.FPDFText_LoadCidType2Font(
            doc,
            ttf.as_ptr(),
            ttf.len() as u32,
            &cmap,
            map.as_ptr(),
            map.len() as u32,
        )
    };
    if font.is_null() {
        return Err(failed());
    }
    let result = batch.pages.iter().try_for_each(|(index, words)| {
        check(&batch.cancelled)?;
        let page = unsafe { b.FPDF_LoadPage(doc, *index as i32) };
        if page.is_null() {
            return Err(failed());
        }
        let result = add_words(b, doc, page, font, &ids, words);
        unsafe { b.FPDF_ClosePage(page) };
        result
    });
    unsafe { b.FPDFFont_Close(font) };
    result
}

/// 표시 좌표를 PDF 원점·자르기·회전이 적용된 쪽 좌표로 역변환합니다.
fn add_words(
    b: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    font: FPDF_FONT,
    ids: &BTreeMap<char, u16>,
    words: &[OcrWord],
) -> Result<(), CoreError> {
    let point = |x: f32, y: f32| {
        let (mut px, mut py) = (0., 0.);
        const SIDE: i32 = 1000000;
        let ok = unsafe {
            b.FPDF_DeviceToPage(
                page,
                0,
                0,
                SIDE,
                SIDE,
                0,
                (x * SIDE as f32) as i32,
                (y * SIDE as f32) as i32,
                &mut px,
                &mut py,
            )
        };
        if ok == 0 { Err(failed()) } else { Ok((px, py)) }
    };
    for w in words {
        let codes: Vec<_> = w.text.chars().map(|c| ids[&c] as u32).collect();
        let (x, y) = point(w.left, w.bottom)?;
        let (r, s) = point(w.right, w.bottom)?;
        let (t, u) = point(w.left, w.top)?;
        let n = codes.len() as f64;
        let (dx, dy) = (t - x, u - y);
        unsafe {
            let obj = b.FPDFPageObj_CreateTextObj(doc, font, 1.);
            if obj.is_null() {
                return Err(failed());
            }
            if b.FPDFText_SetCharcodes(obj, codes.as_ptr(), codes.len()) == 0
                || b.FPDFTextObj_SetTextRenderMode(obj, 3) == 0
            {
                b.FPDFPageObj_Destroy(obj);
                return Err(failed());
            }
            b.FPDFPageObj_Transform(
                obj,
                (r - x) / n,
                (s - y) / n,
                dx,
                dy,
                x + 0.2 * dx,
                y + 0.2 * dy,
            );
            if b.FPDFPage_InsertObject(page, obj) == 0 {
                return Err(failed());
            }
        }
    }
    if unsafe { b.FPDFPage_GenerateContent(page) } == 0 {
        return Err(failed());
    }
    Ok(())
}
