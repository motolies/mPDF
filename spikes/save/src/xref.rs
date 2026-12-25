//! 파일 끝 구조 검사기: startxref에서 시작해 /Prev 사슬을 따라가며 고전 xref 표의
//! 사용 중 항목이 실제로 `N G obj`를 가리키는지 확인합니다. 증분 갱신이 올바르게 덧붙었는지,
//! 덧붙인 구간의 오프셋이 맞는지 판단하는 근거로 씁니다. xref 스트림은 다루지 않습니다.

use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::Path;

use serde_json::{json, Value};

/// 파일의 지정 위치에서 최대 n바이트를 읽습니다.
fn read_at(f: &File, off: u64, n: usize, flen: u64) -> Vec<u8> {
    let n = n.min(flen.saturating_sub(off) as usize);
    let mut buf = vec![0u8; n];
    let _ = f.read_exact_at(&mut buf, off);
    buf
}

/// 바이트열에서 마지막으로 나타나는 needle의 위치를 찾습니다.
fn rfind(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).rposition(|w| w == needle)
}

/// 바이트열에서 처음 나타나는 needle의 위치를 찾습니다.
fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// 위치 p부터 공백을 건너뛰고 10진 정수를 읽어 (값, 다음 위치)를 반환합니다.
fn parse_uint(b: &[u8], mut p: usize) -> Option<(u64, usize)> {
    while p < b.len() && b[p].is_ascii_whitespace() {
        p += 1;
    }
    let s = p;
    while p < b.len() && b[p].is_ascii_digit() {
        p += 1;
    }
    if s == p {
        return None;
    }
    std::str::from_utf8(&b[s..p]).ok()?.parse().ok().map(|v| (v, p))
}

/// trailer 사전 문자열에서 `/Key 숫자` 값을 찾습니다.
fn dict_uint(dict: &[u8], key: &[u8]) -> Option<u64> {
    let mut i = 0;
    while let Some(k) = find(&dict[i..], key) {
        let after = i + k + key.len();
        // /Prev 와 /PrevXYZ 같은 접두 일치를 피함
        if after < dict.len() && (dict[after].is_ascii_whitespace() || dict[after].is_ascii_digit()) {
            return parse_uint(dict, after).map(|(v, _)| v);
        }
        i = after;
    }
    None
}

