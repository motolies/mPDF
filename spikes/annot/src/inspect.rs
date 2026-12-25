//! lopdf 로 저장된 PDF 의 주석 딕셔너리를 그대로 읽어 JSON 으로 만듭니다.
//! PDFium·PDFKit 이 감추는 /AP 유무, 외형 스트림 리소스(글꼴 등)를 확인하는 용도입니다.

use lopdf::{Dictionary, Document, Object};
use serde_json::{json, Map, Value};

/// PDF 의 모든 쪽 주석을 원시 딕셔너리 기준으로 요약합니다.
pub fn inspect(path: &str) -> Value {
    let doc = match Document::load(path) {
        Ok(d) => d,
        Err(e) => return json!({ "file": path, "error": e.to_string() }),
    };
    let mut pages = vec![];
    for (no, page_id) in doc.get_pages() {
        let annots = page_annots(&doc, page_id)
            .into_iter()
            .map(|(id, d)| summarize(&doc, id, &d))
            .collect::<Vec<_>>();
        pages.push(json!({ "page": no - 1, "annotations": annots }));
    }
    json!({ "file": path, "bytes": std::fs::metadata(path).map(|m| m.len()).unwrap_or(0), "pages": pages })
}

/// 쪽의 /Annots 배열을 (객체 번호, 딕셔너리) 목록으로 풉니다.
pub fn page_annots(doc: &Document, page_id: lopdf::ObjectId) -> Vec<(Option<lopdf::ObjectId>, Dictionary)> {
    let Ok(page) = doc.get_dictionary(page_id) else { return vec![] };
    let Ok(annots) = page.get(b"Annots") else { return vec![] };
    let arr = match annots {
        Object::Reference(r) => doc.get_object(*r).and_then(|o| o.as_array()).cloned().unwrap_or_default(),
        Object::Array(a) => a.clone(),
        _ => vec![],
    };
    arr.iter()
        .filter_map(|o| match o {
            Object::Reference(r) => doc.get_dictionary(*r).ok().map(|d| (Some(*r), d.clone())),
            Object::Dictionary(d) => Some((None, d.clone())),
            _ => None,
        })
        .collect()
}

/// 주석 딕셔너리 하나를 사람이 읽을 수 있는 JSON 으로 요약합니다.
fn summarize(doc: &Document, id: Option<lopdf::ObjectId>, d: &Dictionary) -> Value {
    let mut m = Map::new();
    m.insert("obj".into(), json!(id.map(|(n, g)| format!("{n} {g} R"))));
    m.insert("keys".into(), json!(d.iter().map(|(k, _)| String::from_utf8_lossy(k).to_string()).collect::<Vec<_>>()));
    for k in ["Subtype", "NM", "MPDFKind", "Rect", "C", "IC", "CA", "Border", "BS", "DA", "DS", "Contents", "M", "T", "L", "LE", "IT", "F", "Name"] {
        if let Ok(v) = d.get(k.as_bytes()) {
            m.insert(k.into(), to_json(doc, v, 2));
        }
    }
    if let Ok(q) = d.get(b"QuadPoints").and_then(|o| o.as_array()) {
        m.insert("QuadPointsLen".into(), json!(q.len()));
    }
    if let Ok(q) = d.get(b"InkList").and_then(|o| o.as_array()) {
        m.insert("InkListLen".into(), json!(q.len()));
    }
    m.insert("AP".into(), ap_summary(doc, d));
    Value::Object(m)
}

/// /AP /N 외형 스트림의 존재, BBox, 리소스, 글꼴 정보를 요약합니다.
fn ap_summary(doc: &Document, d: &Dictionary) -> Value {
    let Ok(ap) = d.get(b"AP").and_then(|o| deref(doc, o).as_dict()) else { return json!({ "present": false }) };
    let Ok(n) = ap.get(b"N") else { return json!({ "present": true, "N": null }) };
    let Ok(stream) = deref(doc, n).as_stream() else { return json!({ "present": true, "N": "not-a-stream" }) };
    let content = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
    let res = stream.dict.get(b"Resources").map(|r| deref(doc, r));
    let mut fonts = vec![];
    if let Ok(Object::Dictionary(rd)) = res {
        if let Ok(fd) = rd.get(b"Font").map(|f| deref(doc, f)).and_then(|f| f.as_dict()) {
            for (name, fref) in fd.iter() {
                if let Ok(font) = deref(doc, fref).as_dict() {
                    fonts.push(json!({
                        "res": String::from_utf8_lossy(name),
                        "Subtype": font.get(b"Subtype").ok().map(|o| to_json(doc, o, 0)),
                        "BaseFont": font.get(b"BaseFont").ok().map(|o| to_json(doc, o, 0)),
                        "Encoding": font.get(b"Encoding").ok().map(|o| to_json(doc, o, 0)),
                        "embedded": font_is_embedded(doc, font),
                    }));
                }
            }
        }
    }
    let head = String::from_utf8_lossy(&content[..content.len().min(160)]).to_string();
    json!({
        "present": true,
        "BBox": stream.dict.get(b"BBox").ok().map(|o| to_json(doc, o, 1)),
        "Matrix": stream.dict.get(b"Matrix").ok().map(|o| to_json(doc, o, 1)),
        "resourceKeys": match res { Ok(Object::Dictionary(rd)) => json!(rd.iter().map(|(k, _)| String::from_utf8_lossy(k).to_string()).collect::<Vec<_>>()), _ => json!(null) },
        "fonts": fonts,
        "contentLen": content.len(),
        "contentHead": head,
    })
}

