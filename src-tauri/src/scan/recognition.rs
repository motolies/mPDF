use super::*;
use mpdf_core::types::Bitmap;
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Default)]
struct Reading {
    #[serde(default)]
    words: Vec<OcrWord>,
    #[serde(default)]
    confidence: Vec<f32>,
    #[serde(default)]
    lines: Option<Vec<Line>>,
}
#[derive(Serialize, Deserialize)]
struct Line {
    id: String,
    text: String,
    words: Vec<OcrWord>,
    bounds: [f32; 4],
    confidence: f32,
    split: bool,
    retry: Option<String>,
    automatic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    edit: Option<Correction>,
}
#[derive(Serialize, Deserialize, Clone)]
struct Correction {
    text: Option<String>,
    checked: bool,
    #[serde(default)]
    original: bool,
}
type Edits = HashMap<String, Correction>;

/// 구문 기호가 섞인 코드와 정상적인 키워드 뒤의 공백은 자동 수정하지 않습니다.
fn candidate(words: &[OcrWord]) -> Option<(String, String)> {
    words.windows(2).find_map(|pair| {
        let (a, b) = (&pair[0], &pair[1]);
        let first = a.text.as_str();
        let second = b.text.split(|c: char| !c.is_ascii_alphabetic()).next()?;
        if first.len() < 2
            || second.len() < 2
            || !first.bytes().all(|c| c.is_ascii_lowercase())
            || !second.bytes().all(|c| c.is_ascii_lowercase())
            || matches!(
                first,
                "var"
                    | "let"
                    | "const"
                    | "new"
                    | "return"
                    | "function"
                    | "class"
                    | "typeof"
                    | "if"
                    | "else"
                    | "for"
                    | "in"
                    | "of"
                    | "this"
                    | "throw"
                    | "import"
                    | "export"
            )
            || b.text[second.len()..].starts_with(|c: char| c.is_ascii())
        {
            return None;
        }
        let unit = (a.right - a.left) / first.len() as f32;
        if b.left - a.right > unit * 0.45 || (a.top - b.top).abs() > (a.bottom - a.top) * 0.4 {
            return None;
        }
        Some((format!("{first} {second}"), format!("{first}{second}")))
    })
}
fn read_bitmap(bitmap: &Bitmap, area: [f32; 4]) -> Result<Reading> {
    let [l, t, r, b] = area;
    let mut lines = vec![];
    for line in crate::ocr::scan_lines(bitmap).map_err(|e| e.message)? {
        if line.words.is_empty() {
            continue;
        }
        let mut words = line.words;
        let mut bounds = [1f32, 1., 0., 0.];
        for w in &mut words {
            w.left = l + w.left * (r - l);
            w.right = l + w.right * (r - l);
            w.top = t + w.top * (b - t);
            w.bottom = t + w.bottom * (b - t);
            bounds = [
                bounds[0].min(w.left),
                bounds[1].min(w.top),
                bounds[2].max(w.right),
                bounds[3].max(w.bottom),
            ];
        }
        let split = candidate(&words).is_some();
        lines.push(Line {
            id: key(&(&line.text, bounds))?,
            text: line.text,
            words,
            bounds,
            confidence: line.confidence,
            split,
            retry: None,
            automatic: None,
            edit: None,
        });
    }
    Ok(Reading {
        lines: Some(lines),
        ..Default::default()
    })
}
impl Line {
    fn priority(&self) -> bool {
        self.edit.is_none()
            && (self.confidence < 0.5
                || (self.automatic.is_none()
                    && (self.split || self.retry.as_ref().is_some_and(|v| v != &self.text))))
    }
    fn output(&self) -> Vec<OcrWord> {
        if self.edit.as_ref().is_some_and(|e| e.original) {
            return crate::ocr::spaced(&self.words, &self.text);
        }
        let Some(text) = self
            .edit
            .as_ref()
            .and_then(|v| v.text.as_ref())
            .or(self.automatic.as_ref())
        else {
            return crate::ocr::spaced(&self.words, &self.text);
        };
        if text.trim().is_empty() {
            return vec![];
        }
        let tokens: Vec<_> = text.split_whitespace().collect();
        if tokens.len() + 1 == self.words.len() {
            for i in 0..tokens.len() {
                let mut words = self.words.clone();
                let second = words.remove(i + 1);
                words[i].text.push_str(&second.text);
                words[i].right = second.right;
                if words
                    .iter()
                    .map(|w| w.text.as_str())
                    .eq(tokens.iter().copied())
                {
                    return crate::ocr::spaced(&words, text);
                }
            }
        }
        if tokens.len() == self.words.len() {
            let mut words = self.words.clone();
            for (w, token) in words.iter_mut().zip(tokens) {
                w.text = token.into()
            }
            return crate::ocr::spaced(&words, text);
        }
        let [left, top, right, bottom] = self.bounds;
        vec![OcrWord {
            text: text.clone(),
            left,
            top,
            right,
            bottom,
        }]
    }
}
impl Reading {
    fn summary(&self) -> Value {
        let Some(lines) = &self.lines else {
            return Value::Null;
        };
        let n = |test: fn(&Line) -> bool| lines.iter().filter(|l| test(l)).count();
        json!({
            "total":lines.len(),
            "priority":n(Line::priority),
            "low":n(|l|l.edit.is_none() && l.confidence<0.65),
            "split":n(|l|l.edit.is_none() && l.split && l.automatic.is_none()),
            "modified":n(|l|l.edit.as_ref().is_some_and(|v|v.text.is_some())),
            "checked":n(|l|l.edit.as_ref().is_some_and(|v|v.checked))
        })
    }
}

