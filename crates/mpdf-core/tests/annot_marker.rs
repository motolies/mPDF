//! 자유 긋기 형광펜(`marker`) 저장 시험입니다.
//!
//! `marker` 는 Ink 주석에 곱하기 혼합 경로 객체를 넣어(`FPDFAnnot_AppendObject`) 외형을 만듭니다.
//! - 외형에 `/BM /Multiply` 와 둥근 끝·이음이 들어가고, 검은 글자 위에 그어도 글자가 검게 남습니다.
//! - 생성·수정·삭제와 재읽기가 펜(`ink`)과 같이 동작하고, 같은 쪽 남의 주석은 바뀌지 않습니다.

#[path = "../src/annot/mod.rs"]
#[allow(dead_code)]
mod annot;
mod annot_support;
#[path = "../src/save/mod.rs"]
#[allow(dead_code)]
mod save;
#[path = "../src/test_pdf.rs"]
mod test_pdf;

use std::fs;
use std::path::Path;

// 포함한 모듈의 `crate::CoreError`, `crate::types` 경로를 맞춥니다.
use mpdf_core::CoreError;
use mpdf_core::types;

use annot_support::*;
use lopdf::{Dictionary, Object, Stream, dictionary};
use types::{AnnotKind, AnnotOp, Annotation, SaveMode};

/// 시험용 자유 형광펜입니다(0쪽, 노랑, 불투명도 0.4, 굵기 12).
fn marker(id: &str, points: Vec<Vec<types::PdfPoint>>) -> Annotation {
    let mut a = base(
        id,
        AnnotKind::Marker,
        bounds(&points),
        style("#ffd500", None, 0.4, 12.0, 0.0),
    );
    a.points = points;
    a
}

/// 굽은 획과 곧은 획, 점 하나인 획을 담은 형광펜입니다.
fn sample_marker() -> Annotation {
    marker(
        "mpdf-marker-1",
        vec![
            vec![p(80.0, 300.0), p(120.5, 330.25), p(160.0, 305.0)],
            vec![p(80.0, 270.0), p(200.0, 270.0)],
            vec![p(230.0, 300.0)],
        ],
    )
}

/// 만들기 연산입니다.
fn create(a: &Annotation) -> AnnotOp {
    AnnotOp::Create {
        annotation: a.clone(),
    }
}

