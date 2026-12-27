use super::*;

pub(crate) fn verify_book(engine: &Engine, dir: &Path) -> Result<()> {
    recognition::persisted_corrections_and_legacy_output(engine)?;
    verify_text_batches(engine, dir)?;
    let originals = dir.join("originals");
    fs::create_dir_all(&originals)?;
    for (i, color) in [[200, 10, 20], [10, 200, 10], [10, 10, 200], [90, 90, 90]]
        .into_iter()
        .enumerate()
    {
        image::RgbImage::from_pixel(80 + i as u32, 100, image::Rgb(color))
            .save(originals.join(format!("{i}.png")))?;
    }
    let files = expand(vec![originals.clone()])?;
    let snapshot = || -> Result<_> {
        expand(vec![originals.clone()])?
            .into_iter()
            .map(|p| Ok((p.clone(), stamp(&p)?, key(&fs::read(&p)?)?)))
            .collect::<Result<Vec<_>>>()
    };
    let before = snapshot()?;
    let target = dir.join("out.pdf");
    let task = Task::new();
    let make = || -> Result<Output> {
        let mut sheets = vec![];
        for (i, path) in files.iter().enumerate() {
            let scale = [0.93, 0.95, 0.98, 1.][i];
            sheets.push(Sheet {
                id: String::new(),
                source: metadata(path)?.remove(0),
                placement: Placement {
                    matrix: [160. * scale, 0., 0., 200. * scale, 10., 10.],
                    clip: [10., 10., 160., 200.],
                },
                limit: 0,
                region: None,
            })
        }
        Ok(Output {
            corrected: false,
            workers: 0,
            dpi: 0,
            paper: [180., 220.],
            quality: 90,
            sheets,
            ocr: "skip".into(),
            target: Some(target.clone()),
        })
    };
    export(engine, make()?, &dir.join("project"), &task)?;
    assert!(export(engine, make()?, &dir.join("project"), &task).is_err());
    let session = open(engine, &target)?;
    for i in 0..3 {
        let bm = engine.render_thumbnail(session.1, i, 100)?;
        let pos = ((bm.height / 2 * bm.width + bm.width / 2) * 4) as usize;
        assert!(bm.rgba[pos + i as usize] > 180);
    }
    assert_eq!(before, snapshot()?);
    let copy = dir.join("adjusted.pdf");
    let pages = sources(engine, &target)?
        .into_iter()
        .rev()
        .map(|source| Sheet {
            id: String::new(),
            source,
            placement: Placement {
                matrix: [0.5, 0., 0., 0.5, 0., 0.],
                clip: [0., 0., 90., 110.],
            },
            limit: 0,
            region: None,
        })
        .collect();
    export(
        engine,
        Output {
            corrected: false,
            workers: 0,
            dpi: 0,
            paper: [90., 110.],
            quality: 90,
            sheets: pages,
            ocr: "skip".into(),
            target: Some(copy.clone()),
        },
        &dir.join("project"),
        &task,
    )?;
    let adjusted = open(engine, &copy)?;
    let last = engine.render_thumbnail(adjusted.1, 3, 100)?;
    let center = ((last.height / 2 * last.width + last.width / 2) * 4) as usize;
    assert!(last.rgba[center] > 180);
    task.stop.store(true, Ordering::Release);
    let mut cancelled = make()?;
    let aborted = dir.join("abort.pdf");
    cancelled.target = Some(aborted.clone());
    assert!(export(engine, cancelled, &dir.join("project"), &task).is_err());
    assert!(!aborted.exists());
    Ok(())
}

