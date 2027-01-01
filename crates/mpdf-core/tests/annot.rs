//! 주석 모듈(`src/annot`) 통합 테스트입니다.
//!
//! PDFium 바인딩은 프로세스당 한 번이고, 크레이트 단위 테스트 바이너리에서는 엔진 워커가 먼저
//! 바인딩합니다. 그래서 주석 모듈을 `#[path]` 로 이 테스트 크레이트에 포함하고, 이 프로세스에서
//! PDFium 을 직접 바인딩해 `pub(crate)` 함수를 부릅니다. 주석 모듈은 `crate::CoreError`,
//! `crate::types` 만 쓰므로 아래 `use` 두 줄로 같은 경로를 만들어 줍니다.
//!
//! 비교 허용 오차: 좌표(rect·quads·points)는 0.01pt(PDFium 이 실수를 유한 자릿수로 저장),
//! 그 밖의 값(id, 종류, 색, 불투명도, 선 굵기, 글꼴 크기, 내용, 줄 목록, 수정 시각)은 정확히 같아야 합니다.

#[path = "../src/annot/mod.rs"]
#[allow(dead_code)]
mod annot;
#[path = "../src/test_pdf.rs"]
mod test_pdf;

mod annot_support;

// 포함한 annot 모듈의 `crate::CoreError`, `crate::types` 경로를 맞춥니다.
use mpdf_core::CoreError;
use mpdf_core::types;

use std::fs;

use annot_support::*;
use lopdf::{Object, dictionary};
use types::{AnnotKind, AnnotOp, Annotation};

// ---------------------------------------------------------------------------
// 테스트
// ---------------------------------------------------------------------------

/// 배경이 상자 안에만 칠해지고 글자를 덮지 않으며, 다시 편집해 없앨 수 있습니다.
#[test]
fn text_background_round_trip() {
    let _guard = serial();
    let dir = workdir("text_background");
    let src = dir.join("src.pdf");
    fs::write(&src, test_pdf::sample_pdf()).unwrap();
    let mut a = base(
        "mpdf-background",
        AnnotKind::FreeText,
        r(72.0, 40.0, 320.0, 120.0),
        style("#000000", Some("#ffd400"), 1.0, 0.0, 16.0),
    );
    a.contents = "테스트".into();
    a.text_lines = vec![a.contents.clone()];
    let saved = dir.join("saved.pdf");
    apply_and_save(
        &src,
        &saved,
        &[AnnotOp::Create {
            annotation: a.clone(),
        }],
    )
    .unwrap();
    {
        let doc = RawDoc::open(&saved);
        assert_same(&ours(&read(&doc, 0))[0], &a);
        let image = doc.page(0).render();
        assert_eq!(pixel(&image, 310.0, 50.0), [255, 212, 0]);
        assert!(is_white(pixel(&image, 325.0, 50.0)));
        assert!((75..140).any(|x| (90..119).any(|y| pixel(&image, x as f32, y as f32)[0] < 80)));
    }
    a.style.fill_color = None;
    let clear = dir.join("clear.pdf");
    apply_and_save(
        &saved,
        &clear,
        &[AnnotOp::Update {
            annotation: a.clone(),
        }],
    )
    .unwrap();
    let doc = RawDoc::open(&clear);
    assert_same(&ours(&read(&doc, 0))[0], &a);
    assert!(is_white(pixel(&doc.page(0).render(), 310.0, 50.0)));
}

