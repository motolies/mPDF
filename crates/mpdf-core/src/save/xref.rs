//! 교차 참조(xref) 구조를 읽고 검사합니다.
//!
//! - [`probe`]: 원본 파일 끝의 `startxref` 가 가리키는 마지막 구간의 종류(표/스트림)와 trailer 성질
//!   (암호화, 혼합형 `/XRefStm`)을 읽어 증분 저장을 시도해도 되는지 판단합니다.
//! - [`OriginalXref`]: 원본의 구간 사슬(`/Prev`)을 따라 객체 번호의 원래 위치를 찾습니다(증분 축소용).
//! - [`validate_last_section`]: 저장한 임시 파일의 마지막 구간이 올바른지(오프셋이 `N G obj` 를
//!   가리키는지, `/Prev` 가 기대값인지) 확인합니다. 잘못 붙은 파일도 PDFium·PDFKit 은 조용히 복구해
//!   열기 때문에, 뷰어로 열어 보는 것만으로는 손상을 발견할 수 없어 직접 검사합니다.

use std::fs::File;
use std::io;

use super::lex::{self, Dict};

/// 파일 끝에서 `startxref` 를 찾을 범위(바이트)입니다.
const TAIL_SCAN: u64 = 4096;
/// 사전 하나를 읽을 때 한 번에 읽는 최대 길이입니다.
const DICT_READ: usize = 64 * 1024;
/// `/Prev` 사슬을 따라갈 최대 구간 수입니다(순환·비정상 파일 방지).
const MAX_SECTIONS: usize = 512;
/// xref 스트림 하나의 압축 해제 상한입니다.
const MAX_XREF_STREAM: usize = 256 * 1024 * 1024;

/// 교차 참조 구간의 형식입니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum XrefKind {
    /// 고전 `xref` 표입니다.
    Table,
    /// PDF 1.5 교차 참조 스트림(`/Type /XRef`)입니다.
    Stream,
}

/// 원본 파일의 끝 구조입니다.
// 일부 필드(암호화·선형화)는 보고·시험에서만 읽습니다.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub(crate) struct SourceInfo {
    /// 파일 길이입니다.
    pub(crate) len: u64,
    /// 파일 끝 `startxref` 값입니다. 증분 구간의 `/Prev` 는 이 값이어야 합니다.
    pub(crate) startxref: u64,
    /// 마지막 구간의 형식입니다.
    pub(crate) kind: XrefKind,
    /// 파일이 줄바꿈으로 끝나는지입니다. 아니면 덧붙이기 전에 줄바꿈을 넣습니다.
    pub(crate) ends_with_eol: bool,
    /// trailer 에 `/Encrypt` 가 있는지입니다.
    pub(crate) encrypted: bool,
    /// trailer 에 `/XRefStm` 이 있는 혼합형 파일인지입니다.
    pub(crate) hybrid: bool,
    /// 첫 객체가 선형화 사전(`/Linearized`)인지입니다(보고용).
    pub(crate) linearized: bool,
}

/// 파일 길이 안에서 `offset` 부터 최대 `len` 바이트를 읽습니다.
pub(super) fn read_at(file: &File, file_len: u64, offset: u64, len: usize) -> io::Result<Vec<u8>> {
    if offset >= file_len {
        return Ok(Vec::new());
    }
    let len = len.min((file_len - offset) as usize);
    let mut buf = vec![0u8; len];
    read_exact_at(file, &mut buf, offset)?;
    Ok(buf)
}

/// 파일 커서와 무관하게 지정 위치에서 버퍼를 가득 채워 읽습니다(유닉스: pread).
#[cfg(unix)]
pub(super) fn read_exact_at(file: &File, buf: &mut [u8], offset: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.read_exact_at(buf, offset)
}

