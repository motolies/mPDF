//! 호출 스레드와 PDFium 워커 사이의 요청 큐입니다.
//!
//! - 우선순위 큐입니다. 같은 우선순위는 먼저 들어온 요청을 먼저 꺼냅니다.
//! - 각 요청은 응답 채널을 품고 있습니다. 요청을 처리하지 않고 버리면(drop) 채널이 끊겨 호출자는
//!   `WorkerGone` 을 받고, 취소처럼 의도적으로 빼낸 요청은 [`Job::reject`] 로 오류를 응답합니다.
//! - 워커가 끝나면(정상 종료·패닉) 큐를 닫아 이후 요청이 영원히 기다리지 않게 합니다.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap};
use std::path::PathBuf;
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::SystemTime;

use crate::CoreError;
use crate::document::FileSnapshot;
use crate::types::{
    AnnotOp, Annotation, AnnotationChunk, Bitmap, DocId, DocState, OutlineNode, PageEdit, PageInfo,
    PageLink, PageSize, PdfPoint, PdfRect, SaveMode, SearchChunk, SearchHit, TextBoxFont,
    TextSelection, TileRequest,
};

/// 요청 하나의 응답 채널입니다. 용량 1 이라 워커의 응답은 막히지 않습니다.
pub(crate) type Reply<T> = SyncSender<Result<T, CoreError>>;

/// 요청 우선순위입니다. 값이 클수록 먼저 처리합니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Priority {
    /// 검색 묶음(쪽 단위로 끊어 다시 넣습니다)
    Search = 0,
    /// 사이드바 썸네일
    Thumbnail = 1,
    /// 화면에 보일 타일
    Tile = 2,
    /// 열기·닫기·쪽 정보·텍스트 선택처럼 짧고 대화형인 요청
    Control = 3,
}

/// `open_document` 가 워커에서 받아 오는 결과입니다.
pub(crate) struct Opened {
    pub doc_id: DocId,
    pub page_sizes: Vec<PageSize>,
    pub file_size: u64,
    /// 암호 없이 열려도 소유자 암호로 보호된 문서일 수 있습니다.
    pub encrypted: bool,
    pub modified: Option<std::time::SystemTime>,
    /// 파일에 저장돼 있는 문서 상태 묶음(쪽 수에 맞춰 정리한 값)
    pub doc_state: Option<DocState>,
}

/// 쪽 단위로 이어서 처리하는 검색 묶음의 진행 상태입니다.
pub(crate) struct SearchTask {
    pub doc: DocId,
    /// NUL 로 끝나는 UTF-16 검색어
    pub query: Vec<u16>,
    pub flags: std::os::raw::c_ulong,
    /// 다음에 검색할 쪽
    pub next: u32,
    /// 이번 묶음의 끝(제외)
    pub end: u32,
    /// 문서 전체 쪽 수
    pub page_count: u32,
    pub hits: Vec<SearchHit>,
    pub reply: Reply<SearchChunk>,
}

/// 쪽 단위로 이어서 읽는 주석 목록 묶음의 진행 상태입니다.
pub(crate) struct ListTask {
    pub doc: DocId,
    /// 묶음의 첫 쪽(보기용 핸들을 다시 열었으면 여기서 다시 시작합니다)
    pub start: u32,
    /// 다음에 읽을 쪽
    pub next: u32,
    /// 이번 묶음의 끝(제외)
    pub end: u32,
    /// 문서 전체 쪽 수
    pub page_count: u32,
    /// 읽기 시작할 때 보기용 핸들의 세대입니다. 도중에 저장으로 핸들이 바뀌면 처음부터 다시 읽습니다.
    pub generation: u64,
    pub found: Vec<Annotation>,
    pub reply: Reply<AnnotationChunk>,
}

/// 저장에 성공하고 보기용 핸들을 다시 연 결과입니다.
pub(crate) struct Saved {
    /// 실제로 바뀐 주석 수(`annot::apply_ops` 결과)
    pub applied: u32,
    pub mode: SaveMode,
    /// 세션이 이제 가리키는 파일(제자리 저장이면 원래 경로)
    pub path: PathBuf,
    /// 다시 연 보기용 핸들의 쪽 크기·파일 크기·수정 시각·문서 상태 묶음
    pub opened: Opened,
}

/// 썸네일을 그린 보기용 핸들의 파일입니다. 호출자는 이 값으로 캐시 키를 만들어, 그사이 저장·쪽 편집으로
/// 파일이 바뀌었더라도 그림을 실제로 그린 파일의 키 아래에 둡니다.
pub(crate) struct FileStamp {
    pub path: PathBuf,
    pub size: u64,
    pub modified: Option<SystemTime>,
}