/// 흰 바탕 한 쪽(300×200)에 검은 사각형(100..200 × 50..150)을 그린 문서입니다.
fn black_box_pdf() -> Vec<u8> {
    let mut doc = lopdf::Document::with_version("1.7");
    let pages = doc.new_object_id();
    let content = doc.add_object(Stream::new(
        dictionary! {},
        b"0 0 0 rg 100 50 100 100 re f".to_vec(),
    ));
    let page = doc.add_object(dictionary! {
        "Type" => "Page", "Parent" => pages, "Contents" => content,
        "MediaBox" => nums(&[0.0, 0.0, 300.0, 200.0]), "Resources" => dictionary! {},
    });
    doc.objects.insert(
        pages,
        Object::Dictionary(dictionary! {
            "Type" => "Pages", "Kids" => vec![Object::Reference(page)], "Count" => 1,
        }),
    );
    let root = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
    doc.trailer.set("Root", root);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

/// 참조를 따라가 사본을 돌려줍니다.
fn deref(doc: &lopdf::Document, o: &Object) -> Object {
    match o {
        Object::Reference(id) => doc.get_object(*id).unwrap().clone(),
        other => other.clone(),
    }
}

/// 0쪽에서 `/NM` 이 `id` 인 주석의 (사전, 외형 내용, 외형이 쓰는 `/ExtGState` 사전들)입니다.
fn marker_dict(path: &Path, id: &str) -> (Dictionary, String, Vec<Dictionary>) {
    let doc = lopdf::Document::load(path).unwrap();
    let page = *doc.get_pages().get(&1).unwrap();
    let dict = doc
        .get_page_annotations(page)
        .unwrap()
        .into_iter()
        .find(|d| {
            d.get(b"NM")
                .ok()
                .and_then(|o| lopdf::decode_text_string(o).ok())
                .as_deref()
                == Some(id)
        })
        .unwrap()
        .clone();
    let ap = deref(&doc, dict.get(b"AP").unwrap());
    let normal = deref(&doc, ap.as_dict().unwrap().get(b"N").unwrap());
    let stream = normal.as_stream().unwrap();
    let content = stream
        .decompressed_content()
        .unwrap_or_else(|_| stream.content.clone());
    let content = String::from_utf8_lossy(&content).into_owned();
    let resources = deref(&doc, stream.dict.get(b"Resources").unwrap());
    let states = deref(
        &doc,
        resources.as_dict().unwrap().get(b"ExtGState").unwrap(),
    );
    // 내용이 실제로 부르는(`/이름 gs`) 상태만 모읍니다.
    let states = states
        .as_dict()
        .unwrap()
        .iter()
        .filter(|(name, _)| content.contains(&format!("/{} gs", String::from_utf8_lossy(name))))
        .map(|(_, v)| deref(&doc, v).as_dict().unwrap().clone())
        .collect();
    (dict, content, states)
}

/// 외형이 곱하기 혼합·불투명도·둥근 끝·이음을 갖췄는지 확인합니다.
fn assert_multiply(path: &Path, id: &str, alpha: f32) {
    let (_, content, states) = marker_dict(path, id);
    let multiply = states.iter().any(|s| {
        s.get(b"BM")
            .and_then(Object::as_name)
            .is_ok_and(|n| n == b"Multiply")
            // 불투명(1)이면 PDFium 이 `/CA` 를 쓰지 않습니다(PDF 기본값 1).
            && (s.get(b"CA").and_then(Object::as_float).unwrap_or(1.0) - alpha).abs() < 0.005
    });
    assert!(multiply, "/BM /Multiply 가 없습니다: {states:?}\n{content}");
    let ops: Vec<&str> = content.split_whitespace().collect();
    assert!(
        ops.windows(2).any(|w| w == ["1", "J"]),
        "둥근 끝: {content}"
    );
    assert!(
        ops.windows(2).any(|w| w == ["1", "j"]),
        "둥근 이음: {content}"
    );
}

/// 생성 → 수정 → 삭제를 저장·재읽기로 왕복하고, 같은 쪽 남의 주석 사전이 매번 그대로인지 확인합니다.
/// 글줄 형광펜(PDFium 생성기로 쪽을 렌더함)을 함께 저장해도 서로 영향을 주지 않아야 합니다.
#[test]
fn marker_round_trips_with_foreign_untouched() {
    let _guard = serial();
    let dir = workdir("marker_round_trip");
    let src = dir.join("src.pdf");
    fs::write(&src, foreign_fixture()).unwrap();
    let foreign = |path: &Path| -> Vec<(bool, String)> {
        page0_dicts(path)
            .into_iter()
            .filter(|(ours, _)| !ours)
            .collect()
    };
    let before = foreign(&src);
    assert_eq!(before.len(), 9);

    // 생성
    let created = sample_marker();
    let highlight = eleven()
        .into_iter()
        .find(|a| a.kind == AnnotKind::Highlight)
        .unwrap();
    let s1 = dir.join("s1.pdf");
    assert_eq!(
        apply_and_save(&src, &s1, &[create(&created), create(&highlight)]).unwrap(),
        2
    );
    let got = ours(&read(&RawDoc::open(&s1), 0));
    assert_eq!(got.len(), 2);
    assert_same(&got[1], &created);
    assert_multiply(&s1, &created.id, 0.4);
    assert_no_external_changes(&s1, 0);
    assert_eq!(foreign(&s1), before);

    // 표준 키: /Rect 는 점 경계 + 굵기/2 + 1, 색·불투명도·굵기·획은 다른 뷰어용으로 남습니다.
    let (dict, content, _) = marker_dict(&s1, &created.id);
    println!("[marker] {dict:?}\n{content}");
    let floats = |key: &[u8]| -> Vec<f32> {
        dict.get(key)
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_float().unwrap())
            .collect()
    };
    let rect = floats(b"Rect");
    assert!(
        rect_close(
            r(rect[0], rect[1], rect[2], rect[3]),
            r(73.0, 263.0, 237.0, 337.25)
        ),
        "{rect:?}"
    );
    assert_eq!(dict.get(b"Subtype").unwrap().as_name().unwrap(), b"Ink");
    assert_eq!(dict.get(b"InkList").unwrap().as_array().unwrap().len(), 3);
    assert_eq!(floats(b"Border")[2], 12.0);
    let color = floats(b"C");
    assert!((color[1] - 213.0 / 255.0).abs() < 0.005, "{color:?}");
    let alpha = dict.get(b"CA").unwrap().as_float().unwrap();
    assert!((alpha - 0.4).abs() < 0.005);

    // 수정(위치·색·불투명도 1·굵기 30)
    let mut changed = edited(&[created])[0].clone();
    changed.style.opacity = 1.0;
    changed.style.stroke_width = 30.0;
    let s2 = dir.join("s2.pdf");
    let op = AnnotOp::Update {
        annotation: changed.clone(),
    };
    assert_eq!(apply_and_save(&s1, &s2, &[op]).unwrap(), 1);
    let got = ours(&read(&RawDoc::open(&s2), 0));
    assert_eq!(got.len(), 2);
    assert_same(&got[1], &changed);
    assert_multiply(&s2, &changed.id, 1.0);
    assert_no_external_changes(&s2, 0);
    assert_eq!(foreign(&s2), before);

    // 삭제
    let s3 = dir.join("s3.pdf");
    let op = AnnotOp::Delete {
        id: changed.id.clone(),
        page: 0,
    };
    assert_eq!(apply_and_save(&s2, &s3, &[op]).unwrap(), 1);
    assert_eq!(ours(&read(&RawDoc::open(&s3), 0)).len(), 1);
    assert_eq!(foreign(&s3), before);
}