/// 11종 주석: 생성 → 전체 저장 → 다시 열어 읽기 → 수정 → 저장·확인 → 삭제 → 저장·확인.
/// 같은 쪽 남의 주석(외형 있는 것·없는 것)은 매 단계 사전이 그대로여야 합니다.
#[test]
fn eleven_kinds_round_trip_with_foreign_untouched() {
    let _guard = serial();
    let dir = workdir("round_trip");
    let src = dir.join("src.pdf");
    fs::write(&src, foreign_fixture()).unwrap();
    let foreign_before = page0_dicts(&src);

    // 생성
    let created = eleven();
    let ops: Vec<AnnotOp> = created
        .iter()
        .cloned()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    let s1 = dir.join("s1.pdf");
    assert_eq!(apply_and_save(&src, &s1, &ops).unwrap(), 11);
    let doc = RawDoc::open(&s1);
    let got = ours(&read(&doc, 0));
    drop(doc);
    let want = sorted(created.clone());
    assert_eq!(got.len(), want.len());
    for (g, w) in got.iter().zip(&want) {
        assert_same(g, w);
    }
    assert_ours_have_ap(&s1);
    assert_no_external_changes(&s1, 0);
    assert_no_pdfium_generated_ap(&s1);
    // 형광펜 외형은 글줄(PDFium 생성기)·영역(직접 넣은 객체) 모두 곱하기 혼합입니다(오버레이의 mix-blend-mode: multiply 와 같음).
    assert_eq!(
        highlight_blend_modes(&s1),
        vec![
            ("mpdf-area-1".to_owned(), "Multiply".to_owned()),
            ("mpdf-highlight-1".to_owned(), "Multiply".to_owned()),
        ]
    );

    // 수정
    let changed = edited(&created);
    let ops: Vec<AnnotOp> = changed
        .iter()
        .cloned()
        .map(|annotation| AnnotOp::Update { annotation })
        .collect();
    let s2 = dir.join("s2.pdf");
    assert_eq!(apply_and_save(&s1, &s2, &ops).unwrap(), 11);
    let doc = RawDoc::open(&s2);
    let got = ours(&read(&doc, 0));
    drop(doc);
    let want = sorted(changed.clone());
    assert_eq!(got.len(), 11);
    for (g, w) in got.iter().zip(&want) {
        assert_same(g, w);
    }
    assert_ours_have_ap(&s2);
    assert_no_external_changes(&s2, 0);
    assert_no_pdfium_generated_ap(&s2);
    // 형광펜 외형은 글줄(PDFium 생성기)·영역(직접 넣은 객체) 모두 곱하기 혼합입니다(오버레이의 mix-blend-mode: multiply 와 같음).
    assert_eq!(
        highlight_blend_modes(&s2),
        vec![
            ("mpdf-area-1".to_owned(), "Multiply".to_owned()),
            ("mpdf-highlight-1".to_owned(), "Multiply".to_owned()),
        ]
    );

    // 삭제 3건 + 건너뛰어야 하는 연산(없는 id 수정, 남의 주석 삭제, 만들었다 지운 주석, 남의 주석 값)
    let mut ghost = changed[0].clone();
    ghost.id = "does-not-exist".into();
    let mut transient = changed[1].clone();
    transient.id = "transient".into();
    let mut foreign_copy = changed[2].clone();
    foreign_copy.id = "foreign-0-nm-other-note-1".into();
    foreign_copy.foreign = true;
    let ops = vec![
        AnnotOp::Delete {
            id: "mpdf-square-1".into(),
            page: 0,
        },
        AnnotOp::Delete {
            id: "mpdf-text-1".into(),
            page: 0,
        },
        AnnotOp::Delete {
            id: "mpdf-note-1".into(),
            page: 0,
        },
        AnnotOp::Update { annotation: ghost },
        AnnotOp::Delete {
            id: "foreign-0-nm-other-note-1".into(),
            page: 0,
        },
        AnnotOp::Delete {
            id: "foreign-0-0".into(),
            page: 0,
        },
        AnnotOp::Create {
            annotation: transient.clone(),
        },
        AnnotOp::Delete {
            id: "transient".into(),
            page: 0,
        },
        AnnotOp::Update {
            annotation: foreign_copy,
        },
        AnnotOp::Delete {
            id: "mpdf-line-1".into(),
            page: 99,
        },
    ];
    let s3 = dir.join("s3.pdf");
    assert_eq!(apply_and_save(&s2, &s3, &ops).unwrap(), 3);
    let doc = RawDoc::open(&s3);
    let all = read(&doc, 0);
    drop(doc);
    let got = ours(&all);
    let want: Vec<Annotation> = sorted(changed)
        .into_iter()
        .filter(|a| !["mpdf-square-1", "mpdf-text-1", "mpdf-note-1"].contains(&a.id.as_str()))
        .collect();
    assert_eq!(got.len(), 8);
    for (g, w) in got.iter().zip(&want) {
        assert_same(g, w);
    }
    assert!(
        all.iter()
            .any(|a| a.id == "foreign-0-nm-other-note-1" && a.foreign)
    );

    // 남의 주석은 세 파일 모두 원본과 같아야 합니다.
    let foreign_of = |v: Vec<(bool, String)>| -> Vec<String> {
        v.into_iter()
            .filter(|(ours, _)| !ours)
            .map(|(_, s)| s)
            .collect()
    };
    let before = foreign_of(foreign_before);
    assert_eq!(before.len(), 9);
    for path in [&s1, &s2, &s3] {
        assert_eq!(foreign_of(page0_dicts(path)), before, "{}", path.display());
    }
}

