//! 직접 연 원시 문서 핸들과 pdfium-render 고수준 객체를 함께 보관하는 문서 세션입니다.
//!
//! pdfium-render 0.9.8 은 `PdfDocument::handle()` 을 공개하지 않습니다. M2 의 주석·증분 저장은
//! 원시 `FPDF_DOCUMENT` 가 필요하므로 `FPDF_LoadCustomDocument` 로 직접 연 핸들을 보관하고,
//! 같은 핸들을 `Pdfium::load_pdf_from_handle` 로 고수준 `PdfDocument` 에 넘깁니다.
//! 이 구성은 이 모듈 밖으로 새지 않게 합니다.
//!
//! # 핸들 수명 규칙
//!
//! 1. `FileAccess` 는 PDFium 이 파일을 읽을 때 부르는 콜백의 상태입니다. PDFium 은 문서를 여는
//!    순간뿐 아니라 쪽·이미지를 처음 읽을 때마다 콜백을 부르므로, 문서가 닫힐 때까지 `Box` 로
//!    주소를 고정하고 해제하지 않습니다. 파일 전체를 메모리에 올리지 않고 요청받은 구간만 읽습니다.
//! 2. 문서 핸들을 닫는 책임은 `PdfDocument` 에 있습니다(drop 시 폼 환경 정리 후 `FPDF_CloseDocument`).
//!    보관한 원시 핸들 사본(`raw`)으로 `FPDF_CloseDocument` 를 부르면 안 됩니다.
//! 3. 이 문서에서 연 `FPDF_PAGE`·`FPDF_TEXTPAGE` 는 문서보다 먼저 닫아야 합니다. 워커는 문서를
//!    닫기 전에 쪽 캐시에서 해당 문서의 쪽을 모두 닫습니다(`PageCache::remove_doc`).
//! 4. 해제 순서는 필드 선언 순서(`doc` → `access`)로 보장합니다. 필드 순서를 바꾸지 마세요.
//! 5. 모든 호출은 PDFium 워커 스레드 한 곳에서만 합니다. 이 타입은 워커 밖으로 나가지 않습니다.

use std::cell::Cell;
use std::fs::File;
use std::io;
use std::os::raw::{c_int, c_uchar, c_ulong, c_void};
use std::path::Path;
use std::time::SystemTime;

use pdfium_render::prelude::{
    FPDF_DOCUMENT, FPDF_FILEACCESS, FS_SIZEF, PdfDocument, Pdfium, PdfiumLibraryBindings,
    PdfiumLibraryBindingsAccessor,
};

use crate::CoreError;
use crate::types::PageSize;

/// 열린 문서 하나입니다. 필드 선언 순서가 곧 해제 순서입니다.
pub(crate) struct Document<'a> {
    /// 고수준 문서 객체입니다. drop 될 때 원시 핸들을 닫습니다.
    doc: PdfDocument<'a>,
    /// `doc` 과 같은 원시 핸들입니다. 닫지 않고 빌려 쓰기만 합니다.
    raw: FPDF_DOCUMENT,
    /// PDFium 파일 읽기 콜백 상태입니다. `doc` 보다 늦게 해제돼야 합니다.
    access: Box<FileAccess>,
    page_sizes: Vec<PageSize>,
}

impl<'a> Document<'a> {
    /// 파일을 열고 원시 핸들과 고수준 객체를 함께 만든 뒤, 모든 쪽의 표시 크기를 읽어 둡니다.
    ///
    /// 쪽 크기는 `FPDF_GetPageSizeByIndexF` 로 얻으므로 쪽 내용을 해석하지 않습니다.
    /// 이 값은 회전과 CropBox(MediaBox 와의 교집합)가 반영된 표시 크기입니다.
    pub(crate) fn open(pdfium: &'a Pdfium, path: &Path) -> Result<Self, CoreError> {
        Self::load(pdfium, FileAccess::open(path)?, None)
    }