/// 지정 위치에서 버퍼를 가득 채워 읽습니다(Windows: 짧게 읽히면 이어서 읽습니다, 미검증).
#[cfg(windows)]
pub(super) fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> io::Result<()> {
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

/// 바이트열에서 마지막으로 나오는 `needle` 위치를 찾습니다.
fn rfind(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).rposition(|w| w == needle)
}

/// 파일 끝의 마지막 `startxref` 값을 읽습니다. 뒤에 `%%EOF` 가 없으면 실패합니다.
pub(super) fn last_startxref(file: &File, len: u64) -> Result<u64, String> {
    let from = len.saturating_sub(TAIL_SCAN);
    let tail = read_at(file, len, from, TAIL_SCAN as usize).map_err(|e| e.to_string())?;
    let at = rfind(&tail, b"startxref").ok_or("파일 끝에 startxref 가 없습니다")?;
    let (value, after) = lex::uint(&tail, at + 9).ok_or("startxref 값을 읽지 못했습니다")?;
    if rfind(&tail[after..], b"%%EOF").is_none() {
        return Err("startxref 뒤에 %%EOF 가 없습니다".into());
    }
    if value >= len {
        return Err(format!("startxref({value})가 파일 길이({len})를 넘습니다"));
    }
    Ok(value)
}

/// 고전 표 구간의 하위 구간 하나입니다.
#[derive(Debug, Clone, Copy)]
struct Subsection {
    first: u64,
    count: u64,
    /// 첫 항목의 파일 위치입니다. 항목은 20바이트 고정 길이입니다.
    entries_at: u64,
}

/// 읽어 들인 교차 참조 구간 하나입니다.
enum Section {
    Table(Vec<Subsection>),
    Stream {
        widths: [usize; 3],
        index: Vec<(u64, u64)>,
        rows: Vec<u8>,
    },
}

/// 구간을 읽은 결과와 그 구간의 trailer(또는 스트림 사전) 성질입니다.
struct LoadedSection {
    section: Section,
    prev: Option<u64>,
    root: bool,
    size: Option<u64>,
    encrypted: bool,
    hybrid: bool,
}

/// `offset` 의 교차 참조 구간을 읽습니다. 표면 항목은 읽지 않고 하위 구간 머리만 읽습니다.
fn load_section(file: &File, len: u64, offset: u64) -> Result<LoadedSection, String> {
    let head = read_at(file, len, offset, DICT_READ).map_err(|e| e.to_string())?;
    if let Some(after) = lex::keyword(&head, 0, b"xref") {
        load_table(file, len, offset + after as u64)
    } else if let Some((_, _, after_header)) = lex::object_header(&head, 0) {
        load_stream(file, len, offset, &head, after_header)
    } else {
        Err(format!("{offset} 위치가 교차 참조 구간이 아닙니다"))
    }
}

/// 고전 표 구간을 읽습니다(`xref` 낱말 다음 위치부터).
fn load_table(file: &File, len: u64, mut pos: u64) -> Result<LoadedSection, String> {
    let mut subsections = Vec::new();
    loop {
        let chunk = read_at(file, len, pos, 256).map_err(|e| e.to_string())?;
        if lex::keyword(&chunk, 0, b"trailer").is_some() {
            let start = lex::skip_ws(&chunk, 0) as u64 + 7;
            let dict_bytes =
                read_at(file, len, pos + start, DICT_READ).map_err(|e| e.to_string())?;
            let dict = Dict::parse(&dict_bytes, 0).ok_or("trailer 사전을 읽지 못했습니다")?;
            return Ok(LoadedSection {
                section: Section::Table(subsections),
                prev: dict.int(b"Prev").and_then(|v| u64::try_from(v).ok()),
                root: dict.get(b"Root").is_some(),
                size: dict.int(b"Size").and_then(|v| u64::try_from(v).ok()),
                encrypted: dict.get(b"Encrypt").is_some(),
                hybrid: dict.get(b"XRefStm").is_some(),
            });
        }
        let (first, after_first) =
            lex::uint(&chunk, 0).ok_or("xref 하위 구간 머리를 읽지 못했습니다")?;
        let (count, after_count) =
            lex::uint(&chunk, after_first).ok_or("xref 하위 구간 개수를 읽지 못했습니다")?;
        // 머리 줄 끝의 공백·줄바꿈을 건너뛴 곳이 첫 항목입니다.
        let entries_at = pos + lex::skip_ws(&chunk, after_count) as u64;
        let entry = read_at(file, len, entries_at, 20).map_err(|e| e.to_string())?;
        if count > 0 && !is_table_entry(&entry) {
            return Err(format!(
                "{entries_at} 위치의 xref 항목 형식이 20바이트 규격과 다릅니다"
            ));
        }
        subsections.push(Subsection {
            first,
            count,
            entries_at,
        });
        pos = entries_at + count * 20;
        if subsections.len() > 100_000 {
            return Err("xref 하위 구간이 너무 많습니다".into());
        }
    }
}

