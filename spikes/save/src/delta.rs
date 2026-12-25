//! PDFium 증분 구간(원본 뒤에 덧붙는 바이트) 분석·축소 실험.
//!
//! PDFium의 FPDF_INCREMENTAL은 변경된 객체만이 아니라 메모리에 읽어 들인 모든 객체를 다시 씁니다.
//! 주석을 단 쪽의 이미지 XObject까지 증분 구간에 들어가 저장마다 파일이 수백 KB씩 커집니다.
//! 여기서는 (1) 증분 구간의 객체를 종류별로 집계하고, (2) 원본에 이미 있던 이미지 XObject를
//! 빼고 xref를 다시 만든 축소 증분을 만들어 유효성을 확인합니다(주석 편집은 이미지 스트림을 바꾸지 않는다는 가정).

use serde_json::{json, Value};

/// 증분 구간 안의 객체 하나입니다.
pub struct Obj {
    pub num: u64,
    pub gen: u64,
    /// 증분 구간 안에서의 시작·끝(끝은 endobj 뒤 줄바꿈까지)
    pub start: usize,
    pub end: usize,
    pub kind: &'static str,
}

/// 바이트열에서 from 이후 처음 나타나는 needle 위치를 찾습니다.
fn find_from(h: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from >= h.len() {
        return None;
    }
    h[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

/// p부터 공백을 건너뛴 10진 정수와 다음 위치를 반환합니다.
fn uint_at(b: &[u8], mut p: usize) -> Option<(u64, usize)> {
    while p < b.len() && b[p].is_ascii_whitespace() {
        p += 1;
    }
    let s = p;
    while p < b.len() && b[p].is_ascii_digit() {
        p += 1;
    }
    (s < p).then(|| (std::str::from_utf8(&b[s..p]).unwrap().parse().unwrap(), p))
}

/// 객체 사전 문자열로 종류를 분류합니다.
fn classify(dict: &[u8], is_stream: bool) -> &'static str {
    let has = |k: &[u8]| dict.windows(k.len()).any(|w| w == k);
    if has(b"/Subtype/Image") || has(b"/Subtype /Image") {
        "image"
    } else if has(b"/Type/Annot") || has(b"/Type /Annot") {
        "annot"
    } else if has(b"/Type/Page") && !has(b"/Type/Pages") {
        "page"
    } else if has(b"/Subtype/Form") {
        "form_xobject"
    } else if has(b"/FontFile") || has(b"/Type/Font") || has(b"/Type/FontDescriptor") || has(b"/Length1") {
        "font"
    } else if is_stream {
        "other_stream"
    } else {
        "other"
    }
}

/// 증분 구간을 객체 목록과 trailer 사전으로 나눕니다. 스트림은 직접 값 /Length로 건너뜁니다.
pub fn parse(delta: &[u8]) -> Result<(Vec<Obj>, Vec<u8>), String> {
    let mut objs = Vec::new();
    let mut p = 0usize;
    loop {
        // 다음 토큰: "N G obj" 또는 "xref"
        while p < delta.len() && delta[p].is_ascii_whitespace() {
            p += 1;
        }
        if delta[p..].starts_with(b"xref") {
            break;
        }
        let start = p;
        let (num, q) = uint_at(delta, p).ok_or(format!("객체 번호 해석 실패 @{p}"))?;
        let (gen, q) = uint_at(delta, q).ok_or("세대 번호 해석 실패")?;
        let q = find_from(delta, b"obj", q).ok_or("obj 없음")? + 3;
        let endobj = find_from(delta, b"endobj", q).ok_or("endobj 없음")?;
        let stream_kw = find_from(delta, b"stream", q).filter(|&s| s < endobj);
        let (dict_end, end) = if let Some(s) = stream_kw {
            let dict = &delta[q..s];
            let li = find_from(dict, b"/Length", 0).ok_or("스트림 /Length 없음")?;
            let (len, _) = uint_at(dict, li + 7).ok_or("/Length 값이 직접 숫자가 아님")?;
            let mut d = s + 6;
            if delta[d] == b'\r' {
                d += 1;
            }
            if delta[d] == b'\n' {
                d += 1;
            }
            let e = find_from(delta, b"endobj", d + len as usize).ok_or("스트림 뒤 endobj 없음")?;
            (s, e + 6)
        } else {
            (endobj, endobj + 6)
        };
        let mut end = end;
        while end < delta.len() && (delta[end] == b'\r' || delta[end] == b'\n') {
            end += 1;
        }
        objs.push(Obj { num, gen, start, end, kind: classify(&delta[q..dict_end], stream_kw.is_some()) });
        p = end;
    }
    let t = find_from(delta, b"trailer", p).ok_or("trailer 없음")?;
    let ds = find_from(delta, b"<<", t).ok_or("trailer 사전 없음")?;
    let sx = find_from(delta, b"startxref", ds).ok_or("startxref 없음")?;
    let mut de = sx;
    while de > ds && delta[de - 1].is_ascii_whitespace() {
        de -= 1;
    }
    Ok((objs, delta[ds..de].to_vec()))
}

/// 객체 목록을 (새 객체 여부, 종류)별 개수·바이트로 집계합니다.
pub fn breakdown(objs: &[Obj], orig_size: u64) -> Value {
    let mut m = std::collections::BTreeMap::<String, (u64, u64)>::new();
    for o in objs {
        let key = format!("{}:{}", if o.num >= orig_size { "new" } else { "existing" }, o.kind);
        let e = m.entry(key).or_default();
        e.0 += 1;
        e.1 += (o.end - o.start) as u64;
    }
    json!(m.into_iter().map(|(k, (n, b))| (k, json!({"count": n, "bytes": b}))).collect::<serde_json::Map<_, _>>())
}

/// 원본에 이미 있던 이미지 XObject를 뺀 축소 증분 구간을 만듭니다.
///
/// base_offset은 축소 증분이 붙을 파일 위치(원본 길이 S)입니다. 남은 객체를 그대로 복사하고,
/// 그 위치로 xref 표를 새로 쓴 뒤 PDFium이 쓴 trailer 사전(/Size, /Prev, /Root, /ID)을 그대로 붙입니다.
pub fn filter_existing_images(delta: &[u8], objs: &[Obj], trailer: &[u8], orig_size: u64, base_offset: u64) -> (Vec<u8>, u64) {
    let mut out = Vec::with_capacity(delta.len() / 4);
    let mut entries: Vec<(u64, u64, u64)> = Vec::new(); // (번호, 세대, 오프셋)
    let mut dropped = 0u64;
    for o in objs {
        if o.num < orig_size && o.kind == "image" {
            dropped += (o.end - o.start) as u64;
            continue;
        }
        entries.push((o.num, o.gen, base_offset + out.len() as u64));
        out.extend_from_slice(&delta[o.start..o.end]);
    }
    entries.sort();
    let xref_pos = base_offset + out.len() as u64;
    out.extend_from_slice(b"xref\r\n0 1\r\n0000000000 65535 f\r\n");
    // 연속 번호끼리 하위 구간으로 묶음
    let mut i = 0;
    while i < entries.len() {
        let mut j = i;
        while j + 1 < entries.len() && entries[j + 1].0 == entries[j].0 + 1 {
            j += 1;
        }
        // 0번은 위에서 free 항목으로 이미 썼으므로 건너뜀
        out.extend_from_slice(format!("{} {}\r\n", entries[i].0, j - i + 1).as_bytes());
        for e in &entries[i..=j] {
            out.extend_from_slice(format!("{:010} {:05} n\r\n", e.2, e.1).as_bytes());
        }
        i = j + 1;
    }
    out.extend_from_slice(b"trailer\r\n");
    out.extend_from_slice(trailer);
    out.extend_from_slice(format!("\r\nstartxref\r\n{xref_pos}\r\n%%EOF\r\n").as_bytes());
    (out, dropped)
}
