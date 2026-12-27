//! PDFium 전용 워커 스레드입니다.
//!
//! PDFium 은 스레드 안전하지 않으므로 바인딩부터 문서·쪽 핸들의 생성·사용·해제까지 모두 이 스레드
//! 한 곳에서 합니다. 워커는 큐에서 가장 급한 요청을 하나씩 꺼내 처리하고 응답 채널로 결과를 보냅니다.
//! 검색·주석 목록 묶음은 한 쪽을 처리할 때마다 큐에 다시 넣어, 그사이 들어온 타일 요청이 먼저 처리되게 합니다.
//!
//! # 주석 (M2)
//!
//! - 보기용 핸들에서 쪽을 새로 불러오는 모든 경로(타일·썸네일·검색·쪽 정보·텍스트 선택·주석 목록·링크·
//!   영역 글자)는 [`Session::prepare`] 를 거칩니다. 쪽마다 처음 한 번 `read_page` 로 파일에 저장된 주석을 읽어 두고,
//!   그 뒤 불러올 때마다 `hide_native` 로 mPDF 주석을 숨깁니다. 숨긴 뒤 읽으면 결과가 달라질 수 있으므로
//!   읽기는 반드시 숨기기보다 먼저, 쪽마다 한 번만 합니다. 쪽 캐시에서 밀려났다가 다시 불러와도
//!   숨기기를 다시 부르므로 mPDF 주석은 타일에 그려지지 않습니다.
//! - 보기용 핸들에는 주석을 쓰지 않습니다. 저장은 `save_document` 가 새로 연 저장 전용 핸들에
//!   `apply_ops` 로 기록하고, 끝나면 보기용 핸들을 다시 열어 쪽 캐시·주석 캐시를 새로 시작합니다.
//! - 문서 상태 묶음(책갈피 등)도 같습니다. 보기용 핸들에서는 열 때 읽기만 하고([`Worker::opened_info`]), 쓰기는 주석
//!   연산·쪽 편집과 같은 저장 전용 핸들에서 한 번의 저장으로 함께 합니다.
//! - 저장 중에는 워커가 그 작업만 하므로, 그사이 들어온 같은 문서의 요청은 큐에서 기다렸다가
//!   저장이 끝난 뒤 새 보기용 핸들로 처리됩니다(취소하지 않습니다).
//!
//! # 메모리: 문서 핸들 갈아 끼우기
//!
//! PDFium 은 쪽을 열 때 해석한 객체(스캔 쪽의 이미지 스트림 포함, 실제 책에서 쪽당 약 0.6MB)를 문서
//! 핸들을 닫을 때까지 보존합니다. 쪽 핸들을 모두 닫아도 줄지 않고 문서를 닫아야 풀립니다(실측).
//! 그래서 한 핸들이 해석하는 쪽 수를 제한합니다.
//! - 훑기용 핸들: 검색·주석 목록·썸네일처럼 한 번 쓰고 마는 쪽은 보기용 핸들이 아닌 훑기용 핸들에서
//!   엽니다(보기용 쪽 캐시에 이미 있는 쪽은 그것을 씁니다). [`Tuning::scan_rotate_pages`] 쪽을 열면
//!   닫고 다음에 새로 엽니다.
//! - 보기용 핸들: 서로 다른 쪽을 [`Tuning::view_rotate_pages`] 쪽 불러오면 새 핸들을 열어 이후 쪽은
//!   새 핸들에서 불러옵니다. 옛 핸들은 쪽 캐시에 남은 그 핸들의 쪽이 모두 밀려나면 닫습니다. 그래서
//!   화면에 보이던 쪽의 디코딩 결과를 버리지 않고 이어서 씁니다.
//! - 새 핸들은 경로가 아니라 처음 연 파일 디스크립터를 복제해 엽니다([`Document::duplicate`]).

use std::collections::{HashMap, HashSet};
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc;
use std::thread::{self, JoinHandle};

use pdfium_render::prelude::{
    FPDF_DOCUMENT, FPDF_PAGE, FS_RECTF, Pdfium, PdfiumLibraryBindings,
    PdfiumLibraryBindingsAccessor,
};

use crate::annot_backend::AnnotBackend;
use crate::document::{Document, same_file};
use crate::engine::thumbnail_size;
use crate::page_cache::PageCache;
use crate::queue::{
    Envelope, ExportProgress, ExportSource, ExportTask, FileStamp, Job, ListTask, Opened, PageSel,
    Queue, SaveFailure, Saved, SearchTask,
};
use crate::types::{
    AnnotOp, Annotation, AnnotationChunk, Bitmap, DocId, DocState, OutlineNode, PageEdit, PageInfo,
    PageLink, PdfPoint, PdfRect, SaveMode, SearchChunk, TextSelection, TileRequest,
};
use crate::{CoreError, PdfiumLibrary, links, outline, pages, render, text};

/// 워커 스레드 스택 크기입니다. 깊게 중첩된 문서에서 PDFium 의 재귀가 넘치지 않게 넉넉히 잡습니다
/// (가상 메모리만 예약하며 실제로 쓰는 만큼만 차지합니다).
const WORKER_STACK_SIZE: usize = 16 << 20;

/// 쪽 캐시 크기와 문서 핸들 갈아 끼우기 기준입니다.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Tuning {
    /// 엔진 전체에서 열어 둘 쪽 핸들 수
    pub page_cache_capacity: usize,
    /// 보기용 핸들 하나로 불러올 서로 다른 쪽 수의 상한
    pub view_rotate_pages: usize,
    /// 훑기용 핸들 하나로 열 쪽 수의 상한
    pub scan_rotate_pages: u32,
    /// 쪽 편집에서 한 번의 저장 단계로 불러올 쪽 수의 상한(M3)
    pub pass_page_loads: usize,
    /// 내보내기 한 묶음에서 가져올 원본 쪽 데이터의 추정 크기(바이트, M3)
    pub chunk_bytes: u64,
}

impl Tuning {
    /// 앱 기본값입니다. 근거는 `PAGE_CACHE_CAPACITY` 와 [`VIEW_ROTATE_PAGES`]·[`SCAN_ROTATE_PAGES`],
    /// `pages::PASS_PAGE_LOADS`·`pages::CHUNK_BYTES` 를 봅니다.
    pub(crate) const DEFAULT: Self = Self {
        page_cache_capacity: crate::page_cache::PAGE_CACHE_CAPACITY,
        view_rotate_pages: VIEW_ROTATE_PAGES,
        scan_rotate_pages: SCAN_ROTATE_PAGES,
        pass_page_loads: crate::pages::PASS_PAGE_LOADS,
        chunk_bytes: crate::pages::CHUNK_BYTES,
    };
}