/// 내보내기(추출·나누기·합치기)가 읽을 원본입니다.
pub(crate) enum ExportSource {
    /// 열린 문서의 보기용 핸들이 연 파일
    Doc(DocId),
    /// 경로로 여는 파일들
    Files(Vec<PathBuf>),
}

/// 출력 파일 하나에 넣을 한 원본의 쪽입니다.
pub(crate) enum PageSel {
    /// 원본의 모든 쪽
    All,
    /// 원본의 쪽 번호(0부터) 목록. 이 순서대로 넣습니다.
    List(Vec<u32>),
}

/// 내보낼 출력 파일 하나입니다.
pub(crate) struct ExportOutput {
    /// 마지막에 옮겨 놓을 경로(심볼릭 링크는 호출자가 이미 풀었습니다)
    pub target: PathBuf,
    /// 쓰는 동안 쓰는 임시 파일(같은 폴더). 호출자가 이름을 정하고 실패하면 지웁니다.
    pub temp: PathBuf,
    /// (원본 번호, 쪽) 를 이 순서대로 잇습니다.
    pub parts: Vec<(usize, PageSel)>,
    /// 출력 쪽 번호별 미저장 연산입니다. 주석 발췌에만 채우고 묶음마다 꺼내 씁니다.
    pub annotations: BTreeMap<u32, Vec<AnnotOp>>,
}

/// 워커가 첫 단계에서 채우는 내보내기 진행 상태입니다.
pub(crate) struct ExportProgress {
    /// 원본마다 붙잡아 둔 파일(단계마다 이것으로 핸들을 새로 엽니다)
    pub sources: Vec<FileSnapshot>,
    /// 지금 쓰는 출력 번호
    pub output: usize,
    /// 지금 출력에 이미 넣은 쪽 수
    pub done: usize,
    /// 지금 출력의 임시 파일을 만들었는지 여부
    pub started: bool,
    /// 끝낸 출력마다 넣은 쪽 수
    pub counts: Vec<u32>,
}

/// 묶음 단위로 이어서 처리하는 내보내기 작업입니다.
pub(crate) struct ExportTask {
    pub source: ExportSource,
    pub outputs: Vec<ExportOutput>,
    /// 참이면 출력 경로에 이미 파일이 있을 때 덮어쓰지 않고 실패합니다(나누기).
    pub no_clobber: bool,
    /// 지금까지 제자리에 옮겨 놓은 출력입니다. 중간에 실패하면 호출자가 이 목록을 보고 지웁니다.
    pub committed: Arc<Mutex<Vec<PathBuf>>>,
    pub progress: Option<ExportProgress>,
    pub reply: Reply<Vec<u32>>,
}

/// 저장 실패 결과입니다. 파일에 기록했는지와 세션을 닫았는지를 함께 알려 줍니다.
pub(crate) struct SaveFailure {
    pub error: CoreError,
    /// 파일에는 기록했지만 그 뒤 단계(다시 열기)에서 실패했습니다. 미저장 연산은 파일에 들어갔습니다.
    pub written: Option<PathBuf>,
    /// 보기용 핸들을 다시 열지 못해 세션을 닫았습니다.
    pub closed: bool,
}

/// 테스트 전용: 쪽의 텍스트 쪽 핸들로 돌릴 함수입니다.
#[cfg(test)]
pub(crate) type TextPageFn = Box<
    dyn FnOnce(
            &dyn pdfium_render::prelude::PdfiumLibraryBindings,
            pdfium_render::prelude::FPDF_TEXTPAGE,
        ) + Send,
>;

/// 테스트 전용: 보기용 핸들의 쪽으로 돌릴 함수입니다(문서 핸들, 쪽 핸들).
#[cfg(test)]
pub(crate) type PageFn = Box<
    dyn FnOnce(
            &dyn pdfium_render::prelude::PdfiumLibraryBindings,
            pdfium_render::prelude::FPDF_DOCUMENT,
            pdfium_render::prelude::FPDF_PAGE,
        ) + Send,
>;

