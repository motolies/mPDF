use super::recognition::recognize_all;
use super::*;
fn encode_sheet(s: &Sheet, q: u8) -> Result<Option<Encoded>> {
    if s.source.path.as_os_str().is_empty() {
        return Ok(None);
    }
    encode(&s.source, s.limit, q).map(Some)
}
/// 원본 PDF의 기존 글자층과 상태를 보존하거나 인식 없는 이미지 PDF를 만듭니다.
pub(super) fn base_pdf(e: &Engine, o: &Output, path: &Path, t: &Task) -> Result<()> {
    let sheets = &o.sheets;

    if let Some(pdf) = sheets.iter().find(|s| s.source.pdf) {
        let source = &pdf.source.path;
        let session = open(e, source)?;
        e.ocr_source(session.1)?;
        let sizes = e.page_sizes(session.1)?;
        let unchanged = sizes.len() == sheets.len()
            && sheets.iter().enumerate().all(|(i, s)| {
                let size = sizes[i];
                s.source.frame == i
                    && s.source.path == *source
                    && (size.width as f64 - o.paper[0]).abs() < 0.001
                    && (size.height as f64 - o.paper[1]).abs() < 0.001
                    && s.placement
                        .matrix
                        .iter()
                        .zip([1., 0., 0., 1., 0., 0.])
                        .all(|(a, b)| (a - b).abs() < 1e-7)
                    && s.placement
                        .clip
                        .iter()
                        .zip([0., 0., o.paper[0], o.paper[1]])
                        .all(|(a, b)| (a - b).abs() < 0.001)
            });
        if unchanged {
            t.check()?;
            fs::copy(source, path)?;
            t.done.store(sheets.len(), Ordering::Relaxed);
            return Ok(());
        }
        let mut pages = vec![];
        for s in sheets {
            t.check()?;
            if &s.source.path != source {
                return Err("기존 PDF는 한 파일씩 작업하세요".into());
            }
            let info = e.page_info(session.1, s.source.frame as u32)?;
            let bb = info.crop_box;
            let (l, r, t, b) = (
                bb.left as f64,
                bb.right as f64,
                bb.top as f64,
                bb.bottom as f64,
            );
            let [u, v, w, z, dx, dy] = match info.rotation {
                90 => [0., -1., 1., 0., -b, r],
                180 => [-1., 0., 0., -1., r, t],
                270 => [0., 1., -1., 0., t, -l],
                _ => [1., 0., 0., 1., -l, -b],
            };
            let mut placement = s.placement.clone();
            let [a, b, c, d, e, f] = placement.matrix;
            placement.matrix = [
                a * u + c * v,
                b * u + d * v,
                a * w + c * z,
                b * w + d * z,
                a * dx + c * dy + e,
                b * dx + d * dy + f,
            ];
            pages.push((s.source.frame, placement));
        }
        scan_pdf::transform(source, path, o.paper, &pages)?;
        if let Some(mut state) = session.2.clone() {
            let new_page = |index: u32| {
                sheets
                    .iter()
                    .position(|s| s.source.frame == index as usize)
                    .map(|i| i as u32)
                    .ok_or("문서 상태의 쪽 번호 오류")
            };
            for mark in &mut state.bookmarks {
                mark.page = new_page(mark.page)?
            }
            state.book_page_start = state.book_page_start.map(new_page).transpose()?;
            if let Some(view) = state.view.as_mut() {
                let size = sizes
                    .get(view.page as usize)
                    .ok_or("읽던 쪽을 찾을 수 없습니다")?;
                view.page = new_page(view.page)?;
                let [_, b, _, d, _, f] = sheets[view.page as usize].placement.matrix;
                view.page_offset = (1.
                    - (size.width as f64 * 0.5 * b
                        + (1. - view.page_offset) * size.height as f64 * d
                        + f)
                        / o.paper[1])
                    .clamp(0., 1.);
            }
            let dest = open(e, path)?;
            e.set_doc_state(dest.1, state)?;
            e.save(dest.1)?;
        }
        t.done.store(sheets.len(), Ordering::Relaxed);
    } else {
        image_writer(o, path, t)?.finish()?;
    }
    Ok(())
}
/// 압축된 그림을 먼저 기록하고 글자층에 필요한 쪽 정보만 남깁니다.
fn image_writer(o: &Output, path: &Path, t: &Task) -> Result<Writer<std::io::BufWriter<fs::File>>> {
    let sheets = &o.sheets;
    let mut writer = Writer::new(
        std::io::BufWriter::new(fs::File::create_new(path)?),
        o.paper,
    )?;
    for group in sheets.chunks(4) {
        let results = POOL.install(|| {
            group
                .par_iter()
                .map(|s| {
                    t.check()?;
                    encode_sheet(s, o.quality)
                })
                .collect::<Vec<_>>()
        });
        for (s, r) in group.iter().zip(results) {
            t.check()?;
            let encoded = r.map_err(|err| format!("{} · {err}", s.source.path.display()))?;
            writer.push(
                &s.placement,
                encoded.as_ref().map(|im| Raster {
                    bytes: &im.data,
                    width: im.w,
                    height: im.h,
                    gray: im.gray,
                    lossless: im.lossless,
                }),
            )?;
            t.tick()
        }
    }
    Ok(writer)
}
/// 검증이 끝난 임시 파일만 같은 볼륨의 새 경로에 연결합니다.
pub(super) fn export(e: &Engine, o: Output, dir: &Path, t: &Task) -> Result<Value> {
    let n = o.sheets.len();
    if n == 0 || o.paper.iter().any(|x| !(1.0..=14400.).contains(x)) {
        return Err("용지 또는 쪽 수를 확인하세요".into());
    }
    for s in &o.sheets {
        s.source.check()?
    }
    let Some(target) = &o.target else {
        if o.sheets[0].source.pdf {
            return Ok(json!(o.sheets[0].source.bytes));
        }
        let samples = [0, n / 2, n - 1];
        let mut total = 0;
        for i in samples {
            t.check()?;
            if let Some(im) = encode_sheet(&o.sheets[i], o.quality)? {
                total += im.data.len()
            }
        }
        return Ok(json!(total * n / 3));
    };
    if !target.is_absolute() || target.try_exists()? || target.starts_with(dir) {
        return Err("기존 파일을 덮어쓸 수 없습니다. 새 경로를 선택하세요".into());
    }
    let temp = tempfile::Builder::new()
        .prefix(".mpdf-scan-")
        .tempdir_in(target.parent().ok_or("출력 폴더 오류")?)?;
    let mut output = temp.path().join("book.pdf");
    let direct = o.ocr != "skip" && !o.sheets.iter().any(|s| s.source.pdf);
    let mut recognized = vec![];
    let written = |words: &[(u32, Vec<OcrWord>)]| {
        words
            .iter()
            .filter(|(_, w)| !w.is_empty())
            .map(|(i, _)| *i)
            .collect::<Vec<_>>()
    };
    if direct {
        t.stage("이미지 압축 · 글자 인식", n * 2);
        let (writer, words) = std::thread::scope(|scope| -> Result<_> {
            let handle = scope.spawn(|| recognize_all(e, None, &o, dir, t));
            let writer = image_writer(&o, &output, t);
            if writer.is_err() {
                t.stop.store(true, Ordering::Release)
            }
            let words = handle.join().map_err(|_| "인식 작업 중 오류")?;
            Ok((writer?, words?))
        })?;
        recognized = written(&words);
        t.stage("글자층 기록", n);
        writer.finish_with_ocr(&words, || {
            t.check()?;
            t.tick();
            Ok(())
        })?;
    } else {
        t.stage("보정 · 압축 및 PDF 기록", n);
        base_pdf(e, &o, &output, t)?;
        if o.ocr != "skip" {
            let session = open(e, &output)?;
            let doc = session.1;
            let source = e.ocr_source(doc)?;
            t.stage("글자 인식", n);
            let words = recognize_all(e, Some(doc), &o, dir, t)?;
            recognized = written(&words);
            if !recognized.is_empty() {
                t.check()?;
                t.stage("글자층 기록", 1);
                output = temp.path().join("search.pdf");
                e.write_ocr_copy(doc, &output, words, t.stop.clone(), &source)?;
                t.tick();
            }
        }
    }
    t.stage("결과 검사", n);
    {
        let s = open(e, &output)?;
        let sizes = e.page_sizes(s.1)?;
        if sizes.len() != n {
            return Err("쪽 수가 일치하지 않습니다".into());
        }
        for (i, size) in sizes.iter().enumerate() {
            t.check()?;
            if (size.width as f64 - o.paper[0]).abs() > 0.01
                || (size.height as f64 - o.paper[1]).abs() > 0.01
            {
                return Err("용지 크기 오류".into());
            }
            if recognized.binary_search(&(i as u32)).is_ok()
                && !e.page_info(s.1, i as u32)?.has_text
            {
                return Err("글자층 검증 실패".into());
            }
            o.sheets[i].source.check()?;
            t.tick()
        }
    }
    t.check()?;
    fs::File::open(&output)?.sync_all()?;
    fs::hard_link(&output, target)?;
    Ok(
        json!({"path":target,"uncertain":*t.uncertain.lock().unwrap(),"summaries":*t.summaries.lock().unwrap()}),
    )
}