/// 보기용 핸들 하나로 불러올 서로 다른 쪽 수의 기본 상한입니다.
///
/// 실제 526MB 책에서 쪽을 그리면 쪽당 약 2MB(열기만 하면 약 0.6MB)가 핸들에 남습니다. 300쪽을 차례로
/// 그린 footprint 는 갈아 끼우지 않으면 493MB, 64쪽마다 404MB, 16쪽마다 303MB, 8쪽마다 309MB 였습니다
/// (2026-12-24, 쪽 캐시 6). 16쪽에서 효과가 바닥에 닿아 16을 씁니다. 갈아 끼우는 비용은 새 핸들 열기
/// (약 19ms, 파일 디스크립터 복제·쪽 크기 재사용)뿐이고 화면에 보이던 쪽은 옛 핸들에서 계속 쓰므로
/// 다시 디코딩하지 않습니다(쪽당 타일 시간 p50 141 → 142ms).
pub(crate) const VIEW_ROTATE_PAGES: usize = 16;
/// 워커가 이만큼 쉬면 훑기용 핸들을 닫습니다. 검색 묶음 이어 받기·썸네일 연속 요청처럼 짧은 틈에는
/// 닫지 않아 다시 여는 비용(약 20ms)을 되풀이하지 않습니다.
const IDLE_RELEASE_AFTER: std::time::Duration = std::time::Duration::from_secs(1);
/// 훑기용 핸들 하나로 열 쪽 수의 기본 상한입니다(열기만 하므로 쪽당 약 0.6MB, 쥐는 양 약 80MB 이하).
///
/// 새로 열 때마다 약 20ms 와 공유 객체를 다시 해석하는 비용이 들어, 줄일수록 검색·주석 목록이 느려집니다.
/// 실제 책 958쪽 전체에서 64쪽이면 주석 목록 1085ms·검색 1358ms·footprint 145~152MB, 128쪽이면
/// 849ms·1097ms·187MB 였습니다(갈아 끼우지 않던 때: 536ms·801ms·604~608MB). 메모리 목표(250MB) 안에서
/// 더 빠른 128을 씁니다. 한동안 할 일이 없을 때는 이 기준과 상관없이 닫습니다([`Worker::release_idle`]).
pub(crate) const SCAN_ROTATE_PAGES: u32 = 128;

/// 테스트 전용: 훑기용 핸들을 새로 여는 데 쓴 누적 시간(µs)입니다(측정용).
#[cfg(test)]
pub(crate) static DUPLICATE_MICROS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// 테스트 전용: 문서의 파일 읽기량과 쪽·주석 캐시 상태입니다.
#[cfg(test)]
#[derive(Debug, Clone)]
pub(crate) struct DocStats {
    pub bytes_read: u64,
    pub cached_pages: usize,
    /// 지금 보기용 핸들로 불러온 서로 다른 쪽 수
    pub view_loaded: usize,
    /// 쪽이 남아 아직 닫지 않은 옛 보기용 핸들 수
    pub retired_views: usize,
    /// 훑기용 핸들이 열려 있는지와 그 핸들로 연 쪽 수
    pub scan_open: bool,
    pub scan_loads: u32,
    /// 주석을 읽어 둔 쪽 번호(오름차순)
    pub annotated_pages: Vec<u32>,
    /// 보기용 핸들 세대(저장으로 다시 열 때마다 1씩 늘어납니다)
    pub generation: u64,
    pub path: PathBuf,
}

/// 워커 스레드를 띄우고 그 안에서 PDFium 을 바인딩합니다.
///
/// 바인딩이 끝날 때까지 기다렸다가 (스레드 핸들, FPDF API 버전)을 돌려줍니다.
pub(crate) fn spawn(
    library_path: PathBuf,
    queue: Arc<Queue>,
    tuning: Tuning,
    backend: AnnotBackend,
) -> Result<(JoinHandle<()>, String), CoreError> {
    let (init_tx, init_rx) = mpsc::sync_channel::<Result<String, CoreError>>(1);
    let handle = thread::Builder::new()
        .name("mpdf-pdfium".into())
        .stack_size(WORKER_STACK_SIZE)
        .spawn(move || {
            // 가장 먼저 만들어 가장 늦게 해제됩니다. 워커가 어떤 이유로 끝나든 큐를 닫아
            // 대기 중인 호출자가 WorkerGone 을 받게 합니다.
            let _close_on_exit = CloseOnExit(Arc::clone(&queue));
            let library = match PdfiumLibrary::bind(&library_path) {
                Ok(library) => library,
                Err(error) => {
                    let _ = init_tx.send(Err(error));
                    return;
                }
            };
            let _ = init_tx.send(Ok(library.api_version()));
            let mut worker = Worker::new(library.pdfium(), queue, tuning, backend);
            worker.run();
            // 쪽 → 문서 → 라이브러리 순으로 닫습니다.
            drop(worker);
            drop(library);
        })?;

    match init_rx.recv() {
        Ok(Ok(version)) => Ok((handle, version)),
        Ok(Err(error)) => {
            let _ = handle.join();
            Err(error)
        }
        Err(_) => {
            let _ = handle.join();
            Err(CoreError::WorkerGone)
        }
    }
}

/// 워커가 끝날 때 큐를 닫고 남은 요청에 `WorkerGone` 으로 응답합니다.
struct CloseOnExit(Arc<Queue>);

impl Drop for CloseOnExit {
    /// 큐를 닫고, 처리하지 못한 요청에 `WorkerGone` 으로 응답합니다.
    fn drop(&mut self) {
        for job in self.0.close() {
            job.reject(CoreError::WorkerGone);
        }
    }
}

/// 한 쪽에서 읽어 둔 주석입니다.
struct PageAnnots {
    list: Vec<Annotation>,
    /// `read_page` 가 성공했는지 여부입니다. 실패한 쪽은 숨기지 않아 주석이 타일에 그대로 보입니다.
    readable: bool,
}

/// 열린 문서 하나의 문서 핸들들과 주석 읽기 결과입니다.
///
/// 해제 순서: 이 세션을 버리기 전에 워커가 쪽 캐시에서 이 문서의 쪽을 모두 닫습니다
/// (`PageCache::remove_doc`). 훑기용 핸들의 쪽은 작업 하나 안에서만 쓰고 닫습니다.
struct Session<'a> {
    /// 화면용 쪽(타일·쪽 정보·텍스트 선택)을 불러오는 핸들입니다.
    view: Document<'a>,
    /// 갈아 끼운 옛 보기용 핸들입니다. 쪽 캐시에 그 핸들의 쪽이 남아 있는 동안만 둡니다.
    retired: Vec<Document<'a>>,
    /// 지금 보기용 핸들로 불러온 서로 다른 쪽입니다.
    view_loaded: HashSet<u32>,
    /// 한 번 쓰고 마는 쪽(검색·주석 목록·썸네일)을 여는 핸들입니다. 필요할 때 엽니다.
    scan: Option<Document<'a>>,
    /// 지금 훑기용 핸들로 연 쪽 수입니다.
    scan_loads: u32,
    /// 훑기용 핸들을 마지막으로 쓴 때입니다. 오래 안 쓴 핸들은 화면용 작업 사이에도 닫습니다.
    scan_used: std::time::Instant,
    /// 보기용 핸들이 연 파일입니다. 다른 이름으로 저장하면 새 경로로 바뀝니다.
    path: PathBuf,
    /// 쪽 → 파일에 저장된 주석. 저장으로 파일이 바뀌면 비웁니다(핸들을 갈아 끼울 때는 그대로 둡니다).
    annots: HashMap<u32, PageAnnots>,
    /// 파일 세대입니다. 저장으로 다시 열 때마다 늘어 진행 중인 주석 목록 묶음이 알아챕니다.
    generation: u64,
}

impl<'a> Session<'a> {
    /// 새 보기용 핸들로 세션을 만듭니다.
    fn new(view: Document<'a>, path: PathBuf, generation: u64) -> Self {
        Self {
            view,
            retired: Vec::new(),
            view_loaded: HashSet::new(),
            scan: None,
            scan_loads: 0,
            scan_used: std::time::Instant::now(),
            path,
            annots: HashMap::new(),
            generation,
        }
    }

    /// 보기용 핸들에서 새로 불러온 쪽을 준비합니다(주석 읽기 → mPDF 주석 숨기기).
    fn prepare_view(
        &mut self,
        backend: &AnnotBackend,
        bindings: &dyn PdfiumLibraryBindings,
        page: FPDF_PAGE,
        index: u32,
    ) {
        self.view_loaded.insert(index);
        let raw = self.view.raw();
        self.prepare(backend, bindings, raw, page, index, true);
    }

