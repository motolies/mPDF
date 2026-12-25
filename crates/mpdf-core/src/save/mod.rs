//! 문서를 파일에 기록하는 모듈입니다(M2, 저장 트랙 소유).
//!
//! 이 파일의 `pub(crate)` 시그니처는 엔진 트랙(`engine_annot.rs`, `worker.rs`)과 맺은 계약입니다.
//! 본문과 하위 모듈은 자유롭게 구성하되 시그니처를 바꿔야 하면 팀장에게 먼저 알립니다.
//!
//! 절차(M0 저장 스파이크 `spikes/save` 에서 확인, 스펙 3.6절):
//! 1. `source` 를 저장 전용 핸들로 새로 엽니다(보기용 핸들을 쓰면 렌더한 쪽의 객체가 증분에 섞입니다).
//! 2. `mutate` 로 변경을 적용합니다.
//! 3. `FPDF_SaveAsCopy` + `FPDF_INCREMENTAL` 출력에서 원본 길이 이후 구간만 모읍니다.
//! 4. `target` 과 같은 폴더의 임시 파일에 원본 사본(가능하면 복제) + 증분 구간을 쓰고 동기화합니다.
//! 5. 덧붙인 구간의 xref 구조를 검사합니다. 통과하지 못하면 전체 저장으로 넘어갑니다.
//! 6. 저장 전용 핸들을 닫고 임시 파일을 `target` 으로 `rename` 합니다.
//!
//! 어느 단계에서 실패해도 `target` 의 기존 내용은 바뀌지 않아야 하고 임시 파일은 남기지 않습니다.
//!
//! 증분 구간 처리(M2 확인):
//! - 객체 본문은 PDFium 이 쓴 바이트를 그대로 쓰고, 교차 참조 구간과 trailer 는 `delta` 모듈이 다시
//!   씁니다. 원본이 xref 스트림 문서이면 PDFium 이 쓰는 xref 스트림에 `/Type /XRef` 와 `endobj` 가
//!   빠져 PDFKit 이 파일을 열지 못하기 때문입니다.
//! - 증분 구간의 `/Prev` 가 원본 `startxref` 와 다르거나 없으면 PDFium 이 원본을 복구(재구성)해 연
//!   것이므로 전체 저장으로 넘어갑니다. 원본 `startxref` 가 교차 참조 구간을 가리키지 않는 파일,
//!   혼합형(`/XRefStm`) 파일도 전체 저장입니다.
//! - 증분 축소: 원본에 이미 있던 이미지 XObject 가 증분에 다시 쓰였고, 그 스트림 데이터·사전 값이
//!   원본과 바이트 단위로 같을 때만 증분에서 뺍니다(빠진 객체는 원본의 항목이 그대로 가리킵니다).
//!   원본 위치를 찾지 못하거나 하나라도 다르면 빼지 않습니다.

mod delta;
mod fsio;
mod handle;
mod lex;
mod xref;

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime};

use pdfium_render::prelude::{
    FPDF_DOCUMENT, Pdfium, PdfiumLibraryBindings, PdfiumLibraryBindingsAccessor,
};

use crate::CoreError;
use crate::types::SaveMode;

use handle::{FPDF_INCREMENTAL, SaveHandle, Sink, Target};
// 시험(통합 시험 크레이트가 이 모듈을 #[path] 로 포함)에서 쓰는 항목입니다.
#[allow(unused_imports)]
pub(crate) use fsio::TEMP_MARKER;
pub(crate) use xref::{SourceInfo, XrefKind};

/// 전체 저장 결과 검사에서 오프셋을 확인할 최대 항목 수입니다(큰 문서는 고르게 표본 검사).
const FULL_CHECK_SAMPLES: usize = 4096;
/// 원본 구간 표본 비교에 쓰는 구간 수입니다(처음·끝 포함).
const PREFIX_SAMPLES: u64 = 16;

/// 저장 결과입니다.
// 엔진(worker)이 저장 결과를 보고할 때 읽습니다. 그 전까지는 시험에서만 읽습니다.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub(crate) struct SaveReport {
    pub(crate) mode: SaveMode,
    /// 저장 후 `target` 의 크기입니다.
    pub(crate) file_size: u64,
    /// 원본 뒤에 덧붙인 바이트 수입니다. 전체 저장이면 0 입니다.
    pub(crate) appended: u64,
}