/// 250dpi 구형 결과는 원래 키로 읽기만 하고 상세 결과와 사용자 수정은 독립적으로 보관합니다.
struct Cache {
    raw: PathBuf,
    legacy: PathBuf,
    edits: PathBuf,
}
impl Cache {
    fn new(dir: &Path, o: &Output, s: &Sheet) -> Result<Self> {
        // 해상도의 출처 표시만 바뀌어도 이전 인식 결과와 수정 내용을 그대로 찾습니다.
        let mut source = s.source.clone();
        source.estimated = None;
        let base = key(&(
            &source,
            &s.placement,
            s.region,
            &o.ocr,
            o.paper,
            "vision-250-v2",
        ))?;
        let id = key(&(&s.id, &base, o.dpi.max(300), "lines-v1"))?;
        Ok(Self {
            raw: dir.join("lines").join(&id),
            legacy: dir.join("ocr").join(base),
            edits: dir.join("edits").join(id),
        })
    }
    fn load(&self, legacy: bool) -> Result<Option<Reading>> {
        if self.raw.try_exists()? {
            return Ok(Some(serde_json::from_slice(&fs::read(&self.raw)?)?));
        }
        if legacy && self.legacy.try_exists()? {
            return Ok(Some(serde_json::from_slice(&fs::read(&self.legacy)?)?));
        }
        Ok(None)
    }
    fn edits(&self) -> Result<Edits> {
        if !self.edits.try_exists()? {
            return Ok(Edits::new());
        }
        Ok(serde_json::from_slice(&fs::read(&self.edits)?)?)
    }
}
fn area(o: &Output, s: &Sheet) -> Result<[f32; 4]> {
    let a = if o.ocr == "region" {
        s.region.ok_or("인식 영역이 없습니다")?
    } else {
        [0., 0., 1., 1.]
    };
    let [l, t, r, b] = a;
    if !(l >= 0. && l < r && r <= 1. && t >= 0. && t < b && b <= 1.) {
        return Err("인식 영역을 확인하세요".into());
    }
    Ok(a)
}
fn render(im: &DynamicImage, o: &Output, s: &Sheet, a: [f32; 4], dpi: u32) -> Bitmap {
    let bmp = scan::raster::render(
        im,
        o.paper,
        s.placement.matrix,
        s.placement.clip,
        a,
        dpi as f64,
    );
    Bitmap {
        width: bmp.width(),
        height: bmp.height(),
        rgba: bmp.into_raw(),
    }
}
fn recognize(e: &Engine, doc: Option<u32>, i: usize, s: &Sheet, o: &Output) -> Result<Reading> {
    let a = area(o, s)?;
    let dpi = match o.dpi {
        0 | 300 => 300,
        400 => 400,
        _ => return Err("OCR 해상도 오류".into()),
    };
    if let Some(doc) = doc {
        let Some(mut bitmap) = e.render_scan_page(doc, i as u32, dpi, o.ocr != "missing")? else {
            return Ok(Reading {
                lines: Some(vec![]),
                ..Default::default()
            });
        };
        if o.ocr == "region" {
            let [l, t, r, b] = a;
            for (n, p) in bitmap.rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let x = (n % bitmap.width as usize) as f32 / bitmap.width as f32;
                let y = (n / bitmap.width as usize) as f32 / bitmap.height as f32;
                if x < l || x > r || y < t || y > b {
                    p.fill(255)
                }
            }
        }
        read_bitmap(&bitmap, [0., 0., 1., 1.])
    } else {
        s.source
            .process(|im| read_bitmap(&render(&im, o, s, a, dpi), a))
    }
}
/// 원본에서 한 줄만 다시 그려 인식합니다.
fn line_area(line: &Line) -> [f32; 4] {
    let [l, t, r, b] = line.bounds;
    let pad = (b - t) * 0.2;
    [
        (l - 0.005).max(0.),
        (t - pad).max(0.),
        (r + 0.005).min(1.),
        (b + pad).min(1.),
    ]
}
fn retry(bitmap: &Bitmap) -> Result<String> {
    Ok(crate::ocr::scan_lines(bitmap)
        .map_err(|e| e.message)?
        .into_iter()
        .map(|v| v.text)
        .collect::<Vec<_>>()
        .join(" "))
}
/// 문서 안에서 반복되는 단어와 재판독한 줄 전체가 모두 일치할 때만 공백을 합칩니다.
fn check_splits(
    reading: &mut Reading,
    vocab: &HashMap<String, usize>,
    o: &Output,
    s: &Sheet,
) -> Result<bool> {
    let mut changed = false;
    for line in reading
        .lines
        .iter_mut()
        .flatten()
        .filter(|l| l.split && l.retry.is_none())
    {
        let Some((from, to)) = candidate(&line.words) else {
            continue;
        };
        if vocab.get(&to).copied().unwrap_or(0) < 2 {
            // 근거가 약한 단어는 합치지 않고, 간격이 유독 좁은 후보만 남깁니다.
            if !vocab.contains_key(&to)
                && !line.words.windows(2).any(|w| {
                    let unit = (w[0].right - w[0].left) / w[0].text.chars().count().max(1) as f32;
                    w[1].left - w[0].right < unit * 0.16 && from.starts_with(&w[0].text)
                })
            {
                line.split = false;
                changed = true;
            }
            continue;
        }
        if s.source.pdf
            || line
                .text
                .contains(['"', '\'', '`', '_', '=', '(', ')', ';'])
        {
            continue;
        }
        let result = s
            .source
            .process(|im| retry(&render(&im, o, s, line_area(line), 400)))?;
        if result == line.text.replacen(&from, &to, 1) && result != line.text {
            line.automatic = Some(result.clone());
        }
        line.retry = Some(result);
        changed = true;
    }
    Ok(changed)
}
pub(super) fn recognize_all(
    e: &Engine,
    doc: Option<u32>,
    o: &Output,
    dir: &Path,
    t: &Task,
) -> Result<Vec<(u32, Vec<OcrWord>)>> {
    let pool = rayon_pool(o.workers)?;
    let mut readings = pool.install(|| {
        o.sheets
            .par_iter()
            .enumerate()
            .map(|(i, s)| -> Result<_> {
                t.check()?;
                let cache = Cache::new(dir, o, s)?;
                let skipped =
                    s.source.path.as_os_str().is_empty() || o.ocr == "region" && s.region.is_none();
                let (reading, new) = if skipped {
                    (Reading::default(), false)
                } else if let Some(old) = cache.load(o.dpi == 0)? {
                    (old, false)
                } else if o.corrected {
                    return Err(format!("{}쪽을 다시 인식하세요", i + 1).into());
                } else {
                    let reading = recognize(e, doc, i, s, o)
                        .map_err(|err| format!("{}쪽 인식 실패 · {err}", i + 1))?;
                    scan::save(&cache.raw, &reading)?;
                    (reading, true)
                };
                t.tick();
                t.ocr_done.fetch_add(1, Ordering::Relaxed);
                Ok((reading, cache, new))
            })
            .collect::<Result<Vec<_>>>()
    })?;
    let mut vocab = HashMap::new();
    for (reading, _, _) in &readings {
        for word in reading
            .lines
            .iter()
            .flatten()
            .flat_map(|l| &l.words)
            .chain(&reading.words)
        {
            for token in word
                .text
                .split(|c: char| !c.is_ascii_alphabetic())
                .filter(|s| s.len() >= 4)
            {
                *vocab.entry(token.to_owned()).or_default() += 1;
            }
        }
    }
    #[cfg(test)]
    let retries = Instant::now();
    let result = pool.install(|| {
        readings
            .par_iter_mut()
            .enumerate()
            .map(|(i, (reading, cache, new))| -> Result<_> {
                t.check()?;
                if *new && check_splits(reading, &vocab, o, &o.sheets[i])? {
                    scan::save(&cache.raw, reading)?
                }
                let Some(lines) = &mut reading.lines else {
                    if reading.confidence.iter().any(|&c| c < 0.5) {
                        t.uncertain.lock().unwrap().push(i)
                    }
                    return Ok((i as u32, std::mem::take(&mut reading.words)));
                };
                let edits = cache.edits()?;
                for line in lines.iter_mut() {
                    line.edit = edits.get(&line.id).cloned()
                }
                if lines.iter().any(Line::priority) {
                    t.uncertain.lock().unwrap().push(i)
                }
                let words = lines.iter().flat_map(Line::output).collect();
                t.summaries.lock().unwrap().insert(i, reading.summary());
                Ok((i as u32, words))
            })
            .collect()
    });
    #[cfg(test)]
    if std::env::var_os("MPDF_SCAN_IMAGES").is_some() {
        eprintln!(
            "영문 재인식 및 글자층 준비 {:.3}s",
            retries.elapsed().as_secs_f64()
        );
    }
    result
}
/// 기존 PDF는 출력과 같은 변환 및 기존 글자 마스크를 거친 뒤 해당 쪽만 인식합니다.
fn with_doc<T>(
    e: &Engine,
    dir: &Path,
    t: &Task,
    o: &Output,
    i: usize,
    f: impl FnOnce(Option<u32>) -> Result<T>,
) -> Result<T> {
    if !o.sheets[i].source.pdf {
        return f(None);
    }
    let temp = tempfile::tempdir_in(dir)?;
    let path = temp.path().join("source.pdf");
    super::output::base_pdf(e, o, &path, t)?;
    let session = open(e, &path)?;
    f(Some(session.1))
}
pub(super) fn review(e: &Engine, dir: &Path, t: &Task, action: &str, data: Value) -> Result<Value> {
    let o: Output = serde_json::from_value(data.clone())?;
    if o.paper.iter().any(|x| !(1.0..=14400.).contains(x)) {
        return Err("용지 크기를 확인하세요".into());
    }
    let i = data["index"].as_u64().unwrap_or(0) as usize;
    let s = o.sheets.get(i).ok_or("쪽 번호 오류")?;
    if s.source.path.as_os_str().is_empty() || o.ocr == "skip" {
        return Err("인식 대상이 아닙니다".into());
    }
    s.source.check()?;
    let cache = Cache::new(dir, &o, s)?;
    let mut edits = cache.edits()?;
    let mut reading = if action == "retryPage" {
        if !edits.is_empty() {
            return Err("수정하거나 확인한 줄이 있습니다. 줄별 재인식을 사용하세요.".into());
        }
        let result = with_doc(e, dir, t, &o, i, |doc| recognize(e, doc, i, s, &o))?;
        scan::save(&cache.raw, &result)?;
        result
    } else {
        let Some(result) = cache.load(false)? else {
            if action != "reading" {
                return Err("이 쪽을 다시 인식하세요".into());
            }
            return Ok(Value::Null);
        };
        result
    };
    let lines = reading.lines.as_mut().ok_or("이 쪽을 다시 인식하세요")?;
    if matches!(action, "editLine" | "retryLine") {
        let line = lines
            .iter_mut()
            .find(|l| data["line"] == l.id)
            .ok_or("글줄을 다시 선택하세요")?;
        if action == "editLine" {
            if data["edit"].is_null() {
                if line.automatic.is_some() {
                    edits.insert(
                        line.id.clone(),
                        Correction {
                            text: None,
                            checked: false,
                            original: true,
                        },
                    );
                } else {
                    edits.remove(&line.id);
                }
            } else {
                let edit: Correction = serde_json::from_value(data["edit"].clone())?;
                if edit
                    .text
                    .as_ref()
                    .is_some_and(|v| v.chars().any(char::is_control))
                {
                    return Err("한 줄씩 입력하세요".into());
                }
                edits.insert(line.id.clone(), edit);
            }
            scan::save(&cache.edits, &edits)?;
        } else {
            let a = line_area(line);
            let result = with_doc(e, dir, t, &o, i, |doc| {
                if let Some(doc) = doc {
                    let bmp = e
                        .render_scan_page(doc, i as u32, 400, o.ocr != "missing")?
                        .ok_or("인식할 영역이 없습니다")?;
                    let [l, top, r, b] = a;
                    let (w, h) = (bmp.width, bmp.height);
                    let mut img = RgbaImage::from_raw(w, h, bmp.rgba).ok_or("PDF 그림 오류")?;
                    let crop = image::imageops::crop(
                        &mut img,
                        (l * w as f32) as u32,
                        (top * h as f32) as u32,
                        ((r - l) * w as f32).ceil() as u32,
                        ((b - top) * h as f32).ceil() as u32,
                    )
                    .to_image();
                    retry(&Bitmap {
                        width: crop.width(),
                        height: crop.height(),
                        rgba: crop.into_raw(),
                    })
                } else {
                    s.source.process(|im| retry(&render(&im, &o, s, a, 400)))
                }
            })?;
            line.retry = Some(result);
            scan::save(&cache.raw, &reading)?;
        }
    }
    for line in reading.lines.iter_mut().flatten() {
        line.edit = edits.get(&line.id).cloned()
    }
    Ok(json!({"lines":reading.lines,"summary":reading.summary()}))
}