    /// 훑기용 핸들에서 연 쪽을 준비합니다. 그릴 쪽(썸네일)만 mPDF 주석을 숨깁니다.
    fn prepare_scan(
        &mut self,
        backend: &AnnotBackend,
        bindings: &dyn PdfiumLibraryBindings,
        page: FPDF_PAGE,
        index: u32,
        hide: bool,
    ) {
        self.scan_loads += 1;
        let raw = self.scan.as_ref().map_or(self.view.raw(), Document::raw);
        self.prepare(backend, bindings, raw, page, index, hide);
    }

    /// 쪽을 준비합니다. 처음 연 쪽이면 먼저 주석을 읽어 캐시에 넣고, 읽을 수 있었던 쪽이고 `hide` 면
    /// mPDF 주석을 숨깁니다. 읽기는 세션마다 쪽당 한 번이라 언제나 숨기기보다 먼저입니다.
    /// 숨기기 실패는 무시합니다(그 쪽 주석이 타일에도 그려질 뿐 요청은 계속 처리합니다).
    fn prepare(
        &mut self,
        backend: &AnnotBackend,
        bindings: &dyn PdfiumLibraryBindings,
        raw: FPDF_DOCUMENT,
        page: FPDF_PAGE,
        index: u32,
        hide: bool,
    ) {
        let readable = match self.annots.get(&index) {
            Some(known) => known.readable,
            None => {
                let read = (backend.read_page)(bindings, raw, page, index);
                let readable = read.is_ok();
                self.annots.insert(
                    index,
                    PageAnnots {
                        list: read.unwrap_or_default(),
                        readable,
                    },
                );
                readable
            }
        };
        if readable && hide {
            let _ = (backend.hide_native)(bindings, page);
        }
    }

    /// 훑기용 핸들을 (없으면 열어서) 돌려줍니다.
    fn scan_raw(&mut self, pdfium: &'a Pdfium) -> Result<FPDF_DOCUMENT, CoreError> {
        self.scan_used = std::time::Instant::now();
        if self.scan.is_none() {
            #[cfg(test)]
            let started = std::time::Instant::now();
            self.scan = Some(self.view.duplicate(pdfium)?);
            self.scan_loads = 0;
            #[cfg(test)]
            DUPLICATE_MICROS.fetch_add(
                started.elapsed().as_micros() as u64,
                std::sync::atomic::Ordering::Relaxed,
            );
        }
        Ok(self
            .scan
            .as_ref()
            .map(Document::raw)
            .expect("방금 열었습니다"))
    }
}

/// 워커 스레드의 상태입니다. 이 값은 워커 스레드 밖으로 나가지 않습니다.
struct Worker<'a> {
    pdfium: &'a Pdfium,
    bindings: &'static dyn PdfiumLibraryBindings,
    backend: AnnotBackend,
    tuning: Tuning,
    queue: Arc<Queue>,
    /// 쪽은 문서보다 먼저 닫아야 하므로 `docs` 보다 앞에 둡니다(Drop 에서도 먼저 정리합니다).
    pages: PageCache,
    docs: HashMap<DocId, Session<'a>>,
    next_doc_id: DocId,
}

impl Drop for Worker<'_> {
    /// 열린 쪽을 모두 닫은 뒤 문서를 닫습니다.
    fn drop(&mut self) {
        self.pages.clear();
        self.docs.clear();
    }
}

impl<'a> Worker<'a> {
    /// 바인딩된 PDFium 으로 워커 상태를 만듭니다.
    fn new(pdfium: &'a Pdfium, queue: Arc<Queue>, tuning: Tuning, backend: AnnotBackend) -> Self {
        let bindings: &'static dyn PdfiumLibraryBindings = pdfium.bindings();
        Self {
            pdfium,
            bindings,
            backend,
            tuning,
            queue,
            pages: PageCache::new(bindings, tuning.page_cache_capacity),
            docs: HashMap::new(),
            next_doc_id: 1,
        }
    }

    /// 큐가 닫힐 때까지 요청을 꺼내 처리합니다.
    ///
    /// 작업 하나가 패닉해도 워커는 계속 돕니다. 그 작업의 응답 채널은 풀리면서 끊기므로
    /// 호출자는 `WorkerGone` 을 받습니다. 검색 묶음처럼 이어서 할 일이 남은 작업은 같은
    /// 우선순위로 큐 맨 뒤에 다시 넣습니다.
    fn run(&mut self) {
        loop {
            // 열린 훑기용 핸들이 있으면 한동안 요청이 없을 때 닫고, 없으면 그냥 기다립니다.
            let envelope = if self.docs.values().any(|session| session.scan.is_some()) {
                match self.queue.pop_or_idle(IDLE_RELEASE_AFTER) {
                    Ok(Some(envelope)) => envelope,
                    Ok(None) => {
                        self.release_idle();
                        continue;
                    }
                    Err(()) => break,
                }
            } else {
                match self.queue.pop() {
                    Some(envelope) => envelope,
                    None => break,
                }
            };
            let Envelope {
                priority,
                doc,
                tile_id,
                job,
                ..
            } = envelope;
            let outcome = panic::catch_unwind(AssertUnwindSafe(|| self.execute(job)));
            if let Ok(Some(next)) = outcome {
                self.queue.push(priority, doc, tile_id, next);
            }
        }
    }

    /// [`IDLE_RELEASE_AFTER`] 동안 요청이 없을 때 훑기용 핸들을 모두 닫아, 검색·주석 목록·썸네일이
    /// 끝난 뒤 그 핸들이 쥔 객체를 다음 교체 때까지 들고 있지 않게 합니다. 다음 훑기 작업이 오면 새로 엽니다.
    fn release_idle(&mut self) {
        for session in self.docs.values_mut() {
            if session.scan.take().is_some() {
                session.scan_loads = 0;
                log(&self.queue, || "release-scan".into());
            }
        }
    }

