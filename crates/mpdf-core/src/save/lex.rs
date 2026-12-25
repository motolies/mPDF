//! 저장 모듈이 쓰는 최소 PDF 어휘 분석기입니다.
//!
//! 사전(`<< ... >>`)의 최상위 키와 값의 바이트 구간만 찾습니다. 값을 해석하지 않고 원문 구간을
//! 그대로 돌려주므로, PDFium 이 쓴 객체를 다시 쓰거나 원본 객체와 비교할 때 원문을 보존할 수 있습니다.
//! 문법이 어긋나면 `None` 을 돌려주고, 호출자는 그 문서를 증분 저장 대상에서 빼는 쪽으로 처리합니다.

use std::ops::Range;

/// PDF 공백 문자인지 확인합니다(NUL, HT, LF, FF, CR, SP).
pub(super) fn is_ws(byte: u8) -> bool {
    matches!(byte, 0 | 9 | 10 | 12 | 13 | 32)
}

/// PDF 구분 문자인지 확인합니다.
fn is_delim(byte: u8) -> bool {
    matches!(
        byte,
        b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
    )
}

/// 공백과 주석을 건너뛴 위치를 돌려줍니다.
pub(super) fn skip_ws(bytes: &[u8], mut pos: usize) -> usize {
    while pos < bytes.len() {
        if is_ws(bytes[pos]) {
            pos += 1;
        } else if bytes[pos] == b'%' {
            while pos < bytes.len() && bytes[pos] != b'\n' && bytes[pos] != b'\r' {
                pos += 1;
            }
        } else {
            break;
        }
    }
    pos
}

/// `pos` 에서 공백을 건너뛴 뒤 `keyword` 가 하나의 낱말로 나오면 그 끝 위치를 돌려줍니다.
pub(super) fn keyword(bytes: &[u8], pos: usize, keyword: &[u8]) -> Option<usize> {
    let pos = skip_ws(bytes, pos);
    let end = pos + keyword.len();
    if bytes.get(pos..end)? != keyword {
        return None;
    }
    match bytes.get(end) {
        Some(&next) if !is_ws(next) && !is_delim(next) => None,
        _ => Some(end),
    }
}

/// `pos` 에서 공백을 건너뛴 뒤 부호 없는 10진 정수를 읽어 (값, 끝 위치)를 돌려줍니다.
pub(super) fn uint(bytes: &[u8], pos: usize) -> Option<(u64, usize)> {
    let start = skip_ws(bytes, pos);
    let mut end = start;
    while end < bytes.len() && bytes[end].is_ascii_digit() {
        end += 1;
    }
    if end == start || end - start > 19 {
        return None;
    }
    let value = std::str::from_utf8(&bytes[start..end]).ok()?.parse().ok()?;
    Some((value, end))
}

/// `pos` 에서 시작하는 `N G obj` 머리를 읽어 (객체 번호, 세대 번호, 머리 끝 위치)를 돌려줍니다.
pub(super) fn object_header(bytes: &[u8], pos: usize) -> Option<(u32, u16, usize)> {
    let (num, after_num) = uint(bytes, pos)?;
    let (generation, after_gen) = uint(bytes, after_num)?;
    let end = keyword(bytes, after_gen, b"obj")?;
    Some((
        u32::try_from(num).ok()?,
        u16::try_from(generation).ok()?,
        end,
    ))
}

/// `pos` 에서 시작하는 직접 객체 하나(참조 `N G R` 포함)의 바이트 구간을 돌려줍니다.
pub(super) fn value(bytes: &[u8], pos: usize) -> Option<Range<usize>> {
    let start = skip_ws(bytes, pos);
    let end = value_end(bytes, start, 0)?;
    Some(start..end)
}

/// 값이 끝나는 위치를 찾습니다. 중첩이 지나치게 깊으면 실패합니다.
fn value_end(bytes: &[u8], start: usize, depth: usize) -> Option<usize> {
    if depth > 64 {
        return None;
    }
    let first = *bytes.get(start)?;
    match first {
        b'<' if bytes.get(start + 1) == Some(&b'<') => {
            let mut pos = start + 2;
            loop {
                pos = skip_ws(bytes, pos);
                if bytes.get(pos..pos + 2)? == b">>" {
                    return Some(pos + 2);
                }
                pos = value_end(bytes, pos, depth + 1)?;
            }
        }
        b'<' => {
            let close = bytes[start..].iter().position(|&b| b == b'>')?;
            Some(start + close + 1)
        }
        b'(' => literal_string_end(bytes, start),
        b'[' => {
            let mut pos = start + 1;
            loop {
                pos = skip_ws(bytes, pos);
                if *bytes.get(pos)? == b']' {
                    return Some(pos + 1);
                }
                pos = value_end(bytes, pos, depth + 1)?;
            }
        }
        b'/' => {
            let mut pos = start + 1;
            while pos < bytes.len() && !is_ws(bytes[pos]) && !is_delim(bytes[pos]) {
                pos += 1;
            }
            Some(pos)
        }
        b'0'..=b'9' | b'+' | b'-' | b'.' => {
            let mut pos = start + 1;
            while pos < bytes.len() && (bytes[pos].is_ascii_digit() || bytes[pos] == b'.') {
                pos += 1;
            }
            // 정수 두 개 뒤에 R 이 오면 간접 참조 하나로 봅니다.
            if first.is_ascii_digit()
                && let Some((_, after_gen)) = uint(bytes, pos)
                && pos < bytes.len()
                && is_ws(bytes[pos])
                && let Some(end) = keyword(bytes, after_gen, b"R")
            {
                return Some(end);
            }
            Some(pos)
        }
        b')' | b'>' | b']' | b'{' | b'}' => None,
        _ => {
            let mut pos = start;
            while pos < bytes.len() && !is_ws(bytes[pos]) && !is_delim(bytes[pos]) {
                pos += 1;
            }
            (pos > start).then_some(pos)
        }
    }
}

