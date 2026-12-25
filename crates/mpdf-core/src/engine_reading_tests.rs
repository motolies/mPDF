//! 읽기 편의(보기 회전 렌더·링크·영역 글자) 엔진 테스트입니다. `engine_tests` 의 공용 엔진(주석 대역,
//! 작은 쪽 캐시)을 씁니다.

use std::fs;
use std::path::PathBuf;

use crate::engine_tests::{fixture, serial};
use crate::types::{
    Bitmap, DocId, LinkTarget, PageEdit, PageEditEntry, PageLink, PdfPoint, PdfRect, TileRequest,
};
use crate::{CoreError, Engine, test_pdf};

/// 시험 폴더 아래에 시험 문서를 새로 씁니다.
fn write(name: &str, bytes: &[u8]) -> PathBuf {
    let dir = fixture().dir.join("reading");
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    fs::write(&path, bytes).unwrap();
    path
}

/// 보기 회전을 준 타일 요청입니다.
fn rotated(
    doc: DocId,
    page: u32,
    scale: f32,
    rotate: u16,
    area: (i32, i32, u32, u32),
) -> TileRequest {
    let (x, y, width, height) = area;
    TileRequest {
        doc_id: doc,
        page,
        scale,
        x,
        y,
        width,
        height,
        request_id: 1,
        with_annotations: false,
        rotate,
    }
}

/// 쪽 전체를 보기 회전해 한 장으로 그립니다. 회전한 그림 크기는 쪽 크기의 가로·세로를 바꾼 값입니다.
fn whole(engine: &Engine, doc: DocId, page: u32, scale: f32, rotate: u16) -> Bitmap {
    let size = engine.page_sizes(doc).unwrap()[page as usize];
    let (w, h) = (
        (size.width * scale).round() as u32,
        (size.height * scale).round() as u32,
    );
    let (w, h) = if rotate % 180 == 90 { (h, w) } else { (w, h) };
    let bitmap = engine
        .render_tile(rotated(doc, page, scale, rotate, (0, 0, w, h)))
        .unwrap();
    assert_eq!((bitmap.width, bitmap.height), (w, h));
    bitmap
}

/// 비트맵의 (x, y) 픽셀의 RGB 입니다.
fn rgb(bitmap: &Bitmap, x: u32, y: u32) -> [u8; 3] {
    let at = ((y * bitmap.width + x) * 4) as usize;
    [bitmap.rgba[at], bitmap.rgba[at + 1], bitmap.rgba[at + 2]]
}

const RED: [u8; 3] = [255, 0, 0];
const GREEN: [u8; 3] = [0, 255, 0];
const BLUE: [u8; 3] = [0, 0, 255];
const BLACK: [u8; 3] = [0, 0, 0];

/// 그림의 네 모서리 안쪽 10px 의 색입니다(왼쪽 위, 오른쪽 위, 오른쪽 아래, 왼쪽 아래).
fn corners(bitmap: &Bitmap) -> [[u8; 3]; 4] {
    let (w, h) = (bitmap.width, bitmap.height);
    [
        rgb(bitmap, 10, 10),
        rgb(bitmap, w - 11, 10),
        rgb(bitmap, w - 11, h - 11),
        rgb(bitmap, 10, h - 11),
    ]
}