    /// 요청 하나를 처리하고 응답합니다. 이어서 처리할 일이 남으면 그 작업을 돌려줍니다.
    fn execute(&mut self, job: Job) -> Option<Job> {
        match job {
            Job::Open { path, reply } => {
                log(&self.queue, || "open".into());
                let _ = reply.send(self.open(&path));
            }
            Job::Close { doc, reply } => {
                log(&self.queue, || "close".into());
                let _ = reply.send(self.close(doc));
            }
            Job::PageInfo { doc, page, reply } => {
                log(&self.queue, || format!("info:{page}"));
                let _ = reply.send(self.page_info(doc, page));
                self.after_view_job(doc);
            }
            Job::Tile { request, reply } => {
                log(&self.queue, || format!("tile:{}", request.request_id));
                let _ = reply.send(self.tile(&request));
                self.after_view_job(request.doc_id);
            }
            Job::Thumbnail {
                doc,
                page,
                width,
                height,
                reply,
            } => {
                log(&self.queue, || format!("thumb:{page}"));
                let _ = reply.send(self.thumbnail(doc, page, width, height));
                self.after_scan_step(doc, self.tuning.scan_rotate_pages);
            }
            Job::Cover {
                path,
                max_size,
                reply,
            } => {
                log(&self.queue, || "cover".into());
                let _ = reply.send(self.cover(&path, max_size));
            }
            Job::Outline { doc, reply } => {
                log(&self.queue, || "outline".into());
                let _ = reply.send(self.outline(doc));
            }
            Job::Search(task) => {
                let doc = task.doc;
                let next = self.search_step(task);
                self.after_scan_step(doc, self.tuning.scan_rotate_pages);
                return next;
            }
            Job::TextRects {
                doc,
                page,
                from,
                to,
                reply,
            } => {
                log(&self.queue, || format!("text:{page}"));
                let _ = reply.send(self.text_rects(doc, page, from, to));
                self.after_view_job(doc);
            }
            Job::ListAnnotations(task) => {
                let doc = task.doc;
                let next = self.list_step(task);
                self.after_scan_step(doc, self.tuning.scan_rotate_pages);
                return next;
            }
            Job::PageLinks { doc, page, reply } => {
                log(&self.queue, || format!("links:{page}"));
                let _ = reply.send(self.page_links(doc, page));
                self.after_view_job(doc);
            }
            Job::OcrPage {
                doc,
                page,
                dpi,
                supplement,
                reply,
            } => {
                let _ = reply.send(self.ocr_page(doc, page, dpi, supplement));
                // 전체 쪽의 고해상도 그림은 검색보다 훨씬 커서 핸들을 더 일찍 닫습니다.
                self.after_scan_step(doc, self.tuning.scan_rotate_pages.min(8));
            }
            Job::RegionText {
                doc,
                page,
                rect,
                reply,
            } => {
                log(&self.queue, || format!("region-text:{page}"));
                let _ = reply.send(self.region_text(doc, page, rect));
                self.after_view_job(doc);
            }
            Job::Save {
                doc,
                ops,
                doc_state,
                target,
                reply,
            } => {
                log(&self.queue, || "save".into());
                let _ = reply.send(self.save(doc, ops, doc_state, target));
            }
            Job::TextBoxFont { reply } => {
                let _ = reply.send((self.backend.text_box_font)());
            }
            Job::EditPages {
                doc,
                edit,
                target,
                doc_state,
                reply,
            } => {
                log(&self.queue, || "edit-pages".into());
                let _ = reply.send(self.edit_pages(doc, &edit, target, doc_state));
            }
            Job::OcrCopy { doc, batch, reply } => {
                let result = self
                    .docs
                    .get(&doc)
                    .ok_or(CoreError::UnknownDocument(doc))
                    .and_then(|session| {
                        crate::ocr_copy::process(self.pdfium, &session.view, &session.path, batch)
                    });
                let _ = reply.send(result);
            }
            Job::Export(task) => return self.export_step(task),
            #[cfg(test)]
            Job::Pause { entered, release } => {
                log(&self.queue, || "pause".into());
                let _ = entered.send(());
                let _ = release.recv();
            }
            #[cfg(test)]
            Job::WithTextPage { doc, page, run } => {
                let (backend, b) = (self.backend, self.bindings);
                if let Ok(session) = lookup(&mut self.docs, doc, page) {
                    let raw = session.view.raw();
                    if let Ok(mut access) = self.pages.acquire(doc, raw, page, &mut |handle| {
                        session.prepare_view(&backend, b, handle, page)
                    }) && let Some(text) = access.text()
                    {
                        run(b, text);
                    }
                }
            }
            #[cfg(test)]
            Job::WithPage { doc, page, run } => {
                let (backend, b) = (self.backend, self.bindings);
                if let Ok(session) = lookup(&mut self.docs, doc, page) {
                    let raw = session.view.raw();
                    if let Ok(access) = self.pages.acquire(doc, raw, page, &mut |handle| {
                        session.prepare_view(&backend, b, handle, page)
                    }) {
                        run(b, raw, access.handle());
                    }
                }
            }
            #[cfg(test)]
            Job::Stats { doc, reply } => {
                let cached_pages = self.pages.len();
                let stats = self
                    .docs
                    .get(&doc)
                    .map(|session| {
                        let mut annotated_pages: Vec<u32> =
                            session.annots.keys().copied().collect();
                        annotated_pages.sort_unstable();
                        DocStats {
                            bytes_read: session.view.bytes_read(),
                            cached_pages,
                            view_loaded: session.view_loaded.len(),
                            retired_views: session.retired.len(),
                            scan_open: session.scan.is_some(),
                            scan_loads: session.scan_loads,
                            annotated_pages,
                            generation: session.generation,
                            path: session.path.clone(),
                        }
                    })
                    .ok_or(CoreError::UnknownDocument(doc));
                let _ = reply.send(stats);
            }
        }
        None
    }

    /// 문서를 열고 세션 번호를 발급합니다.
    fn open(&mut self, path: &Path) -> Result<Opened, CoreError> {
        let document = Document::open(self.pdfium, path)?;
        let doc_id = self.next_doc_id;
        self.next_doc_id += 1;
        let opened = self.opened_info(doc_id, &document);
        self.docs
            .insert(doc_id, Session::new(document, path.to_path_buf(), 0));
        Ok(opened)
    }

    /// 열린 문서의 크기 정보와 파일에 든 문서 상태 묶음을 호출 스레드에 넘길 값으로 만듭니다.
    /// 묶음은 다른 프로그램이 쪽을 지운 파일에서도 쓸 수 있게 지금 쪽 수에 맞춰 정리합니다.
    fn opened_info(&self, doc_id: DocId, document: &Document<'_>) -> Opened {
        Opened {
            doc_id,
            page_sizes: document.page_sizes().to_vec(),
            file_size: document.file_size(),
            encrypted: unsafe {
                self.bindings
                    .FPDF_GetSecurityHandlerRevision(document.raw())
                    != -1
            },
            modified: document.modified(),
            doc_state: (self.backend.read_state)(self.bindings, document.raw())
                .map(|state| state.fitted(document.page_count())),
        }
    }

    /// 문서의 쪽을 캐시에서 모두 닫은 뒤 문서를 닫습니다.
    fn close(&mut self, doc: DocId) -> Result<(), CoreError> {
        if !self.docs.contains_key(&doc) {
            return Err(CoreError::UnknownDocument(doc));
        }
        self.pages.remove_doc(doc);
        self.docs.remove(&doc);
        Ok(())
    }

    /// 쪽의 회전·상자·텍스트 유무를 읽습니다. 화면에 보일 쪽이므로 캐시에 넣습니다.
    fn page_info(&mut self, doc: DocId, page: u32) -> Result<PageInfo, CoreError> {
        let (backend, b) = (self.backend, self.bindings);
        let session = lookup(&mut self.docs, doc, page)?;
        let size = session.view.page_sizes()[page as usize];
        let raw = session.view.raw();
        let mut access = self.pages.acquire(doc, raw, page, &mut |handle| {
            session.prepare_view(&backend, b, handle, page)
        })?;
        let handle = access.handle();

        let rotation = unsafe { b.FPDFPage_GetRotation(handle) };
        let rotation = if (0..4).contains(&rotation) {
            rotation as u16 * 90
        } else {
            0
        };

        let mut bbox = FS_RECTF {
            left: 0.0,
            top: size.height,
            right: size.width,
            bottom: 0.0,
        };
        unsafe { b.FPDF_GetPageBoundingBox(handle, &mut bbox) };
        let crop_box = normalized(bbox.left, bbox.bottom, bbox.right, bbox.top);

        let (mut left, mut bottom, mut right, mut top) = (0.0, 0.0, 0.0, 0.0);
        let has_media =
            unsafe { b.FPDFPage_GetMediaBox(handle, &mut left, &mut bottom, &mut right, &mut top) };
        // MediaBox 를 부모 쪽 트리에서 물려받은 쪽은 PDFium 이 값을 주지 않습니다. 그때는
        // CropBox 가 없다는 가정 아래 같은 값인 표시 상자로 대신합니다(좌표 변환은 crop_box 만 씁니다).
        let media_box = if has_media != 0 {
            normalized(left, bottom, right, top)
        } else {
            crop_box
        };

        let has_text = access
            .text()
            .is_some_and(|text| text::char_count(b, text) > 0);

        Ok(PageInfo {
            index: page,
            size,
            rotation,
            media_box,
            crop_box,
            has_text,
        })
    }

