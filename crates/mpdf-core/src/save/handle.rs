//! 저장 전용 문서 핸들과 PDFium 입출력 콜백입니다.
//!
//! 보기용 핸들(`document.rs`)과 같은 방식(`FPDF_LoadCustomDocument` + 요청 구간만 읽는 콜백)으로
//! 열지만, 고수준 `PdfDocument` 를 만들지 않고 원시 핸들만 씁니다. 폼 환경을 만들지 않으므로
//! 저장 출력에 폼 외형 재생성 같은 부수 효과가 섞이지 않습니다.
//!
//! 수명 규칙: `SaveHandle` 은 `drop` 될 때 `FPDF_CloseDocument` 를 부르고, 그 뒤에 파일 접근
//! 구조체(`Box<SourceAccess>`)를 해제합니다(필드 선언 순서). 모든 호출은 한 스레드에서만 합니다.

use std::cell::Cell;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::os::raw::{c_int, c_uchar, c_ulong, c_void};
use std::path::Path;

use pdfium_render::prelude::{
    FPDF_DOCUMENT, FPDF_DWORD, FPDF_FILEACCESS, FPDF_FILEWRITE, PdfiumLibraryBindings,
};

use super::xref::read_exact_at;
use crate::CoreError;

/// fpdf_save.h `FPDF_INCREMENTAL` (1 << 0) 입니다.
pub(super) const FPDF_INCREMENTAL: FPDF_DWORD = 1;

/// 저장 전용으로 연 문서입니다. 필드 선언 순서가 해제 순서입니다.
pub(super) struct SaveHandle<'b> {
    bindings: &'b dyn PdfiumLibraryBindings,
    raw: FPDF_DOCUMENT,
    access: Box<SourceAccess>,
}

impl<'b> SaveHandle<'b> {
    /// 파일을 열어 저장 전용 원시 핸들을 만듭니다.
    pub(super) fn open(
        bindings: &'b dyn PdfiumLibraryBindings,
        path: &Path,
    ) -> Result<Self, CoreError> {
        let access = SourceAccess::open(path)?;
        // SAFETY: access 는 Box 라 주소가 고정되고, SaveHandle 이 문서를 닫은 뒤에 해제합니다.
        let raw = unsafe { bindings.FPDF_LoadCustomDocument(access.as_fpdf_ptr(), None) };
        if raw.is_null() {
            let code = unsafe { bindings.FPDF_GetLastError() };
            return Err(io::Error::other(format!(
                "저장할 문서를 열지 못했습니다(PDFium 오류 코드 {code}): {}",
                path.display()
            ))
            .into());
        }
        Ok(Self {
            bindings,
            raw,
            access,
        })
    }

    /// 원시 문서 핸들입니다. 닫지 마세요.
    pub(super) fn raw(&self) -> FPDF_DOCUMENT {
        self.raw
    }

    /// 연 파일의 길이입니다.
    pub(super) fn source_len(&self) -> u64 {
        self.access.len
    }

    /// PDFium 이 지금까지 읽은 바이트 수입니다(측정용).
    pub(super) fn bytes_read(&self) -> u64 {
        self.access.bytes_read.get()
    }

    /// `FPDF_SaveAsCopy` 를 불러 출력 바이트를 `sink` 로 보냅니다. PDFium 이 실패를 알리면 false 입니다.
    pub(super) fn save_as_copy(&self, sink: &mut Sink<'_>, flags: FPDF_DWORD) -> bool {
        // SAFETY: sink.fw 는 Sink 의 첫 필드(repr(C))라 콜백에서 Sink 로 되돌려 쓸 수 있습니다.
        // 호출이 끝날 때까지 sink 는 살아 있습니다.
        let ok = unsafe { self.bindings.FPDF_SaveAsCopy(self.raw, &mut sink.fw, flags) };
        ok != 0 && sink.error.is_none()
    }
}

impl Drop for SaveHandle<'_> {
    /// 문서를 닫습니다. 파일 접근 구조체는 이 뒤에 해제됩니다.
    fn drop(&mut self) {
        // SAFETY: raw 는 이 핸들이 연 문서이며 다른 곳에서 닫지 않습니다.
        unsafe { self.bindings.FPDF_CloseDocument(self.raw) };
    }
}

/// PDFium 에 넘기는 파일 접근 구조체와 콜백 상태입니다.
#[repr(C)]
struct SourceAccess {
    access: FPDF_FILEACCESS,
    file: File,
    len: u64,
    bytes_read: Cell<u64>,
}

