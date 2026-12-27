//! PDFium 전용 워커 스레드와 그 앞단의 요청 큐입니다.
//!
//! 이 파일의 공개 시그니처는 앱 셸(`src-tauri`)과 맺은 계약입니다. 본문만 채우고
//! 시그니처를 바꿔야 하면 팀장에게 먼저 알립니다.
//!
//! 규칙:
//! - PDFium 은 스레드 안전하지 않으므로 모든 호출은 워커 스레드 한 곳에서만 합니다.
//! - 공개 메서드는 호출 스레드를 막고 결과를 기다립니다(앱 셸이 블로킹 풀에서 부릅니다).
//! - `Engine` 은 `Send + Sync` 이고 여러 스레드에서 동시에 불러도 됩니다.
//!
//! 구성:
//! - 호출 스레드는 요청 값을 검사하고, 열린 문서 목록(쪽 크기·썸네일 키)으로 답할 수 있는 요청은
//!   워커를 거치지 않고 바로 답합니다(`page_sizes`, 썸네일 디스크 캐시 적중, 쪽 밖 타일).
//! - 나머지는 우선순위 큐에 넣고 응답 채널에서 기다립니다. 순서는 제어 요청 > 타일 > 썸네일 > 검색입니다.
//! - `cancel_renders`·`close_document` 는 아직 시작하지 않은 요청을 큐에서 빼서 `Cancelled` 로 응답합니다.
//! - 주석·저장 메서드(M2)는 `engine_annot.rs` 에 있습니다. 문서별 미저장 연산과 저널은 이 파일의
//!   [`DocEntry`] 가 가진 편집 상태에 둡니다.
//! - 쪽 작업·캐시 정리 메서드(M3)는 `engine_pages.rs` 에 있습니다.
//! - 읽기 편의 메서드(링크·영역 글자)는 이 파일에 있고, 보기 회전은 `render_tile` 이 함께 처리합니다.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use std::thread::JoinHandle;

use crate::CoreError;
use crate::annot_backend::AnnotBackend;
use crate::document::same_file;
use crate::engine_annot::{EditState, sanitize_recovered};
use crate::journal::Journal;
use crate::queue::{Job, Priority, Queue, Reply, SearchTask};
use crate::render::{self, MAX_RENDER_SIDE, MAX_TILE_PIXELS};
use crate::text;
use crate::thumb_cache::ThumbCache;
use crate::types::{
    Bitmap, DocId, DocState, DocumentInfo, OutlineNode, PageInfo, PageLink, PageSize, PdfPoint,
    PdfRect, SearchChunk, SearchOptions, TextSelection, TileRequest,
};
use crate::worker::{self, Tuning};

/// 썸네일 긴 변의 상한(픽셀)입니다.
const MAX_THUMBNAIL_SIZE: u32 = 2048;

/// 호출 스레드가 워커 없이 답할 때 쓰는 열린 문서 정보입니다.
///
/// 저장으로 파일이 바뀌면 새 값으로 통째로 바꾸고, 편집 상태(`edits`)와 저장 잠금은 그대로 넘깁니다.
pub(crate) struct DocEntry {
    pub(crate) page_sizes: Vec<PageSize>,
    /// 문서 키입니다. 썸네일 캐시와 저널이 함께 씁니다(경로·크기·수정 시각의 해시).
    pub(crate) thumb_key: String,
    /// 세션이 가리키는 파일입니다(다른 이름으로 저장하면 바뀝니다).
    pub(crate) path: PathBuf,
    pub(crate) file_size: u64,
    pub(crate) encrypted: bool,
    /// 그 파일에 저장돼 있는 문서 상태 묶음입니다(미저장 변경은 반영하지 않습니다).
    pub(crate) doc_state: Option<DocState>,
    /// 미저장 연산·복구 대기 연산·저널 키입니다. 저널 파일 쓰기도 이 잠금 안에서만 합니다.
    pub(crate) edits: Arc<Mutex<EditState>>,
    /// 같은 문서의 저장을 한 번에 하나씩만 하게 합니다.
    pub(crate) save_lock: Arc<Mutex<()>>,
}