/// 보기 회전 0·90·180·270 이 시계 방향 회전이고, 쪽의 /Rotate 에 더해지는지 확인합니다.
#[test]
fn view_rotation_turns_page_clockwise_on_top_of_page_rotate() {
    let _serial = serial();
    let engine = &fixture().engine;
    let path = write("corners.pdf", &test_pdf::corners_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    let cases = [
        (0_u16, (200, 300), [RED, GREEN, BLUE, BLACK]),
        (90, (300, 200), [BLACK, RED, GREEN, BLUE]),
        (180, (200, 300), [BLUE, BLACK, RED, GREEN]),
        (270, (300, 200), [GREEN, BLUE, BLACK, RED]),
    ];
    for (rotate, size, expected) in cases {
        let bitmap = whole(engine, doc, 0, 1.0, rotate);
        assert_eq!((bitmap.width, bitmap.height), size, "{rotate}");
        assert_eq!(corners(&bitmap), expected, "0쪽 보기 회전 {rotate}");
    }
    // 1쪽은 /Rotate 90 이라 보기 회전 0 이 0쪽의 90 과 같고, 보기 회전이 그 위에 더해집니다.
    let page_rotated = [
        (0_u16, [BLACK, RED, GREEN, BLUE]),
        (90, [BLUE, BLACK, RED, GREEN]),
        (180, [GREEN, BLUE, BLACK, RED]),
        (270, [RED, GREEN, BLUE, BLACK]),
    ];
    for (rotate, expected) in page_rotated {
        let bitmap = whole(engine, doc, 1, 1.0, rotate);
        assert_eq!(
            corners(&bitmap),
            expected,
            "1쪽(/Rotate 90) 보기 회전 {rotate}"
        );
    }
    // /Rotate 90 쪽을 270 더 돌리면 회전 없는 쪽과 같은 그림입니다.
    let plain = whole(engine, doc, 0, 1.0, 0);
    let back = whole(engine, doc, 1, 1.0, 270);
    assert_eq!(back.rgba, plain.rgba);
    engine.close_document(doc).unwrap();
}

/// 보기 회전한 그림을 타일로 나눠 그려 이어 붙이면 한 장으로 그린 것과 같은지 확인합니다
/// (회전·CropBox 쪽, 비정수 배율, 쪽 끝 자투리 타일 포함).
#[test]
fn rotated_tiles_stitch_into_whole_rotated_page() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.sample).unwrap().doc_id;
    for page in [0_u32, 1, 2, 3] {
        for rotate in [90_u16, 180, 270] {
            for scale in [1.0_f32, 1.37] {
                let full = whole(engine, doc, page, scale, rotate);
                let (w, h) = (full.width, full.height);
                let (tile_w, tile_h) = (200_u32, 150_u32);
                let mut stitched = vec![0_u8; full.rgba.len()];
                for y in (0..h).step_by(tile_h as usize) {
                    for x in (0..w).step_by(tile_w as usize) {
                        let (tw, th) = (tile_w.min(w - x), tile_h.min(h - y));
                        let part = engine
                            .render_tile(rotated(
                                doc,
                                page,
                                scale,
                                rotate,
                                (x as i32, y as i32, tw, th),
                            ))
                            .unwrap();
                        for row in 0..th {
                            let src = (row * tw * 4) as usize;
                            let dst = (((y + row) * w + x) * 4) as usize;
                            stitched[dst..dst + (tw * 4) as usize]
                                .copy_from_slice(&part.rgba[src..src + (tw * 4) as usize]);
                        }
                    }
                }
                // 경로·이미지는 타일 경계에서 안티앨리어싱 값이 1단계 달라질 수 있습니다(tests/engine.rs 와 같은 기준).
                let worst = stitched
                    .iter()
                    .zip(&full.rgba)
                    .map(|(a, b)| a.abs_diff(*b))
                    .max()
                    .unwrap();
                assert!(
                    worst <= 1,
                    "쪽 {page}, 보기 회전 {rotate}, 배율 {scale}: 최대 채널 차 {worst}"
                );
            }
        }
    }
    engine.close_document(doc).unwrap();
}

/// "쪽 밖 타일은 흰색으로 바로 응답" 과 크기 검사가 회전한 그림 기준인지, 잘못된 회전을 거절하는지 확인합니다.
#[test]
fn rotated_bounds_and_invalid_rotation() {
    let _serial = serial();
    let engine = &fixture().engine;
    let path = write("corners-bounds.pdf", &test_pdf::corners_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    // 0쪽(200×300)에서 x=210 은 회전 없이는 쪽 밖이지만, 90도 돌린 그림(300×200)에서는 오른쪽 위 빨강입니다.
    let area = (210, 0, 90, 30);
    let flat = engine.render_tile(rotated(doc, 0, 1.0, 0, area)).unwrap();
    assert!(
        flat.rgba.iter().all(|&v| v == 255),
        "회전 없으면 쪽 밖입니다"
    );
    let turned = engine.render_tile(rotated(doc, 0, 1.0, 90, area)).unwrap();
    assert_eq!(rgb(&turned, 75, 10), RED);
    // 270도 돌린 그림의 아래쪽(y 200 이상)은 쪽 밖입니다.
    let below = engine
        .render_tile(rotated(doc, 0, 1.0, 270, (0, 200, 64, 64)))
        .unwrap();
    assert!(below.rgba.iter().all(|&v| v == 255));
    for bad in [45_u16, 360, 1, 271] {
        let error = engine
            .render_tile(rotated(doc, 0, 1.0, bad, (0, 0, 10, 10)))
            .unwrap_err();
        assert!(
            matches!(error, CoreError::InvalidArgument(_)),
            "{bad}: {error:?}"
        );
    }
    engine.close_document(doc).unwrap();
}

/// `rotate` 가 없는 예전 형식의 요청은 회전 0 으로 읽히고, 그림도 회전 0 과 같은지 확인합니다.
#[test]
fn tile_request_without_rotate_reads_as_zero() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.sample).unwrap().doc_id;
    let request: TileRequest = serde_json::from_value(serde_json::json!({
        "docId": doc, "page": 1, "scale": 0.5, "x": 10, "y": 20, "width": 120, "height": 90,
        "requestId": 7, "withAnnotations": false
    }))
    .unwrap();
    assert_eq!(request.rotate, 0);
    let old = engine.render_tile(request).unwrap();
    let explicit = engine
        .render_tile(rotated(doc, 1, 0.5, 0, (10, 20, 120, 90)))
        .unwrap();
    assert_eq!(old.rgba, explicit.rgba);
    engine.close_document(doc).unwrap();
}