impl SourceAccess {
    /// 파일을 열고 `m_Param` 이 자기 자신을 가리키는 접근 구조체를 만듭니다.
    fn open(path: &Path) -> Result<Box<Self>, CoreError> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        // FPDF_FILEACCESS::m_FileLen 은 unsigned long 이라 Windows(LLP64)에서는 4GB 가 한계입니다(미검증).
        let file_len = c_ulong::try_from(len).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("파일이 너무 커서 저장할 수 없습니다: {len} 바이트"),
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
            bytes_read: Cell::new(0),
        });
        let self_ptr: *const SourceAccess = &*boxed;
        boxed.access.m_Param = self_ptr as *mut c_void;
        Ok(boxed)
    }

    /// `FPDF_LoadCustomDocument` 에 넘길 포인터입니다. PDFium 은 이 구조체를 읽기만 합니다.
    fn as_fpdf_ptr(&self) -> *mut FPDF_FILEACCESS {
        &self.access as *const FPDF_FILEACCESS as *mut FPDF_FILEACCESS
    }
}

/// PDFium `m_GetBlock` 콜백입니다. 성공하면 1, 범위 밖이거나 읽기 실패면 0 입니다.
unsafe extern "C" fn get_block(
    param: *mut c_void,
    position: c_ulong,
    buf: *mut c_uchar,
    size: c_ulong,
) -> c_int {
    if param.is_null() || (buf.is_null() && size > 0) {
        return 0;
    }
    // SAFETY: param 은 SourceAccess::open 이 넣은 자기 주소이며 문서가 닫힐 때까지 유효합니다.
    let me = unsafe { &*(param as *const SourceAccess) };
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

/// `FPDF_SaveAsCopy` 출력을 받는 곳입니다.
pub(super) enum Target<'w> {
    /// 앞 `skip` 바이트(원본과 같은 구간)는 버리고 나머지(증분 구간)만 모읍니다.
    /// 버리는 구간 중 `samples` 에 든 위치의 바이트를 함께 모아 원본과 비교할 수 있게 합니다.
    Delta {
        skip: u64,
        samples: Vec<(u64, Vec<u8>)>,
        delta: Vec<u8>,
    },
    /// 받은 바이트를 모두 파일에 씁니다(전체 저장).
    File(&'w mut BufWriter<File>),
}

/// PDFium 에 넘기는 쓰기 구조체입니다. 첫 필드가 `FPDF_FILEWRITE` 여야 합니다.
#[repr(C)]
pub(super) struct Sink<'w> {
    fw: FPDF_FILEWRITE,
    pub(super) target: Target<'w>,
    /// PDFium 이 넘긴 누적 바이트 수입니다.
    pub(super) passed: u64,
    /// 쓰기 중 난 첫 오류입니다. 있으면 콜백이 0 을 돌려 PDFium 이 저장을 멈춥니다.
    pub(super) error: Option<io::Error>,
    /// 시험용: 누적 바이트가 이 값을 넘으면 쓰기 오류를 냅니다.
    pub(super) fail_after: Option<u64>,
}

impl<'w> Sink<'w> {
    /// 출력 대상을 감싼 쓰기 구조체를 만듭니다. 주소가 바뀌지 않게 Box 로 돌려줍니다.
    pub(super) fn new(target: Target<'w>) -> Box<Self> {
        Box::new(Self {
            fw: FPDF_FILEWRITE {
                version: 1,
                WriteBlock: Some(write_block),
            },
            target,
            passed: 0,
            error: None,
            fail_after: None,
        })
    }
}

/// PDFium `WriteBlock` 콜백입니다. 성공하면 1, 오류면 0 을 돌려줍니다.
unsafe extern "C" fn write_block(
    this: *mut FPDF_FILEWRITE,
    data: *const c_void,
    size: c_ulong,
) -> c_int {
    if this.is_null() || (data.is_null() && size > 0) {
        return 0;
    }
    // SAFETY: this 는 Sink 의 첫 필드 주소이고, Sink 는 FPDF_SaveAsCopy 호출 동안 살아 있습니다.
    let sink = unsafe { &mut *(this as *mut Sink<'_>) };
    if sink.error.is_some() {
        return 0;
    }
    let bytes: &[u8] = if size == 0 {
        &[]
    } else {
        // SAFETY: PDFium 이 넘긴 data 는 size 바이트를 읽을 수 있는 버퍼입니다.
        unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) }
    };
    let start = sink.passed;
    sink.passed += bytes.len() as u64;
    if let Some(limit) = sink.fail_after
        && sink.passed > limit
    {
        sink.error = Some(io::Error::other("시험용 쓰기 실패"));
        return 0;
    }
    match &mut sink.target {
        Target::Delta {
            skip,
            samples,
            delta,
        } => {
            let skip = *skip;
            let end = sink.passed;
            // 버리는 구간에서 표본 위치와 겹치는 바이트를 모읍니다.
            for (at, got) in samples.iter_mut() {
                let want_end = *at + 4096;
                let lo = start.max(*at + got.len() as u64);
                let hi = end.min(want_end).min(skip);
                if lo < hi {
                    got.extend_from_slice(&bytes[(lo - start) as usize..(hi - start) as usize]);
                }
            }
            if end > skip {
                let from = skip.saturating_sub(start) as usize;
                delta.extend_from_slice(&bytes[from..]);
            }
        }
        Target::File(writer) => {
            if let Err(error) = writer.write_all(bytes) {
                sink.error = Some(error);
                return 0;
            }
        }
    }
    1
}
