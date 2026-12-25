//! PDFium 저수준 입출력 도우미: 읽은 바이트를 세는 FPDF_FILEACCESS, 저장 방식별 FPDF_FILEWRITE,
//! macOS 메모리 측정, 파일 복제·동기화.
//!
//! pdfium-render 0.9.8은 `PdfDocument::handle()`을 pub(crate)로 두고 고수준 저장을 flags=0으로
//! 고정합니다. 대신 공개된 `FPDF_LoadCustomDocument`로 직접 연 핸들을 보관한 뒤
//! `Pdfium::load_pdf_from_handle`로 고수준 객체를 얻으면, 같은 핸들로 `FPDF_SaveAsCopy`에
//! 임의 플래그를 넘길 수 있습니다.

use std::ffi::CString;
use std::fs::File;
use std::io::Write;
use std::os::raw::{c_int, c_uchar, c_ulong, c_void};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::FileExt;
use std::os::unix::io::AsRawFd;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use pdfium_render::prelude::*;

/// fpdf_save.h: FPDF_INCREMENTAL (1 << 0)
pub const FPDF_INCREMENTAL: FPDF_DWORD = 1;
/// fpdf_save.h: FPDF_NO_INCREMENTAL (1 << 1)
pub const FPDF_NO_INCREMENTAL: FPDF_DWORD = 2;

/// PDFium에 넘길 파일 접근 구조체입니다. 첫 필드가 FPDF_FILEACCESS이고 m_Param이 자기 자신을 가리킵니다.
/// 문서가 닫힐 때까지 메모리 위치가 바뀌면 안 되므로 항상 Box로 보관합니다.
#[repr(C)]
pub struct CountingAccess {
    pub access: FPDF_FILEACCESS,
    file: File,
    /// PDFium이 요청한 누적 바이트 수
    pub bytes_read: u64,
    /// m_GetBlock 호출 횟수
    pub calls: u64,
    /// 읽기 오류 여부
    pub failed: bool,
}

impl CountingAccess {
    /// 파일을 열어 길이를 기록하고 콜백을 연결한 접근 구조체를 만듭니다.
    pub fn open(path: &Path) -> std::io::Result<Box<CountingAccess>> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        let mut b = Box::new(CountingAccess {
            access: FPDF_FILEACCESS { m_FileLen: len as c_ulong, m_GetBlock: Some(get_block), m_Param: std::ptr::null_mut() },
            file,
            bytes_read: 0,
            calls: 0,
            failed: false,
        });
        let p: *mut CountingAccess = &mut *b;
        b.access.m_Param = p as *mut c_void;
        Ok(b)
    }

    /// 열 때 기록한 파일 길이(PDFium이 아는 원본 크기)를 반환합니다.
    pub fn len(&self) -> u64 {
        self.access.m_FileLen as u64
    }

    /// PDFium이 읽고 있는 열린 파일의 메타데이터(링크 수 확인용)를 반환합니다.
    pub fn file_metadata(&self) -> std::io::Result<std::fs::Metadata> {
        self.file.metadata()
    }

    /// 계수기를 0으로 돌립니다. 단계별 읽기량 측정에 씁니다.
    pub fn reset_counters(&mut self) {
        self.bytes_read = 0;
        self.calls = 0;
    }
}

/// PDFium m_GetBlock 콜백: 지정 위치의 바이트를 pread로 채우고 읽은 양을 셉니다.
unsafe extern "C" fn get_block(param: *mut c_void, position: c_ulong, buf: *mut c_uchar, size: c_ulong) -> c_int {
    let me = &mut *(param as *mut CountingAccess);
    let slice = std::slice::from_raw_parts_mut(buf, size as usize);
    match me.file.read_exact_at(slice, position as u64) {
        Ok(()) => {
            me.bytes_read += size as u64;
            me.calls += 1;
            1
        }
        Err(_) => {
            me.failed = true;
            0
        }
    }
}

