//! 문서 전체 인식의 수명과 진행률을 관리합니다. 워커마다 그림을 한 장만 들고,
//! PDFium 호출을 마친 뒤 독립적으로 Vision을 실행합니다.
use crate::error::CommandError;
use mpdf_core::{
    CoreError, Engine, ErrorKind,
    types::{DocId, PageRange},
};
use serde::Serialize;
use std::path::Path;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc,
};

// 한·영 혼합 문서의 해상도별·동시 처리 수별 측정은 agent-docs/문서-OCR-측정.md를 참고합니다.
const DPI: u32 = 250;
const WORKERS: usize = 2;

#[derive(Default, Clone)]
pub struct Jobs(Arc<Mutex<Option<Job>>>);
struct Job {
    id: String,
    cancelled: Arc<AtomicBool>,
}
pub struct Lease {
    jobs: Jobs,
    cancelled: Arc<AtomicBool>,
}

impl Jobs {
    /// 창이 달라도 동시에 한 작업만 허용합니다.
    pub fn begin(&self, id: String) -> Result<Lease, CommandError> {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_some() {
            return Err(CommandError::new(
                ErrorKind::OcrBusy,
                "다른 문서의 글자를 인식하고 있습니다",
            ));
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        *slot = Some(Job {
            id,
            cancelled: cancelled.clone(),
        });
        Ok(Lease {
            jobs: self.clone(),
            cancelled,
        })
    }

    /// 늦게 도착한 취소 요청이 새 작업에 영향을 주지 않게 합니다.
    pub fn cancel(&self, id: &str) {
        if let Some(job) = self.0.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
            && job.id == id
        {
            job.cancelled.store(true, Ordering::Release);
        }
    }
}

impl Drop for Lease {
    /// 오류나 패닉으로 끝나도 실행 자리를 돌려줍니다.
    fn drop(&mut self) {
        *self.jobs.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

#[derive(Clone, Copy, Serialize, Debug)]
pub struct Progress {
    processed: u32,
    total: u32,
    recognized: u32,
    skipped: u32,
    phase: &'static str,
}

/// 화면이 보낸 정렬된 범위를 검증합니다. 중복으로 같은 쪽에 글자층을 쓰지 않습니다.
fn selected(ranges: &[PageRange], count: usize) -> Result<Vec<u32>, CoreError> {
    let mut pages = Vec::new();
    for r in ranges {
        if r.first > r.last
            || r.last as usize >= count
            || pages.last().is_some_and(|&p| p >= r.first)
        {
            return Err(CoreError::InvalidArgument(
                "인식할 쪽 범위가 올바르지 않습니다".into(),
            ));
        }
        pages.extend(r.first..=r.last);
    }
    if pages.is_empty() {
        return Err(CoreError::InvalidArgument("인식할 쪽이 없습니다".into()));
    }
    Ok(pages)
}

/// 완료한 쪽의 글자만 모으고 오류가 나면 다음 렌더 요청을 멈춥니다.
pub fn run(
    engine: &Engine,
    lease: Lease,
    doc: DocId,
    target: &Path,
    ranges: &[PageRange],
    mut notify: impl FnMut(Progress) -> bool,
) -> Result<Progress, CommandError> {
    if !cfg!(target_os = "macos") {
        return Err(CoreError::Unsupported(
            "이 운영체제에서는 글자 인식을 지원하지 않습니다".into(),
        )
        .into());
    }
    if target.try_exists()? {
        return Err(CommandError::new(
            ErrorKind::TargetExists,
            "이미 있는 파일입니다. 새 파일 이름을 선택하세요",
        ));
    }
    let source = engine.ocr_source(doc)?;
    let pages = selected(ranges, engine.page_sizes(doc)?.len())?;
    let mut progress = Progress {
        processed: 0,
        total: pages.len() as u32,
        recognized: 0,
        skipped: 0,
        phase: "recognizing",
    };
    let next = AtomicUsize::new(0);
    let stop = &lease.cancelled;
    let mut output = Vec::new();
    std::thread::scope(|scope| -> Result<(), CommandError> {
        let (tx, rx) = mpsc::sync_channel(WORKERS);
        for _ in 0..WORKERS.min(pages.len()) {
            let (tx, pages, next) = (tx.clone(), &pages, &next);
            scope.spawn(move || {
                while !stop.load(Ordering::Acquire) {
                    let Some(&page) = pages.get(next.fetch_add(1, Ordering::Relaxed)) else {
                        break;
                    };
                    let result = engine
                        .render_ocr_page(doc, page, DPI)
                        .map_err(CommandError::from)
                        .and_then(|image| {
                            if stop.load(Ordering::Acquire) {
                                return Err(CoreError::Cancelled.into());
                            }
                            image.as_ref().map(crate::ocr::recognize_page).transpose()
                        });
                    let failed = result.is_err();
                    if tx.send((page, result)).is_err() || failed {
                        break;
                    }
                }
            });
        }
        drop(tx);
        for (page, result) in rx {
            if stop.load(Ordering::Acquire) {
                return Err(CoreError::Cancelled.into());
            }
            match result {
                Err(error) => {
                    stop.store(true, Ordering::Release);
                    return Err(error);
                }
                Ok(None) => progress.skipped += 1,
                Ok(Some(words)) if !words.is_empty() => {
                    output.push((page, words));
                    progress.recognized += 1;
                }
                Ok(Some(_)) => {}
            }
            progress.processed += 1;
            if !notify(progress) {
                stop.store(true, Ordering::Release);
                return Err(CoreError::Cancelled.into());
            }
        }
        Ok(())
    })?;
    if stop.load(Ordering::Acquire) || progress.processed != progress.total {
        return Err(CoreError::Cancelled.into());
    }
    if !output.is_empty() {
        progress.phase = "saving";
        if !notify(progress) {
            return Err(CoreError::Cancelled.into());
        }
        engine.write_ocr_copy(doc, target, output, stop.clone(), &source)?;
    }
    Ok(progress)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 여러 창에서 시작하거나 취소할 때 실행 중인 작업만 제어합니다.
    #[test]
    fn exclusive_and_cancel_safe() {
        let jobs = Jobs::default();
        let lease = jobs.begin("a".into()).unwrap();
        assert!(jobs.begin("b".into()).is_err());
        jobs.cancel("a");
        assert!(lease.cancelled.load(Ordering::Acquire));
        drop(lease);
        let lease = jobs.begin("b".into()).unwrap();
        jobs.cancel("a");
        assert!(!lease.cancelled.load(Ordering::Acquire));
    }

    /// 잘못된 범위는 그림을 그리기 전에 거부합니다.
    #[test]
    fn ranges_checked() {
        let pair = PageRange { first: 0, last: 1 };
        assert!(selected(&[], 2).is_err());
        assert!(selected(&[pair], 1).is_err());
        assert!(selected(&[pair, pair], 2).is_err());
        assert_eq!(selected(&[pair], 2).unwrap(), vec![0, 1]);
    }
}