    /// 타일 하나를 그립니다. 화면에 보일 쪽이므로 캐시에 넣습니다.
    ///
    /// 보기 회전은 호출 스레드가 이미 검사했으므로(`validate_tile`) 여기서는 회전한 그림 크기와 PDFium
    /// 회전 값만 계산합니다.
    fn tile(&mut self, request: &TileRequest) -> Result<Bitmap, CoreError> {
        let (backend, b) = (self.backend, self.bindings);
        let page = request.page;
        let turns = render::quarter_turns(request.rotate)?;
        let session = lookup(&mut self.docs, request.doc_id, page)?;
        let size = session.view.page_sizes()[page as usize];
        let raw = session.view.raw();
        let full = render::rotated_size(size, request.scale, turns);
        let access = self
            .pages
            .acquire(request.doc_id, raw, page, &mut |handle| {
                session.prepare_view(&backend, b, handle, page)
            })?;
        let rgba = render::render_region(
            b,
            access.handle(),
            full,
            turns,
            request.x as i64,
            request.y as i64,
            request.width,
            request.height,
            request.with_annotations,
        )?;
        Ok(Bitmap {
            width: request.width,
            height: request.height,
            rgba,
        })
    }

    /// 쪽 전체를 `width × height` 로 그린 썸네일입니다. 보기용 쪽 캐시에 있으면 그 쪽을, 없으면
    /// 훑기용 핸들에서 열어 그립니다(보기용 핸들이 쪽을 쌓지 않게 합니다).
    ///
    /// mPDF 주석은 숨겨 그리므로 썸네일에도 보이지 않습니다(남의 주석은 보입니다).
    /// 그린 파일(경로·크기·수정 시각)을 함께 돌려줘 호출자가 그 파일의 캐시 키 아래에 두게 합니다.
    fn thumbnail(
        &mut self,
        doc: DocId,
        page: u32,
        width: u32,
        height: u32,
    ) -> Result<(Bitmap, FileStamp), CoreError> {
        let (backend, b, pdfium) = (self.backend, self.bindings, self.pdfium);
        let session = lookup(&mut self.docs, doc, page)?;
        let stamp = FileStamp {
            path: session.path.clone(),
            size: session.view.file_size(),
            modified: session.view.modified(),
        };
        let raw = if self.pages.contains(doc, page) {
            session.view.raw()
        } else {
            session.scan_raw(pdfium)?
        };
        let access = self.pages.borrow_or_open(doc, raw, page, &mut |handle| {
            session.prepare_scan(&backend, b, handle, page, true)
        })?;
        let rgba = render::render_region(
            b,
            access.handle(),
            (width as i64, height as i64),
            0,
            0,
            0,
            width,
            height,
            true,
        )?;
        let bitmap = Bitmap {
            width,
            height,
            rgba,
        };
        Ok((bitmap, stamp))
    }

    /// 파일을 잠깐 열어 첫 쪽을 긴 변 `max_size` 로 그리고 닫습니다. 쪽이 없으면 `PageOutOfRange` 입니다.
    ///
    /// 워커 안에서만 쓰는 임시 세션이라 엔진의 문서 목록·저널은 건드리지 않습니다. 그리다 실패하거나
    /// 패닉해도 세션을 닫은 뒤 그 결과를 넘깁니다(패닉은 `run` 이 다른 작업과 같이 처리합니다).
    fn cover(&mut self, path: &Path, max_size: u32) -> Result<(Bitmap, FileStamp), CoreError> {
        let opened = self.open(path)?;
        let doc = opened.doc_id;
        let drawn = panic::catch_unwind(AssertUnwindSafe(|| {
            let size = *opened.page_sizes.first().ok_or(CoreError::PageOutOfRange {
                page: 0,
                page_count: 0,
            })?;
            let (width, height) = thumbnail_size(size, max_size);
            self.thumbnail(doc, 0, width, height)
        }));
        let closed = self.close(doc);
        let drawn = drawn.unwrap_or_else(|payload| panic::resume_unwind(payload))?;
        closed?;
        Ok(drawn)
    }

    /// 책갈피 트리를 읽습니다.
    fn outline(&mut self, doc: DocId) -> Result<Vec<OutlineNode>, CoreError> {
        let session = self.docs.get(&doc).ok_or(CoreError::UnknownDocument(doc))?;
        Ok(outline::read(
            self.bindings,
            session.view.raw(),
            session.view.page_count(),
        ))
    }

    /// 검색 묶음에서 한 쪽을 처리합니다. 남은 쪽이 있으면 이어서 처리할 작업을 돌려주고,
    /// 다 끝났으면 모은 결과로 응답합니다. 텍스트를 읽지 못한 쪽은 결과 없이 건너뜁니다.
    /// 보기용 쪽 캐시에 없는 쪽은 훑기용 핸들에서 엽니다.
    fn search_step(&mut self, mut task: SearchTask) -> Option<Job> {
        let (backend, b, pdfium) = (self.backend, self.bindings, self.pdfium);
        let Some(session) = self.docs.get_mut(&task.doc) else {
            let _ = task.reply.send(Err(CoreError::UnknownDocument(task.doc)));
            return None;
        };
        if task.next < task.end {
            let page = task.next;
            task.next += 1;
            log(&self.queue, || format!("search:{page}"));
            let raw = if self.pages.contains(task.doc, page) {
                Ok(session.view.raw())
            } else {
                session.scan_raw(pdfium)
            };
            let access = raw.and_then(|raw| {
                self.pages
                    .borrow_or_open(task.doc, raw, page, &mut |handle| {
                        session.prepare_scan(&backend, b, handle, page, false)
                    })
            });
            if let Ok(mut access) = access
                && let Some(text) = access.text()
            {
                task.hits
                    .extend(text::search_page(b, text, page, &task.query, task.flags));
            }
        }
        if task.next < task.end {
            return Some(Job::Search(task));
        }
        let next_page = (task.end < task.page_count).then_some(task.end);
        let _ = task.reply.send(Ok(SearchChunk {
            hits: task.hits,
            next_page,
        }));
        None
    }

    /// 두 점 사이의 텍스트와 사각형입니다. 드래그 중 반복 호출되므로 쪽과 텍스트 쪽을 캐시에 둡니다.
    fn text_rects(
        &mut self,
        doc: DocId,
        page: u32,
        from: PdfPoint,
        to: PdfPoint,
    ) -> Result<TextSelection, CoreError> {
        let (backend, b) = (self.backend, self.bindings);
        let session = lookup(&mut self.docs, doc, page)?;
        let raw = session.view.raw();
        let mut access = self.pages.acquire(doc, raw, page, &mut |handle| {
            session.prepare_view(&backend, b, handle, page)
        })?;
        Ok(match access.text() {
            Some(text) => text::select(b, text, from, to),
            None => TextSelection {
                text: String::new(),
                rects: Vec::new(),
            },
        })
    }

    /// 쪽의 링크 목록입니다. 화면에 보이는 쪽의 것이라 보기용 쪽 캐시를 씁니다.
    fn page_links(&mut self, doc: DocId, page: u32) -> Result<Vec<PageLink>, CoreError> {
        let (backend, b) = (self.backend, self.bindings);
        let session = lookup(&mut self.docs, doc, page)?;
        let raw = session.view.raw();
        let page_count = session.view.page_count();
        let access = self.pages.acquire(doc, raw, page, &mut |handle| {
            session.prepare_view(&backend, b, handle, page)
        })?;
        Ok(links::read(b, raw, access.handle(), page_count))
    }