    /// 이 핸들이 연 파일(같은 파일 디스크립터를 복제)로 새 문서 핸들을 엽니다. 쪽 크기는 다시 읽지 않습니다.
    ///
    /// PDFium 은 한 번 해석한 객체(쪽의 이미지 스트림 포함)를 문서를 닫을 때까지 보존하므로, 쪽을 많이
    /// 연 핸들은 메모리를 계속 쥡니다. 워커는 이 함수로 새 핸들을 열어 옛 핸들을 갈아 끼웁니다.
    /// 경로가 아니라 열린 파일을 복제하므로 그사이 다른 프로그램이 파일을 이름 바꾸기로 바꿔치기했더라도
    /// 처음 연 파일 내용을 그대로 보고, 크기·수정 시각 기록(외부 변경 감지 기준)도 그대로 넘깁니다.
    pub(crate) fn duplicate(&self, pdfium: &'a Pdfium) -> Result<Self, CoreError> {
        let access = FileAccess::from_parts(
            self.access.file.try_clone()?,
            self.access.len,
            self.access.modified,
            self.access.identity,
        )?;
        Self::load(pdfium, access, Some(self.page_sizes.clone()))
    }

    /// 이 핸들이 연 파일을 다른 핸들로 다시 열 수 있게 붙잡아 둡니다(파일 디스크립터 복제).
    ///
    /// 돌려준 값은 PDFium 객체를 품지 않아 워커 작업 사이에 들고 다닐 수 있습니다. 쪽 작업(M3)이
    /// 여러 단계에 걸쳐 같은 파일 내용을 읽을 때 씁니다.
    pub(crate) fn snapshot(&self) -> io::Result<FileSnapshot> {
        Ok(FileSnapshot {
            file: self.access.file.try_clone()?,
            len: self.access.len,
            modified: self.access.modified,
            identity: self.access.identity,
            page_sizes: self.page_sizes.clone(),
        })
    }

    /// 붙잡아 둔 파일로 새 문서 핸들을 엽니다. 쪽 크기는 다시 읽지 않습니다.
    pub(crate) fn open_snapshot(
        pdfium: &'a Pdfium,
        snapshot: &FileSnapshot,
    ) -> Result<Self, CoreError> {
        let access = FileAccess::from_parts(
            snapshot.file.try_clone()?,
            snapshot.len,
            snapshot.modified,
            snapshot.identity,
        )?;
        Self::load(pdfium, access, Some(snapshot.page_sizes.clone()))
    }

    /// 파일 접근 구조체로 원시 핸들과 고수준 객체를 만듭니다. `page_sizes` 가 없으면 모든 쪽 크기를 읽습니다.
    fn load(
        pdfium: &'a Pdfium,
        access: Box<FileAccess>,
        page_sizes: Option<Vec<PageSize>>,
    ) -> Result<Self, CoreError> {
        let bindings = pdfium.bindings();

        // SAFETY: access 는 Box 라 주소가 고정되고, 아래 Document 가 doc 보다 늦게 해제합니다.
        // PDFium 은 m_Param 으로 받은 주소를 콜백에 그대로 돌려주며 구조체를 수정하지 않습니다.
        let raw = unsafe { bindings.FPDF_LoadCustomDocument(access.as_fpdf_ptr(), None) };
        // SAFETY: raw 는 방금 같은 라이브러리로 연 핸들이고 소유권을 PdfDocument 에 넘깁니다.
        // null 이면 load_pdf_from_handle 이 직전 FPDF_GetLastError 로 오류를 만듭니다.
        let doc = unsafe { pdfium.load_pdf_from_handle(raw) }?;

        let count = unsafe { bindings.FPDF_GetPageCount(raw) }.max(0);
        let page_sizes = match page_sizes {
            Some(known) if known.len() == count as usize => known,
            _ => (0..count)
                .map(|index| page_size_by_index(bindings, raw, index))
                .collect(),
        };

        Ok(Self {
            doc,
            raw,
            access,
            page_sizes,
        })
    }

    /// 쪽·텍스트 API 에 넘길 원시 문서 핸들입니다. 닫지 마세요.
    pub(crate) fn raw(&self) -> FPDF_DOCUMENT {
        self.raw
    }

    /// 쪽 수입니다.
    pub(crate) fn page_count(&self) -> u32 {
        self.page_sizes.len() as u32
    }

    /// 열 때 읽어 둔 쪽별 표시 크기입니다.
    pub(crate) fn page_sizes(&self) -> &[PageSize] {
        &self.page_sizes
    }

    /// 열 때 확인한 파일 크기(바이트)입니다.
    pub(crate) fn file_size(&self) -> u64 {
        self.access.len
    }