/// PDFium 워커를 소유하는 엔진입니다. 앱당 하나만 만듭니다.
pub struct Engine {
    library_path: PathBuf,
    api_version: String,
    pub(crate) queue: Arc<Queue>,
    pub(crate) docs: RwLock<HashMap<DocId, Arc<DocEntry>>>,
    pub(crate) thumbs: ThumbCache,
    pub(crate) journal: Journal,
    worker: Option<JoinHandle<()>>,
}

/// `Engine` 이 계약대로 `Send + Sync` 인지 컴파일 시점에 확인합니다.
const _: fn() = || {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<Engine>();
};

impl Engine {
    /// 워커 스레드를 띄우고 그 안에서 PDFium 을 바인딩합니다. 두 폴더는 없으면 만듭니다.
    ///
    /// - `cache_dir`: OS 가 비울 수 있는 곳(앱 캐시 폴더)입니다. 코어가 그 아래 `thumbnails/` 를 만들어
    ///   썸네일 디스크 캐시를 둡니다. 비워져도 다시 그리면 됩니다.
    /// - `data_dir`: 보존되는 곳(앱 데이터 폴더)입니다. 코어가 그 아래 `journal/` 을 만들어 미저장 주석
    ///   연산의 저널을 둡니다. 앱 셸은 앱 데이터 폴더 자체를 넘기고 하위 폴더를 붙이지 않습니다.
    pub fn start(
        library_path: PathBuf,
        cache_dir: PathBuf,
        data_dir: PathBuf,
    ) -> Result<Self, CoreError> {
        Self::start_with(
            library_path,
            cache_dir,
            data_dir,
            Tuning::DEFAULT,
            AnnotBackend::REAL,
        )
    }

    /// 쪽 캐시 크기·핸들 갈아 끼우기 기준과 주석·저장 모듈을 지정해 엔진을 띄웁니다. 측정·테스트에서 씁니다.
    ///
    /// PDFium 바인딩은 프로세스당 한 번만 성공하므로, 한 프로세스에서 두 번째로 부르면
    /// `CoreError::Pdfium(PdfiumLibraryBindingsAlreadyInitialized)` 를 반환합니다.
    pub(crate) fn start_with(
        library_path: PathBuf,
        cache_dir: PathBuf,
        data_dir: PathBuf,
        tuning: Tuning,
        backend: AnnotBackend,
    ) -> Result<Self, CoreError> {
        std::fs::create_dir_all(&cache_dir)?;
        std::fs::create_dir_all(&data_dir)?;
        let queue = Arc::new(Queue::new());
        let (handle, api_version) =
            worker::spawn(library_path.clone(), Arc::clone(&queue), tuning, backend)?;
        Ok(Self {
            library_path,
            api_version,
            queue,
            docs: RwLock::new(HashMap::new()),
            thumbs: ThumbCache::new(&cache_dir),
            journal: Journal::new(&data_dir),
            worker: Some(handle),
        })
    }

    /// 바인딩에 사용한 PDFium FPDF API 버전(예: `8179`)을 반환합니다.
    pub fn api_version(&self) -> String {
        self.api_version.clone()
    }

    /// 바인딩한 동적 라이브러리의 경로를 반환합니다.
    pub fn library_path(&self) -> &Path {
        &self.library_path
    }