/// 남의 주석 종류 대응, 안정적인 id, 모양 짐작을 확인합니다.
#[test]
fn reads_foreign_annotations() {
    let _guard = serial();
    let dir = workdir("foreign");
    let src = dir.join("src.pdf");
    fs::write(&src, foreign_fixture()).unwrap();
    let doc = RawDoc::open(&src);
    let list = read(&doc, 0);
    drop(doc);
    let kinds: Vec<(String, AnnotKind)> = list.iter().map(|a| (a.id.clone(), a.kind)).collect();
    // Popup·Link 는 빠지고, Stamp 는 사각형, Text 는 메모로 대응합니다. /NM 이 있으면 쪽 번호와 함께 id 에 넣습니다.
    assert_eq!(
        kinds,
        vec![
            ("foreign-0-0".to_owned(), AnnotKind::Square),
            ("foreign-0-1".to_owned(), AnnotKind::Highlight),
            ("foreign-0-2".to_owned(), AnnotKind::FreeText),
            ("foreign-0-3".to_owned(), AnnotKind::Ink),
            ("foreign-0-nm-other-note-1".to_owned(), AnnotKind::Note),
            ("foreign-0-6".to_owned(), AnnotKind::Line),
            ("foreign-0-7".to_owned(), AnnotKind::Square),
        ]
    );
    assert!(list.iter().all(|a| a.foreign));
    let by_id = |id: &str| list.iter().find(|a| a.id == id).unwrap();
    // 외형 없는 Square: /C 와 쪽 좌표. /BS /W 는 PDFium 이 읽지 못해 기본 굵기 1 입니다.
    assert_eq!(by_id("foreign-0-0").style.color, "#ff0000");
    assert!(rect_close(
        by_id("foreign-0-0").rect,
        r(400.0, 600.0, 520.0, 700.0)
    ));
    // 외형 있는 Highlight: 색은 외형 채움에서 짐작합니다.
    assert_eq!(by_id("foreign-0-1").style.color, "#ffff00");
    assert_eq!(by_id("foreign-0-1").quads.len(), 1);
    assert_eq!(by_id("foreign-0-1").modified, "2025-01-01T12:00:00+09:00");
    // /DA 가 이름 객체인 FreeText 의 글꼴 크기와 한글 내용.
    assert_eq!(by_id("foreign-0-2").style.font_size, 14.0);
    assert_eq!(
        by_id("foreign-0-2").text_lines,
        vec!["PDFKit FreeText 한글".to_owned()]
    );
    // Ink 는 /InkList 와 /Border 굵기.
    assert_eq!(by_id("foreign-0-3").points[0].len(), 3);
    assert_eq!(by_id("foreign-0-3").style.stroke_width, 3.0);
    // Line 은 /L 끝점, 색은 외형 선 색.
    assert_eq!(
        by_id("foreign-0-6").points,
        vec![vec![p(65.0, 145.0), p(295.0, 165.0)]]
    );
    assert_eq!(by_id("foreign-0-6").style.color, "#0000ff");
    assert_eq!(by_id("foreign-0-nm-other-note-1").contents, "남의 메모");
}