/// 워커가 처리하는 요청입니다.
pub(crate) enum Job {
    Open {
        path: PathBuf,
        reply: Reply<Opened>,
    },
    Close {
        doc: DocId,
        reply: Reply<()>,
    },
    PageInfo {
        doc: DocId,
        page: u32,
        reply: Reply<PageInfo>,
    },
    Tile {
        request: TileRequest,
        reply: Reply<Bitmap>,
    },
    Thumbnail {
        doc: DocId,
        page: u32,
        width: u32,
        height: u32,
        reply: Reply<(Bitmap, FileStamp)>,
    },
    /// 세션 없이 파일의 첫 쪽을 긴 변 `max_size` 로 그립니다.
    Cover {
        path: PathBuf,
        max_size: u32,
        reply: Reply<(Bitmap, FileStamp)>,
    },
    Outline {
        doc: DocId,
        reply: Reply<Vec<OutlineNode>>,
    },
    Search(SearchTask),
    TextRects {
        doc: DocId,
        page: u32,
        from: PdfPoint,
        to: PdfPoint,
        reply: Reply<TextSelection>,
    },
    ListAnnotations(ListTask),
    /// 한 쪽의 링크 목록을 읽습니다.
    PageLinks {
        doc: DocId,
        page: u32,
        reply: Reply<Vec<PageLink>>,
    },
    /// 글자층이 없는 쪽만 주석 없이 그립니다.
    OcrPage {
        doc: DocId,
        page: u32,
        dpi: u32,
        supplement: bool,
        reply: Reply<Option<Bitmap>>,
    },
    /// 한 쪽의 사각형 안 글자를 읽습니다.
    RegionText {
        doc: DocId,
        page: u32,
        rect: PdfRect,
        reply: Reply<String>,
    },
    /// 미저장 주석 연산과 문서 상태 묶음(있으면)을 `target`(없으면 지금 경로)에 한 번에 기록하고 보기용
    /// 핸들을 다시 엽니다.
    Save {
        doc: DocId,
        ops: Vec<AnnotOp>,
        doc_state: Option<DocState>,
        target: Option<PathBuf>,
        reply: SyncSender<Result<Saved, SaveFailure>>,
    },
    TextBoxFont {
        reply: Reply<TextBoxFont>,
    },
    /// 쪽 편집과 새 쪽 번호의 문서 상태 묶음(있으면)을 `target`(없으면 지금 경로)에 한 번에 기록하고
    /// 보기용 핸들을 다시 엽니다(M3).
    EditPages {
        doc: DocId,
        edit: PageEdit,
        target: Option<PathBuf>,
        doc_state: Option<DocState>,
        reply: SyncSender<Result<Saved, SaveFailure>>,
    },
    /// 쪽을 새 파일로 내보냅니다(M3). 묶음 하나를 처리할 때마다 큐에 양보합니다.
    Export(ExportTask),
    /// OCR 원본 검사 또는 저장 한 묶음입니다.
    OcrCopy {
        doc: DocId,
        batch: Option<crate::ocr_copy::Batch>,
        reply: Reply<()>,
    },
    /// 테스트 전용: 워커를 `release` 가 올 때까지 붙잡아 둡니다.
    #[cfg(test)]
    Pause {
        entered: SyncSender<()>,
        release: std::sync::mpsc::Receiver<()>,
    },
    /// 테스트 전용: 쪽의 텍스트 쪽 핸들로 함수를 돌립니다(결과는 함수가 스스로 돌려보냅니다).
    #[cfg(test)]
    WithTextPage {
        doc: DocId,
        page: u32,
        run: TextPageFn,
    },
    /// 테스트 전용: 보기용 핸들의 쪽 핸들로 함수를 돌립니다.
    #[cfg(test)]
    WithPage {
        doc: DocId,
        page: u32,
        run: PageFn,
    },
    /// 테스트 전용: 문서의 파일 읽기량과 쪽 캐시 상태를 돌려줍니다.
    #[cfg(test)]
    Stats {
        doc: DocId,
        reply: Reply<crate::worker::DocStats>,
    },
}