/// 20바이트 xref 항목(`nnnnnnnnnn ggggg n` + 줄바꿈 2바이트) 형식인지 확인합니다.
fn is_table_entry(entry: &[u8]) -> bool {
    entry.len() == 20
        && entry[..10].iter().all(u8::is_ascii_digit)
        && entry[10] == b' '
        && entry[11..16].iter().all(u8::is_ascii_digit)
        && entry[16] == b' '
        && matches!(entry[17], b'n' | b'f')
        && lex::is_ws(entry[18])
        && lex::is_ws(entry[19])
}

/// 교차 참조 스트림 구간을 읽고 행 데이터를 풉니다.
fn load_stream(
    file: &File,
    len: u64,
    offset: u64,
    head: &[u8],
    after_header: usize,
) -> Result<LoadedSection, String> {
    let dict = Dict::parse(head, after_header).ok_or("xref 스트림 사전을 읽지 못했습니다")?;
    if dict.name(b"Type") != Some(b"XRef") {
        return Err(format!("{offset} 위치의 객체가 /Type /XRef 가 아닙니다"));
    }
    let widths = dict.int_array(b"W").ok_or("xref 스트림에 /W 가 없습니다")?;
    if widths.len() != 3 || widths.iter().any(|w| !(0..=8).contains(w)) {
        return Err("xref 스트림 /W 값이 올바르지 않습니다".into());
    }
    let widths = [widths[0] as usize, widths[1] as usize, widths[2] as usize];
    let size = dict.int(b"Size").and_then(|v| u64::try_from(v).ok());
    let index: Vec<(u64, u64)> = match dict.int_array(b"Index") {
        Some(values) if values.len() % 2 == 0 && values.iter().all(|v| *v >= 0) => values
            .chunks(2)
            .map(|pair| (pair[0] as u64, pair[1] as u64))
            .collect(),
        Some(_) => return Err("xref 스트림 /Index 값이 올바르지 않습니다".into()),
        None => vec![(0, size.ok_or("xref 스트림에 /Size 가 없습니다")?)],
    };
    let length = dict
        .int(b"Length")
        .and_then(|v| usize::try_from(v).ok())
        .ok_or("xref 스트림 /Length 가 직접 정수가 아닙니다")?;
    let data_start =
        lex::stream_data_start(head, dict.span.end).ok_or("xref 스트림 시작을 찾지 못했습니다")?;
    let raw = read_at(file, len, offset + data_start as u64, length).map_err(|e| e.to_string())?;
    if raw.len() != length {
        return Err("xref 스트림 데이터가 파일 끝을 넘습니다".into());
    }
    let rows = decode_stream(&dict, raw)?;
    Ok(LoadedSection {
        section: Section::Stream {
            widths,
            index,
            rows,
        },
        prev: dict.int(b"Prev").and_then(|v| u64::try_from(v).ok()),
        root: dict.get(b"Root").is_some(),
        size,
        encrypted: dict.get(b"Encrypt").is_some(),
        hybrid: false,
    })
}

