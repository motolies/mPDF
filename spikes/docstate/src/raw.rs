//! 실험이 결과를 확인할 때 쓰는 원시 PDFium 도우미입니다(크레이트로 옮기지 않습니다).

use std::cell::Cell;
use std::collections::BTreeMap;
use std::fs::File;
use std::os::fd::AsRawFd;
use std::os::raw::{c_int, c_uchar, c_ulong, c_void};
use std::os::unix::fs::FileExt;
use std::path::Path;

use pdfium_render::prelude::*;

use crate::save_support::pdfium;

/// 메모리에서 연 문서입니다. 바이트는 문서를 닫을 때까지 살아 있어야 합니다.
pub struct Doc {
    pub raw: FPDF_DOCUMENT,
    _bytes: Vec<u8>,
}

impl Doc {
    /// 바이트를 복사해 엽니다.
    pub fn open(bytes: &[u8]) -> Result<Self, String> {
        let bytes = bytes.to_vec();
        let raw = unsafe { pdfium().bindings().FPDF_LoadMemDocument64(&bytes, None) };
        if raw.is_null() {
            return Err("PDFium 이 열지 못함".into());
        }
        Ok(Self { raw, _bytes: bytes })
    }

    /// 빈 새 문서를 만듭니다.
    pub fn new() -> Self {
        Self { raw: unsafe { pdfium().bindings().FPDF_CreateNewDocument() }, _bytes: Vec::new() }
    }

    /// 쪽 수입니다.
    pub fn pages(&self) -> i32 {
        unsafe { pdfium().bindings().FPDF_GetPageCount(self.raw) }
    }

    /// 첨부 수입니다.
    pub fn count(&self) -> i32 {
        unsafe { pdfium().bindings().FPDFDoc_GetAttachmentCount(self.raw) }
    }

    /// 모든 첨부의 이름과 내용입니다.
    pub fn attachments(&self) -> BTreeMap<String, Vec<u8>> {
        let b = pdfium().bindings();
        (0..self.count())
            .map(|i| unsafe {
                let a = b.FPDFDoc_GetAttachment(self.raw, i);
                let mut len: c_ulong = 0;
                b.FPDFAttachment_GetFile(a, std::ptr::null_mut(), 0, &mut len);
                let mut data = vec![0u8; len as usize];
                b.FPDFAttachment_GetFile(a, data.as_mut_ptr().cast(), len, &mut len);
                (name(b, a), data)
            })
            .collect()
    }

    /// `FPDF_SaveAsCopy` 출력을 모읍니다.
    pub fn save(&self, flags: FPDF_DWORD) -> Vec<u8> {
        let mut sink = MemorySink { fw: FPDF_FILEWRITE { version: 1, WriteBlock: Some(collect) }, out: Vec::new() };
        let ok = unsafe { pdfium().bindings().FPDF_SaveAsCopy(self.raw, &mut sink.fw, flags) };
        assert!(ok != 0, "SaveAsCopy 실패");
        sink.out
    }
}

impl Drop for Doc {
    /// 문서를 닫습니다.
    fn drop(&mut self) {
        unsafe { pdfium().bindings().FPDF_CloseDocument(self.raw) };
    }
}

/// 첨부 이름입니다.
fn name(b: &dyn PdfiumLibraryBindings, a: FPDF_ATTACHMENT) -> String {
    let mut buf = vec![0u16; 512];
    let n = unsafe { b.FPDFAttachment_GetName(a, buf.as_mut_ptr(), 1024) } as usize / 2;
    String::from_utf16_lossy(&buf[..n.saturating_sub(1)])
}

/// 이름이 같은 첨부의 트리 항목을 지웁니다(갱신 방법 비교용).
pub fn delete(b: &dyn PdfiumLibraryBindings, doc: FPDF_DOCUMENT, want: &str) {
    unsafe {
        for i in (0..b.FPDFDoc_GetAttachmentCount(doc)).rev() {
            if name(b, b.FPDFDoc_GetAttachment(doc, i)) == want {
                assert!(b.FPDFDoc_DeleteAttachment(doc, i) != 0);
            }
        }
    }
}

/// 출력을 메모리에 모으는 쓰기 구조체입니다. 첫 필드가 `FPDF_FILEWRITE` 여야 합니다.
#[repr(C)]
struct MemorySink {
    fw: FPDF_FILEWRITE,
    out: Vec<u8>,
}

