//! PDFium 증분 출력에서 원본 뒤 구간(증분 구간)을 해석하고 다시 씁니다.
//!
//! PDFium(8179)의 `FPDF_INCREMENTAL` 출력은 원본 전체 + 증분 구간입니다. 증분 구간에는
//! 변경된 객체만이 아니라 메모리에 올라온 객체가 모두 들어갑니다(M0 저장 스파이크).
//! 원본이 xref 스트림 문서이면 PDFium 은 `/Type /XRef` 와 `endobj` 가 빠진 xref 스트림을 써서
//! PDFKit 이 파일을 열지 못합니다(M2 확인). 그래서 객체 본문은 PDFium 이 쓴 바이트를 그대로 두고,
//! 교차 참조 구간(표 또는 스트림)과 trailer 는 이 모듈이 규격대로 다시 씁니다.

use std::collections::HashSet;
use std::fmt::Write as _;
use std::ops::Range;

use super::lex::{self, Dict};
use super::xref::XrefKind;

/// 증분 구간 안의 객체 하나입니다.
#[derive(Debug, Clone)]
pub(crate) struct DeltaObject {
    pub(crate) num: u32,
    pub(crate) generation: u16,
    /// `N G obj` 부터 `endobj` 끝까지의 구간입니다.
    pub(crate) span: Range<usize>,
    /// 스트림이면 사전 구간입니다.
    pub(crate) stream_dict: Option<Range<usize>>,
    /// 스트림이면 데이터 구간입니다.
    pub(crate) stream_data: Option<Range<usize>>,
}

/// 해석한 증분 구간입니다.
#[derive(Debug)]
pub(crate) struct ParsedDelta {
    pub(crate) objects: Vec<DeltaObject>,
    /// PDFium 이 쓴 교차 참조 형식입니다.
    pub(crate) kind: XrefKind,
    /// trailer 사전(표) 또는 xref 스트림 사전(스트림)의 구간입니다.
    trailer: Range<usize>,
    /// xref 스트림 객체 번호입니다(스트림 형식일 때).
    xref_stream_num: Option<u32>,
}

/// 증분 구간을 해석합니다. 형식이 예상과 다르면 오류이며, 호출자는 전체 저장으로 넘어갑니다.
pub(crate) fn parse(delta: &[u8]) -> Result<ParsedDelta, String> {
    let mut objects = Vec::new();
    let mut pos = 0usize;
    loop {
        pos = lex::skip_ws(delta, pos);
        if pos >= delta.len() {
            return Err("증분 구간이 교차 참조 없이 끝났습니다".into());
        }
        if let Some(after) = lex::keyword(delta, pos, b"xref") {
            let trailer_kw =
                find(delta, b"trailer", after).ok_or("증분 구간에 trailer 가 없습니다")?;
            let dict =
                Dict::parse(delta, trailer_kw + 7).ok_or("증분 trailer 사전을 읽지 못했습니다")?;
            expect_tail(delta, dict.span.end)?;
            return Ok(ParsedDelta {
                objects,
                kind: XrefKind::Table,
                trailer: dict.span,
                xref_stream_num: None,
            });
        }
        let start = pos;
        let (num, generation, after_header) = lex::object_header(delta, pos)
            .ok_or(format!("증분 구간 {pos} 위치에 객체 머리가 없습니다"))?;
        let value =
            lex::value(delta, after_header).ok_or(format!("객체 {num} 의 값을 읽지 못했습니다"))?;
        if lex::keyword(delta, value.end, b"stream").is_some() {
            let dict = Dict::parse(delta, value.start)
                .ok_or(format!("객체 {num} 의 스트림 사전을 읽지 못했습니다"))?;
            let length = dict
                .int(b"Length")
                .and_then(|v| usize::try_from(v).ok())
                .ok_or(format!("객체 {num} 의 /Length 가 직접 정수가 아닙니다"))?;
            let data_start =
                lex::stream_data_start(delta, value.end).ok_or("stream 머리를 읽지 못했습니다")?;
            let data_end = data_start
                .checked_add(length)
                .filter(|end| *end <= delta.len())
                .ok_or(format!("객체 {num} 의 스트림이 증분 구간 끝을 넘습니다"))?;
            let after_stream = lex::keyword(delta, data_end, b"endstream")
                .ok_or(format!("객체 {num} 뒤에 endstream 이 없습니다"))?;
            let is_xref_stream = dict.get(b"W").is_some() && dict.get(b"Root").is_some();
            if is_xref_stream {
                // PDFium 의 xref 스트림입니다. endobj 가 있을 수도, 없을 수도 있습니다.
                let after = lex::keyword(delta, after_stream, b"endobj").unwrap_or(after_stream);
                expect_tail(delta, after)?;
                return Ok(ParsedDelta {
                    objects,
                    kind: XrefKind::Stream,
                    trailer: dict.span,
                    xref_stream_num: Some(num),
                });
            }
            let end = lex::keyword(delta, after_stream, b"endobj")
                .ok_or(format!("객체 {num} 뒤에 endobj 가 없습니다"))?;
            objects.push(DeltaObject {
                num,
                generation,
                span: start..end,
                stream_dict: Some(dict.span),
                stream_data: Some(data_start..data_end),
            });
            pos = end;
        } else {
            let end = lex::keyword(delta, value.end, b"endobj")
                .ok_or(format!("객체 {num} 뒤에 endobj 가 없습니다"))?;
            objects.push(DeltaObject {
                num,
                generation,
                span: start..end,
                stream_dict: None,
                stream_data: None,
            });
            pos = end;
        }
    }
}