/// FPDF_FILEWRITE 출력 대상의 동작 방식입니다.
pub enum SinkKind {
    /// 받은 바이트를 모두 파일에 씁니다(전체 저장, 일반 증분 저장).
    File(std::io::BufWriter<File>),
    /// 앞 `skip` 바이트(원본과 동일해야 하는 구간)는 버리고 나머지(증분 구간)만 메모리에 모읍니다.
    /// `verify`가 있으면 버리는 구간을 원본과 바이트 단위로 비교합니다.
    Delta { skip: u64, verify: Option<File>, delta: Vec<u8> },
}

/// PDFium에 넘길 쓰기 구조체입니다. 첫 필드가 FPDF_FILEWRITE이므로 콜백의 self 포인터를 그대로 형변환합니다.
#[repr(C)]
pub struct Sink {
    pub fw: FPDF_FILEWRITE,
    pub kind: SinkKind,
    /// PDFium이 넘긴 누적 바이트 수
    pub passed: u64,
    /// WriteBlock 호출 횟수
    pub calls: u64,
    /// 원본과 다른 바이트 수(Delta+verify일 때만 의미 있음)
    pub mismatch: u64,
    /// 쓰기 오류 여부
    pub failed: bool,
    cmp_buf: Vec<u8>,
}

impl Sink {
    /// 지정한 방식의 쓰기 구조체를 만듭니다.
    pub fn new(kind: SinkKind) -> Box<Sink> {
        Box::new(Sink {
            fw: FPDF_FILEWRITE { version: 1, WriteBlock: Some(write_block) },
            kind,
            passed: 0,
            calls: 0,
            mismatch: 0,
            failed: false,
            cmp_buf: Vec::new(),
        })
    }
}

/// PDFium WriteBlock 콜백: 방식에 따라 파일에 쓰거나, 원본 구간을 건너뛰고 증분 구간만 모읍니다.
unsafe extern "C" fn write_block(self_: *mut FPDF_FILEWRITE, data: *const c_void, size: c_ulong) -> c_int {
    let s = &mut *(self_ as *mut Sink);
    let bytes = std::slice::from_raw_parts(data as *const u8, size as usize);
    let start = s.passed;
    s.passed += size as u64;
    s.calls += 1;
    match &mut s.kind {
        SinkKind::File(w) => {
            if w.write_all(bytes).is_err() {
                s.failed = true;
                return 0;
            }
        }
        SinkKind::Delta { skip, verify, delta } => {
            let skip = *skip;
            // 원본 구간과 겹치는 부분
            if start < skip {
                let n = ((skip - start) as usize).min(bytes.len());
                if let Some(f) = verify {
                    s.cmp_buf.resize(n, 0);
                    if f.read_exact_at(&mut s.cmp_buf[..n], start).is_err() {
                        s.failed = true;
                        return 0;
                    }
                    s.mismatch += s.cmp_buf[..n].iter().zip(&bytes[..n]).filter(|(a, b)| a != b).count() as u64;
                }
                delta.extend_from_slice(&bytes[n..]);
            } else {
                delta.extend_from_slice(bytes);
            }
        }
    }
    1
}

/// 메모리 측정값(바이트)입니다.
#[derive(Clone, Copy, Default)]
pub struct Mem {
    /// 현재 상주 메모리(RSS)
    pub resident: u64,
    /// 현재 phys_footprint(활성 상태 보기의 '메모리'와 같은 기준)
    pub footprint: u64,
    /// 프로세스 시작 후 최대 phys_footprint
    pub lifetime_max_footprint: u64,
    /// getrusage ru_maxrss(프로세스 시작 후 최대 RSS)
    pub max_rss: u64,
}