/// 저장 전용 핸들에 변경을 적용하는 함수입니다. 넘겨받은 문서 핸들을 닫지 않습니다.
pub(crate) type Mutate<'m> =
    &'m mut dyn FnMut(&dyn PdfiumLibraryBindings, FPDF_DOCUMENT) -> Result<(), CoreError>;

/// `source` 에 `mutate` 를 적용한 결과를 `target` 에 기록합니다.
///
/// `source` 와 `target` 이 같으면 제자리 저장(원본 교체), 다르면 다른 이름으로 저장입니다.
/// 호출자는 이 함수가 끝난 뒤 `target` 을 가리키는 보기용 핸들을 다시 열어야 합니다.
/// Windows 에서는 열린 파일을 교체하지 못할 수 있으므로, 호출자가 `target` 을 연 핸들을
/// 먼저 닫아야 하는지를 `needs_exclusive_target` 으로 알려 줍니다.
pub(crate) fn save_document(
    pdfium: &Pdfium,
    source: &Path,
    target: &Path,
    mutate: Mutate<'_>,
) -> Result<SaveReport, CoreError> {
    save_document_with(pdfium, source, target, mutate, &Faults::default()).map(|(report, _)| report)
}

/// 이 플랫폼에서 `target` 을 교체하기 전에 그 파일을 연 핸들을 모두 닫아야 하면 true 입니다.
pub(crate) fn needs_exclusive_target() -> bool {
    cfg!(windows)
}

/// 파일 끝 구조를 진단합니다(시험·측정용).
#[allow(dead_code)]
pub(crate) fn inspect(path: &Path) -> Result<SourceInfo, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    xref::probe(&file, len)
}

/// 파일의 마지막 교차 참조 구간을 검사하고 (형식, 사용 중 항목 수)를 돌려줍니다(시험·측정용).
#[allow(dead_code)]
pub(crate) fn check_last_section(
    path: &Path,
    expected_prev: Option<u64>,
) -> Result<(XrefKind, usize), String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    xref::validate_last_section(&file, len, None, expected_prev, usize::MAX)
        .map(|c| (c.kind, c.in_use))
}

/// 시험에서 실패를 주입하는 지점입니다. 기본값은 아무것도 주입하지 않습니다.
#[derive(Debug, Default, Clone)]
pub(crate) struct Faults {
    /// 전체 저장 출력이 이 바이트 수를 넘으면 쓰기 오류를 냅니다.
    pub(crate) full_write_fails_after: Option<u64>,
    /// 증분 구간을 덧붙이는 단계에서 쓰기 오류를 냅니다.
    pub(crate) append_fails: bool,
    /// 다시 쓴 증분 구간의 교차 참조 오프셋 하나를 망가뜨려 구조 검사를 실패시킵니다.
    pub(crate) corrupt_increment: bool,
    /// 전체 저장 결과의 구조 검사를 실패시킵니다.
    pub(crate) full_check_fails: bool,
    /// 마지막 교체(rename) 단계에서 실패합니다.
    pub(crate) rename_fails: bool,
    /// 증분 축소를 끕니다.
    pub(crate) no_shrink: bool,
}