/// `from` 이후에서 처음 나오는 `needle` 위치를 찾습니다.
fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    hay.get(from..)?
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}

/// 교차 참조 뒤가 `startxref 숫자 %%EOF` 로 끝나는지 확인합니다.
fn expect_tail(delta: &[u8], pos: usize) -> Result<(), String> {
    let after =
        lex::keyword(delta, pos, b"startxref").ok_or("증분 구간 끝에 startxref 가 없습니다")?;
    let (_, after_value) = lex::uint(delta, after).ok_or("증분 startxref 값을 읽지 못했습니다")?;
    // %%EOF 는 주석 문법이라 skip_ws 로 건너뛰면 안 되므로 공백만 건너뜁니다.
    let mut at = after_value;
    while at < delta.len() && lex::is_ws(delta[at]) {
        at += 1;
    }
    if !delta[at..].starts_with(b"%%EOF") {
        return Err("증분 구간이 %%EOF 로 끝나지 않습니다".into());
    }
    Ok(())
}

impl ParsedDelta {
    /// trailer(또는 xref 스트림 사전)의 `/Prev` 값입니다. 없으면 PDFium 이 원본을 복구해 연 것입니다.
    pub(crate) fn prev(&self, delta: &[u8]) -> Option<u64> {
        Dict::parse(delta, self.trailer.start)?
            .int(b"Prev")
            .and_then(|v| u64::try_from(v).ok())
    }

    /// 사전 키 이름 집합을 비교하는 등 축소 판단에 쓸 스트림 사전을 돌려줍니다.
    pub(crate) fn stream_dict<'a>(
        &self,
        delta: &'a [u8],
        object: &DeltaObject,
    ) -> Option<Dict<'a>> {
        Dict::parse(delta, object.stream_dict.as_ref()?.start)
    }

    /// `drop` 에 든 객체를 빼고, 교차 참조 구간과 trailer 를 새로 쓴 증분 구간을 만듭니다.
    ///
    /// `base` 는 새 구간이 놓일 파일 위치(원본 길이)이고, `lead_eol` 이면 원본이 줄바꿈으로 끝나지 않아
    /// 맨 앞에 줄바꿈을 넣습니다. 객체 본문은 PDFium 이 쓴 바이트를 그대로 복사합니다.
    pub(crate) fn rebuild(
        &self,
        delta: &[u8],
        base: u64,
        lead_eol: bool,
        drop: &HashSet<u32>,
    ) -> Result<Rebuilt, String> {
        let mut out = Vec::with_capacity(delta.len() + 256);
        if lead_eol {
            out.push(b'\n');
        }
        let mut entries: Vec<(u32, u16, u64)> = Vec::with_capacity(self.objects.len() + 1);
        let mut dropped = 0u64;
        for object in &self.objects {
            if drop.contains(&object.num) {
                dropped += (object.span.end - object.span.start) as u64;
                continue;
            }
            entries.push((object.num, object.generation, base + out.len() as u64));
            out.extend_from_slice(&delta[object.span.clone()]);
            out.push(b'\n');
        }
        let trailer = Dict::parse(delta, self.trailer.start)
            .ok_or("증분 trailer 사전을 다시 읽지 못했습니다")?;
        let xref_at = base + out.len() as u64;
        match self.kind {
            XrefKind::Table => write_table(
                &mut out,
                &mut entries,
                &delta[self.trailer.clone()],
                xref_at,
            ),
            XrefKind::Stream => {
                let num = self.xref_stream_num.ok_or("xref 스트림 번호가 없습니다")?;
                write_stream(&mut out, &mut entries, &trailer, num, xref_at)?
            }
        }
        Ok(Rebuilt {
            bytes: out,
            xref_at,
            dropped,
        })
    }
}