#[cfg(test)]
/// 다른 쪽과 기존 형식의 파일은 수정하지 않고 별도 파일에서 사용자의 교정을 복원합니다.
#[cfg(target_os = "macos")]
pub(crate) fn persisted_corrections_and_legacy_output(e: &Engine) -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = tempfile::tempdir_in(root.join("../target/tmp"))?;

    let path = dir.path().join("source.jpg");
    image::RgbImage::from_pixel(300, 400, image::Rgb([255; 3])).save(&path)?;
    let source = metadata(&path)?.remove(0);
    let sheet = |id: &str| Sheet {
        id: id.into(),
        source: source.clone(),
        placement: Placement {
            matrix: [150., 0., 0., 200., 0., 0.],
            clip: [0., 0., 150., 200.],
        },
        limit: 0,
        region: None,
    };
    let target = dir.path().join("corrected.pdf");
    let mut o = Output {
        paper: [150., 200.],
        sheets: vec![sheet("a"), sheet("b")],
        quality: 90,
        ocr: "auto".into(),
        workers: 2,
        dpi: 0,
        corrected: true,
        target: Some(target.clone()),
    };
    let project = dir.path().join("project");
    let cache = Cache::new(&project, &o, &o.sheets[0])?;
    let original = json!({"words":[{"text":"legacy","left":0.1,"top":0.2,"right":0.7,"bottom":0.3}],"confidence":[0.6]});
    scan::save(&cache.legacy, &original)?;
    let old = fs::read(&cache.legacy)?;
    let mut data = json!({"paper":o.paper,"sheets":o.sheets,"ocr":"auto","quality":90,"index":0,"line":"line"});
    let invoke =
        |action: &str, data: &Value| review(e, &project, &Task::new(), action, data.clone());
    assert!(invoke("reading", &data)?.is_null());
    let raw = json!({"lines":[{"id":"line","text":"인식 원본","confidence":0.4,"bounds":[0.1,0.2,0.7,0.3],"words":[
            {"text":"인식","left":0.1,"top":0.2,"right":0.37,"bottom":0.3},
            {"text":"원본","left":0.4,"top":0.2,"right":0.7,"bottom":0.3}],"split":false}]});
    scan::save(&cache.raw, &raw)?;
    assert_eq!(invoke("reading", &data)?["summary"]["priority"], 1);
    data["edit"] = json!({"text":"한글 공백","checked":false});
    invoke("editLine", &data)?;
    let result = invoke("reading", &data)?;
    assert_eq!(result["lines"][0]["edit"]["text"], "한글 공백");
    assert_eq!(result["summary"]["priority"], 0);
    assert_eq!(result["summary"]["modified"], 1);
    assert!(invoke("retryPage", &data).is_err());
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&cache.raw)?)?,
        raw
    );
    o.sheets.reverse();
    export(e, o, &project, &Task::new())?;
    let doc = open(e, &target)?;
    for (i, text) in [(0, "legacy"), (1, "한글 공백")] {
        let hits = e.search(doc.1, text, Default::default(), i, 1)?.hits;
        assert_eq!(hits.len(), 1);
        assert!(!hits[0].rects.is_empty());
    }
    assert_eq!(fs::read(&cache.legacy)?, old);
    data["edit"] = Value::Null;
    assert_eq!(invoke("editLine", &data)?["summary"]["priority"], 1);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_candidates() {
        let word = |text: &str, left: f32| OcrWord {
            text: text.into(),
            left,
            right: left + 0.1,
            top: 0.1,
            bottom: 0.12,
        };
        for (a, b) in [
            ("var", "name"),
            ("new", "Date"),
            ("return", "value"),
            ("var1", "name"),
            ("a_b", "thing"),
        ] {
            assert!(candidate(&[word(a, 0.), word(b, 0.101)]).is_none())
        }
        assert_eq!(
            candidate(&[word("undef", 0.), word("ined로", 0.103)])
                .unwrap()
                .1,
            "undefined"
        );
        assert!(candidate(&[word("undef", 0.), word("ined", 0.16)]).is_none())
    }
}