/// 괄호 문자열의 끝(닫는 괄호 다음)을 찾습니다. 역슬래시 이스케이프와 괄호 중첩을 따릅니다.
fn literal_string_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut pos = start;
    while pos < bytes.len() {
        match bytes[pos] {
            b'\\' => pos += 1,
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(pos + 1);
                }
            }
            _ => {}
        }
        pos += 1;
    }
    None
}

/// 사전 하나의 최상위 항목입니다. 키는 `/` 를 뺀 이름, 값은 원문 바이트입니다.
pub(super) struct Dict<'a> {
    pub(super) entries: Vec<(&'a [u8], &'a [u8])>,
    /// 사전 전체 구간(`<<` 부터 `>>` 까지)입니다.
    pub(super) span: Range<usize>,
}

impl<'a> Dict<'a> {
    /// `pos` 에서 공백을 건너뛴 뒤 사전 하나를 읽습니다.
    pub(super) fn parse(bytes: &'a [u8], pos: usize) -> Option<Self> {
        let start = skip_ws(bytes, pos);
        if bytes.get(start..start + 2)? != b"<<" {
            return None;
        }
        let mut entries = Vec::new();
        let mut cursor = start + 2;
        loop {
            cursor = skip_ws(bytes, cursor);
            if bytes.get(cursor..cursor + 2)? == b">>" {
                return Some(Self {
                    entries,
                    span: start..cursor + 2,
                });
            }
            if bytes[cursor] != b'/' {
                return None;
            }
            let key = value(bytes, cursor)?;
            let val = value(bytes, key.end)?;
            entries.push((&bytes[key.start + 1..key.end], &bytes[val.clone()]));
            cursor = val.end;
        }
    }

    /// 키의 원문 값을 돌려줍니다.
    pub(super) fn get(&self, key: &[u8]) -> Option<&'a [u8]> {
        self.entries
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| *v)
    }

    /// 키의 값이 직접 정수이면 돌려줍니다(간접 참조면 `None`).
    pub(super) fn int(&self, key: &[u8]) -> Option<i64> {
        let raw = self.get(key)?;
        std::str::from_utf8(raw).ok()?.trim().parse().ok()
    }

    /// 키의 값이 이름이면 `/` 를 뺀 이름을 돌려줍니다.
    pub(super) fn name(&self, key: &[u8]) -> Option<&'a [u8]> {
        let raw = self.get(key)?;
        raw.strip_prefix(b"/")
    }

    /// 키의 값이 정수 배열이면 돌려줍니다.
    pub(super) fn int_array(&self, key: &[u8]) -> Option<Vec<i64>> {
        int_array(self.get(key)?)
    }
}

/// 정수만 담은 배열 원문(`[1 2 3]`)을 해석합니다.
pub(super) fn int_array(raw: &[u8]) -> Option<Vec<i64>> {
    let inner = raw.strip_prefix(b"[")?.strip_suffix(b"]")?;
    std::str::from_utf8(inner)
        .ok()?
        .split(|c: char| c.is_ascii_whitespace() || c == '\0')
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().ok())
        .collect()
}

/// 스트림 머리(`stream` 낱말과 줄바꿈) 다음 위치를 돌려줍니다. 규격대로 CRLF 또는 LF 를 받습니다.
pub(super) fn stream_data_start(bytes: &[u8], after_dict: usize) -> Option<usize> {
    let mut pos = keyword(bytes, after_dict, b"stream")?;
    if bytes.get(pos) == Some(&b'\r') {
        pos += 1;
    }
    if bytes.get(pos) == Some(&b'\n') {
        pos += 1;
    }
    Some(pos)
}