/// 획이 비었거나 빈 획뿐이면 거절합니다.
#[test]
fn marker_without_points_is_rejected() {
    let _guard = serial();
    let dir = workdir("marker_invalid");
    let src = dir.join("src.pdf");
    fs::write(&src, black_box_pdf()).unwrap();
    for points in [vec![], vec![vec![]]] {
        let mut a = sample_marker();
        a.points = points;
        let err = apply_and_save(&src, &dir.join("out.pdf"), &[create(&a)]).unwrap_err();
        assert!(matches!(err, CoreError::InvalidArgument(_)), "{err:?}");
    }
}

/// 렌더 시험용 형광펜과, 비교용으로 같은 모양의 펜(혼합 Normal)입니다.
/// 획 0 은 검은 사각형을 가로지르고 되돌아오며(자기 겹침), 획 1 이 (40, 100) 에서 획 0 을 가로지르고,
/// 획 2 는 점 하나입니다.
fn render_marker(kind: AnnotKind) -> Annotation {
    let mut a = marker(
        "mpdf-marker-render",
        vec![
            vec![p(20.0, 100.0), p(250.0, 100.0), p(210.0, 100.0)],
            vec![p(40.0, 60.0), p(40.0, 140.0)],
            vec![p(270.0, 40.0)],
        ],
    );
    a.kind = kind;
    a
}

/// 렌더한 색이 자유 형광펜에 기대한 대로인지 확인합니다. `at` 은 쪽 좌표의 색을 돌려줍니다.
fn assert_marker_pixels(label: &str, at: impl Fn(f32, f32) -> [u8; 3]) {
    let on_black = at(150.0, 100.0);
    let single = at(70.0, 100.0);
    let self_overlap = at(230.0, 100.0);
    let crossing = at(40.0, 100.0);
    let (cap, corner) = (at(16.0, 100.0), at(14.0, 106.0));
    let dot = at(270.0, 44.0);
    println!(
        "[marker] {label}: 검정 위 {on_black:?}, 흰 바탕 {single:?}, 자기 겹침 {self_overlap:?}, \
         획 교차 {crossing:?}, 둥근 끝 {cap:?}, 끝 모서리 {corner:?}, 점 {dot:?}"
    );
    assert!(on_black.iter().all(|v| *v < 10), "글자가 비쳐야 합니다");
    // 흰 바탕의 곱하기: 파랑 성분은 1 - 0.4 = 0.6 → 153. 뷰어의 색 관리 차이를 조금 허용합니다.
    assert!((130..=190).contains(&single[2]) && single[0] > 230);
    let close = |a: [u8; 3], b: [u8; 3]| a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= 3);
    assert!(close(single, self_overlap), "한 획의 겹침은 같은 색입니다");
    assert!(crossing[2] + 30 < single[2], "획끼리 겹치면 진해집니다");
    assert!(close(cap, single), "끝이 둥글게 굵기 절반만큼 나갑니다");
    assert!(is_white(corner), "끝 모서리는 비어 있습니다");
    assert!(close(dot, single), "점 하나인 획은 둥근 점입니다");
}