/// 보기용 핸들에서 우리 주석만 숨기고, 남의 주석은 계속 그려지는지 렌더로 확인합니다.
#[test]
fn hide_native_hides_only_ours() {
    let _guard = serial();
    let dir = workdir("hide");
    let src = dir.join("src.pdf");
    fs::write(&src, foreign_fixture()).unwrap();
    let saved = dir.join("saved.pdf");
    let ops: Vec<AnnotOp> = eleven()
        .into_iter()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    apply_and_save(&src, &saved, &ops).unwrap();

    let doc = RawDoc::open(&saved);
    let page = doc.page(0);
    let before = page.render();
    // 우리 사각형 테두리(72..170 x 40..100, 굵기 3), 원 테두리, 남의 Stamp 테두리(굵기 4), 남의 Ink.
    let ours_square = (73.0, 70.0);
    let ours_circle = (191.0, 70.0);
    let foreign_stamp = (462.0, 530.0);
    let foreign_square_border = (401.0, 650.0);
    assert!(!is_white(pixel(&before, ours_square.0, ours_square.1)));
    assert!(!is_white(pixel(&before, ours_circle.0, ours_circle.1)));

    let list = annot::read_page(b(), doc.0, page.0, 0).unwrap();
    assert_eq!(list.iter().filter(|a| !a.foreign).count(), 11);
    assert_eq!(annot::hide_native(b(), page.0).unwrap(), 11);
    assert_eq!(
        annot::hide_native(b(), page.0).unwrap(),
        11,
        "여러 번 불러도 같은 수"
    );
    let after = page.render();
    assert!(
        is_white(pixel(&after, ours_square.0, ours_square.1)),
        "우리 사각형이 숨겨져야 합니다"
    );
    assert!(
        is_white(pixel(&after, ours_circle.0, ours_circle.1)),
        "우리 원이 숨겨져야 합니다"
    );
    assert!(
        !is_white(pixel(&after, foreign_stamp.0, foreign_stamp.1)),
        "남의 Stamp 는 보여야 합니다"
    );
    assert!(
        !is_white(pixel(
            &after,
            foreign_square_border.0,
            foreign_square_border.1
        )),
        "외형 없는 남의 Square 도 보여야 합니다"
    );
    // 숨긴 뒤에도 읽기는 같은 값을 돌려줍니다.
    let again = annot::read_page(b(), doc.0, page.0, 0).unwrap();
    assert_eq!(ours(&again), ours(&list));
}