    /// 보기 캐시를 밀어내지 않고 실제 표시 방향으로 그립니다. 기존 글자층 검사에 실패하면 중단합니다.
    fn ocr_page(
        &mut self,
        doc: DocId,
        page: u32,
        dpi: u32,
        supplement: bool,
    ) -> Result<Option<Bitmap>, CoreError> {
        let (backend, b) = (self.backend, self.bindings);
        let session = lookup(&mut self.docs, doc, page)?;
        let size = session.view.page_sizes()[page as usize];
        let raw = if self.pages.contains(doc, page) {
            session.view.raw()
        } else {
            session.scan_raw(self.pdfium)?
        };
        if unsafe { b.FPDF_GetSignatureCount(raw) } != 0 {
            return Err(CoreError::Unsupported(
                "서명된 문서는 인식할 수 없습니다".into(),
            ));
        }
        let mut access = self.pages.borrow_or_open(doc, raw, page, &mut |handle| {
            session.prepare_scan(&backend, b, handle, page, false)
        })?;
        let failed = || CoreError::Unsupported("기존 글자층을 확인할 수 없습니다".into());
        let text = access.text().ok_or_else(failed)?;
        let rects = match unsafe { b.FPDFText_CountChars(text) } {
            0 => vec![],
            n @ 1.. if supplement => {
                let boxes = text::merged_rects(b, text, 0, n);
                if boxes.is_empty() {
                    return Err(failed());
                }
                boxes
            }
            1.. => return Ok(None),
            _ => return Err(failed()),
        };
        let scale = (dpi as f32 / 72.).min(4096. / size.width.max(size.height));
        let full = render::full_size(size, scale);
        let (width, height) = (full.0 as u32, full.1 as u32);
        let mut rgba =
            render::render_region(b, access.handle(), full, 0, 0, 0, width, height, false)?;
        for rect in rects {
            let device = |x: f32, y: f32| -> Result<(u32, u32), CoreError> {
                let (mut dx, mut dy) = (0, 0);
                if unsafe {
                    b.FPDF_PageToDevice(
                        access.handle(),
                        0,
                        0,
                        width as i32,
                        height as i32,
                        0,
                        x as f64,
                        y as f64,
                        &mut dx,
                        &mut dy,
                    )
                } == 0
                {
                    return Err(failed());
                }
                Ok((
                    dx.clamp(0, width as i32) as u32,
                    dy.clamp(0, height as i32) as u32,
                ))
            };
            let (x, y) = device(rect.left, rect.top)?;
            let (r, s) = device(rect.right, rect.bottom)?;
            for row in y.min(s)..y.max(s) {
                let pos = |col: u32| ((row * width + col) * 4) as usize;
                rgba[pos(x.min(r))..pos(x.max(r))].fill(255);
            }
        }
        Ok(Some(Bitmap {
            width,
            height,
            rgba,
        }))
    }

    /// 쪽의 사각형 안 글자입니다. 글자층이 없으면 빈 문자열입니다. 보기용 쪽 캐시를 씁니다.
    fn region_text(&mut self, doc: DocId, page: u32, rect: PdfRect) -> Result<String, CoreError> {
        let (backend, b) = (self.backend, self.bindings);
        let session = lookup(&mut self.docs, doc, page)?;
        let raw = session.view.raw();
        let mut access = self.pages.acquire(doc, raw, page, &mut |handle| {
            session.prepare_view(&backend, b, handle, page)
        })?;
        Ok(access
            .text()
            .map(|text| text::bounded(b, text, rect))
            .unwrap_or_default())
    }

    /// 주석 목록 묶음을 진행합니다.
    ///
    /// 이미 읽어 둔 쪽은 바로 모으고, 아직 읽지 않은 쪽을 만나면 그 한 쪽만 훑기용 핸들에서 열어 읽은 뒤
    /// 큐에 양보합니다. 도중에 저장으로 파일이 바뀌면 묶음의 처음부터 다시 읽어, 한 묶음 안에
    /// 저장 전·후 상태가 섞이지 않게 합니다.
    fn list_step(&mut self, mut task: ListTask) -> Option<Job> {
        let (backend, b, pdfium) = (self.backend, self.bindings, self.pdfium);
        let Some(session) = self.docs.get_mut(&task.doc) else {
            let _ = task.reply.send(Err(CoreError::UnknownDocument(task.doc)));
            return None;
        };
        if task.generation != session.generation {
            task.generation = session.generation;
            task.next = task.start;
            task.found.clear();
        }
        while task.next < task.end {
            let page = task.next;
            task.next += 1;
            if !session.annots.contains_key(&page) {
                log(&self.queue, || format!("annots:{page}"));
                // 쪽 캐시에 있는 쪽은 이미 준비를 거쳤으므로 주석 캐시에도 있습니다.
                if let Ok(raw) = session.scan_raw(pdfium) {
                    let _ = self
                        .pages
                        .borrow_or_open(task.doc, raw, page, &mut |handle| {
                            session.prepare_scan(&backend, b, handle, page, false)
                        });
                }
                if let Some(known) = session.annots.get(&page) {
                    task.found.extend(known.list.iter().cloned());
                }
                break;
            }
            if let Some(known) = session.annots.get(&page) {
                task.found.extend(known.list.iter().cloned());
            }
        }
        if task.next < task.end {
            return Some(Job::ListAnnotations(task));
        }
        let next_page = (task.end < task.page_count).then_some(task.end);
        let _ = task.reply.send(Ok(AnnotationChunk {
            annotations: task.found,
            next_page,
        }));
        None
    }

    /// 화면용 쪽을 불러온 작업 뒤에 부릅니다. 보기용 핸들이 서로 다른 쪽을 기준만큼 불러왔으면 새
    /// 핸들로 갈아 끼우고, 쪽 캐시에 쪽이 남지 않은 옛 핸들을 닫습니다.
    ///
    /// 작업 하나가 끝난 뒤라 쪽 핸들을 빌려 쓰는 곳이 없어 안전합니다. 새 핸들을 열지 못하면
    /// 지금 핸들을 계속 씁니다(메모리만 더 쓸 뿐 동작은 같습니다).
    fn after_view_job(&mut self, doc: DocId) {
        let pdfium = self.pdfium;
        let Some(session) = self.docs.get_mut(&doc) else {
            return;
        };
        if session.view_loaded.len() >= self.tuning.view_rotate_pages
            && let Ok(fresh) = session.view.duplicate(pdfium)
        {
            let old = std::mem::replace(&mut session.view, fresh);
            session.retired.push(old);
            session.view_loaded.clear();
            log(&self.queue, || "rotate-view".into());
        }
        let pages = &self.pages;
        session.retired.retain(|old| pages.holds_handle(old.raw()));
        // 화면용 요청이 쉬지 않고 이어지면 워커가 쉬는 틈이 없으므로, 오래 안 쓴 훑기용 핸들은 여기서 닫습니다.
        if session.scan.is_some() && session.scan_used.elapsed() >= IDLE_RELEASE_AFTER {
            session.scan = None;
            session.scan_loads = 0;
            log(&self.queue, || "release-scan".into());
        }
    }

    /// 훑기용 핸들을 쓴 작업(한 쪽) 뒤에 부릅니다. 기준만큼 쪽을 열었으면 닫아 보존된 객체를 풉니다.
    /// 훑기용 핸들의 쪽은 작업 안에서 이미 닫았으므로 안전합니다.
    fn after_scan_step(&mut self, doc: DocId, limit: u32) {
        if let Some(session) = self.docs.get_mut(&doc)
            && session.scan_loads >= limit
        {
            session.scan = None;
            session.scan_loads = 0;
            log(&self.queue, || "rotate-scan".into());
        }
    }