/// PDFium 렌더에서 검은 바탕은 검게 남고 흰 바탕에는 형광색이 보이는지 확인합니다.
/// 같은 모양을 펜(혼합 Normal)으로 저장하면 검은 바탕이 밝아지는 것도 함께 확인합니다(시험 자체의 대조군).
#[test]
fn marker_keeps_black_text_dark_in_pdfium() {
    let _guard = serial();
    let dir = workdir("marker_render");
    let src = dir.join("src.pdf");
    fs::write(&src, black_box_pdf()).unwrap();
    let render = |kind: AnnotKind| {
        let out = dir.join(format!("{kind:?}.pdf"));
        apply_and_save(&src, &out, &[create(&render_marker(kind))]).unwrap();
        RawDoc::open(&out).page(0).render()
    };
    let image = render(AnnotKind::Marker);
    assert_marker_pixels("PDFium", |x, y| pixel(&image, x, y));
    let normal = pixel(&render(AnnotKind::Ink), 150.0, 100.0);
    println!("[marker] 대조군(펜, Normal) 검정 위 {normal:?}");
    assert!(normal[0] > 80, "Normal 혼합이면 검정이 밝아집니다");
}

/// 실제 저장 경로(증분 저장)로 저장해도 원본 바이트가 앞에 남고 곱하기 혼합 외형이 온전한지 확인합니다.
#[test]
fn marker_survives_incremental_save() {
    let _guard = serial();
    let dir = workdir("marker_incremental");
    let path = dir.join("doc.pdf");
    let original = foreign_fixture();
    fs::write(&path, &original).unwrap();
    let created = sample_marker();
    let ops = [create(&created)];
    let mut mutate = |b: &dyn pdfium_render::prelude::PdfiumLibraryBindings, doc| {
        annot::apply_ops(b, doc, &ops).map(|_| ())
    };
    let (report, trace) = save::save_document_with(
        library().pdfium(),
        &path,
        &path,
        &mut mutate,
        &save::Faults::default(),
    )
    .unwrap();
    assert_eq!(
        report.mode,
        SaveMode::Incremental,
        "{:?}",
        trace.full_reason
    );
    assert!(fs::read(&path).unwrap().starts_with(&original));
    assert_multiply(&path, &created.id, 0.4);
    assert_same(&ours(&read(&RawDoc::open(&path), 0))[0], &created);
}

/// PDFKit(미리보기 엔진) 대조(macOS, swiftc 필요): 같은 렌더 기준을 만족하고, 다른 프로그램이 옮기면
/// 펜과 같은 규칙으로 점이 따라 옮겨지는지 확인합니다.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "swiftc 로 PDFKit 검증기를 빌드합니다"]
fn marker_in_pdfkit() {
    let _guard = serial();
    let dir = workdir("marker_pdfkit");
    let (src, out) = (dir.join("src.pdf"), dir.join("marker.pdf"));
    fs::write(&src, black_box_pdf()).unwrap();
    let created = render_marker(AnnotKind::Marker);
    apply_and_save(&src, &out, &[create(&created)]).unwrap();

    let tool = dir.join("pdfkit-render");
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/pages_support/pdfkit-render.swift");
    let built = std::process::Command::new("swiftc")
        .arg("-o")
        .arg(&tool)
        .arg(&script)
        .status()
        .unwrap();
    assert!(built.success(), "swiftc 실패");
    let run = std::process::Command::new(&tool)
        .arg(&out)
        .arg(&dir)
        .arg("0")
        .output()
        .unwrap();
    println!("[marker] {}", String::from_utf8_lossy(&run.stdout).trim());
    assert!(run.status.success());
    let rgba = fs::read(dir.join("p0.rgba")).unwrap();
    assert_marker_pixels("PDFKit", |x, y| {
        let i = ((200.0 - y) as usize * 300 + x as usize) * 4;
        [rgba[i], rgba[i + 1], rgba[i + 2]]
    });

    let moved = dir.join("moved.pdf");
    let edit = PdfkitEdit {
        page: 0,
        nm: &created.id,
        dx: 5.0,
        dy: 10.0,
        color: None,
        contents: None,
    };
    pdfkit_edit(&out, &moved, &edit);
    let mut want = created.clone();
    for q in want.points.iter_mut().flatten() {
        *q = p(q.x + 5.0, q.y + 10.0);
    }
    want.rect = bounds(&want.points);
    assert_same(&ours(&read(&RawDoc::open(&moved), 0))[0], &want);
}