    /// 경로로 문서를 열고 세션을 만듭니다. 파일 전체를 메모리에 올리지 않습니다.
    ///
    /// 열면서 모든 쪽의 표시 크기를 읽어 두므로 이후 `page_sizes` 는 워커를 거치지 않습니다.
    /// 이 파일(같은 경로·크기·수정 시각)의 저널이 남아 있으면 그 변경 수(주석 연산과 문서 상태
    /// 묶음 항목)를 `recoverable_ops` 로 알립니다. 파일에 든 문서 상태 묶음은 `doc_state` 로 돌려줍니다.
    pub fn open_document(&self, path: &Path) -> Result<DocumentInfo, CoreError> {
        let opened = self.call(Priority::Control, None, None, |reply| Job::Open {
            path: path.to_path_buf(),
            reply,
        })?;
        let page_count = opened.page_sizes.len() as u32;
        let key = ThumbCache::doc_key(path, opened.file_size, opened.modified);
        let recovered = sanitize_recovered(self.journal.load(&key), page_count);
        let recoverable_ops = recovered.len() as u32;
        let entry = DocEntry {
            edits: Arc::new(Mutex::new(EditState::new(key.clone(), recovered))),
            save_lock: Arc::new(Mutex::new(())),
            thumb_key: key,
            path: path.to_path_buf(),
            file_size: opened.file_size,
            encrypted: opened.encrypted,
            doc_state: opened.doc_state.clone(),
            page_sizes: opened.page_sizes,
        };
        self.docs
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(opened.doc_id, Arc::new(entry));
        Ok(DocumentInfo {
            doc_id: opened.doc_id,
            path: path.to_string_lossy().into_owned(),
            page_count,
            file_size: opened.file_size,
            encrypted: opened.encrypted,
            recoverable_ops,
            doc_state: opened.doc_state,
        })
    }

    /// `path` 와 같은 파일을 연 세션을 찾습니다. 판정은 다른 이름으로 저장의 대상 검사와 같습니다
    /// ([`same_file`]: 유닉스는 장치·inode). 여럿이면 가장 나중에 연 세션입니다.
    ///
    /// 워커를 거치지 않지만 열린 파일마다 메타데이터를 읽으므로 UI 스레드에서 부르지 않습니다.
    pub fn find_open_document(&self, path: &Path) -> Option<DocId> {
        // 파일 시스템이 느려도 다른 요청을 막지 않게 목록만 복사하고 잠금을 풉니다.
        let open: Vec<(DocId, Arc<DocEntry>)> = self
            .docs
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .map(|(&doc, entry)| (doc, Arc::clone(entry)))
            .collect();
        open.into_iter()
            .filter(|(_, entry)| same_file(&entry.path, path))
            .map(|(doc, _)| doc)
            .max()
    }

    /// 세션을 닫고 쪽 캐시와 대기 중인 요청을 정리합니다.
    ///
    /// 미저장 변경(주석 연산·문서 상태 묶음)이 남아 있으면 버리는 것으로 보고 저널도 지웁니다(계약, `src/ipc/backend.ts`).
    ///
    /// 이 문서의 대기 요청은 `Cancelled` 로 응답하고, 이미 처리 중인 요청은 끝난 뒤 닫습니다.
    /// 정상적으로 닫는 것은 미저장 연산을 버리기로 한 것이므로 저널도 지웁니다.
    pub fn close_document(&self, doc: DocId) -> Result<(), CoreError> {
        self.close_session(doc, true)
    }

    /// 북스캔 독립 세션은 같은 원본을 보는 다른 창의 저널을 보존합니다.
    pub fn close_scan(&self, doc: DocId) -> Result<(), CoreError> {
        self.close_session(doc, false)
    }