/// 텍스트 박스를 여러 번 고쳐 저장해도 외형이 글꼴 하나만 참조하고 파일이 조금씩만 커지는지 확인합니다.
#[test]
fn text_box_reedit_does_not_pile_up_fonts() {
    let _guard = serial();
    let dir = workdir("text_box");
    let src = dir.join("src.pdf");
    fs::write(&src, test_pdf::sample_pdf()).unwrap();
    let mut a = base(
        "mpdf-text-only",
        AnnotKind::FreeText,
        r(72.0, 40.0, 400.0, 120.0),
        style("#000000", None, 1.0, 0.0, 16.0),
    );
    a.page = 3;
    let mut sizes = vec![fs::metadata(&src).unwrap().len()];
    let mut prev = src.clone();
    for (i, text) in [
        "처음 쓴 한글",
        "두 번째 고침 ABC",
        "세 번째 고침 가나다라마바사",
    ]
    .iter()
    .enumerate()
    {
        a.text_lines = vec![text.to_string()];
        a.contents = text.to_string();
        let op = if i == 0 {
            AnnotOp::Create {
                annotation: a.clone(),
            }
        } else {
            AnnotOp::Update {
                annotation: a.clone(),
            }
        };
        let next = dir.join(format!("s{i}.pdf"));
        assert_eq!(apply_and_save(&prev, &next, &[op]).unwrap(), 1);
        sizes.push(fs::metadata(&next).unwrap().len());
        prev = next;
    }
    let doc = RawDoc::open(&prev);
    let got = read(&doc, 3);
    drop(doc);
    assert_eq!(got.len(), 1);
    assert_same(&got[0], &a);

    // 마지막 외형이 참조하는 글꼴은 하나입니다.
    let ldoc = lopdf::Document::load(&prev).unwrap();
    let page_id = *ldoc.get_pages().get(&4).unwrap();
    let annots = ldoc.get_page_annotations(page_id).unwrap();
    assert_eq!(annots.len(), 1);
    let n = annots[0]
        .get(b"AP")
        .unwrap()
        .as_dict()
        .unwrap()
        .get(b"N")
        .unwrap()
        .as_reference()
        .unwrap();
    let stream = ldoc.get_object(n).unwrap().as_stream().unwrap();
    let res = match stream.dict.get(b"Resources").unwrap() {
        Object::Reference(id) => ldoc.get_dictionary(*id).unwrap().clone(),
        Object::Dictionary(d) => d.clone(),
        _ => panic!(),
    };
    let fonts = match res.get(b"Font").unwrap() {
        Object::Reference(id) => ldoc.get_dictionary(*id).unwrap().clone(),
        Object::Dictionary(d) => d.clone(),
        _ => panic!(),
    };
    assert_eq!(fonts.len(), 1, "외형이 글꼴 하나만 참조해야 합니다");
    // 파일 전체의 글꼴 프로그램(FontFile2) 수: 전체 저장은 지운 주석의 글꼴을 다시 쓰지 않아야 합니다.
    let font_programs = ldoc
        .objects
        .values()
        .filter(|o| o.as_dict().is_ok_and(|d| d.has(b"FontFile2")))
        .count();
    eprintln!("텍스트 박스 3회 저장 파일 크기: {sizes:?}, FontFile2 서술자 수: {font_programs}");
    assert_eq!(font_programs, 1, "지운 외형의 글꼴이 남아 쌓였습니다");
    for w in sizes.windows(2).skip(1) {
        assert!(
            w[1] < w[0] + 20_000,
            "재편집 한 번에 20KB 넘게 커졌습니다: {sizes:?}"
        );
    }
}

/// 텍스트 박스 글꼴 정보를 확인합니다(macOS: AppleGothic).
#[test]
fn text_box_font_is_found() {
    let font = annot::text_box_font().unwrap();
    assert!(font.line_height > 1.0);
    if cfg!(target_os = "macos") {
        assert_eq!(font.family, "AppleGothic");
    }
}

/// 외형 없는 남의 주석에 `/F` 가 없으면 숨길 수 없으므로(숨기면 키가 생김) 렌더하지 않고,
/// 형광펜은 직접 외형(혼합 Normal)으로 대신합니다. 남의 주석은 그대로여야 합니다.
#[test]
fn highlight_falls_back_when_foreign_cannot_be_hidden() {
    let _guard = serial();
    let dir = workdir("highlight_fallback");
    let src = dir.join("src.pdf");
    // 3쪽에 /F 도 /AP 도 없는 남의 Square 를 넣습니다.
    let mut doc = lopdf::Document::load_mem(&test_pdf::sample_pdf()).unwrap();
    let page_id = *doc.get_pages().get(&4).unwrap();
    let square = doc.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Square",
        "Rect" => vec![100.into(), 600.into(), 200.into(), 700.into()],
        "C" => vec![0.into(), 0.into(), 1.into()],
    });
    doc.get_object_mut(page_id)
        .unwrap()
        .as_dict_mut()
        .unwrap()
        .set("Annots", vec![Object::Reference(square)]);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    fs::write(&src, bytes).unwrap();

    let mut hl = eleven()
        .into_iter()
        .find(|a| a.kind == AnnotKind::Highlight)
        .unwrap();
    hl.page = 3;
    hl.style.opacity = 1.0;
    let dst = dir.join("dst.pdf");
    assert_eq!(
        apply_and_save(
            &src,
            &dst,
            &[AnnotOp::Create {
                annotation: hl.clone()
            }]
        )
        .unwrap(),
        1
    );

    let before: Vec<String> = page_dicts(&src, 4)
        .into_iter()
        .filter(|(o, _)| !o)
        .map(|(_, s)| s)
        .collect();
    let after: Vec<String> = page_dicts(&dst, 4)
        .into_iter()
        .filter(|(o, _)| !o)
        .map(|(_, s)| s)
        .collect();
    assert_eq!(after, before, "남의 주석에 /F 나 /AP 가 생기면 안 됩니다");
    assert_ours_have_ap(&dst);
    assert_no_pdfium_generated_ap(&dst);
    assert_eq!(
        highlight_blend_modes(&dst),
        vec![("mpdf-highlight-1".to_owned(), "Normal".to_owned())]
    );
    let doc = RawDoc::open(&dst);
    let got = ours(&read(&doc, 3));
    drop(doc);
    assert_eq!(got.len(), 1);
    assert_same(&got[0], &hl);
}