/// 다시 쓴 증분 구간입니다.
#[derive(Debug)]
pub(crate) struct Rebuilt {
    pub(crate) bytes: Vec<u8>,
    /// 새 교차 참조 구간의 파일 위치(= 파일 끝 startxref)입니다.
    pub(crate) xref_at: u64,
    /// 뺀 객체의 바이트 수입니다.
    pub(crate) dropped: u64,
}

/// 고전 xref 표와 trailer 를 씁니다. trailer 는 PDFium 이 쓴 사전을 그대로 씁니다.
fn write_table(out: &mut Vec<u8>, entries: &mut [(u32, u16, u64)], trailer: &[u8], xref_at: u64) {
    entries.sort_unstable_by_key(|e| e.0);
    let mut text = String::from("xref\n0 1\n0000000000 65535 f\r\n");
    for group in runs(entries) {
        let _ = writeln!(text, "{} {}", group[0].0, group.len());
        for (_, generation, offset) in group {
            let _ = write!(text, "{offset:010} {generation:05} n\r\n");
        }
    }
    text.push_str("trailer\n");
    out.extend_from_slice(text.as_bytes());
    out.extend_from_slice(trailer);
    out.extend_from_slice(format!("\nstartxref\n{xref_at}\n%%EOF\n").as_bytes());
}

/// 규격에 맞는 xref 스트림(`/Type /XRef`, 자기 항목 포함, 압축 없음)과 `endobj` 를 씁니다.
///
/// PDFium 의 사전에서 교차 참조 고유 키를 뺀 trailer 키(`/Root`, `/Info`, `/ID`, `/Encrypt`, `/Prev` 등)를
/// 그대로 옮깁니다. xref 스트림은 암호화하지 않습니다(규격 7.5.8.2).
fn write_stream(
    out: &mut Vec<u8>,
    entries: &mut Vec<(u32, u16, u64)>,
    pdfium_dict: &Dict<'_>,
    num: u32,
    xref_at: u64,
) -> Result<(), String> {
    if entries.iter().any(|e| e.0 == num) {
        return Err(format!("xref 스트림 번호 {num} 가 다른 객체와 겹칩니다"));
    }
    entries.push((num, 0, xref_at));
    entries.sort_unstable_by_key(|e| e.0);
    let max_offset = entries.iter().map(|e| e.2).max().unwrap_or(0);
    let width = if max_offset <= u64::from(u32::MAX) {
        4
    } else {
        8
    };
    let mut rows = Vec::with_capacity(entries.len() * (3 + width));
    for (_, generation, offset) in entries.iter() {
        rows.push(1u8);
        rows.extend_from_slice(&offset.to_be_bytes()[8 - width..]);
        rows.extend_from_slice(&generation.to_be_bytes());
    }
    let mut index = String::new();
    for group in runs(entries) {
        let _ = write!(index, "{} {} ", group[0].0, group.len());
    }
    let size = pdfium_dict
        .int(b"Size")
        .and_then(|v| u64::try_from(v).ok())
        .unwrap_or(0)
        .max(u64::from(num) + 1);
    let mut dict = Vec::new();
    dict.extend_from_slice(b"<</Type/XRef");
    for (key, value) in &pdfium_dict.entries {
        if matches!(
            *key,
            b"Type" | b"W" | b"Index" | b"Length" | b"Filter" | b"DecodeParms" | b"Size"
        ) {
            continue;
        }
        dict.push(b'/');
        dict.extend_from_slice(key);
        dict.push(b' ');
        dict.extend_from_slice(value);
    }
    dict.extend_from_slice(
        format!(
            "/Size {size}/W[1 {width} 2]/Index[{}]/Length {}>>",
            index.trim_end(),
            rows.len()
        )
        .as_bytes(),
    );
    out.extend_from_slice(format!("{num} 0 obj\n").as_bytes());
    out.extend_from_slice(&dict);
    out.extend_from_slice(b"\nstream\n");
    out.extend_from_slice(&rows);
    out.extend_from_slice(format!("\nendstream\nendobj\nstartxref\n{xref_at}\n%%EOF\n").as_bytes());
    Ok(())
}