    /// 열 때 확인한 파일 수정 시각입니다. 파일 시스템이 지원하지 않으면 `None` 입니다.
    pub(crate) fn modified(&self) -> Option<SystemTime> {
        self.access.modified
    }

    /// 이 핸들을 연 뒤 `path` 의 파일이 바뀌었는지 확인합니다.
    ///
    /// 크기·수정 시각이 다르거나(유닉스는 장치·inode 도 비교해 다른 파일로 바꿔치기한 경우까지)
    /// 파일이 없어졌으면 참입니다. 그 밖의 메타데이터 읽기 실패는 입출력 오류입니다.
    pub(crate) fn changed_on_disk(&self, path: &Path) -> Result<bool, CoreError> {
        let metadata = match std::fs::metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(true),
            Err(error) => return Err(error.into()),
        };
        Ok(metadata.len() != self.access.len
            || metadata.modified().ok() != self.access.modified
            || file_identity(&metadata) != self.access.identity)
    }

    /// 지금까지 PDFium 이 파일에서 읽어 간 누적 바이트 수입니다(측정용).
    #[cfg(test)]
    pub(crate) fn bytes_read(&self) -> u64 {
        self.access.bytes_read.get()
    }

    /// 고수준 문서 객체입니다. M2 에서 주석·저장 경로가 사용합니다.
    #[allow(dead_code)]
    pub(crate) fn high_level(&self) -> &PdfDocument<'a> {
        &self.doc
    }
}

/// 연 파일 하나와 열 때 확인한 크기·수정 시각·식별자·쪽 크기입니다.
///
/// PDFium 객체를 품지 않으므로 워커 작업(큐의 `Job`) 안에 넣어 다음 단계로 넘길 수 있습니다.
pub(crate) struct FileSnapshot {
    file: File,
    len: u64,
    modified: Option<SystemTime>,
    identity: Option<(u64, u64)>,
    page_sizes: Vec<PageSize>,
}

impl FileSnapshot {
    /// 쪽 수입니다.
    pub(crate) fn page_count(&self) -> u32 {
        self.page_sizes.len() as u32
    }

    /// 파일 크기(바이트)입니다.
    pub(crate) fn len(&self) -> u64 {
        self.len
    }
}

/// 두 경로가 같은 파일을 가리키는지 확인합니다. 아직 없는 파일은 같지 않은 것으로 봅니다
/// (경로 문자열이 똑같으면 같다고 봅니다).
///
/// 유닉스는 장치·inode 를 비교하므로 심볼릭 링크, 대소문자만 다른 경로(대소문자 구분 없는 볼륨),
/// `./`·`..` 가 섞인 경로를 모두 같은 파일로 알아봅니다. 그 밖의 플랫폼은 정규화한 경로를 비교합니다.
pub(crate) fn same_file(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    #[cfg(unix)]
    {
        match (std::fs::metadata(a), std::fs::metadata(b)) {
            (Ok(a), Ok(b)) => file_identity(&a) == file_identity(&b),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        }
    }
}

/// 파일 식별자(장치, inode)입니다. 유닉스가 아니면 `None` 이라 비교에서 빠집니다.
fn file_identity(metadata: &std::fs::Metadata) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((metadata.dev(), metadata.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        None
    }
}

/// 한 쪽의 표시 크기를 쪽을 불러오지 않고 읽습니다. 실패하면 0×0 입니다.
fn page_size_by_index(
    bindings: &dyn PdfiumLibraryBindings,
    raw: FPDF_DOCUMENT,
    index: c_int,
) -> PageSize {
    let mut size = FS_SIZEF {
        width: 0.0,
        height: 0.0,
    };
    let ok = unsafe { bindings.FPDF_GetPageSizeByIndexF(raw, index, &mut size) };
    if ok == 0 {
        return PageSize {
            width: 0.0,
            height: 0.0,
        };
    }
    PageSize {
        width: size.width,
        height: size.height,
    }
}

