//! 앱 프로세스와 WebKit 보조 프로세스의 메모리를 측정하는 모듈입니다.
//!
//! WebKit 보조 프로세스(WebContent, GPU, Networking)는 launchd가 띄우므로 부모 PID로는 찾을 수 없습니다.
//! macOS의 "책임 프로세스(responsible pid)"가 이 앱인 프로세스를 모아 합산합니다.

use serde::Serialize;
use std::ffi::c_void;
use std::process::Command;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// 프로세스 하나의 메모리 지표입니다. 단위는 바이트입니다.
#[derive(Serialize, Clone, Debug)]
pub struct ProcMem {
    pub pid: i32,
    pub name: String,
    /// `proc_pid_rusage`의 `ri_phys_footprint` (Activity Monitor의 "메모리" 열과 같은 지표)
    pub phys_footprint: u64,
    /// `ri_resident_size` (RSS)
    pub resident_size: u64,
    pub lifetime_max_phys_footprint: u64,
    pub diskio_bytesread: u64,
}

/// `footprint` CLI로 교차 확인한 결과입니다.
#[derive(Serialize, Clone, Debug)]
pub struct FootprintCli {
    pub per_pid: Vec<(i32, u64)>,
    pub summary_bytes: Option<u64>,
    pub raw: String,
}

/// 측정 시점 하나의 스냅숏입니다.
#[derive(Serialize, Clone, Debug)]
pub struct MemSnapshot {
    pub label: String,
    pub epoch_ms: f64,
    pub procs: Vec<ProcMem>,
    pub total_phys_footprint: u64,
    pub total_resident_size: u64,
    pub footprint_cli: Option<FootprintCli>,
}

type RespFn = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;

/// 현재 시각을 유닉스 epoch 밀리초로 반환합니다.
pub fn epoch_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// 비공개 libSystem 함수 `responsibility_get_pid_responsible_for_pid`로 책임 프로세스 PID를 조회합니다.
/// 심벌이 없으면 None을 반환합니다.
fn responsible_pid(pid: i32) -> Option<i32> {
    static F: OnceLock<Option<usize>> = OnceLock::new();
    let addr = F.get_or_init(|| unsafe {
        let p = libc::dlsym(
            libc::RTLD_DEFAULT,
            c"responsibility_get_pid_responsible_for_pid".as_ptr(),
        );
        if p.is_null() {
            None
        } else {
            Some(p as usize)
        }
    });
    addr.map(|a| unsafe {
        let f: RespFn = std::mem::transmute::<usize, RespFn>(a);
        f(pid)
    })
}

/// 시스템의 모든 PID 목록을 반환합니다.
fn all_pids() -> Vec<i32> {
    unsafe {
        let n = libc::proc_listallpids(std::ptr::null_mut(), 0);
        if n <= 0 {
            return vec![];
        }
        let mut buf = vec![0i32; n as usize + 256];
        let got = libc::proc_listallpids(
            buf.as_mut_ptr() as *mut c_void,
            (buf.len() * std::mem::size_of::<i32>()) as i32,
        );
        buf.truncate(got.max(0) as usize);
        buf
    }
}

/// PID의 실행 파일 이름(경로의 마지막 요소)을 반환합니다.
fn proc_name(pid: i32) -> String {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut c_void, buf.len() as u32) };
    if n <= 0 {
        return format!("pid{pid}");
    }
    let path = String::from_utf8_lossy(&buf[..n as usize]).to_string();
    path.rsplit('/').next().unwrap_or(&path).to_string()
}

/// `proc_pid_rusage(RUSAGE_INFO_V4)`로 메모리 지표를 읽습니다.
pub fn proc_mem(pid: i32) -> Option<ProcMem> {
    unsafe {
        let mut info: libc::rusage_info_v4 = std::mem::zeroed();
        let r = libc::proc_pid_rusage(
            pid,
            libc::RUSAGE_INFO_V4,
            &mut info as *mut _ as *mut libc::rusage_info_t,
        );
        if r != 0 {
            return None;
        }
        Some(ProcMem {
            pid,
            name: proc_name(pid),
            phys_footprint: info.ri_phys_footprint,
            resident_size: info.ri_resident_size,
            lifetime_max_phys_footprint: info.ri_lifetime_max_phys_footprint,
            diskio_bytesread: info.ri_diskio_bytesread,
        })
    }
}

/// 커널이 기록한 프로세스 시작 시각을 epoch 밀리초로 반환합니다.
pub fn process_start_epoch_ms(pid: i32) -> Option<f64> {
    unsafe {
        let mut info: libc::proc_bsdinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
        let r = libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut c_void,
            size,
        );
        if r != size {
            return None;
        }
        Some(info.pbi_start_tvsec as f64 * 1000.0 + info.pbi_start_tvusec as f64 / 1000.0)
    }
}

/// 이 앱과, 이 앱이 책임 프로세스인 보조 프로세스의 PID 목록을 반환합니다.
pub fn app_pids() -> Vec<i32> {
    let me = std::process::id() as i32;
    let mut out = vec![me];
    for pid in all_pids() {
        if pid != me && pid > 0 && responsible_pid(pid) == Some(me) {
            out.push(pid);
        }
    }
    out
}

/// `footprint` CLI를 실행해 PID별 footprint와 합계를 파싱합니다.
fn footprint_cli(pids: &[i32]) -> Option<FootprintCli> {
    let mut cmd = Command::new("/usr/bin/footprint");
    cmd.args(["-f", "bytes", "--noCategories"]);
    for p in pids {
        cmd.arg("-p").arg(p.to_string());
    }
    let out = cmd.output().ok()?;
    let raw = String::from_utf8_lossy(&out.stdout).to_string();
    let mut per_pid = vec![];
    let mut summary = None;
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("Summary Footprint: ") {
            summary = rest.trim_end_matches(" B").trim().parse::<u64>().ok();
            continue;
        }
        // 예: "com.apple.WebKit.GPU [80118]: 64-bit    Footprint: 30082152 B (16384 bytes per page)"
        if let (Some(lb), Some(rb), Some(fp)) = (line.find('['), line.find("]:"), line.find("Footprint: ")) {
            let pid = line[lb + 1..rb].parse::<i32>().ok();
            let bytes = line[fp + 11..]
                .split_whitespace()
                .next()
                .and_then(|s| s.parse::<u64>().ok());
            if let (Some(pid), Some(bytes)) = (pid, bytes) {
                per_pid.push((pid, bytes));
            }
        }
    }
    if summary.is_none() && per_pid.len() == 1 {
        summary = Some(per_pid[0].1);
    }
    Some(FootprintCli { per_pid, summary_bytes: summary, raw })
}

/// 측정 시점의 스냅숏을 만듭니다. `cli`가 참이면 `footprint` CLI로 교차 확인합니다.
/// CLI 프로세스도 이 앱이 책임 프로세스가 되므로 PID 목록을 먼저 확정한 뒤 실행합니다.
pub fn snapshot(label: &str, cli: bool) -> MemSnapshot {
    let epoch = epoch_ms();
    let pids = app_pids();
    let procs: Vec<ProcMem> = pids.iter().filter_map(|p| proc_mem(*p)).collect();
    let total_phys_footprint = procs.iter().map(|p| p.phys_footprint).sum();
    let total_resident_size = procs.iter().map(|p| p.resident_size).sum();
    let footprint_cli = if cli { footprint_cli(&pids) } else { None };
    MemSnapshot {
        label: label.to_string(),
        epoch_ms: epoch,
        procs,
        total_phys_footprint,
        total_resident_size,
        footprint_cli,
    }
}