/// Type0 이면 하위 CIDFont 까지 따라가 FontFile* 이 있는지 확인합니다.
fn font_is_embedded(doc: &Document, font: &Dictionary) -> bool {
    let has_file = |fd: &Dictionary| {
        fd.get(b"FontDescriptor")
            .map(|o| deref(doc, o))
            .and_then(|o| o.as_dict())
            .map(|desc| desc.has(b"FontFile") || desc.has(b"FontFile2") || desc.has(b"FontFile3"))
            .unwrap_or(false)
    };
    if has_file(font) {
        return true;
    }
    if let Ok(arr) = font.get(b"DescendantFonts").map(|o| deref(doc, o)).and_then(|o| o.as_array()) {
        return arr.iter().any(|f| deref(doc, f).as_dict().map(has_file).unwrap_or(false));
    }
    false
}

/// 참조이면 한 번 따라갑니다.
pub fn deref<'a>(doc: &'a Document, o: &'a Object) -> &'a Object {
    match o {
        Object::Reference(r) => doc.get_object(*r).unwrap_or(o),
        _ => o,
    }
}

/// PDF 객체를 JSON 으로 바꿉니다. depth 만큼 참조를 따라갑니다.
pub fn to_json(doc: &Document, o: &Object, depth: u32) -> Value {
    match o {
        Object::Null => Value::Null,
        Object::Boolean(b) => json!(b),
        Object::Integer(i) => json!(i),
        Object::Real(r) => json!((*r as f64 * 1000.0).round() / 1000.0),
        Object::Name(n) => json!(format!("/{}", String::from_utf8_lossy(n))),
        Object::String(..) => json!(lopdf::decode_text_string(o).unwrap_or_else(|_| "<binary>".into())),
        Object::Array(a) => json!(a.iter().map(|x| to_json(doc, x, depth)).collect::<Vec<_>>()),
        Object::Dictionary(d) => {
            let mut m = Map::new();
            for (k, v) in d.iter() {
                m.insert(String::from_utf8_lossy(k).to_string(), to_json(doc, v, depth.saturating_sub(1)));
            }
            Value::Object(m)
        }
        Object::Stream(s) => json!({ "stream": s.content.len() }),
        Object::Reference(r) => {
            if depth == 0 {
                json!(format!("{} {} R", r.0, r.1))
            } else {
                doc.get_object(*r).map(|x| to_json(doc, x, depth - 1)).unwrap_or(Value::Null)
            }
        }
    }
}

/// 보존 비교용 지문입니다. /P(쪽 참조)·/Popup·/Parent 를 빼고 값과 외형 스트림 바이트를 풀어서 직렬화합니다.
pub fn fingerprint(doc: &Document, d: &Dictionary) -> Value {
    let mut m = Map::new();
    for (k, v) in d.iter() {
        let key = String::from_utf8_lossy(k).to_string();
        if matches!(key.as_str(), "P" | "Popup" | "Parent" | "IRT") {
            continue;
        }
        m.insert(key, deep(doc, v, 6));
    }
    Value::Object(m)
}

/// 참조를 끝까지 풀고 스트림은 해제한 내용의 길이·앞부분으로 바꿉니다.
fn deep(doc: &Document, o: &Object, depth: u32) -> Value {
    if depth == 0 {
        return json!("<depth>");
    }
    match o {
        Object::Reference(r) => doc.get_object(*r).map(|x| deep(doc, x, depth - 1)).unwrap_or(Value::Null),
        Object::Array(a) => json!(a.iter().map(|x| deep(doc, x, depth - 1)).collect::<Vec<_>>()),
        Object::Dictionary(d) => {
            let mut m = Map::new();
            for (k, v) in d.iter() {
                m.insert(String::from_utf8_lossy(k).to_string(), deep(doc, v, depth - 1));
            }
            Value::Object(m)
        }
        Object::Stream(s) => {
            let c = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
            let mut dict = Map::new();
            for (k, v) in s.dict.iter() {
                if k.as_slice() == b"Length" || k.as_slice() == b"Filter" {
                    continue;
                }
                dict.insert(String::from_utf8_lossy(k).to_string(), deep(doc, v, depth - 1));
            }
            json!({ "dict": dict, "len": c.len(), "sum": c.iter().map(|&b| b as u64).sum::<u64>() })
        }
        other => to_json(doc, other, 0),
    }
}