impl Job {
    /// 처리하지 않고 주어진 오류로 응답합니다(취소·문서 닫기 등).
    pub(crate) fn reject(self, error: CoreError) {
        match self {
            Job::Open { reply, .. } => drop(reply.send(Err(error))),
            Job::Close { reply, .. } => drop(reply.send(Err(error))),
            Job::PageInfo { reply, .. } => drop(reply.send(Err(error))),
            Job::Tile { reply, .. } => drop(reply.send(Err(error))),
            Job::Thumbnail { reply, .. } => drop(reply.send(Err(error))),
            Job::Cover { reply, .. } => drop(reply.send(Err(error))),
            Job::Outline { reply, .. } => drop(reply.send(Err(error))),
            Job::Search(task) => drop(task.reply.send(Err(error))),
            Job::TextRects { reply, .. } => drop(reply.send(Err(error))),
            Job::ListAnnotations(task) => drop(task.reply.send(Err(error))),
            Job::PageLinks { reply, .. } => drop(reply.send(Err(error))),
            Job::OcrPage { reply, .. } => drop(reply.send(Err(error))),
            Job::RegionText { reply, .. } => drop(reply.send(Err(error))),
            Job::Save { reply, .. } => drop(reply.send(Err(SaveFailure {
                error,
                written: None,
                closed: false,
            }))),
            Job::TextBoxFont { reply } => drop(reply.send(Err(error))),
            Job::EditPages { reply, .. } => drop(reply.send(Err(SaveFailure {
                error,
                written: None,
                closed: false,
            }))),
            Job::OcrCopy { reply, .. } => drop(reply.send(Err(error))),
            Job::Export(task) => drop(task.reply.send(Err(error))),
            #[cfg(test)]
            Job::Pause { .. } | Job::WithTextPage { .. } | Job::WithPage { .. } => {}
            #[cfg(test)]
            Job::Stats { reply, .. } => drop(reply.send(Err(error))),
        }
    }
}

/// 큐에 들어간 요청과 정렬·취소에 쓰는 표지입니다.
pub(crate) struct Envelope {
    pub priority: Priority,
    seq: u64,
    /// 문서를 닫을 때 같은 문서의 대기 요청을 찾는 데 씁니다.
    pub doc: Option<DocId>,
    /// 타일 요청 번호입니다. `cancel_renders` 가 찾는 데 씁니다.
    pub tile_id: Option<u64>,
    pub job: Job,
}

impl PartialEq for Envelope {
    /// 정렬 기준(우선순위, 일련번호)이 같으면 같은 요청으로 봅니다.
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for Envelope {}

impl PartialOrd for Envelope {
    /// [`Ord::cmp`] 와 같은 순서입니다.
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Envelope {
    /// 우선순위가 높을수록, 같으면 먼저 들어온(일련번호가 작은) 요청일수록 큽니다(최대 힙).
    fn cmp(&self, other: &Self) -> Ordering {
        self.priority
            .cmp(&other.priority)
            .then_with(|| other.seq.cmp(&self.seq))
    }
}

/// 잠금으로 보호하는 큐 상태입니다.
struct State {
    heap: BinaryHeap<Envelope>,
    next_seq: u64,
    /// 거짓이면 워커가 끝났거나 끝나는 중이라 새 요청을 받지 않습니다.
    open: bool,
}

/// 호출 스레드 여럿과 워커 하나가 함께 쓰는 요청 큐입니다.
pub(crate) struct Queue {
    state: Mutex<State>,
    ready: Condvar,
    /// 테스트 전용: 워커가 꺼내 처리한 작업의 순서 기록입니다.
    #[cfg(test)]
    pub(crate) log: Mutex<Vec<String>>,
}

impl Queue {
    /// 빈 큐를 만듭니다.
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(State {
                heap: BinaryHeap::new(),
                next_seq: 0,
                open: true,
            }),
            ready: Condvar::new(),
            #[cfg(test)]
            log: Mutex::new(Vec::new()),
        }
    }

    /// 요청을 넣고 워커를 깨웁니다. 큐가 닫혔으면 `WorkerGone` 으로 바로 응답합니다.
    pub(crate) fn push(
        &self,
        priority: Priority,
        doc: Option<DocId>,
        tile_id: Option<u64>,
        job: Job,
    ) {
        let mut state = self.lock();
        if !state.open {
            drop(state);
            job.reject(CoreError::WorkerGone);
            return;
        }
        let seq = state.next_seq;
        state.next_seq += 1;
        state.heap.push(Envelope {
            priority,
            seq,
            doc,
            tile_id,
            job,
        });
        drop(state);
        self.ready.notify_one();
    }