/// xref 스트림 데이터를 필터(없음 또는 FlateDecode)와 PNG 예측자를 풀어 행 데이터로 만듭니다.
fn decode_stream(dict: &Dict<'_>, raw: Vec<u8>) -> Result<Vec<u8>, String> {
    let filter = dict.get(b"Filter").map(|f| {
        f.iter()
            .filter(|b| !matches!(b, b'[' | b']'))
            .copied()
            .collect::<Vec<u8>>()
    });
    let data = match filter.as_deref().map(|f| f.trim_ascii()) {
        None => raw,
        Some(b"/FlateDecode") | Some(b"/Fl") => {
            miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(&raw, MAX_XREF_STREAM)
                .map_err(|e| format!("xref 스트림 압축 해제 실패: {e:?}"))?
        }
        Some(other) => {
            return Err(format!(
                "xref 스트림 필터를 지원하지 않습니다: {}",
                String::from_utf8_lossy(other)
            ));
        }
    };
    let parms_raw = dict.get(b"DecodeParms").map(|p| {
        p.strip_prefix(b"[")
            .and_then(|p| p.strip_suffix(b"]"))
            .unwrap_or(p)
    });
    let Some(parms_raw) = parms_raw else {
        return Ok(data);
    };
    if parms_raw.trim_ascii() == b"null" {
        return Ok(data);
    }
    let parms = Dict::parse(parms_raw, 0).ok_or("xref 스트림 /DecodeParms 를 읽지 못했습니다")?;
    let predictor = parms.int(b"Predictor").unwrap_or(1);
    if predictor < 10 {
        return if predictor == 1 {
            Ok(data)
        } else {
            Err(format!(
                "xref 스트림 예측자 {predictor} 는 지원하지 않습니다"
            ))
        };
    }
    let columns = parms.int(b"Columns").unwrap_or(1);
    let colors = parms.int(b"Colors").unwrap_or(1);
    let bpc = parms.int(b"BitsPerComponent").unwrap_or(8);
    if colors != 1 || bpc != 8 || columns <= 0 {
        return Err("xref 스트림 PNG 예측자 매개변수를 지원하지 않습니다".into());
    }
    png_unpredict(&data, columns as usize)
}

/// PNG 예측자(행마다 필터 바이트 1개)를 풉니다. 픽셀당 1바이트(Colors 1, 8비트)만 다룹니다.
fn png_unpredict(data: &[u8], columns: usize) -> Result<Vec<u8>, String> {
    let stride = columns + 1;
    if !data.len().is_multiple_of(stride) {
        return Err("PNG 예측자 행 길이가 맞지 않습니다".into());
    }
    let mut out = Vec::with_capacity(data.len() / stride * columns);
    let mut prev = vec![0u8; columns];
    for row in data.chunks(stride) {
        let (filter, src) = (row[0], &row[1..]);
        let mut cur = vec![0u8; columns];
        for i in 0..columns {
            let left = if i > 0 { cur[i - 1] } else { 0 };
            let up = prev[i];
            let up_left = if i > 0 { prev[i - 1] } else { 0 };
            cur[i] = match filter {
                0 => src[i],
                1 => src[i].wrapping_add(left),
                2 => src[i].wrapping_add(up),
                3 => src[i].wrapping_add(((left as u16 + up as u16) / 2) as u8),
                4 => src[i].wrapping_add(paeth(left, up, up_left)),
                _ => return Err(format!("PNG 예측자 필터 {filter} 는 올바르지 않습니다")),
            };
        }
        out.extend_from_slice(&cur);
        prev = cur;
    }
    Ok(out)
}

/// PNG Paeth 예측 값입니다.
fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let p = a as i16 + b as i16 - c as i16;
    let (pa, pb, pc) = (
        (p - a as i16).abs(),
        (p - b as i16).abs(),
        (p - c as i16).abs(),
    );
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