/// PDFium `WriteBlock` 콜백입니다.
unsafe extern "C" fn collect(this: *mut FPDF_FILEWRITE, data: *const c_void, size: c_ulong) -> c_int {
    let sink = unsafe { &mut *this.cast::<MemorySink>() };
    if size > 0 {
        sink.out.extend_from_slice(unsafe { std::slice::from_raw_parts(data.cast(), size as usize) });
    }
    1
}

/// 앱의 보기용 핸들처럼 필요한 구간만 읽으며 연 문서입니다.
pub struct FileDoc {
    pub raw: FPDF_DOCUMENT,
    access: Box<Access>,
}

/// 파일 접근 구조체와 읽은 바이트 수입니다.
struct Access {
    fpdf: FPDF_FILEACCESS,
    file: File,
    read: Cell<u64>,
}

/// PDFium `m_GetBlock` 콜백입니다.
unsafe extern "C" fn block(param: *mut c_void, at: c_ulong, buf: *mut c_uchar, size: c_ulong) -> c_int {
    let me = unsafe { &*param.cast::<Access>() };
    me.read.set(me.read.get() + size);
    let out = unsafe { std::slice::from_raw_parts_mut(buf, size as usize) };
    c_int::from(me.file.read_exact_at(out, at).is_ok())
}

impl FileDoc {
    /// 파일을 엽니다.
    pub fn open(path: &Path) -> Self {
        let file = File::open(path).unwrap();
        let fpdf = FPDF_FILEACCESS { m_FileLen: file.metadata().unwrap().len(), m_GetBlock: Some(block), m_Param: std::ptr::null_mut() };
        let mut access = Box::new(Access { fpdf, file, read: Cell::new(0) });
        let me: *const Access = &*access;
        access.fpdf.m_Param = me as *mut c_void;
        let raw = unsafe { pdfium().bindings().FPDF_LoadCustomDocument(&mut access.fpdf, None) };
        assert!(!raw.is_null());
        Self { raw, access }
    }

    /// PDFium 이 읽은 누적 바이트 수입니다.
    pub fn bytes_read(&self) -> u64 {
        self.access.read.get()
    }
}

impl Drop for FileDoc {
    /// 문서를 닫습니다.
    fn drop(&mut self) {
        unsafe { pdfium().bindings().FPDF_CloseDocument(self.raw) };
    }
}

/// 파일의 페이지 캐시를 비우고, 비운 뒤 남아 있는 비율을 돌려줍니다(macOS `msync(MS_INVALIDATE)`).
pub fn evict(path: &Path) -> f64 {
    mapped(path, |at, len| unsafe {
        libc::msync(at, len, libc::MS_INVALIDATE);
    })
}

/// 파일을 끝까지 읽어 캐시에 올리고, 올라온 비율을 돌려줍니다.
pub fn warm(path: &Path) -> f64 {
    let mut file = File::open(path).unwrap();
    std::io::copy(&mut file, &mut std::io::sink()).unwrap();
    mapped(path, |_, _| {})
}

/// 파일을 매핑해 `act` 를 하고 메모리에 올라와 있는 쪽의 비율을 셉니다.
fn mapped(path: &Path, act: impl Fn(*mut c_void, usize)) -> f64 {
    let file = File::open(path).unwrap();
    let len = file.metadata().unwrap().len() as usize;
    unsafe {
        let at = libc::mmap(std::ptr::null_mut(), len, libc::PROT_READ, libc::MAP_SHARED, file.as_raw_fd(), 0);
        assert!(at != libc::MAP_FAILED);
        act(at, len);
        let page = libc::sysconf(libc::_SC_PAGESIZE) as usize;
        let mut vec = vec![0 as libc::c_char; len.div_ceil(page)];
        libc::mincore(at, len, vec.as_mut_ptr());
        libc::munmap(at, len);
        vec.iter().filter(|v| **v & 1 != 0).count() as f64 / vec.len() as f64
    }
}

/// 바이트열을 바꿔 같은 문서를 만듭니다. 길이가 달라지면 PDFium 이 복구해 열게 됩니다.
pub fn replace(bytes: &[u8], from: &[u8], to: &[u8]) -> Vec<u8> {
    let at = bytes.windows(from.len()).position(|w| w == from).expect("바꿀 바이트열");
    [&bytes[..at], to, &bytes[at + from.len()..]].concat()
}

/// 표준 base64 를 풉니다(swift 도구 출력용).
pub fn base64(text: &str) -> Vec<u8> {
    let (mut acc, mut bits, mut out) = (0u32, 0, Vec::new());
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => break,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}