/// 객체 번호가 연속인 항목끼리 묶습니다(정렬된 입력).
fn runs(entries: &[(u32, u16, u64)]) -> Vec<&[(u32, u16, u64)]> {
    let mut groups = Vec::new();
    let mut start = 0;
    for i in 1..=entries.len() {
        if i == entries.len() || entries[i].0 != entries[i - 1].0 + 1 {
            if start < i {
                groups.push(&entries[start..i]);
            }
            start = i;
        }
    }
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PDFium 이 쓰는 형태의 고전 표 증분 구간을 해석하고, 한 객체를 빼고 다시 씁니다.
    #[test]
    fn parses_and_rebuilds_table_delta() {
        let delta = b"1 0 obj\r\n<</Type/Catalog/Pages 2 0 R>>\r\nendobj\r\n\
            6 0 obj\r\n<</Subtype/Image/Length 4>>stream\r\nABCD\r\nendstream\r\nendobj\r\n\
            9 0 obj\r\n<</Type/Annot>>\r\nendobj\r\n\
            xref\r\n0 2\r\n0000000000 65535 f\r\n0000001000 00000 n\r\n\
            trailer\r\n<</Root 1 0 R /Size 10/Prev 900>>\r\nstartxref\r\n1200\r\n%%EOF\r\n";
        let parsed = parse(delta).unwrap();
        assert_eq!(parsed.kind, XrefKind::Table);
        assert_eq!(
            parsed.objects.iter().map(|o| o.num).collect::<Vec<_>>(),
            vec![1, 6, 9]
        );
        assert_eq!(parsed.prev(delta), Some(900));
        let image = &parsed.objects[1];
        assert_eq!(&delta[image.stream_data.clone().unwrap()], b"ABCD");
        let rebuilt = parsed
            .rebuild(delta, 1000, true, &HashSet::from([6]))
            .unwrap();
        let text = String::from_utf8_lossy(&rebuilt.bytes);
        assert!(text.starts_with("\n1 0 obj"));
        assert!(!text.contains("6 0 obj"));
        assert!(text.contains("1 1\n0000001001 00000 n\r\n"));
        assert!(text.ends_with(&format!("startxref\n{}\n%%EOF\n", rebuilt.xref_at)));
    }

    /// PDFium 의 xref 스트림(형식 키·endobj 누락)을 규격대로 다시 씁니다.
    #[test]
    fn rewrites_pdfium_xref_stream() {
        let delta = b"4 0 obj\r\n<</Type/Page>>\r\nendobj\r\n\
            28 0 obj <</Root 1 0 R /Size 29/Prev 16154/ID[<AA><BB>]/W[0 4 1]/Index[4 1]/Length 5>>stream\r\n\
            \x00\x00\x40\x4a\x00\r\nendstream\r\nstartxref\r\n28301\r\n%%EOF\r\n";
        let parsed = parse(delta).unwrap();
        assert_eq!(parsed.kind, XrefKind::Stream);
        assert_eq!(parsed.prev(delta), Some(16154));
        let rebuilt = parsed.rebuild(delta, 500, false, &HashSet::new()).unwrap();
        let text = String::from_utf8_lossy(&rebuilt.bytes);
        assert!(text.contains("28 0 obj\n<</Type/XRef/Root 1 0 R/Prev 16154/ID [<AA><BB>]/Size 29/W[1 4 2]/Index[4 1 28 1]"));
        assert!(text.contains("endstream\nendobj\nstartxref\n"));
    }
}