/// 저장 과정 기록입니다(시험·측정용).
#[derive(Debug, Clone, Default)]
pub(crate) struct SaveTrace {
    /// 원본 구조 진단 결과입니다. 진단에 실패하면 `None` 입니다.
    pub(crate) source: Option<SourceInfo>,
    /// 전체 저장으로 넘어간 이유입니다.
    pub(crate) full_reason: Option<String>,
    /// PDFium 이 낸 증분 구간 길이입니다.
    pub(crate) pdfium_increment: u64,
    /// 증분 축소로 뺀 바이트 수와 객체 수입니다.
    pub(crate) shrunk_bytes: u64,
    pub(crate) shrunk_objects: usize,
    /// 증분 축소를 하지 못한 이유입니다.
    pub(crate) shrink_skipped: Option<String>,
    /// 저장 중 PDFium 이 원본에서 읽은 바이트 수입니다.
    pub(crate) pdfium_read: u64,
    /// 단계별 걸린 시간(ms)입니다.
    pub(crate) timings: Vec<(&'static str, f64)>,
}

impl SaveTrace {
    /// 단계 시간을 기록합니다.
    fn lap(&mut self, stage: &'static str, start: Instant) {
        self.timings
            .push((stage, start.elapsed().as_secs_f64() * 1000.0));
    }
}

/// 교체 직전까지 준비된 임시 파일입니다.
struct Prepared {
    temp: fsio::TempFile,
    report: SaveReport,
}

/// 증분 저장을 포기한 이유입니다. `Fallback` 은 전체 저장으로 넘어가고 `Fatal` 은 저장을 멈춥니다.
enum Abort {
    Fallback(String),
    Fatal(CoreError),
}

impl From<io::Error> for Abort {
    /// 입출력 오류는 전체 저장으로도 해결되지 않으므로 저장을 멈춥니다.
    fn from(error: io::Error) -> Self {
        Abort::Fatal(error.into())
    }
}

/// `save_document` 의 본체입니다. 실패 주입과 과정 기록을 받습니다.
pub(crate) fn save_document_with(
    pdfium: &Pdfium,
    source: &Path,
    target: &Path,
    mutate: Mutate<'_>,
    faults: &Faults,
) -> Result<(SaveReport, SaveTrace), CoreError> {
    let bindings = pdfium.bindings();
    let mut trace = SaveTrace::default();
    let target = resolve_target(target)?;
    let before = Snapshot::take(source)?;

    let started = Instant::now();
    let source_file = File::open(source)?;
    let probe = xref::probe(&source_file, before.len);
    trace.source = probe.as_ref().ok().cloned();
    trace.lap("probe", started);

    let started = Instant::now();
    let handle = SaveHandle::open(bindings, source)?;
    if handle.source_len() != before.len {
        return Err(changed_error(source));
    }
    trace.lap("open", started);

    let started = Instant::now();
    mutate(bindings, handle.raw())?;
    trace.lap("mutate", started);

    let mut fallback = match &probe {
        Err(reason) => Some(format!("원본 교차 참조를 읽지 못했습니다: {reason}")),
        Ok(info) if info.hybrid => Some("혼합형(/XRefStm) 파일입니다".to_string()),
        Ok(_) => None,
    };
    let mut prepared = None;
    if fallback.is_none()
        && let Ok(info) = &probe
    {
        match incremental(
            &handle,
            info,
            &source_file,
            source,
            &before,
            &target,
            faults,
            &mut trace,
        ) {
            Ok(ready) => prepared = Some(ready),
            Err(Abort::Fallback(reason)) => fallback = Some(reason),
            Err(Abort::Fatal(error)) => return Err(error),
        }
    }
    let prepared = match prepared {
        Some(ready) => ready,
        None => {
            trace.full_reason = fallback;
            full(&handle, source, &target, faults, &mut trace)?
        }
    };
    trace.pdfium_read = handle.bytes_read();

    // 저장 전용 핸들과 원본 진단용 파일을 닫은 뒤 교체합니다(Windows 는 열린 파일을 교체할 수 없습니다).
    drop(handle);
    drop(source_file);
    let started = Instant::now();
    if faults.rename_fails {
        return Err(io::Error::other("시험용 교체 실패").into());
    }
    prepared.temp.commit(&target)?;
    trace.lap("rename", started);
    Ok((prepared.report, trace))
}

/// 원본의 길이·수정 시각입니다. 저장 도중 원본이 바뀌었는지 확인하는 데 씁니다.
#[derive(Debug, Clone, PartialEq)]
struct Snapshot {
    len: u64,
    modified: Option<SystemTime>,
}

impl Snapshot {
    /// 지금 파일 상태를 읽습니다.
    fn take(path: &Path) -> io::Result<Self> {
        let meta = fs::metadata(path)?;
        Ok(Self {
            len: meta.len(),
            modified: meta.modified().ok(),
        })
    }
}

/// 원본이 저장 도중 바뀌었다는 오류입니다.
fn changed_error(source: &Path) -> CoreError {
    io::Error::other(format!(
        "저장하는 동안 원본이 바뀌었습니다: {}",
        source.display()
    ))
    .into()
}

/// 기록할 실제 경로를 정합니다. 심볼릭 링크면 가리키는 파일을 교체하고, 읽기 전용 파일은 거부합니다.
fn resolve_target(target: &Path) -> Result<PathBuf, CoreError> {
    match fs::symlink_metadata(target) {
        Ok(meta) if meta.file_type().is_symlink() => resolve_target(&fs::canonicalize(target)?),
        Ok(meta) if meta.is_dir() => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("저장 위치가 폴더입니다: {}", target.display()),
        )
        .into()),
        Ok(meta) if meta.permissions().readonly() => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "읽기 전용 파일에는 저장할 수 없습니다: {}",
                target.display()
            ),
        )
        .into()),
        Ok(_) => Ok(target.to_path_buf()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(target.to_path_buf()),
        Err(error) => Err(error.into()),
    }
}