    fn close_session(&self, doc: DocId, discard: bool) -> Result<(), CoreError> {
        let removed = self
            .docs
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&doc);
        let Some(entry) = removed else {
            return Err(CoreError::UnknownDocument(doc));
        };
        {
            let mut edits = lock(&entry.edits);
            edits.closed = true;
            // 저널 삭제 실패는 닫기를 막지 않습니다(다음에 열 때 복구 제안으로 다시 보일 뿐입니다).
            if discard {
                let _ = self.journal.remove(&edits.journal_key);
            }
        }
        for job in self.queue.take_where(|envelope| envelope.doc == Some(doc)) {
            job.reject(CoreError::Cancelled);
        }
        self.call(Priority::Control, Some(doc), None, |reply| Job::Close {
            doc,
            reply,
        })
    }

    /// 모든 쪽의 표시 크기를 쪽 순서대로 반환합니다. 쪽을 불러오지 않고 얻습니다.
    pub fn page_sizes(&self, doc: DocId) -> Result<Vec<PageSize>, CoreError> {
        Ok(self.entry(doc)?.page_sizes.clone())
    }

    /// 한 쪽의 회전·상자 정보를 반환합니다.
    pub fn page_info(&self, doc: DocId, page: u32) -> Result<PageInfo, CoreError> {
        check_page(&*self.entry(doc)?, page)?;
        self.call(Priority::Control, Some(doc), None, |reply| Job::PageInfo {
            doc,
            page,
            reply,
        })
    }

    /// 타일을 렌더합니다. 대기 중 취소되면 `CoreError::Cancelled` 를 반환합니다.
    ///
    /// 쪽과 전혀 겹치지 않는 타일은 워커를 거치지 않고 흰색으로 바로 답합니다. 좌표와 "쪽 밖" 판정은 보기
    /// 회전(`rotate`)을 적용한 그림 기준이며, 0·90·180·270 이 아닌 회전은 `InvalidArgument` 입니다.
    pub fn render_tile(&self, request: TileRequest) -> Result<Bitmap, CoreError> {
        let entry = self.entry(request.doc_id)?;
        let full = validate_tile(&entry, &request)?;
        let (x, y) = (request.x as i64, request.y as i64);
        let outside = x >= full.0
            || y >= full.1
            || x + request.width as i64 <= 0
            || y + request.height as i64 <= 0;
        if outside {
            return Ok(Bitmap {
                width: request.width,
                height: request.height,
                rgba: vec![0xFF; request.width as usize * request.height as usize * 4],
            });
        }
        let (doc, id) = (request.doc_id, request.request_id);
        self.call(Priority::Tile, Some(doc), Some(id), |reply| Job::Tile {
            request,
            reply,
        })
    }

    /// 아직 시작하지 않은 타일 요청을 취소합니다. 이미 끝났거나 없는 번호는 무시합니다.
    pub fn cancel_renders(&self, doc: DocId, request_ids: &[u64]) {
        if request_ids.is_empty() {
            return;
        }
        let ids: HashSet<u64> = request_ids.iter().copied().collect();
        let cancelled = self.queue.take_where(|envelope| {
            envelope.doc == Some(doc) && envelope.tile_id.is_some_and(|id| ids.contains(&id))
        });
        for job in cancelled {
            job.reject(CoreError::Cancelled);
        }
    }

    /// 긴 변이 `max_size` 픽셀인 썸네일을 반환합니다. 디스크 캐시를 먼저 봅니다.
    ///
    /// 캐시 읽기·쓰기(JPEG 인코딩)는 호출 스레드에서 하므로 워커는 렌더만 합니다.
    pub fn render_thumbnail(
        &self,
        doc: DocId,
        page: u32,
        max_size: u32,
    ) -> Result<Bitmap, CoreError> {
        let entry = self.entry(doc)?;
        check_page(&entry, page)?;
        check_thumbnail_size(max_size)?;
        let (width, height) = thumbnail_size(entry.page_sizes[page as usize], max_size);
        let path = self.thumbs.entry_path(&entry.thumb_key, page, max_size);
        if let Some(bitmap) = self.thumbs.load(&path, width, height) {
            return Ok(bitmap);
        }
        let (bitmap, stamp) = self.call(Priority::Thumbnail, Some(doc), None, |reply| {
            Job::Thumbnail {
                doc,
                page,
                width,
                height,
                reply,
            }
        })?;
        // 그사이 저장·쪽 편집으로 세션의 파일이 바뀌었을 수 있으므로, 실제로 그린 파일의 키 아래에 둡니다.
        // 캐시는 최적화일 뿐이므로 저장 실패는 요청 결과에 영향을 주지 않습니다.
        let key = ThumbCache::doc_key(&stamp.path, stamp.size, stamp.modified);
        let path = if key == entry.thumb_key {
            path
        } else {
            self.thumbs.entry_path(&key, page, max_size)
        };
        let _ = self.thumbs.store(&path, &bitmap);
        Ok(bitmap)
    }

    /// 문서 세션을 만들지 않고 파일의 첫 쪽(표지)을 긴 변이 `max_size` 픽셀인 썸네일로 반환합니다.
    ///
    /// 디스크 캐시를 먼저 봅니다. 키는 [`Self::open_document`]·[`Self::render_thumbnail`] 과 같으므로(경로와
    /// 지금 파일의 크기·수정 시각) 어느 쪽이 만든 캐시든 함께 쓰고, 적중하면 워커를 거치지 않습니다.
    /// 열린 문서 목록과 저널은 건드리지 않으므로 그 파일의 미저장 변경은 그대로 남습니다. 열 수 없는
    /// 파일(없음·암호·손상)은 `open_document` 와 같은 오류입니다.
    pub fn cover_thumbnail(&self, path: &Path, max_size: u32) -> Result<Bitmap, CoreError> {
        check_thumbnail_size(max_size)?;
        let metadata = std::fs::metadata(path)?;
        let key = ThumbCache::doc_key(path, metadata.len(), metadata.modified().ok());
        let cached = self.thumbs.entry_path(&key, 0, max_size);
        if let Some(bitmap) = self.thumbs.load_any_size(&cached) {
            return Ok(bitmap);
        }
        let (bitmap, stamp) = self.call(Priority::Thumbnail, None, None, |reply| Job::Cover {
            path: path.to_path_buf(),
            max_size,
            reply,
        })?;
        // 그사이 파일이 바뀌었을 수 있으므로 실제로 그린 파일의 키 아래에 둡니다. 저장 실패는 무시합니다.
        let key = ThumbCache::doc_key(&stamp.path, stamp.size, stamp.modified);
        let _ = self
            .thumbs
            .store(&self.thumbs.entry_path(&key, 0, max_size), &bitmap);
        Ok(bitmap)
    }

    /// 목차를 트리로 반환합니다. 목차가 없으면 빈 목록입니다.
    pub fn outline(&self, doc: DocId) -> Result<Vec<OutlineNode>, CoreError> {
        self.entry(doc)?;
        self.call(Priority::Control, Some(doc), None, |reply| Job::Outline {
            doc,
            reply,
        })
    }

    /// `from_page` 부터 최대 `page_count` 쪽을 검색합니다.
    ///
    /// 워커는 한 쪽을 검색할 때마다 큐에 양보하므로 긴 검색이 타일을 오래 막지 않습니다.
    /// `page_count` 가 0 이면 1쪽으로 봅니다(호출자가 멈추지 않고 진행하게 합니다).
    /// 검색어가 비어 있으면 결과 없이 `next_page: None` 입니다.
    pub fn search(
        &self,
        doc: DocId,
        query: &str,
        options: SearchOptions,
        from_page: u32,
        page_count: u32,
    ) -> Result<SearchChunk, CoreError> {
        let total = self.entry(doc)?.page_sizes.len() as u32;
        if from_page > total {
            return Err(CoreError::PageOutOfRange {
                page: from_page,
                page_count: total,
            });
        }
        if query.is_empty() || from_page == total {
            return Ok(SearchChunk {
                hits: Vec::new(),
                next_page: None,
            });
        }
        let end = from_page.saturating_add(page_count.max(1)).min(total);
        self.call(Priority::Search, Some(doc), None, |reply| {
            Job::Search(SearchTask {
                doc,
                query: text::to_wide(query),
                flags: text::search_flags(options),
                next: from_page,
                end,
                page_count: total,
                hits: Vec::new(),
                reply,
            })
        })
    }

    /// 한 쪽에서 두 점 사이의 텍스트와 그 사각형 목록을 반환합니다.
    pub fn text_rects(
        &self,
        doc: DocId,
        page: u32,
        from: PdfPoint,
        to: PdfPoint,
    ) -> Result<TextSelection, CoreError> {
        check_page(&*self.entry(doc)?, page)?;
        let finite = |point: PdfPoint| point.x.is_finite() && point.y.is_finite();
        if !finite(from) || !finite(to) {
            return Err(CoreError::InvalidArgument(
                "선택 좌표에 유한하지 않은 값이 있습니다".into(),
            ));
        }
        self.call(Priority::Control, Some(doc), None, |reply| Job::TextRects {
            doc,
            page,
            from,
            to,
            reply,
        })
    }

    /// 한 쪽의 링크 목록을 반환합니다(읽기 편의). 링크가 없으면 빈 목록입니다.
    ///
    /// 영역은 PDF 사용자 공간 그대로입니다. 대상은 같은 문서의 쪽(도착 위치가 있으면 `point`) 또는 바깥
    /// 주소이며, 대상이 없는 링크(없는 쪽, 다른 파일로 가는 동작, 지원하지 않는 동작)는 넣지 않습니다.
    pub fn page_links(&self, doc: DocId, page: u32) -> Result<Vec<PageLink>, CoreError> {
        check_page(&*self.entry(doc)?, page)?;
        self.call(Priority::Control, Some(doc), None, |reply| Job::PageLinks {
            doc,
            page,
            reply,
        })
    }

    /// 글자층이 있는 쪽은 건너뛰고 나머지는 검색과 같은 우선순위로 그립니다.
    pub fn render_ocr_page(
        &self,
        doc: DocId,
        page: u32,
        dpi: u32,
    ) -> Result<Option<Bitmap>, CoreError> {
        self.render_scan_page(doc, page, dpi, false)
    }

    /// 보완 모드에서는 이미 글자가 있는 부분을 가려 중복 인식을 막습니다.
    pub fn render_scan_page(
        &self,
        doc: DocId,
        page: u32,
        dpi: u32,
        supplement: bool,
    ) -> Result<Option<Bitmap>, CoreError> {
        let entry = self.entry(doc)?;
        check_page(&entry, page)?;
        if entry.encrypted {
            return Err(CoreError::Unsupported(
                "암호화된 문서는 인식할 수 없습니다".into(),
            ));
        }
        if !(72..=600).contains(&dpi) {
            return Err(CoreError::InvalidArgument(
                "인식 해상도가 범위를 벗어났습니다".into(),
            ));
        }
        self.call(Priority::Search, Some(doc), None, |reply| Job::OcrPage {
            doc,
            page,
            dpi,
            supplement,
            reply,
        })
    }

    /// 한 쪽에서 사각형(PDF 사용자 공간) 안에 있는 글자를 반환합니다(읽기 편의).
    ///
    /// 글자층이 없거나 사각형 안에 글자가 없으면 빈 문자열입니다. 줄바꿈은 `\n` 입니다. 꼭짓점 순서는
    /// 상관없고, 유한하지 않은 좌표는 `InvalidArgument` 입니다.
    pub fn region_text(&self, doc: DocId, page: u32, rect: PdfRect) -> Result<String, CoreError> {
        check_page(&*self.entry(doc)?, page)?;
        let values = [rect.left, rect.bottom, rect.right, rect.top];
        if !values.iter().all(|value| value.is_finite()) {
            return Err(CoreError::InvalidArgument(
                "영역 좌표에 유한하지 않은 값이 있습니다".into(),
            ));
        }
        self.call(Priority::Control, Some(doc), None, |reply| {
            Job::RegionText {
                doc,
                page,
                rect,
                reply,
            }
        })
    }

    /// 요청을 큐에 넣고 응답을 기다립니다. 워커가 사라졌으면 `WorkerGone` 입니다.
    pub(crate) fn call<T>(
        &self,
        priority: Priority,
        doc: Option<DocId>,
        tile_id: Option<u64>,
        make: impl FnOnce(Reply<T>) -> Job,
    ) -> Result<T, CoreError> {
        let (reply, response) = mpsc::sync_channel(1);
        self.queue.push(priority, doc, tile_id, make(reply));
        response.recv().unwrap_or(Err(CoreError::WorkerGone))
    }

    /// 열린 문서 정보를 찾습니다.
    pub(crate) fn entry(&self, doc: DocId) -> Result<Arc<DocEntry>, CoreError> {
        self.docs
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&doc)
            .cloned()
            .ok_or(CoreError::UnknownDocument(doc))
    }
}