/// 쪽 링크 목록입니다.
fn links(engine: &Engine, doc: DocId, page: u32) -> Vec<PageLink> {
    engine.page_links(doc, page).unwrap()
}

/// 사각형입니다.
fn rect(left: f32, bottom: f32, right: f32, top: f32) -> PdfRect {
    PdfRect {
        left,
        bottom,
        right,
        top,
    }
}

/// 쪽으로 가는 대상입니다.
fn to_page(page: u32, point: Option<(f32, f32)>) -> LinkTarget {
    LinkTarget::Page {
        page,
        point: point.map(|(x, y)| PdfPoint { x, y }),
    }
}

/// `/Dest`·GoTo·URI 링크를 읽고, 링크 없는 쪽은 빈 목록이며, 쪽 편집 뒤에는 새 쪽 구성을 따르는지
/// (지운 쪽으로 가던 링크는 빠짐) 확인합니다.
#[test]
fn page_links_read_dest_goto_and_uri_and_follow_page_edits() {
    let _serial = serial();
    crate::fake_annot::reset();
    let engine = &fixture().engine;
    let path = write("linked.pdf", &test_pdf::linked_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    let near = rect(20.0, 300.0, 120.0, 330.0);
    assert_eq!(
        links(engine, doc, 0),
        vec![
            PageLink {
                rect: near,
                target: to_page(2, None)
            },
            PageLink {
                rect: rect(150.0, 300.0, 250.0, 330.0),
                target: LinkTarget::Uri {
                    uri: "https://example.com/".into()
                }
            },
        ]
    );
    assert!(links(engine, doc, 1).is_empty(), "링크 없는 쪽");
    assert_eq!(
        links(engine, doc, 2),
        vec![PageLink {
            rect: near,
            target: to_page(0, None)
        }]
    );
    assert_eq!(
        links(engine, doc, 3),
        vec![PageLink {
            rect: near,
            target: to_page(1, None)
        }]
    );
    assert!(matches!(
        engine.page_links(doc, 4),
        Err(CoreError::PageOutOfRange { .. })
    ));

    // 1쪽을 지우고 3쪽을 맨 앞으로: [옛 3, 옛 0, 옛 2]
    let edit = PageEdit {
        pages: [3, 0, 2]
            .into_iter()
            .map(|source| PageEditEntry {
                source,
                rotate_by: 0,
            })
            .collect(),
        blanks: Vec::new(),
    };
    engine.apply_page_edits(doc, edit, None, None).unwrap();
    assert!(
        links(engine, doc, 0).is_empty(),
        "지운 쪽으로 가던 링크는 뺍니다"
    );
    let first = links(engine, doc, 1);
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].target, to_page(2, None));
    assert!(matches!(first[1].target, LinkTarget::Uri { .. }));
    assert_eq!(links(engine, doc, 2)[0].target, to_page(1, None));
    engine.close_document(doc).unwrap();
}