/// 증분 덧붙이기로 임시 파일을 준비합니다. 검사를 통과하지 못하면 `Fallback` 입니다.
#[allow(clippy::too_many_arguments)]
fn incremental(
    handle: &SaveHandle<'_>,
    info: &SourceInfo,
    source_file: &File,
    source: &Path,
    before: &Snapshot,
    target: &Path,
    faults: &Faults,
    trace: &mut SaveTrace,
) -> Result<Prepared, Abort> {
    let len = info.len;
    let started = Instant::now();
    let samples = prefix_sample_positions(len);
    let mut sink = Sink::new(Target::Delta {
        skip: len,
        samples: samples
            .iter()
            .map(|&at| (at, Vec::with_capacity(4096)))
            .collect(),
        delta: Vec::new(),
    });
    if !handle.save_as_copy(&mut sink, FPDF_INCREMENTAL) {
        return Err(Abort::Fallback("PDFium 증분 저장이 실패했습니다".into()));
    }
    if sink.passed < len {
        return Err(Abort::Fallback(
            "PDFium 출력이 원본보다 짧아 증분 출력이 아닙니다".into(),
        ));
    }
    let Target::Delta { samples, delta, .. } = std::mem::replace(
        &mut sink.target,
        Target::Delta {
            skip: 0,
            samples: Vec::new(),
            delta: Vec::new(),
        },
    ) else {
        unreachable!("증분 저장은 Delta 출력만 씁니다");
    };
    trace.pdfium_increment = delta.len() as u64;
    trace.lap("pdfium_save", started);

    // PDFium 이 원본 구간을 그대로 냈는지 표본으로 확인합니다.
    for (at, got) in &samples {
        let want = xref::read_at(source_file, len, *at, got.len())?;
        if &want != got {
            return Err(Abort::Fallback(format!(
                "PDFium 이 원본 {at} 위치를 다르게 출력했습니다"
            )));
        }
    }

    let started = Instant::now();
    let parsed =
        delta::parse(&delta).map_err(|e| Abort::Fallback(format!("증분 구간 해석 실패: {e}")))?;
    if parsed.kind != info.kind {
        return Err(Abort::Fallback(format!(
            "PDFium 증분 형식({:?})이 원본({:?})과 다릅니다",
            parsed.kind, info.kind
        )));
    }
    match parsed.prev(&delta) {
        Some(prev) if prev == info.startxref => {}
        other => {
            return Err(Abort::Fallback(format!(
                "증분 /Prev({other:?})가 원본 startxref({})와 달라 PDFium 이 원본을 복구해 연 것으로 봅니다",
                info.startxref
            )));
        }
    }
    let drop_set = if faults.no_shrink {
        trace.shrink_skipped = Some("시험: 축소 끔".into());
        HashSet::new()
    } else {
        match xref::OriginalXref::load(source_file, len, info.startxref) {
            Ok(original) => unchanged_images(&delta, &parsed, &original, source_file, len),
            Err(reason) => {
                trace.shrink_skipped = Some(reason);
                HashSet::new()
            }
        }
    };
    let mut rebuilt = parsed
        .rebuild(&delta, len, !info.ends_with_eol, &drop_set)
        .map_err(|e| Abort::Fallback(format!("증분 구간을 다시 쓰지 못했습니다: {e}")))?;
    trace.shrunk_bytes = rebuilt.dropped;
    trace.shrunk_objects = drop_set.len();
    if faults.corrupt_increment {
        corrupt_first_offset(&mut rebuilt.bytes);
    }
    trace.lap("rebuild", started);

    let started = Instant::now();
    let temp = fsio::TempFile::reserve(target)?;
    fsio::clone_or_copy(source, temp.path())?;
    if Snapshot::take(source)? != *before {
        return Err(Abort::Fatal(changed_error(source)));
    }
    trace.lap("copy", started);

    let started = Instant::now();
    if faults.append_fails {
        return Err(io::Error::other("시험용 덧붙이기 실패").into());
    }
    fsio::append_and_sync(temp.path(), len, &rebuilt.bytes)?;
    trace.lap("append_sync", started);

    let started = Instant::now();
    let file_size = len + rebuilt.bytes.len() as u64;
    let check = File::open(temp.path())?;
    if let Err(reason) = xref::validate_last_section(
        &check,
        file_size,
        Some(rebuilt.xref_at),
        Some(info.startxref),
        usize::MAX,
    ) {
        return Err(Abort::Fallback(format!(
            "증분 구간 구조 검사 실패: {reason}"
        )));
    }
    trace.lap("validate", started);
    Ok(Prepared {
        temp,
        report: SaveReport {
            mode: SaveMode::Incremental,
            file_size,
            appended: rebuilt.bytes.len() as u64,
        },
    })
}