/// 원본 파일의 끝 구조를 읽어 증분 저장에 필요한 성질을 돌려줍니다.
///
/// `startxref` 가 교차 참조 구간을 가리키지 않으면 오류입니다. PDFium 은 이런 파일을 복구(재구성)해
/// 열고, 그 상태의 증분 출력은 원본 사슬과 이어지지 않으므로 호출자는 전체 저장으로 넘어갑니다.
pub(crate) fn probe(file: &File, len: u64) -> Result<SourceInfo, String> {
    let startxref = last_startxref(file, len)?;
    let section = load_section(file, len, startxref)?;
    let kind = match section.section {
        Section::Table(_) => XrefKind::Table,
        Section::Stream { .. } => XrefKind::Stream,
    };
    let last = read_at(file, len, len.saturating_sub(1), 1).map_err(|e| e.to_string())?;
    let head = read_at(file, len, 0, 1024).map_err(|e| e.to_string())?;
    Ok(SourceInfo {
        len,
        startxref,
        kind,
        ends_with_eol: matches!(last.first(), Some(b'\n' | b'\r')),
        encrypted: section.encrypted,
        hybrid: section.hybrid,
        linearized: head.windows(11).any(|w| w == b"/Linearized"),
    })
}

/// 원본 파일의 교차 참조 사슬입니다. 새 구간부터 차례로 보관합니다.
pub(crate) struct OriginalXref {
    sections: Vec<Section>,
}

impl OriginalXref {
    /// `startxref` 부터 `/Prev` 사슬을 따라 모든 구간을 읽습니다. 하나라도 읽지 못하면 실패합니다.
    pub(crate) fn load(file: &File, len: u64, startxref: u64) -> Result<Self, String> {
        let mut sections = Vec::new();
        let mut next = Some(startxref);
        let mut seen = std::collections::HashSet::new();
        while let Some(offset) = next {
            if !seen.insert(offset) || sections.len() >= MAX_SECTIONS {
                return Err("xref /Prev 사슬이 순환하거나 너무 깁니다".into());
            }
            let loaded = load_section(file, len, offset)?;
            if loaded.hybrid {
                return Err("혼합형(/XRefStm) 구간은 따라가지 않습니다".into());
            }
            next = loaded.prev;
            sections.push(loaded.section);
        }
        Ok(Self { sections })
    }

    /// 객체 번호의 가장 최근 위치를 찾습니다. 일반 객체(형식 1)로 쓰여 있으면 (오프셋, 세대)입니다.
    ///
    /// 가장 새 구간에서 해제됐거나, 객체 스트림 안에 있거나, 어느 구간에도 없으면 `None` 입니다.
    pub(crate) fn lookup(&self, file: &File, len: u64, num: u32) -> Option<(u64, u16)> {
        let num = u64::from(num);
        for section in &self.sections {
            match section {
                Section::Table(subsections) => {
                    let Some(sub) = subsections
                        .iter()
                        .rev()
                        .find(|s| num >= s.first && num < s.first + s.count)
                    else {
                        continue;
                    };
                    let entry =
                        read_at(file, len, sub.entries_at + (num - sub.first) * 20, 20).ok()?;
                    if !is_table_entry(&entry) {
                        return None;
                    }
                    if entry[17] != b'n' {
                        return None;
                    }
                    let offset = std::str::from_utf8(&entry[..10]).ok()?.parse().ok()?;
                    let generation = std::str::from_utf8(&entry[11..16]).ok()?.parse().ok()?;
                    return Some((offset, generation));
                }
                Section::Stream {
                    widths,
                    index,
                    rows,
                } => {
                    let row_len: usize = widths.iter().sum();
                    let mut row_index = 0u64;
                    let mut found = None;
                    for &(first, count) in index {
                        if num >= first && num < first + count {
                            found = Some(row_index + (num - first));
                            break;
                        }
                        row_index += count;
                    }
                    let Some(row) = found else { continue };
                    let start = usize::try_from(row).ok()?.checked_mul(row_len)?;
                    let fields = rows.get(start..start + row_len)?;
                    let (kind, rest) = fields.split_at(widths[0]);
                    let (field2, field3) = rest.split_at(widths[1]);
                    // /W 의 첫 폭이 0 이면 형식은 기본값 1 입니다.
                    let kind = if widths[0] == 0 { 1 } else { be_uint(kind) };
                    return (kind == 1).then(|| (be_uint(field2), be_uint(field3) as u16));
                }
            }
        }
        None
    }
}