/// 첫 묶음이 빈 쪽뿐이어도 다음 묶음의 한글·공백·영문 위치가 유지됩니다.
fn verify_text_batches(engine: &Engine, dir: &Path) -> Result<()> {
    let target = dir.join("layers.pdf");
    let mut writer = Writer::new(fs::File::create_new(&target)?, [200., 300.])?;
    let placement = Placement {
        matrix: [200., 0., 0., 300., 0., 0.],
        clip: [0., 0., 200., 300.],
    };
    let mut layer = Vec::new();
    for i in 0..65 {
        writer.push(&placement, None)?;
        layer.push((i, Vec::new()));
    }
    for (text, left, right) in [("한글", 0.1, 0.2), (" ", 0.2, 0.22), ("value", 0.22, 0.47)] {
        layer[64].1.push(OcrWord {
            text: text.into(),
            left,
            right,
            top: 0.2,
            bottom: 0.24,
        });
    }
    writer.finish_with_ocr(&layer, || Ok(()))?;
    let session = open(engine, &target)?;
    assert!(!engine.page_info(session.1, 63)?.has_text);
    let hits = engine
        .search(session.1, "한글 value", Default::default(), 64, 1)?
        .hits;
    assert_eq!(hits.len(), 1);
    let rect = &hits[0].rects[0];
    // 글꼴의 상승부에 따라 검색 사각형은 글자 높이의 2% 이내로 달라집니다.
    for (actual, expected) in [
        (rect.left, 20.),
        (rect.right, 94.),
        (rect.top, 240.),
        (rect.bottom, 228.),
    ] {
        assert!((actual - expected).abs() < 0.24, "{rect:?}");
    }
    Ok(())
}

pub(crate) fn verify_vision(engine: &Engine, dir: &Path) -> Result<()> {
    let sample = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/tmp/ocr-compare/sample.png");
    let task = Task::new();
    let scanned =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/tmp/vision-bench/sample-1.pdf");
    let mut input = sample;
    for n in 0..3 {
        if n == 2 {
            let doc = open(engine, &scanned)?;
            input = dir.join("partial.pdf");
            let word = OcrWord {
                text: "folio42".into(),
                left: 0.45,
                right: 0.55,
                top: 0.96,
                bottom: 0.98,
            };
            engine.write_ocr_copy(
                doc.1,
                &input,
                vec![(0, vec![word])],
                Arc::default(),
                &engine.ocr_source(doc.1)?,
            )?;
        }
        let source = sources(engine, &input)?.remove(0);
        let target = dir.join(format!("book-vision-{n}.pdf"));
        let matrix = if source.pdf {
            [1., 0., 0., 1., 0., 0.]
        } else {
            [595., 0., 0., 842., 0., 0.]
        };
        let sheets = vec![Sheet {
            id: String::new(),
            source,
            placement: Placement {
                matrix,
                clip: [0., 0., 595., 842.],
            },
            limit: 3000,
            region: None,
        }];
        export(
            engine,
            Output {
                corrected: false,
                workers: 0,
                dpi: 0,
                paper: [595., 842.],
                quality: 90,
                sheets,
                ocr: "auto".into(),
                target: Some(target.clone()),
            },
            &dir.join("vision-project"),
            &task,
        )?;
        let session = open(engine, &target)?;
        for q in ["한국어", "quick brown fox"] {
            let hits = engine.search(session.1, q, Default::default(), 0, 1)?.hits;
            assert_eq!(hits.len(), 5, "{q} {n}");
        }
        if n == 2 {
            assert_eq!(
                engine
                    .search(session.1, "folio42", Default::default(), 0, 1)?
                    .hits
                    .len(),
                1
            );
        }
        eprintln!("검증 결과 {}", target.display());
        input = target;
    }
    Ok(())
}