    /// 가장 급한 요청을 꺼냅니다. 비어 있으면 기다리고, 큐가 닫히면 `None` 입니다.
    pub(crate) fn pop(&self) -> Option<Envelope> {
        let mut state = self.lock();
        loop {
            if !state.open {
                return None;
            }
            if let Some(envelope) = state.heap.pop() {
                return Some(envelope);
            }
            state = self
                .ready
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    /// 조건에 맞는 대기 요청을 큐에서 빼서 돌려줍니다. 응답은 호출자가 잠금 밖에서 합니다.
    pub(crate) fn take_where(&self, mut matches: impl FnMut(&Envelope) -> bool) -> Vec<Job> {
        let mut state = self.lock();
        let all = std::mem::take(&mut state.heap).into_vec();
        let (taken, kept): (Vec<_>, Vec<_>) = all.into_iter().partition(|env| matches(env));
        state.heap = BinaryHeap::from(kept);
        drop(state);
        taken.into_iter().map(|env| env.job).collect()
    }

    /// 큐를 닫고 남은 요청을 돌려줍니다. 이후 `push` 는 바로 `WorkerGone` 으로 응답합니다.
    pub(crate) fn close(&self) -> Vec<Job> {
        let mut state = self.lock();
        state.open = false;
        let rest = std::mem::take(&mut state.heap).into_vec();
        drop(state);
        self.ready.notify_all();
        rest.into_iter().map(|env| env.job).collect()
    }

    /// 대기 중인 요청 수입니다.
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.lock().heap.len()
    }

    /// 가장 급한 요청을 꺼냅니다. 비어 있으면 최대 `idle` 만큼 기다리고, 그동안 요청이 없으면
    /// `Ok(None)`, 큐가 닫히면 `Err(())` 입니다. 워커가 한동안 쉬었을 때 정리할 틈을 찾는 데 씁니다.
    pub(crate) fn pop_or_idle(&self, idle: std::time::Duration) -> Result<Option<Envelope>, ()> {
        let deadline = std::time::Instant::now() + idle;
        let mut state = self.lock();
        loop {
            if !state.open {
                return Err(());
            }
            if let Some(envelope) = state.heap.pop() {
                return Ok(Some(envelope));
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return Ok(None);
            }
            state = self
                .ready
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    /// 테스트 전용: 워커가 처리한 작업 이름을 기록합니다.
    #[cfg(test)]
    pub(crate) fn record(&self, label: String) {
        self.log
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(label);
    }

    /// 잠금을 얻습니다. 다른 스레드가 잠금 중 패닉했더라도 상태는 일관되므로 그대로 씁니다.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// 우선순위가 높은 요청이 먼저, 같은 우선순위는 들어온 순서대로 나오는지 확인합니다.
    #[test]
    fn pops_by_priority_then_fifo() {
        let queue = Queue::new();
        let mut receivers = Vec::new();
        let order = [
            (Priority::Search, 0),
            (Priority::Thumbnail, 1),
            (Priority::Tile, 2),
            (Priority::Tile, 3),
            (Priority::Control, 4),
            (Priority::Thumbnail, 5),
        ];
        for (priority, page) in order {
            let (tx, rx) = mpsc::sync_channel(1);
            receivers.push(rx);
            queue.push(
                priority,
                Some(1),
                None,
                Job::PageInfo {
                    doc: 1,
                    page,
                    reply: tx,
                },
            );
        }
        let mut popped = Vec::new();
        while queue.len() > 0 {
            let envelope = queue.pop().unwrap();
            let Job::PageInfo { page, .. } = envelope.job else {
                panic!("PageInfo 여야 합니다");
            };
            popped.push(page);
        }
        assert_eq!(popped, vec![4, 2, 3, 1, 5, 0]);
    }

    /// 닫힌 큐에 넣은 요청은 바로 WorkerGone 으로 응답받는지 확인합니다.
    #[test]
    fn push_after_close_replies_worker_gone() {
        let queue = Queue::new();
        assert!(queue.close().is_empty());
        let (tx, rx) = mpsc::sync_channel(1);
        queue.push(
            Priority::Control,
            None,
            None,
            Job::Close { doc: 1, reply: tx },
        );
        assert!(matches!(rx.recv().unwrap(), Err(CoreError::WorkerGone)));
        assert!(queue.pop().is_none());
    }

    /// 조건에 맞는 요청만 빠지고 나머지는 순서를 유지하는지 확인합니다.
    #[test]
    fn take_where_removes_only_matching() {
        let queue = Queue::new();
        let mut receivers = Vec::new();
        for id in 0..5_u64 {
            let (tx, rx) = mpsc::sync_channel(1);
            receivers.push(rx);
            queue.push(
                Priority::Tile,
                Some(7),
                Some(id),
                Job::Close { doc: 7, reply: tx },
            );
        }
        let taken = queue.take_where(|env| matches!(env.tile_id, Some(1 | 3)));
        assert_eq!(taken.len(), 2);
        let rest: Vec<_> = std::iter::from_fn(|| (queue.len() > 0).then(|| queue.pop()))
            .flatten()
            .map(|env| env.tile_id.unwrap())
            .collect();
        assert_eq!(rest, vec![0, 2, 4]);
    }
}