    /// 미저장 주석 연산과 문서 상태 묶음(있으면)을 `target`(없으면 지금 경로)에 기록하고 보기용 핸들을 다시 엽니다.
    ///
    /// - 둘은 같은 저장 전용 핸들에 차례로 적용해 한 번에 기록하므로, 하나만 파일에 들어가는 일은 없습니다.
    /// - 다른 이름으로 저장의 대상이 지금 파일과 같은 파일이면 제자리 저장으로 처리하고, 다른 세션이
    ///   열어 둔 파일이면 `TargetOpenElsewhere` 로 거절합니다.
    /// - 보기용 핸들을 연 뒤 원본이 바뀌었으면 제자리 저장은 `FileChanged` 로 거절하고, 다른 이름으로
    ///   저장은 지금 원본의 쪽 수·크기가 같을 때만 진행합니다(다르면 `FileStructureChanged`).
    /// - 제자리 저장이고 이 플랫폼이 열린 파일을 교체하지 못하면(`needs_exclusive_target`) 그 문서의
    ///   쪽과 보기용 핸들을 먼저 닫습니다. 저장에 실패하면 원래 파일을 다시 엽니다.
    /// - 성공하면 쪽 캐시와 주석 캐시를 비우고 `target` 을 새 보기용 핸들로 엽니다(세대 +1).
    /// - 실패하면 보기용 핸들·주석 캐시는 그대로 둡니다. 다시 열기까지 실패하면 세션을 닫고
    ///   `closed` 로 알립니다.
    fn save(
        &mut self,
        doc: DocId,
        ops: Vec<AnnotOp>,
        doc_state: Option<DocState>,
        target: Option<PathBuf>,
    ) -> Result<Saved, SaveFailure> {
        let WriteTarget {
            source,
            target,
            in_place,
            generation,
        } = self.write_target(doc, target).map_err(plain)?;
        let exclusive = in_place && (self.backend.needs_exclusive_target)();
        if exclusive {
            self.pages.remove_doc(doc);
            self.docs.remove(&doc);
        }

        let backend = self.backend;
        let mut applied = 0;
        let mut apply_time = std::time::Duration::ZERO;
        let mut mutate = |b: &dyn PdfiumLibraryBindings, raw: FPDF_DOCUMENT| {
            let started = std::time::Instant::now();
            applied = (backend.apply_ops)(b, raw, &ops)?;
            if let Some(state) = &doc_state {
                (backend.write_state)(b, raw, state)?;
            }
            apply_time = started.elapsed();
            Ok(())
        };
        let started = std::time::Instant::now();
        let result = (backend.save_document)(self.pdfium, &source, &target, &mut mutate);
        let save_time = started.elapsed();
        log(&self.queue, || {
            format!(
                "save-time apply={:.1}ms save_document={:.1}ms",
                apply_time.as_secs_f64() * 1000.0,
                save_time.as_secs_f64() * 1000.0
            )
        });

        let report = match result {
            Ok(report) => report,
            Err(error) if exclusive => {
                return Err(self.restore_source(doc, source, generation, error));
            }
            Err(error) => return Err(plain(error)),
        };
        self.reopen_written(doc, target, generation, applied, report.mode)
    }

    /// 저장·쪽 편집이 쓸 대상을 정하고 원본 상태를 확인합니다.
    ///
    /// - `target` 이 지금 파일과 같은 파일이면(링크·대소문자·`./` 가 다른 경로 포함) 제자리로 보고 세션
    ///   경로도 바꾸지 않습니다. 다른 세션이 열어 둔 파일이면 `TargetOpenElsewhere` 입니다.
    /// - 보기용 핸들을 연 뒤 다른 프로그램이 원본을 바꿨으면 남의 변경 위에 쓰게 되므로 제자리는
    ///   `FileChanged` 로 거절하고, 다른 대상은 지금 원본의 쪽 구성이 같을 때만 허용합니다
    ///   (다르면 `FileStructureChanged`).
    fn write_target(&self, doc: DocId, target: Option<PathBuf>) -> Result<WriteTarget, CoreError> {
        let session = self.docs.get(&doc).ok_or(CoreError::UnknownDocument(doc))?;
        let source = session.path.clone();
        let mut target = target.unwrap_or_else(|| source.clone());
        let in_place = same_file(&source, &target);
        if in_place {
            target = source.clone();
        } else if self
            .docs
            .iter()
            .any(|(&other, session)| other != doc && same_file(&session.path, &target))
        {
            return Err(CoreError::TargetOpenElsewhere);
        }
        match session.view.changed_on_disk(&source)? {
            true if in_place => return Err(CoreError::FileChanged),
            true => {
                let same_layout = Document::open(self.pdfium, &source)
                    .is_ok_and(|probe| probe.page_sizes() == session.view.page_sizes());
                if !same_layout {
                    return Err(CoreError::FileStructureChanged);
                }
            }
            false => {}
        }
        Ok(WriteTarget {
            source,
            target,
            in_place,
            generation: session.generation,
        })
    }

    /// 배타 저장(Windows)을 위해 닫았던 세션을 원래 파일로 다시 엽니다. 다시 열지 못하면 세션을 닫았다고 알립니다.
    fn restore_source(
        &mut self,
        doc: DocId,
        source: PathBuf,
        generation: u64,
        error: CoreError,
    ) -> SaveFailure {
        match Document::open(self.pdfium, &source) {
            Ok(view) => {
                self.docs
                    .insert(doc, Session::new(view, source, generation + 1));
                plain(error)
            }
            Err(_) => SaveFailure {
                error,
                written: None,
                closed: true,
            },
        }
    }

    /// 기록을 마친 `target` 을 새 보기용 핸들로 열어 세션을 바꿉니다(세대 +1, 쪽·주석 캐시 비움).
    /// 다시 열지 못하면 세션을 닫고 파일에는 기록했다고 알립니다.
    fn reopen_written(
        &mut self,
        doc: DocId,
        target: PathBuf,
        generation: u64,
        applied: u32,
        mode: SaveMode,
    ) -> Result<Saved, SaveFailure> {
        let started = std::time::Instant::now();
        let reopened = Document::open(self.pdfium, &target);
        log(&self.queue, || {
            format!(
                "reopen-time {:.1}ms",
                started.elapsed().as_secs_f64() * 1000.0
            )
        });
        match reopened {
            Ok(view) => {
                // 옛 보기용 핸들은 아래 insert 로 해제되므로 그 쪽들을 먼저 닫습니다.
                self.pages.remove_doc(doc);
                let opened = self.opened_info(doc, &view);
                self.docs
                    .insert(doc, Session::new(view, target.clone(), generation + 1));
                Ok(Saved {
                    applied,
                    mode,
                    path: target,
                    opened,
                })
            }
            Err(error) => {
                self.pages.remove_doc(doc);
                self.docs.remove(&doc);
                Err(SaveFailure {
                    error,
                    written: Some(target),
                    closed: true,
                })
            }
        }
    }