/// 도착 위치(`/XYZ`)·이름 붙은 대상·뒤집힌 사각형을 읽고, 다른 파일·실행·스크립트·없는 쪽·빈 주소·대상
/// 없는 링크와 링크가 아닌 주석은 넣지 않는지 확인합니다.
#[test]
fn page_links_keep_only_reachable_targets() {
    let _serial = serial();
    let engine = &fixture().engine;
    let path = write("link-cases.pdf", &test_pdf::link_cases_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    assert_eq!(
        links(engine, doc, 0),
        vec![
            PageLink {
                rect: rect(10.0, 10.0, 60.0, 30.0),
                target: to_page(1, Some((50.0, 250.0)))
            },
            PageLink {
                rect: rect(70.0, 10.0, 120.0, 30.0),
                target: to_page(1, Some((0.0, 200.0)))
            },
            PageLink {
                rect: rect(130.0, 10.0, 180.0, 30.0),
                target: to_page(1, None)
            },
            PageLink {
                rect: rect(190.0, 10.0, 240.0, 30.0),
                target: to_page(1, Some((10.0, 20.0)))
            },
            PageLink {
                rect: rect(250.0, 40.0, 290.0, 60.0),
                target: LinkTarget::Uri {
                    uri: "mailto:someone@example.com".into()
                }
            },
        ]
    );
    assert!(links(engine, doc, 1).is_empty());
    engine.close_document(doc).unwrap();
}

/// 영역 글자입니다.
fn region(engine: &Engine, doc: DocId, page: u32, area: PdfRect) -> String {
    engine.region_text(doc, page, area).unwrap()
}

/// 사각형 안 글자: 글자 있는 쪽의 일부·여러 줄·한글, 빈 영역, 글자층 없는 쪽, /Rotate 쪽, 뒤집힌 사각형,
/// 잘못된 값을 확인합니다.
#[test]
fn region_text_reads_text_inside_rect() {
    let _serial = serial();
    let f = fixture();
    let engine = &f.engine;
    let doc = engine.open_document(&f.sample).unwrap().doc_id;
    // 0쪽 첫 줄(72,700, 24pt Helvetica)에서 "The quick" 까지(약 72~176pt)만 덮습니다.
    assert_eq!(
        region(engine, doc, 0, rect(60.0, 695.0, 178.0, 725.0)).trim(),
        "The quick"
    );
    let two_lines = region(engine, doc, 0, rect(60.0, 665.0, 560.0, 725.0));
    assert_eq!(
        two_lines,
        format!("{}\n{}", test_pdf::LINE_EN_1, test_pdf::LINE_EN_2)
    );
    assert!(!two_lines.contains('\r'));
    assert_eq!(
        region(engine, doc, 0, rect(60.0, 615.0, 560.0, 640.0)).trim(),
        test_pdf::LINE_KO
    );
    // 꼭짓점 순서가 뒤집혀도 같습니다.
    assert_eq!(
        region(engine, doc, 0, rect(560.0, 725.0, 60.0, 665.0)),
        two_lines
    );
    assert_eq!(
        region(engine, doc, 0, rect(300.0, 50.0, 400.0, 100.0)),
        "",
        "빈 영역"
    );
    assert_eq!(
        region(engine, doc, 4, rect(0.0, 0.0, 300.0, 400.0)),
        "",
        "글자층 없는 쪽"
    );
    // 1쪽(/Rotate 90)도 사용자 공간 좌표로 고릅니다.
    assert_eq!(
        region(engine, doc, 1, rect(60.0, 695.0, 400.0, 725.0)).trim(),
        "Rotated page JavaScript"
    );
    assert!(matches!(
        engine.region_text(doc, 0, rect(f32::NAN, 0.0, 1.0, 1.0)),
        Err(CoreError::InvalidArgument(_))
    ));
    assert!(matches!(
        engine.region_text(doc, 9, rect(0.0, 0.0, 1.0, 1.0)),
        Err(CoreError::PageOutOfRange { .. })
    ));
    engine.close_document(doc).unwrap();
}

/// 윤곽 없는 OCR 글꼴의 보이지 않는 글자층도 줄을 덮는 영역이면 글자를 돌려주는지 확인합니다(스캔 책의 글자층).
#[test]
fn region_text_reads_glyphless_ocr_layer() {
    let _serial = serial();
    let engine = &fixture().engine;
    let path = write("glyphless-region.pdf", &test_pdf::glyphless_pdf());
    let doc = engine.open_document(&path).unwrap().doc_id;
    // 1줄: 기준선 700, 24pt, 어센트 0.8em·디센트 0.2em
    assert_eq!(
        region(engine, doc, 0, rect(60.0, 690.0, 300.0, 725.0)).trim(),
        test_pdf::GLYPHLESS_LINE
    );
    engine.close_document(doc).unwrap();
}