impl Drop for Engine {
    /// 큐를 닫고 워커가 열린 쪽·문서·라이브러리를 정리하고 끝날 때까지 기다립니다.
    fn drop(&mut self) {
        for job in self.queue.close() {
            job.reject(CoreError::WorkerGone);
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

/// 잠금을 얻습니다. 다른 스레드가 잠금 중 패닉했더라도 상태는 그대로 씁니다.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// 쪽 번호가 문서 범위 안인지 확인합니다.
fn check_page(entry: &DocEntry, page: u32) -> Result<(), CoreError> {
    let page_count = entry.page_sizes.len() as u32;
    if page >= page_count {
        return Err(CoreError::PageOutOfRange { page, page_count });
    }
    Ok(())
}

/// 썸네일 긴 변이 허용 범위 안인지 확인합니다.
fn check_thumbnail_size(max_size: u32) -> Result<(), CoreError> {
    if max_size == 0 || max_size > MAX_THUMBNAIL_SIZE {
        return Err(CoreError::InvalidArgument(format!(
            "썸네일 크기는 1~{MAX_THUMBNAIL_SIZE} 이어야 합니다: {max_size}"
        )));
    }
    Ok(())
}

/// 타일 요청 값을 검사하고 쪽 전체 렌더 크기(픽셀, 보기 회전을 적용한 그림 기준)를 돌려줍니다.
fn validate_tile(entry: &DocEntry, request: &TileRequest) -> Result<(i64, i64), CoreError> {
    check_page(entry, request.page)?;
    if !request.scale.is_finite() || request.scale <= 0.0 {
        return Err(CoreError::InvalidArgument(format!(
            "배율은 0보다 큰 유한한 값이어야 합니다: {}",
            request.scale
        )));
    }
    if request.width == 0 || request.height == 0 {
        return Err(CoreError::InvalidArgument(format!(
            "타일 크기가 0 입니다: {}×{}",
            request.width, request.height
        )));
    }
    if request.width as u64 * request.height as u64 > MAX_TILE_PIXELS {
        return Err(CoreError::InvalidArgument(format!(
            "타일이 너무 큽니다: {}×{} (최대 {MAX_TILE_PIXELS} 픽셀)",
            request.width, request.height
        )));
    }
    let turns = render::quarter_turns(request.rotate)?;
    let full = render::rotated_size(
        entry.page_sizes[request.page as usize],
        request.scale,
        turns,
    );
    if full.0 > MAX_RENDER_SIDE || full.1 > MAX_RENDER_SIDE {
        return Err(CoreError::InvalidArgument(format!(
            "배율이 너무 큽니다: 쪽 전체가 {}×{} 픽셀 (한 변 최대 {MAX_RENDER_SIDE})",
            full.0, full.1
        )));
    }
    Ok(full)
}

/// 긴 변이 `max_size` 가 되게 쪽 비율을 유지한 썸네일 크기를 계산합니다.
pub(crate) fn thumbnail_size(size: PageSize, max_size: u32) -> (u32, u32) {
    let long = size.width.max(size.height);
    if long.is_nan() || long <= 0.0 {
        return (max_size, max_size);
    }
    let (width, height) = render::full_size(size, max_size as f32 / long);
    let clamp = |side: i64| side.clamp(1, max_size as i64) as u32;
    (clamp(width), clamp(height))
}

/// 테스트 전용 훅입니다. 워커를 붙잡아 두거나 큐·문서 상태를 들여다봅니다.
#[cfg(test)]
impl Engine {
    /// 워커가 `Pause` 작업에 들어갈 때까지 기다리고, 돌려준 값을 drop 하면 워커가 다시 돕니다.
    pub(crate) fn pause(&self) -> mpsc::SyncSender<()> {
        let (entered_tx, entered_rx) = mpsc::sync_channel(1);
        let (release_tx, release_rx) = mpsc::sync_channel(1);
        self.queue.push(
            Priority::Control,
            None,
            None,
            Job::Pause {
                entered: entered_tx,
                release: release_rx,
            },
        );
        entered_rx.recv().expect("워커가 Pause 에 들어가야 합니다");
        release_tx
    }

    /// 쪽의 텍스트 쪽 핸들로 `f` 를 워커에서 돌리고 결과를 받습니다. 쪽을 열지 못하면 패닉합니다.
    pub(crate) fn with_text_page<T: Send + 'static>(
        &self,
        doc: DocId,
        page: u32,
        f: impl FnOnce(
            &dyn pdfium_render::prelude::PdfiumLibraryBindings,
            pdfium_render::prelude::FPDF_TEXTPAGE,
        ) -> T
        + Send
        + 'static,
    ) -> T {
        let (tx, rx) = mpsc::sync_channel(1);
        self.queue.push(
            Priority::Control,
            Some(doc),
            None,
            Job::WithTextPage {
                doc,
                page,
                run: Box::new(move |b, text| {
                    let _ = tx.send(f(b, text));
                }),
            },
        );
        rx.recv().expect("텍스트 쪽을 열 수 있어야 합니다")
    }

    /// 보기용 핸들의 쪽으로 `f` 를 워커에서 돌리고 결과를 받습니다. 쪽을 열지 못하면 패닉합니다.
    pub(crate) fn with_page<T: Send + 'static>(
        &self,
        doc: DocId,
        page: u32,
        f: impl FnOnce(
            &dyn pdfium_render::prelude::PdfiumLibraryBindings,
            pdfium_render::prelude::FPDF_DOCUMENT,
            pdfium_render::prelude::FPDF_PAGE,
        ) -> T
        + Send
        + 'static,
    ) -> T {
        let (tx, rx) = mpsc::sync_channel(1);
        self.queue.push(
            Priority::Control,
            Some(doc),
            None,
            Job::WithPage {
                doc,
                page,
                run: Box::new(move |b, raw, handle| {
                    let _ = tx.send(f(b, raw, handle));
                }),
            },
        );
        rx.recv().expect("쪽을 열 수 있어야 합니다")
    }

    /// 요청 큐입니다.
    pub(crate) fn queue(&self) -> &Queue {
        &self.queue
    }

    /// 문서의 파일 읽기량과 쪽 캐시 상태입니다.
    pub(crate) fn stats(&self, doc: DocId) -> Result<crate::worker::DocStats, CoreError> {
        self.call(Priority::Control, Some(doc), None, |reply| Job::Stats {
            doc,
            reply,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 썸네일 크기가 긴 변을 max_size 로 맞추고 비율을 유지하는지 확인합니다.
    #[test]
    fn thumbnail_size_keeps_aspect() {
        let a4 = PageSize {
            width: 595.0,
            height: 842.0,
        };
        assert_eq!(thumbnail_size(a4, 256), (181, 256));
        let landscape = PageSize {
            width: 842.0,
            height: 595.0,
        };
        assert_eq!(thumbnail_size(landscape, 256), (256, 181));
        let zero = PageSize {
            width: 0.0,
            height: 0.0,
        };
        assert_eq!(thumbnail_size(zero, 64), (64, 64));
    }
}