/// proc_pid_rusage(RUSAGE_INFO_V4)와 getrusage로 현재 프로세스 메모리를 읽습니다.
pub fn mem_now() -> Mem {
    unsafe {
        let mut info: libc::rusage_info_v4 = std::mem::zeroed();
        let r = libc::proc_pid_rusage(
            libc::getpid(),
            libc::RUSAGE_INFO_V4,
            &mut info as *mut libc::rusage_info_v4 as *mut libc::rusage_info_t,
        );
        let mut ru: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_SELF, &mut ru);
        if r != 0 {
            return Mem { max_rss: ru.ru_maxrss as u64, ..Default::default() };
        }
        Mem {
            resident: info.ri_resident_size,
            footprint: info.ri_phys_footprint,
            lifetime_max_footprint: info.ri_lifetime_max_phys_footprint,
            max_rss: ru.ru_maxrss as u64, // macOS는 바이트 단위
        }
    }
}

/// 구간 동안 2ms 간격으로 RSS·footprint를 표본 추출해 최댓값을 기록하는 감시기입니다.
pub struct MemSampler {
    stop: Arc<AtomicBool>,
    peak_resident: Arc<AtomicU64>,
    peak_footprint: Arc<AtomicU64>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MemSampler {
    /// 표본 추출 스레드를 시작합니다.
    pub fn start() -> MemSampler {
        let stop = Arc::new(AtomicBool::new(false));
        let pr = Arc::new(AtomicU64::new(0));
        let pf = Arc::new(AtomicU64::new(0));
        let (s2, pr2, pf2) = (stop.clone(), pr.clone(), pf.clone());
        let handle = std::thread::spawn(move || loop {
            let m = mem_now();
            pr2.fetch_max(m.resident, Ordering::Relaxed);
            pf2.fetch_max(m.footprint, Ordering::Relaxed);
            if s2.load(Ordering::Relaxed) {
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        });
        MemSampler { stop, peak_resident: pr, peak_footprint: pf, handle: Some(handle) }
    }

    /// 표본 추출을 멈추고 (최대 RSS, 최대 footprint)를 반환합니다.
    pub fn finish(mut self) -> (u64, u64) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        (self.peak_resident.load(Ordering::Relaxed), self.peak_footprint.load(Ordering::Relaxed))
    }
}

/// 경로를 C 문자열로 바꿉니다.
fn cpath(p: &Path) -> CString {
    CString::new(p.as_os_str().as_bytes()).expect("경로에 NUL 문자가 있습니다")
}

/// APFS clonefile(2)로 src를 dst에 복제합니다(쓰기 시 복사, 데이터 블록을 공유하므로 크기와 무관하게 즉시 끝남).
pub fn clonefile(src: &Path, dst: &Path) -> std::io::Result<()> {
    let _ = std::fs::remove_file(dst);
    let r = unsafe { libc::clonefile(cpath(src).as_ptr(), cpath(dst).as_ptr(), 0) };
    if r == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// 복제 기능이 없는 파일 시스템(NTFS 등)을 흉내 내기 위해 8MB 단위 read/write로 실제 복사합니다.
pub fn plain_copy(src: &Path, dst: &Path) -> std::io::Result<u64> {
    use std::io::Read;
    let mut r = File::open(src)?;
    let mut w = File::create(dst)?;
    let mut buf = vec![0u8; 8 << 20];
    let mut total = 0u64;
    loop {
        let n = r.read(&mut buf)?;
        if n == 0 {
            break;
        }
        w.write_all(&buf[..n])?;
        total += n as u64;
    }
    Ok(total)
}

/// macOS F_FULLFSYNC: 장치 쓰기 캐시까지 비웁니다(fsync보다 강한 내구성 보장).
pub fn full_fsync(f: &File) -> std::io::Result<()> {
    let r = unsafe { libc::fcntl(f.as_raw_fd(), libc::F_FULLFSYNC) };
    if r == -1 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// 디렉터리를 fsync해 rename 결과(디렉터리 항목)를 확정합니다.
pub fn fsync_dir(dir: &Path) -> std::io::Result<()> {
    File::open(dir)?.sync_all()
}