/// 빅엔디언 부호 없는 정수를 읽습니다.
fn be_uint(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0u64, |acc, &b| (acc << 8) | u64::from(b))
}

/// 마지막 구간 검사 결과입니다(시험에서 읽습니다).
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub(crate) struct SectionCheck {
    /// 구간의 형식입니다.
    pub(crate) kind: XrefKind,
    /// 사용 중 항목 수입니다.
    pub(crate) in_use: usize,
    /// 실제로 오프셋을 확인한 항목 수입니다(표본 검사면 `in_use` 보다 작습니다).
    pub(crate) checked: usize,
}

/// 파일의 마지막 교차 참조 구간을 검사합니다.
///
/// - 파일 끝 `startxref` 가 `expected_startxref`(주어진 경우)와 같아야 합니다.
/// - `/Prev` 가 `expected_prev` 와 같아야 합니다(`None` 이면 없어야 합니다).
/// - `/Root` 가 있어야 하고 `/Size` 가 가장 큰 객체 번호보다 커야 합니다.
/// - 사용 중 항목의 오프셋이 같은 번호·세대의 `N G obj` 를 가리켜야 합니다. 항목이 `sample_limit`
///   보다 많으면 고르게 고른 `sample_limit` 개만 확인합니다(전체 저장 결과용).
pub(crate) fn validate_last_section(
    file: &File,
    len: u64,
    expected_startxref: Option<u64>,
    expected_prev: Option<u64>,
    sample_limit: usize,
) -> Result<SectionCheck, String> {
    let startxref = last_startxref(file, len)?;
    if let Some(expected) = expected_startxref
        && startxref != expected
    {
        return Err(format!(
            "startxref {startxref} 가 기대값 {expected} 와 다릅니다"
        ));
    }
    let loaded = load_section(file, len, startxref)?;
    if loaded.prev != expected_prev {
        return Err(format!(
            "/Prev {:?} 가 기대값 {expected_prev:?} 와 다릅니다",
            loaded.prev
        ));
    }
    if !loaded.root {
        return Err("마지막 구간 trailer 에 /Root 가 없습니다".into());
    }
    let (kind, entries) = match &loaded.section {
        Section::Table(subsections) => (XrefKind::Table, table_entries(file, len, subsections)?),
        Section::Stream {
            widths,
            index,
            rows,
        } => (XrefKind::Stream, stream_entries(widths, index, rows)?),
    };
    let max_num = entries.iter().map(|e| e.0).max().unwrap_or(0);
    match loaded.size {
        Some(size) if size > max_num => {}
        other => {
            return Err(format!(
                "/Size {other:?} 가 최대 객체 번호 {max_num} 이하입니다"
            ));
        }
    }
    let picks: Vec<usize> = if entries.len() <= sample_limit {
        (0..entries.len()).collect()
    } else {
        let step = entries.len() as f64 / sample_limit as f64;
        let mut picks: Vec<usize> = (0..sample_limit)
            .map(|i| (i as f64 * step) as usize)
            .collect();
        picks.push(entries.len() - 1);
        picks
    };
    for &i in &picks {
        let (num, offset, generation) = entries[i];
        if offset > startxref {
            return Err(format!(
                "객체 {num} 의 오프셋 {offset} 이 xref 구간 뒤에 있습니다"
            ));
        }
        let head = read_at(file, len, offset, 48).map_err(|e| e.to_string())?;
        match lex::object_header(&head, 0) {
            Some((n, g, _)) if u64::from(n) == num && g == generation => {}
            _ => {
                return Err(format!(
                    "객체 {num} 의 오프셋 {offset} 이 '{num} {generation} obj' 를 가리키지 않습니다"
                ));
            }
        }
    }
    Ok(SectionCheck {
        kind,
        in_use: entries.len(),
        checked: picks.len(),
    })
}