/// 같은 원본을 매번 디코딩하여 캐시와 자동 재시도의 영향을 배제합니다.
#[test]
#[ignore = "실물 책 표본을 MPDF_SCAN_IMAGES에 지정합니다"]
fn measure_scan_images() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/tmp");
    let input = PathBuf::from(std::env::var("MPDF_SCAN_IMAGES")?);
    let files = expand(vec![input])?;
    let n = files.len().min(100);
    let dir = tempfile::Builder::new()
        .prefix("vision-")
        .tempdir_in(root)?
        .keep();
    eprintln!("측정 폴더 {}", dir.display());
    for dpi in [300, 400] {
        for workers in std::env::var("MPDF_SCAN_WORKERS")
            .unwrap_or_else(|_| "2".into())
            .split(',')
        {
            let pool = rayon_pool(workers.parse()?)?;
            let start = Instant::now();
            let sample = |i: usize| -> Result<Value> {
                let path = &files[i * files.len() / n];
                let now = Instant::now();
                let src = metadata(path)?.remove(0);
                src.process(|im| {
                    let decode = now.elapsed();
                    let w = im.width() as f64 * 72. / 400.;
                    let h = im.height() as f64 * 72. / 400.;
                    let bmp = scan::raster::render(
                        &im,
                        [w, h],
                        [w, 0., 0., h, 0., 0.],
                        [0., 0., w, h],
                        [0., 0., 1., 1.],
                        dpi as f64,
                    );
                    let raster = now.elapsed() - decode;
                    let (width, height) = bmp.dimensions();
                    let lines = crate::ocr::scan_lines(&mpdf_core::types::Bitmap {
                        width,
                        height,
                        rgba: bmp.into_raw(),
                    })
                    .map_err(|e| e.message)?;
                    Ok(json!({
                        "path":path, "width":width, "height":height,
                        "decode":decode.as_secs_f64(),"raster":raster.as_secs_f64(),
                        "vision":(now.elapsed()-decode-raster).as_secs_f64(),"lines":lines
                    }))
                })
            };
            let records = pool.install(|| {
                (0..n)
                    .into_par_iter()
                    .map(sample)
                    .collect::<Result<Vec<_>>>()
            })?;
            eprintln!(
                "{dpi} dpi {workers} workers {n} pages {:.3}s",
                start.elapsed().as_secs_f64()
            );
            scan::save(&dir.join(format!("{dpi}-{workers}.json")), &records)?;
        }
    }
    Ok(())
}

/// 원본은 읽기만 하며 매 실행마다 별도 프로젝트와 새 출력 경로를 사용합니다.
#[test]
#[ignore = "실물 이미지 폴더와 해상도를 지정합니다"]
fn measure_scan_export() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = tempfile::Builder::new()
        .prefix("scan-export-")
        .tempdir_in(root.join("../target/tmp"))?
        .keep();
    eprintln!("출력 폴더 {}", dir.display());
    let engine = Engine::start(
        mpdf_core::dev_library_path(root.join("libs"))?,
        dir.join("cache"),
        dir.join("data"),
    )?;
    let files = expand(vec![std::env::var("MPDF_SCAN_IMAGES")?.into()])?;
    let workers = std::env::var("MPDF_SCAN_WORKERS")?.parse()?;
    for dpi in std::env::var("MPDF_SCAN_DPI")?.split(',') {
        let project = dir.join(dpi);
        let task = Task::new();
        let [w, h] = [1801., 2400.].map(|px| px * 25.4 / 400. * (72. / 25.4));
        let sheets = files
            .iter()
            .enumerate()
            .map(|(i, f)| -> Result<_> {
                Ok(Sheet {
                    id: i.to_string(),
                    source: metadata(f)?.remove(0),
                    placement: Placement {
                        matrix: [w, 0., 0., h, 0., 0.],
                        clip: [0., 0., w, h],
                    },
                    region: None,
                    limit: 1800,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let path = dir.join(format!("{dpi}.pdf"));
        let o = Output {
            paper: [w, h],
            sheets,
            workers,
            dpi: dpi.parse()?,
            ocr: "auto".into(),
            quality: 90,
            target: Some(path.clone()),
            corrected: false,
        };
        let result = export(&engine, o, &project, &task)?;
        scan::save(&project.join("summary.json"), &result)?;
        eprintln!(
            "{}dpi {}쪽 {:?} 우선 확인 {}쪽",
            dpi,
            files.len(),
            task.start.elapsed(),
            task.uncertain.lock().unwrap().len()
        );
        let session = open(&engine, &path)?;
        let i = if files.len() == 12 { 5 } else { 199 };
        if i < files.len() {
            for q in ["호이스팅에 의해", "undefined로 평가되지만"] {
                let hits = engine
                    .search(session.1, q, Default::default(), i as u32, 1)?
                    .hits;
                eprintln!("{q} {} {:?}", hits.len(), hits.first().map(|h| &h.rects));
            }
        }
    }
    Ok(())
}