/// 값 원문을 낱말 목록으로 나눕니다. 낱말 사이 공백의 양만 다른 두 값을 같게 보기 위한 것입니다.
///
/// 공백을 통째로 지우면 `[1 2]` 와 `[12]` 가 같아지므로 쓰지 않습니다. 괄호 문자열은 원문 그대로,
/// 16진 문자열은 안의 공백만 지운 원문을 한 낱말로 둡니다. 숫자 표기(`1` 과 `1.0`)는 맞추지 않으므로
/// 그런 차이는 다른 값으로 봅니다(안전 쪽). 문법이 어긋나면 `None` 입니다.
pub(super) fn tokens(raw: &[u8]) -> Option<Vec<Vec<u8>>> {
    let mut out = Vec::new();
    let mut pos = 0;
    loop {
        pos = skip_ws(raw, pos);
        let Some(&first) = raw.get(pos) else {
            return Some(out);
        };
        let end = match first {
            b'<' | b'>' if raw.get(pos + 1) == Some(&first) => pos + 2,
            b'[' | b']' | b'{' | b'}' => pos + 1,
            b'<' => {
                let close = pos + raw[pos..].iter().position(|&b| b == b'>')?;
                out.push(
                    raw[pos..=close]
                        .iter()
                        .copied()
                        .filter(|b| !is_ws(*b))
                        .collect(),
                );
                pos = close + 1;
                continue;
            }
            b'(' => literal_string_end(raw, pos)?,
            b')' | b'>' => return None,
            b'/' => {
                let mut end = pos + 1;
                while end < raw.len() && !is_ws(raw[end]) && !is_delim(raw[end]) {
                    end += 1;
                }
                end
            }
            _ => {
                let mut end = pos;
                while end < raw.len() && !is_ws(raw[end]) && !is_delim(raw[end]) {
                    end += 1;
                }
                end
            }
        };
        out.push(raw[pos..end].to_vec());
        pos = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 낱말 비교는 공백 양만 다른 값을 같게, 낱말 경계가 다른 값을 다르게 봅니다.
    #[test]
    fn token_comparison_respects_boundaries() {
        assert_eq!(tokens(b"[ 0 1 ]"), tokens(b"[0 1]"));
        assert_eq!(tokens(b"/A /B"), tokens(b"/A/B"));
        assert_eq!(tokens(b"5 0 R"), tokens(b"5  0\nR"));
        assert_eq!(tokens(b"<AB CD>"), tokens(b"<ABCD>"));
        assert_ne!(tokens(b"[1 2]"), tokens(b"[12]"));
        assert_ne!(tokens(b"(a b)"), tokens(b"(ab)"));
        assert_ne!(tokens(b"[1 2 3]"), tokens(b"[1 2]"));
        assert_eq!(
            tokens(b"<</K [1 2]>>"),
            Some(vec![
                b"<<".to_vec(),
                b"/K".to_vec(),
                b"[".to_vec(),
                b"1".to_vec(),
                b"2".to_vec(),
                b"]".to_vec(),
                b">>".to_vec()
            ])
        );
    }

    /// 중첩 사전·배열·문자열·참조가 섞인 사전의 최상위 항목을 정확히 나눕니다.
    #[test]
    fn parses_nested_dictionary() {
        let src = b"<< /Type/Page /Kids [1 0 R 2 0 R] /Res << /F << /F1 3 0 R >> >> \
                    /T (a\\) (b) c) /H <ABCD> /N 12 /R 7 0 R /Neg -3.5 >>rest";
        let dict = Dict::parse(src, 0).unwrap();
        assert_eq!(dict.name(b"Type"), Some(&b"Page"[..]));
        assert_eq!(dict.get(b"Kids"), Some(&b"[1 0 R 2 0 R]"[..]));
        assert_eq!(dict.get(b"T"), Some(&b"(a\\) (b) c)"[..]));
        assert_eq!(dict.get(b"H"), Some(&b"<ABCD>"[..]));
        assert_eq!(dict.int(b"N"), Some(12));
        assert_eq!(dict.int(b"R"), None);
        assert_eq!(dict.get(b"R"), Some(&b"7 0 R"[..]));
        assert_eq!(dict.get(b"Neg"), Some(&b"-3.5"[..]));
        assert_eq!(&src[dict.span.end..], b"rest");
    }

    /// 객체 머리와 스트림 시작 위치를 읽습니다.
    #[test]
    fn reads_object_header_and_stream_start() {
        let src = b"\r\n12 0 obj\r\n<</Length 3>>\r\nstream\r\nabc\r\nendstream";
        let (num, generation, end) = object_header(src, 0).unwrap();
        assert_eq!((num, generation), (12, 0));
        let dict = Dict::parse(src, end).unwrap();
        let data = stream_data_start(src, dict.span.end).unwrap();
        assert_eq!(&src[data..data + 3], b"abc");
        assert!(keyword(b"objx", 0, b"obj").is_none());
        assert_eq!(int_array(b"[1 4 2]"), Some(vec![1, 4, 2]));
    }
}