/// 원본 구간 표본 위치(4KB 구간 시작)들입니다. 처음과 끝을 포함해 고르게 고릅니다.
fn prefix_sample_positions(len: u64) -> Vec<u64> {
    if len <= 4096 {
        return vec![0];
    }
    let last = len - 4096;
    let mut positions: Vec<u64> = (0..PREFIX_SAMPLES)
        .map(|i| last * i / (PREFIX_SAMPLES - 1))
        .collect();
    positions.dedup();
    positions
}

/// 시험용: 다시 쓴 증분 구간의 첫 xref 오프셋 숫자 하나를 바꿉니다.
fn corrupt_first_offset(bytes: &mut [u8]) {
    let marker = b"65535 f\r\n";
    if let Some(at) = bytes.windows(marker.len()).rposition(|w| w == marker) {
        // 표 형식: free 항목 다음 하위 구간 머리 뒤 첫 항목의 끝자리 숫자를 바꿉니다.
        let after = at + marker.len();
        if let Some(line_end) = bytes[after..].iter().position(|&b| b == b'\n') {
            let digit = after + line_end + 10;
            if let Some(byte) = bytes.get_mut(digit) {
                *byte = if *byte == b'9' { b'0' } else { *byte + 1 };
            }
        }
    } else if let Some(at) = bytes.windows(10).rposition(|w| w == b">>\nstream\n") {
        // 스트림 형식: 첫 행의 오프셋 마지막 바이트를 바꿉니다(endstream 과 헷갈리지 않게 사전 끝부터 찾음).
        if let Some(byte) = bytes.get_mut(at + 10 + 4) {
            *byte = byte.wrapping_add(1);
        }
    }
}

/// 증분에 다시 쓰인 기존 이미지 XObject 중 원본과 내용이 같은 것의 객체 번호를 모읍니다.
///
/// 조건(모두 만족해야 뺍니다): 증분 쪽 사전이 `/Subtype /Image` 인 스트림, 원본 교차 참조에서
/// 같은 번호·세대의 일반 객체로 찾아짐, 원본 사전도 이미지이고 `/Length` 가 직접 정수,
/// `/Length` 를 뺀 사전 키 집합과 공백을 뺀 값이 같음, 스트림 데이터가 바이트 단위로 같음.
fn unchanged_images(
    delta: &[u8],
    parsed: &delta::ParsedDelta,
    original: &xref::OriginalXref,
    file: &File,
    len: u64,
) -> HashSet<u32> {
    let mut same = HashSet::new();
    for object in &parsed.objects {
        let (Some(data), Some(dict)) = (
            object.stream_data.clone(),
            parsed.stream_dict(delta, object),
        ) else {
            continue;
        };
        if dict.name(b"Subtype") != Some(b"Image") {
            continue;
        }
        let Some((offset, generation)) = original.lookup(file, len, object.num) else {
            continue;
        };
        if generation != object.generation {
            continue;
        }
        if original_stream_matches(file, len, offset, object, &dict, &delta[data]).unwrap_or(false)
        {
            same.insert(object.num);
        }
    }
    same
}