/// 표 구간의 사용 중 항목을 (번호, 오프셋, 세대)로 모읍니다.
fn table_entries(
    file: &File,
    len: u64,
    subsections: &[Subsection],
) -> Result<Vec<(u64, u64, u16)>, String> {
    let mut out = Vec::new();
    for sub in subsections {
        let bytes = read_at(file, len, sub.entries_at, (sub.count * 20) as usize)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 != sub.count * 20 {
            return Err("xref 표가 파일 끝을 넘습니다".into());
        }
        for (i, entry) in bytes.chunks(20).enumerate() {
            if !is_table_entry(entry) {
                return Err(format!(
                    "xref 항목 {} 의 형식이 올바르지 않습니다",
                    sub.first + i as u64
                ));
            }
            if entry[17] == b'n' {
                let offset = std::str::from_utf8(&entry[..10]).unwrap().parse().unwrap();
                let generation = std::str::from_utf8(&entry[11..16])
                    .unwrap()
                    .parse()
                    .unwrap();
                out.push((sub.first + i as u64, offset, generation));
            }
        }
    }
    Ok(out)
}

/// 스트림 구간의 형식 1 항목을 (번호, 오프셋, 세대)로 모읍니다.
fn stream_entries(
    widths: &[usize; 3],
    index: &[(u64, u64)],
    rows: &[u8],
) -> Result<Vec<(u64, u64, u16)>, String> {
    let row_len: usize = widths.iter().sum();
    let total: u64 = index.iter().map(|(_, count)| count).sum();
    if row_len == 0 || rows.len() as u64 != total * row_len as u64 {
        return Err("xref 스트림 행 수가 /Index 와 맞지 않습니다".into());
    }
    let mut out = Vec::new();
    let mut row = 0usize;
    for &(first, count) in index {
        for k in 0..count {
            let fields = &rows[row * row_len..(row + 1) * row_len];
            let (kind, rest) = fields.split_at(widths[0]);
            let (field2, field3) = rest.split_at(widths[1]);
            let kind = if widths[0] == 0 { 1 } else { be_uint(kind) };
            if kind == 1 {
                out.push((first + k, be_uint(field2), be_uint(field3) as u16));
            }
            row += 1;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PNG Up 예측자를 푼 결과가 원래 행과 같습니다.
    #[test]
    fn png_up_predictor_roundtrip() {
        let rows: [[u8; 3]; 3] = [[1, 0, 16], [1, 0, 200], [2, 1, 5]];
        let mut encoded = Vec::new();
        let mut prev = [0u8; 3];
        for row in rows {
            encoded.push(2);
            for i in 0..3 {
                encoded.push(row[i].wrapping_sub(prev[i]));
            }
            prev = row;
        }
        let decoded = png_unpredict(&encoded, 3).unwrap();
        assert_eq!(decoded, rows.concat());
    }

    /// 20바이트 xref 항목 형식을 구분합니다.
    #[test]
    fn table_entry_format() {
        assert!(is_table_entry(b"0000000015 00000 n \n"));
        assert!(is_table_entry(b"0000000000 65535 f\r\n"));
        assert!(!is_table_entry(b"000000015 00000 n \n "));
    }
}