/// 파일 끝 구조를 검사해 JSON 보고서를 반환합니다.
///
/// 확인 항목: 마지막 startxref 값, 각 xref 구간의 위치·/Prev·/Size·항목 수,
/// 사용 중 항목 중 오프셋이 `objnum gen obj`를 가리키지 않는 개수, `%%EOF` 개수.
pub fn validate(path: &Path) -> Value {
    let f = match File::open(path) {
        Ok(f) => f,
        Err(e) => return json!({"ok": false, "error": e.to_string()}),
    };
    let flen = f.metadata().map(|m| m.len()).unwrap_or(0);
    let tail = read_at(&f, flen.saturating_sub(4096), 4096, flen);
    let Some(sx) = rfind(&tail, b"startxref") else {
        return json!({"ok": false, "error": "startxref 없음"});
    };
    let Some((mut xoff, _)) = parse_uint(&tail, sx + 9) else {
        return json!({"ok": false, "error": "startxref 값 해석 실패"});
    };
    let last_startxref = xoff;
    let mut sections = Vec::new();
    let mut all_ok = true;
    let mut seen = std::collections::HashSet::new();
    while seen.insert(xoff) {
        // 'xref' 키워드 확인(앞 공백 허용)
        let head = read_at(&f, xoff, 64, flen);
        let skip_ws = head.iter().take_while(|c| c.is_ascii_whitespace()).count();
        if !head[skip_ws..].starts_with(b"xref") {
            all_ok = false;
            sections.push(json!({"offset": xoff, "ok": false, "error": "xref 키워드 없음(xref 스트림이거나 오프셋 오류)"}));
            break;
        }
        let mut p = xoff + skip_ws as u64 + 4;
        let (mut in_use, mut bad, mut free) = (0u64, 0u64, 0u64);
        let mut subsections = Vec::new();
        let mut bad_examples = Vec::new();
        // 하위 구간: "start count" 다음 20바이트 항목 count개
        loop {
            let hdr = read_at(&f, p, 64, flen);
            let Some((start, q)) = parse_uint(&hdr, 0) else { break };
            let Some((count, q2)) = parse_uint(&hdr, q) else { break };
            // 줄 끝까지 이동
            let mut e = q2;
            while e < hdr.len() && (hdr[e] == b' ' || hdr[e] == b'\r' || hdr[e] == b'\n') {
                e += 1;
            }
            let base = p + e as u64;
            let table = read_at(&f, base, (count * 20) as usize, flen);
            for i in 0..count as usize {
                let ent = &table[i * 20..i * 20 + 20];
                let Some((off, _)) = parse_uint(ent, 0) else { continue };
                let Some((gen, _)) = parse_uint(ent, 10) else { continue };
                if ent[17] == b'n' {
                    in_use += 1;
                    let objnum = start + i as u64;
                    let at = read_at(&f, off, 40, flen);
                    let expect = format!("{objnum} {gen} obj");
                    let w = at.iter().take_while(|c| c.is_ascii_whitespace()).count();
                    if !at[w..].starts_with(expect.as_bytes()) {
                        bad += 1;
                        if bad_examples.len() < 3 {
                            bad_examples.push(json!({"obj": objnum, "offset": off}));
                        }
                    }
                } else {
                    free += 1;
                }
            }
            subsections.push(json!([start, count]));
            p = base + count * 20;
        }
        // trailer 사전
        let tr = read_at(&f, p, 4096, flen);
        let tstart = find(&tr, b"trailer").unwrap_or(0);
        let tend = find(&tr[tstart..], b">>\n").or(find(&tr[tstart..], b">>")).map(|x| tstart + x + 2).unwrap_or(tr.len());
        let dict = &tr[tstart..tend];
        let prev = dict_uint(dict, b"/Prev");
        let size = dict_uint(dict, b"/Size");
        if bad > 0 {
            all_ok = false;
        }
        sections.push(json!({
            "offset": xoff,
            "subsections": subsections.len(),
            "in_use": in_use,
            "free": free,
            "bad_offsets": bad,
            "bad_examples": bad_examples,
            "prev": prev,
            "size": size,
            "trailer": String::from_utf8_lossy(dict).replace('\n', " ").chars().take(300).collect::<String>(),
        }));
        match prev {
            Some(pv) => xoff = pv,
            None => break,
        }
    }
    json!({
        "ok": all_ok,
        "file_len": flen,
        "startxref": last_startxref,
        "sections": sections,
    })
}

/// 파일 a의 앞 len 바이트가 파일 b의 앞 len 바이트와 같은지 8MB 단위로 비교합니다.
pub fn prefix_equal(a: &Path, b: &Path, len: u64) -> std::io::Result<bool> {
    let (fa, fb) = (File::open(a)?, File::open(b)?);
    if fa.metadata()?.len() < len || fb.metadata()?.len() < len {
        return Ok(false);
    }
    let chunk = 8u64 << 20;
    let (mut ba, mut bb) = (vec![0u8; chunk as usize], vec![0u8; chunk as usize]);
    let mut off = 0;
    while off < len {
        let n = chunk.min(len - off) as usize;
        fa.read_exact_at(&mut ba[..n], off)?;
        fb.read_exact_at(&mut bb[..n], off)?;
        if ba[..n] != bb[..n] {
            return Ok(false);
        }
        off += n as u64;
    }
    Ok(true)
}

/// 파일 전체에서 `%%EOF` 표식 개수를 셉니다(증분 갱신 횟수 + 1이 기대값).
pub fn count_eof(path: &Path) -> std::io::Result<usize> {
    let f = File::open(path)?;
    let flen = f.metadata()?.len();
    let chunk = 8u64 << 20;
    let mut buf = vec![0u8; chunk as usize + 5];
    let (mut off, mut n_eof) = (0u64, 0usize);
    while off < flen {
        let n = (chunk + 5).min(flen - off) as usize;
        f.read_exact_at(&mut buf[..n], off)?;
        let step = if off + (n as u64) < flen { chunk as usize } else { n };
        // 구간 경계 중복을 피하려고 시작 위치가 step 미만인 일치만 셉니다.
        n_eof += buf[..n].windows(5).enumerate().filter(|(i, w)| *i < step && *w == b"%%EOF").count();
        off += step as u64;
    }
    Ok(n_eof)
}