/// 비교용으로 낱말 단위로 나눈 사전 항목(키, 값 낱말 목록)입니다.
type NormalizedEntry = (Vec<u8>, Vec<Vec<u8>>);

/// 원본 `offset` 의 스트림 객체가 증분 쪽 객체와 같은지 비교합니다. 읽기·해석 실패는 `None` 입니다.
fn original_stream_matches(
    file: &File,
    len: u64,
    offset: u64,
    object: &delta::DeltaObject,
    new_dict: &lex::Dict<'_>,
    new_data: &[u8],
) -> Option<bool> {
    let head = xref::read_at(file, len, offset, 64 * 1024).ok()?;
    let (num, generation, after_header) = lex::object_header(&head, 0)?;
    if num != object.num || generation != object.generation {
        return Some(false);
    }
    let old_dict = lex::Dict::parse(&head, after_header)?;
    let old_len = usize::try_from(old_dict.int(b"Length")?).ok()?;
    if old_len != new_data.len() || old_dict.name(b"Subtype") != Some(b"Image") {
        return Some(false);
    }
    // 사전 값은 낱말 단위로 비교합니다(공백 양 차이만 같게 봄, 해석 실패는 다르다고 봄).
    let normalized = |dict: &lex::Dict<'_>| -> Option<Vec<NormalizedEntry>> {
        dict.entries
            .iter()
            .filter(|(k, _)| *k != b"Length")
            .map(|(k, v)| Some((k.to_vec(), lex::tokens(v)?)))
            .collect()
    };
    let (Some(mut old_entries), Some(mut new_entries)) =
        (normalized(&old_dict), normalized(new_dict))
    else {
        return Some(false);
    };
    old_entries.sort();
    new_entries.sort();
    if old_entries != new_entries {
        return Some(false);
    }
    let data_start = lex::stream_data_start(&head, old_dict.span.end)?;
    let old_data = xref::read_at(file, len, offset + data_start as u64, old_len).ok()?;
    Some(old_data == new_data)
}

/// 전체 저장(`flags=0`)으로 임시 파일을 준비합니다. 구조 검사를 통과하지 못하면 저장을 멈춥니다.
fn full(
    handle: &SaveHandle<'_>,
    source: &Path,
    target: &Path,
    faults: &Faults,
    trace: &mut SaveTrace,
) -> Result<Prepared, CoreError> {
    let started = Instant::now();
    let temp = fsio::TempFile::reserve(target)?;
    let file = fsio::create_new(temp.path())?;
    // 원본과 같은 권한으로 둡니다(복제 경로는 fs::copy 가 권한을 옮깁니다).
    file.set_permissions(fs::metadata(source)?.permissions())?;
    let mut writer = BufWriter::with_capacity(1 << 20, file);
    let mut sink = Sink::new(Target::File(&mut writer));
    sink.fail_after = faults.full_write_fails_after;
    let ok = handle.save_as_copy(&mut sink, 0);
    let write_error = sink.error.take();
    drop(sink);
    if let Some(error) = write_error {
        return Err(error.into());
    }
    if !ok {
        return Err(io::Error::other("PDFium 전체 저장이 실패했습니다").into());
    }
    writer.flush()?;
    let file = writer.into_inner().map_err(|e| e.into_error())?;
    file.sync_all()?;
    let file_size = file.metadata()?.len();
    drop(file);
    trace.lap("full_save", started);

    let started = Instant::now();
    let check = File::open(temp.path())?;
    let result = if faults.full_check_fails {
        Err("시험용 검사 실패".to_string())
    } else {
        xref::validate_last_section(&check, file_size, None, None, FULL_CHECK_SAMPLES).map(|_| ())
    };
    if let Err(reason) = result {
        return Err(io::Error::other(format!("전체 저장 결과 구조 검사 실패: {reason}")).into());
    }
    trace.lap("validate", started);
    Ok(Prepared {
        temp,
        report: SaveReport {
            mode: SaveMode::Full,
            file_size,
            appended: 0,
        },
    })
}