/// 파일에 이미 있는 우리 `/NM` 에 대한 Create 는 덮어씁니다(주석이 하나만 남고 새 값).
/// 저장 도중 멈춰 "파일에는 기록됐는데 미저장 연산이 남은" 경우를 흉내 냅니다.
#[test]
fn create_with_existing_id_overwrites() {
    let _guard = serial();
    let dir = workdir("create_existing");
    let src = dir.join("src.pdf");
    fs::write(&src, test_pdf::sample_pdf()).unwrap();
    let original = eleven()
        .into_iter()
        .find(|a| a.kind == AnnotKind::Square)
        .unwrap();
    let s1 = dir.join("s1.pdf");
    assert_eq!(
        apply_and_save(
            &src,
            &s1,
            &[AnnotOp::Create {
                annotation: original.clone()
            }]
        )
        .unwrap(),
        1
    );
    let mut again = original.clone();
    again.style.color = "#0000ff".into();
    again.rect.right += 10.0;
    let s2 = dir.join("s2.pdf");
    assert_eq!(
        apply_and_save(
            &s1,
            &s2,
            &[AnnotOp::Create {
                annotation: again.clone()
            }]
        )
        .unwrap(),
        1
    );
    let doc = RawDoc::open(&s2);
    let got = ours(&read(&doc, 0));
    drop(doc);
    assert_eq!(got.len(), 1, "같은 id 의 주석은 하나만 남아야 합니다");
    assert_same(&got[0], &again);
}