    /// 쪽 편집을 `target`(없으면 지금 경로)에 기록하고 보기용 핸들을 다시 엽니다(M3).
    ///
    /// 대상·원본 확인은 저장과 같습니다([`Worker::write_target`]). 쓸 파일과 같은 폴더의 임시 파일에
    /// [`pages::write_edit`] 로 기록한 뒤 이름 바꾸기로 제자리에 옮기므로, 실패하면 원본·대상 파일과
    /// 세션은 그대로입니다. 바꿀 것이 없으면(순서 그대로, 삭제·회전·빈 쪽 없음) 제자리에는 쓰지 않습니다
    /// (`doc_state` 가 있어도 쓰지 않습니다). `doc_state` 는 새 쪽 번호의 묶음이며 쪽 편집과 한 번에 기록합니다.
    fn edit_pages(
        &mut self,
        doc: DocId,
        edit: &PageEdit,
        target: Option<PathBuf>,
        doc_state: Option<DocState>,
    ) -> Result<Saved, SaveFailure> {
        let WriteTarget {
            source,
            target,
            in_place,
            generation,
        } = self.write_target(doc, target).map_err(plain)?;
        let session = self.docs.get(&doc).ok_or(CoreError::UnknownDocument(doc));
        let session = session.map_err(plain)?;
        let plan = pages::plan_edit(session.view.page_sizes(), edit).map_err(plain)?;
        if in_place && plan.is_noop() {
            return Ok(Saved {
                applied: 0,
                mode: SaveMode::Incremental,
                path: source,
                opened: self.opened_info(doc, &session.view),
            });
        }
        let destination = pages::resolve_output(&target).map_err(plain)?;
        let temp = pages::temp_path(&destination);
        let started = std::time::Instant::now();
        let written = pages::write_edit(
            self.pdfium,
            self.backend.save_document,
            &source,
            &temp,
            &plan,
            self.tuning.pass_page_loads,
            doc_state
                .as_ref()
                .map(|state| (self.backend.write_state, state)),
        );
        log(&self.queue, || {
            format!(
                "edit-time {:.1}ms",
                started.elapsed().as_secs_f64() * 1000.0
            )
        });
        let mode = match written {
            Ok(mode) => mode,
            Err(error) => {
                let _ = std::fs::remove_file(&temp);
                return Err(plain(error));
            }
        };
        let exclusive = in_place && (self.backend.needs_exclusive_target)();
        if exclusive {
            self.pages.remove_doc(doc);
            self.docs.remove(&doc);
        }
        if let Err(error) = std::fs::rename(&temp, &destination) {
            let _ = std::fs::remove_file(&temp);
            let error = CoreError::from(error);
            return Err(if exclusive {
                self.restore_source(doc, source, generation, error)
            } else {
                plain(error)
            });
        }
        self.reopen_written(doc, target, generation, plan.sizes.len() as u32, mode)
    }

    /// 내보내기 묶음 하나를 처리합니다. 첫 단계에서 원본을 붙잡고(열린 문서는 보기용 핸들의 파일),
    /// 남은 일이 있으면 이어서 처리할 작업을 돌려줍니다. 실패하면 지금 출력의 임시 파일을 지우고 응답합니다.
    fn export_step(&mut self, mut task: ExportTask) -> Option<Job> {
        if task.progress.is_none() {
            match self.resolve_export(&task) {
                Ok(progress) => task.progress = Some(progress),
                Err(error) => {
                    let _ = task.reply.send(Err(error));
                    return None;
                }
            }
        }
        let progress = task.progress.as_mut().expect("방금 채웠습니다");
        log(&self.queue, || {
            format!("export:{}:{}", progress.output, progress.done)
        });
        // 묶음 사이에 다른 창에서 대상을 열었을 수 있습니다. 파일을 바꾸는 워커에서도 확인합니다.
        if !task.no_clobber
            && self
                .docs
                .values()
                .any(|session| same_file(&session.path, &task.outputs[progress.output].target))
        {
            let _ = task.reply.send(Err(CoreError::TargetOpenElsewhere));
            return None;
        }
        let step = pages::export_step(
            self.pdfium,
            self.backend.apply_ops,
            progress,
            &mut task.outputs,
            task.no_clobber,
            &task.committed,
            self.tuning.chunk_bytes,
        );
        match step {
            Ok(true) => {
                let counts = std::mem::take(&mut progress.counts);
                let _ = task.reply.send(Ok(counts));
                None
            }
            Ok(false) => Some(Job::Export(task)),
            Err(error) => {
                if let Some(output) = task.outputs.get(progress.output) {
                    let _ = std::fs::remove_file(&output.temp);
                }
                let _ = task.reply.send(Err(error));
                None
            }
        }
    }

    /// 내보내기 원본을 붙잡고 쪽 번호를 확인합니다. 열린 문서는 보기용 핸들이 연 파일 내용을 그대로 씁니다.
    fn resolve_export(&self, task: &ExportTask) -> Result<ExportProgress, CoreError> {
        let sources = match &task.source {
            ExportSource::Doc(doc) => {
                let session = self.docs.get(doc).ok_or(CoreError::UnknownDocument(*doc))?;
                vec![session.view.snapshot()?]
            }
            ExportSource::Files(paths) => paths
                .iter()
                .map(|path| Ok(Document::open(self.pdfium, path)?.snapshot()?))
                .collect::<Result<Vec<_>, CoreError>>()?,
        };
        for output in &task.outputs {
            let mut total = 0_usize;
            for (source, selection) in &output.parts {
                let snapshot = sources.get(*source).ok_or_else(|| {
                    CoreError::InvalidArgument(format!("없는 원본 번호입니다: {source}"))
                })?;
                let page_count = snapshot.page_count();
                total += match selection {
                    PageSel::All => page_count as usize,
                    PageSel::List(list) => {
                        if let Some(&page) = list.iter().find(|&&page| page >= page_count) {
                            return Err(CoreError::PageOutOfRange { page, page_count });
                        }
                        list.len()
                    }
                };
            }
            if total == 0 {
                return Err(CoreError::InvalidArgument(format!(
                    "쓸 쪽이 없습니다: {}",
                    output.target.display()
                )));
            }
        }
        Ok(ExportProgress {
            sources,
            output: 0,
            done: 0,
            started: false,
            counts: Vec::new(),
        })
    }
}

/// 저장·쪽 편집이 쓸 대상입니다.
struct WriteTarget {
    /// 세션이 지금 가리키는 파일
    source: PathBuf,
    /// 쓸 파일(제자리면 `source` 와 같습니다)
    target: PathBuf,
    in_place: bool,
    /// 지금 보기용 핸들의 세대
    generation: u64,
}

/// 파일을 바꾸지 않은 실패입니다.
fn plain(error: CoreError) -> SaveFailure {
    SaveFailure {
        error,
        written: None,
        closed: false,
    }
}

/// 테스트에서 처리 순서를 확인할 수 있게 작업 이름을 기록합니다. 테스트 빌드가 아니면 아무것도 하지 않습니다.
#[cfg_attr(not(test), allow(unused_variables))]
fn log(queue: &Queue, label: impl FnOnce() -> String) {
    #[cfg(test)]
    queue.record(label());
}

/// 문서를 찾고 쪽 번호가 범위 안인지 확인합니다.
fn lookup<'d, 'a>(
    docs: &'d mut HashMap<DocId, Session<'a>>,
    doc: DocId,
    page: u32,
) -> Result<&'d mut Session<'a>, CoreError> {
    let session = docs.get_mut(&doc).ok_or(CoreError::UnknownDocument(doc))?;
    let page_count = session.view.page_count();
    if page >= page_count {
        return Err(CoreError::PageOutOfRange { page, page_count });
    }
    Ok(session)
}

/// 꼭짓점 순서가 뒤집힌 상자도 좌<우, 하<상이 되게 정리합니다.
fn normalized(left: f32, bottom: f32, right: f32, top: f32) -> PdfRect {
    PdfRect {
        left: left.min(right),
        bottom: bottom.min(top),
        right: left.max(right),
        top: bottom.max(top),
    }
}