/// PDFium 에 넘기는 파일 접근 구조체와 그 콜백 상태입니다.
///
/// 콜백은 공유 참조만 만들므로 가변 상태는 `Cell` 에 둡니다. 워커 스레드에서만 쓰입니다.
#[repr(C)]
struct FileAccess {
    access: FPDF_FILEACCESS,
    file: File,
    len: u64,
    modified: Option<SystemTime>,
    /// 연 파일의 식별자(유닉스 장치·inode)입니다. 같은 경로가 다른 파일로 바뀌었는지 볼 때 씁니다.
    identity: Option<(u64, u64)>,
    bytes_read: Cell<u64>,
}

impl FileAccess {
    /// 파일을 열어 길이를 기록하고, `m_Param` 이 자기 자신을 가리키는 접근 구조체를 만듭니다.
    fn open(path: &Path) -> Result<Box<Self>, CoreError> {
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        Self::from_parts(
            file,
            metadata.len(),
            metadata.modified().ok(),
            file_identity(&metadata),
        )
    }

    /// 열린 파일과 열 때 기록한 크기·수정 시각·식별자로 접근 구조체를 만듭니다.
    fn from_parts(
        file: File,
        len: u64,
        modified: Option<SystemTime>,
        identity: Option<(u64, u64)>,
    ) -> Result<Box<Self>, CoreError> {
        // FPDF_FILEACCESS::m_FileLen 은 unsigned long 이라 Windows 에서는 4GB 가 한계입니다.
        let file_len = c_ulong::try_from(len).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("파일이 너무 커서 열 수 없습니다: {len} 바이트"),
            )
        })?;

        let mut boxed = Box::new(Self {
            access: FPDF_FILEACCESS {
                m_FileLen: file_len,
                m_GetBlock: Some(get_block),
                m_Param: std::ptr::null_mut(),
            },
            file,
            len,
            modified,
            identity,
            bytes_read: Cell::new(0),
        });
        let self_ptr: *const FileAccess = &*boxed;
        boxed.access.m_Param = self_ptr as *mut c_void;
        Ok(boxed)
    }

    /// `FPDF_LoadCustomDocument` 에 넘길 포인터입니다. PDFium 은 이 구조체를 읽기만 합니다.
    fn as_fpdf_ptr(&self) -> *mut FPDF_FILEACCESS {
        &self.access as *const FPDF_FILEACCESS as *mut FPDF_FILEACCESS
    }
}

/// PDFium `m_GetBlock` 콜백입니다. 지정 위치에서 `size` 바이트를 읽어 `buf` 를 채웁니다.
///
/// 성공하면 1, 범위를 벗어나거나 읽기에 실패하면 0 을 반환합니다(PDFium 규약).
unsafe extern "C" fn get_block(
    param: *mut c_void,
    position: c_ulong,
    buf: *mut c_uchar,
    size: c_ulong,
) -> c_int {
    if param.is_null() || (buf.is_null() && size > 0) {
        return 0;
    }
    // SAFETY: param 은 FileAccess::open 이 넣은 자기 자신의 주소이며 문서가 닫힐 때까지 유효합니다.
    let me = unsafe { &*(param as *const FileAccess) };
    // c_ulong 은 플랫폼마다 폭이 다르므로(macOS 64비트, Windows 32비트) u64 로 넓혀 계산합니다.
    #[allow(clippy::useless_conversion)]
    let (position, size) = (u64::from(position), u64::from(size));
    match position.checked_add(size) {
        Some(end) if end <= me.len => {}
        _ => return 0,
    }
    if size == 0 {
        return 1;
    }
    // SAFETY: PDFium 이 넘긴 buf 는 size 바이트를 쓸 수 있는 버퍼입니다.
    let out = unsafe { std::slice::from_raw_parts_mut(buf, size as usize) };
    match read_exact_at(&me.file, out, position) {
        Ok(()) => {
            me.bytes_read.set(me.bytes_read.get() + size);
            1
        }
        Err(_) => 0,
    }
}

/// 파일 커서와 무관하게 지정 위치에서 버퍼를 가득 채워 읽습니다(유닉스: pread).
#[cfg(unix)]
fn read_exact_at(file: &File, buf: &mut [u8], offset: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.read_exact_at(buf, offset)
}

/// 지정 위치에서 버퍼를 가득 채워 읽습니다(Windows: 짧게 읽히면 이어서 읽습니다).
#[cfg(windows)]
fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        match file.seek_read(buf, offset) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => {
                buf = &mut buf[n..];
                offset += n as u64;
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}