/// 우리가 저장한 파일을 PDFKit(미리보기 엔진)으로 고쳐 저장하면, 고친 값을 표준 키에서 읽습니다.
/// 손대지 않은 주석은 원래 값 그대로이고 외부 수정으로 판정되지 않습니다.
#[cfg(target_os = "macos")]
#[test]
fn reads_pdfkit_edits_from_standard_keys() {
    let _guard = serial();
    let dir = workdir("pdfkit_edit");
    let src = dir.join("src.pdf");
    fs::write(&src, foreign_fixture()).unwrap();
    let created = eleven();
    let ops: Vec<AnnotOp> = created
        .iter()
        .cloned()
        .map(|annotation| AnnotOp::Create { annotation })
        .collect();
    let base = dir.join("base.pdf");
    apply_and_save(&src, &base, &ops).unwrap();

    // PDFKit 으로 고치지 않고 다시 저장만 해도(대상 하나를 제자리에 둠) 값은 그대로여야 합니다.
    let noop = dir.join("noop.pdf");
    let noop_edit = PdfkitEdit {
        page: 0,
        nm: "mpdf-square-1",
        dx: 0.0,
        dy: 0.0,
        color: None,
        contents: None,
    };
    pdfkit_edit(&base, &noop, &noop_edit);
    let doc = RawDoc::open(&noop);
    let got = ours(&read(&doc, 0));
    drop(doc);
    for (g, w) in got.iter().zip(&sorted(created.clone())) {
        assert_same(g, w);
    }

    // 다섯 주석을 차례로 고칩니다: 사각형·펜(이동+색), 화살표(이동), 형광펜(색), 텍스트 박스(이동+내용).
    let edit = |nm, dx, dy, color, contents| PdfkitEdit {
        page: 0,
        nm,
        dx,
        dy,
        color,
        contents,
    };
    let steps = [
        edit("mpdf-square-1", 30.0, 20.0, Some("#00aa00"), None),
        edit("mpdf-ink-1", 30.0, 20.0, Some("#00aa00"), None),
        edit("mpdf-arrow-1", 30.0, 20.0, None, None),
        edit("mpdf-highlight-1", 0.0, 0.0, Some("#00aa00"), None),
        edit("mpdf-text-1", 0.0, -30.0, None, Some("바뀐 내용\n둘째 줄")),
    ];
    let mut current = base.clone();
    for (i, step) in steps.iter().enumerate() {
        let next = dir.join(format!("edit{i}.pdf"));
        pdfkit_edit(&current, &next, step);
        current = next;
    }

    let shift = |r: types::PdfRect, dx: f32, dy: f32| types::PdfRect {
        left: r.left + dx,
        bottom: r.bottom + dy,
        right: r.right + dx,
        top: r.top + dy,
    };
    let mut want = Vec::new();
    for a in &created {
        let mut w = a.clone();
        match a.id.as_str() {
            "mpdf-square-1" => {
                w.rect = shift(a.rect, 30.0, 20.0);
                w.style.color = "#00aa00".into();
            }
            "mpdf-ink-1" | "mpdf-arrow-1" => {
                w.points = a
                    .points
                    .iter()
                    .map(|s| {
                        s.iter()
                            .map(|p| types::PdfPoint {
                                x: p.x + 30.0,
                                y: p.y + 20.0,
                            })
                            .collect()
                    })
                    .collect();
                w.rect = shift(a.rect, 30.0, 20.0);
                if a.id == "mpdf-ink-1" {
                    w.style.color = "#00aa00".into();
                }
            }
            "mpdf-highlight-1" => w.style.color = "#00aa00".into(),
            "mpdf-text-1" => {
                w.rect = shift(a.rect, 0.0, -30.0);
                w.contents = "바뀐 내용\n둘째 줄".into();
                w.text_lines = vec!["바뀐 내용".into(), "둘째 줄".into()];
            }
            _ => {}
        }
        want.push(w);
    }
    let doc = RawDoc::open(&current);
    let got = ours(&read(&doc, 0));
    drop(doc);
    assert_eq!(got.len(), 11);
    for (g, w) in got.iter().zip(&sorted(want)) {
        assert_same(g, w);
    }
    // 손대지 않은 주석은 외부 수정으로 판정되지 않아야 합니다.
    let edited: Vec<&str> = steps.iter().map(|s| s.nm).collect();
    for (id, fields) in external_changes(&current, 0) {
        if edited.contains(&id.as_str()) {
            assert!(!fields.is_empty(), "{id} 는 고친 것으로 판정돼야 합니다");
        } else {
            assert!(
                fields.is_empty(),
                "{id} 를 고치지 않았는데 {fields:?} 로 판정됐습니다"
            );
        }
    }
    // 남의 주석은 PDFKit 이 다시 쓴 그대로 남아 있습니다(우리는 이 시험에서 건드리지 않음).
    assert!(read(&RawDoc::open(&current), 0).iter().any(|a| a.foreign));
}

/// 주석이 없는 쪽은 빈 목록이고, 위치 값이 빠진 주석은 거절합니다.
#[test]
fn empty_page_and_invalid_annotation() {
    let _guard = serial();
    let dir = workdir("invalid");
    let src = dir.join("src.pdf");
    fs::write(&src, test_pdf::sample_pdf()).unwrap();
    let doc = RawDoc::open(&src);
    assert!(read(&doc, 4).is_empty());
    let mut bad = base(
        "bad-line",
        AnnotKind::Line,
        r(0.0, 0.0, 1.0, 1.0),
        style("#000000", None, 1.0, 1.0, 0.0),
    );
    bad.points = vec![vec![p(1.0, 1.0)]];
    let err = annot::apply_ops(b(), doc.0, &[AnnotOp::Create { annotation: bad }]).unwrap_err();
    assert!(matches!(err, CoreError::InvalidArgument(_)), "{err:?}");
}
