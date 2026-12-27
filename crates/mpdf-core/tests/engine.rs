//! `Engine` 공개 API 통합 테스트입니다. 테스트 안에서 만든 소형 PDF(`src/test_pdf.rs`)로 확인합니다.
//!
//! PDFium 바인딩은 프로세스당 한 번이므로 이 파일의 테스트는 엔진 하나를 함께 씁니다.
//! 취소·우선순위·검색 양보처럼 워커를 붙잡아야 결정적으로 볼 수 있는 동작은
//! 크레이트 안의 `engine_tests` 단위 테스트가 확인합니다.

#[path = "../src/test_pdf.rs"]
mod test_pdf;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, SystemTime};

use mpdf_core::types::{
    Bitmap, DocId, OutlineNode, PageRange, PageSize, PdfPoint, PdfRect, SearchOptions, TileRequest,
};
use mpdf_core::{CoreError, Engine, ErrorKind, dev_library_path};

/// 함께 쓰는 엔진과 시험 파일 경로입니다.
struct Fixture {
    engine: Engine,
    dir: PathBuf,
    sample: PathBuf,
    cache: PathBuf,
}

/// 엔진과 시험 문서를 처음 한 번 만듭니다.
fn fixture() -> &'static Fixture {
    static FIXTURE: OnceLock<Fixture> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("mpdf-core-engine");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let sample = dir.join("sample.pdf");
        fs::write(&sample, test_pdf::sample_pdf()).unwrap();
        let cache = dir.join("cache");
        let libs = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs");
        let engine = Engine::start(
            dev_library_path(libs).unwrap(),
            cache.clone(),
            dir.join("data"),
        )
        .expect("엔진을 시작할 수 있어야 합니다");
        Fixture {
            engine,
            dir,
            sample,
            cache,
        }
    })
}

/// 시험 문서를 엽니다.
fn open_sample() -> DocId {
    let f = fixture();
    f.engine.open_document(&f.sample).unwrap().doc_id
}

/// 타일 요청을 만듭니다.
fn tile(doc: DocId, page: u32, scale: f32, x: i32, y: i32, w: u32, h: u32) -> TileRequest {
    TileRequest {
        doc_id: doc,
        page,
        scale,
        x,
        y,
        width: w,
        height: h,
        request_id: 1,
        with_annotations: true,
        rotate: 0,
    }
}

/// 비트맵의 (x, y) 픽셀입니다.
fn pixel(bitmap: &Bitmap, x: u32, y: u32) -> [u8; 4] {
    let at = ((y * bitmap.width + x) * 4) as usize;
    bitmap.rgba[at..at + 4].try_into().unwrap()
}

/// 두 사각형이 오차 안에서 같은지 확인합니다.
fn assert_rect(actual: PdfRect, expected: [f32; 4]) {
    let values = [actual.left, actual.bottom, actual.right, actual.top];
    for (a, e) in values.iter().zip(expected) {
        assert!((a - e).abs() < 0.01, "{actual:?} != {expected:?}");
    }
}

/// `Engine` 이 다른 크레이트에서 보기에도 `Send + Sync` 인지 확인합니다.
#[test]
fn engine_is_send_and_sync() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<Engine>();
    assert!(!fixture().engine.api_version().is_empty());
    assert!(fixture().engine.library_path().is_file());
}

/// 같은 프로세스에서 엔진을 두 번째로 시작하면 멈추지 않고 바인딩 오류를 돌려주는지 확인합니다.
/// 첫 엔진은 영향을 받지 않아야 합니다.
#[test]
fn second_engine_start_fails_without_hanging() {
    let f = fixture();
    let libs = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs");
    let second = Engine::start(
        dev_library_path(libs).unwrap(),
        f.dir.join("cache-second"),
        f.dir.join("data-second"),
    );
    assert!(
        matches!(&second, Err(CoreError::Pdfium(_))),
        "두 번째 바인딩은 실패해야 합니다"
    );
    assert_eq!(
        second.err().map(|error| error.kind()),
        Some(ErrorKind::EngineUnavailable)
    );
    let missing = Engine::start(
        f.dir.join("no-such-lib.dylib"),
        f.dir.join("cache-missing"),
        f.dir.join("data-missing"),
    );
    assert!(matches!(&missing, Err(CoreError::LibraryNotFound(_))));
    assert_eq!(
        missing.err().map(|error| error.kind()),
        Some(ErrorKind::EngineUnavailable)
    );
    let doc = open_sample();
    assert_eq!(f.engine.page_sizes(doc).unwrap().len(), 5);
    f.engine.close_document(doc).unwrap();
}

/// 열기·닫기와 잘못된 문서·번호에 대한 오류를 확인합니다.
#[test]
fn open_close_and_errors() {
    let f = fixture();
    let info = f.engine.open_document(&f.sample).unwrap();
    assert_eq!(info.page_count, 5);
    assert_eq!(info.file_size, fs::metadata(&f.sample).unwrap().len());
    assert_eq!(info.path, f.sample.to_string_lossy());

    assert!(matches!(
        f.engine.page_info(info.doc_id, 5),
        Err(CoreError::PageOutOfRange {
            page: 5,
            page_count: 5
        })
    ));

    f.engine.close_document(info.doc_id).unwrap();
    assert!(matches!(
        f.engine.page_sizes(info.doc_id),
        Err(CoreError::UnknownDocument(_))
    ));
    assert!(matches!(
        f.engine.page_info(info.doc_id, 0),
        Err(CoreError::UnknownDocument(_))
    ));
    assert!(matches!(
        f.engine.close_document(info.doc_id),
        Err(CoreError::UnknownDocument(_))
    ));

    let missing = f.dir.join("does-not-exist.pdf");
    assert!(matches!(
        f.engine.open_document(&missing),
        Err(CoreError::Io(_))
    ));
    let garbage = f.dir.join("garbage.pdf");
    fs::write(&garbage, b"this is not a pdf").unwrap();
    assert!(matches!(
        f.engine.open_document(&garbage),
        Err(CoreError::Pdfium(_))
    ));
}

/// `sample_pdf` 를 RC4 128비트(V2)로 암호화합니다. `user_password` 가 비어 있으면 암호 없이 열립니다.
/// lopdf 는 파일 식별자(/ID)로 키를 만들므로 고정 식별자를 넣습니다.
fn encrypted_sample(user_password: &str) -> Vec<u8> {
    use lopdf::{EncryptionState, EncryptionVersion, Object, Permissions};

    let mut doc = lopdf::Document::load_mem(&test_pdf::sample_pdf()).unwrap();
    let id = Object::string_literal("0123456789abcdef");
    doc.trailer.set("ID", Object::Array(vec![id.clone(), id]));
    let state = EncryptionState::try_from(EncryptionVersion::V2 {
        document: &doc,
        owner_password: "owner",
        user_password,
        key_length: 128,
        permissions: Permissions::all(),
    })
    .unwrap();
    doc.encrypt(&state).unwrap();
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}

/// 실제 파일을 열 때 나는 오류의 종류(화면 문구를 고르는 코드)를 확인합니다.
/// 없는 파일·PDF 가 아닌 파일·빈 파일·암호 걸린 파일입니다.
#[test]
fn open_errors_have_user_facing_kinds() {
    let f = fixture();
    let kind_of = |path: &Path| match f.engine.open_document(path) {
        Ok(info) => panic!("{} 를 열면 안 됩니다: {info:?}", path.display()),
        Err(error) => (error.kind(), error.to_string()),
    };

    let (kind, message) = kind_of(&f.dir.join("kind-missing.pdf"));
    assert_eq!(kind, ErrorKind::NotFound, "{message}");

    let text = f.dir.join("kind-text.pdf");
    fs::write(&text, "그냥 텍스트 파일입니다.\nnot a pdf\n").unwrap();
    let (kind, message) = kind_of(&text);
    assert_eq!(kind, ErrorKind::InvalidDocument, "{message}");
    assert!(!message.contains('\n'), "한 줄이어야 합니다: {message:?}");

    let empty = f.dir.join("kind-empty.pdf");
    fs::write(&empty, b"").unwrap();
    let (kind, message) = kind_of(&empty);
    assert_eq!(kind, ErrorKind::InvalidDocument, "{message}");

    // 앞 3분의 1만 남아 쪽 트리·교차 참조표가 잘린 파일도 손상입니다(PDFium 이 FormatError 를 냄).
    let truncated = f.dir.join("kind-truncated.pdf");
    let sample = test_pdf::sample_pdf();
    fs::write(&truncated, &sample[..sample.len() / 3]).unwrap();
    let (kind, message) = kind_of(&truncated);
    assert_eq!(kind, ErrorKind::InvalidDocument, "{message}");

    let locked = f.dir.join("kind-locked.pdf");
    fs::write(&locked, encrypted_sample("user")).unwrap();
    let (kind, message) = kind_of(&locked);
    assert_eq!(kind, ErrorKind::PasswordRequired, "{message}");
    // 세션 없이 그리는 표지도 같은 오류입니다.
    let cover = f.engine.cover_thumbnail(&locked, 100).unwrap_err();
    assert_eq!(cover.kind(), ErrorKind::PasswordRequired, "{cover}");

    // 소유자 암호만 있는(사용자 암호가 빈) 문서는 암호 없이 열립니다. 위 실패가 암호 때문임을 확인합니다.
    let owner_only = f.dir.join("kind-owner-only.pdf");
    fs::write(&owner_only, encrypted_sample("")).unwrap();
    let info = f.engine.open_document(&owner_only).unwrap();
    assert!(info.encrypted);
    assert_eq!(info.page_count, 5);
    // 소유자 암호가 있는 원본이라도 쪽 복사로 만든 새 문서는 보호되지 않습니다.
    let target = f.dir.join("owner-only-copy.pdf");
    f.engine
        .export_annotated_pages(info.doc_id, vec![PageRange { first: 0, last: 0 }], &target)
        .unwrap();
    let copy = f.engine.open_document(&target).unwrap();
    assert!(!copy.encrypted);
    f.engine.close_document(copy.doc_id).unwrap();
    f.engine.close_document(info.doc_id).unwrap();
}

/// 쪽 크기와 쪽 정보가 회전·CropBox·상속 MediaBox 를 반영하는지 확인합니다.
#[test]
fn page_sizes_and_info_reflect_rotation_and_cropbox() {
    let f = fixture();
    let doc = open_sample();
    let sizes = f.engine.page_sizes(doc).unwrap();
    let expected = [
        (612.0, 792.0),
        (792.0, 612.0),
        (400.0, 500.0),
        (595.0, 842.0),
        (300.0, 400.0),
    ];
    for (size, (w, h)) in sizes.iter().zip(expected) {
        assert_eq!(
            *size,
            PageSize {
                width: w,
                height: h
            }
        );
    }

    for page in 0..5 {
        let info = f.engine.page_info(doc, page).unwrap();
        assert_eq!(info.index, page);
        assert_eq!(
            info.size, sizes[page as usize],
            "page_sizes 와 page_info 가 같아야 합니다"
        );
    }

    let p0 = f.engine.page_info(doc, 0).unwrap();
    assert_eq!(p0.rotation, 0);
    assert!(p0.has_text);
    assert_rect(p0.media_box, [0.0, 0.0, 612.0, 792.0]);
    assert_rect(p0.crop_box, [0.0, 0.0, 612.0, 792.0]);

    let p1 = f.engine.page_info(doc, 1).unwrap();
    assert_eq!(p1.rotation, 90);
    assert_rect(p1.media_box, [0.0, 0.0, 612.0, 792.0]);
    assert_rect(p1.crop_box, [0.0, 0.0, 612.0, 792.0]);

    let p2 = f.engine.page_info(doc, 2).unwrap();
    assert_rect(p2.media_box, [0.0, 0.0, 612.0, 792.0]);
    assert_rect(p2.crop_box, [50.0, 100.0, 450.0, 600.0]);

    let p3 = f.engine.page_info(doc, 3).unwrap();
    assert_rect(p3.media_box, [0.0, 0.0, 595.0, 842.0]);
    assert_rect(p3.crop_box, [0.0, 0.0, 595.0, 842.0]);

    let p4 = f.engine.page_info(doc, 4).unwrap();
    assert!(
        !p4.has_text,
        "텍스트 없는 쪽은 has_text 가 거짓이어야 합니다"
    );
    f.engine.close_document(doc).unwrap();
}

/// 경로·이미지가 타일 경계에서 잘릴 때 허용하는 채널 차이입니다.
///
/// PDFium(AGG)은 비트맵 경계에서 잘린 경로의 변을 잘린 지점부터 다시 계산하므로 안티앨리어싱
/// 값이 1단계 달라질 수 있습니다. 1픽셀 오프셋에서도 생기며 쪽 원점부터 그리지 않는 한 없앨 수
/// 없습니다. 글자 이음매(이 엔진이 여백으로 막는 결함)는 수십~백 단계 차이라 이 기준에 걸립니다.
const PATH_AA_TOLERANCE: u8 = 1;

/// 쪽 하나를 타일로 나눠 그린 뒤 이어 붙여, 한 번에 그린 쪽 전체와의 차이를 요약합니다.
/// 차이가 `tolerance` 를 넘는 픽셀이 없으면 `None` 입니다.
fn stitch_and_compare(
    engine: &Engine,
    doc: DocId,
    page: u32,
    scale: f32,
    (tile_w, tile_h): (u32, u32),
    tolerance: u8,
) -> Option<String> {
    let size = engine.page_sizes(doc).unwrap()[page as usize];
    let full_w = (size.width * scale).round() as u32;
    let full_h = (size.height * scale).round() as u32;
    let full = engine
        .render_tile(tile(doc, page, scale, 0, 0, full_w, full_h))
        .unwrap();
    let mut stitched = vec![0_u8; full.rgba.len()];
    for y in (0..full_h).step_by(tile_h as usize) {
        for x in (0..full_w).step_by(tile_w as usize) {
            let (w, h) = (tile_w.min(full_w - x), tile_h.min(full_h - y));
            let part = engine
                .render_tile(tile(doc, page, scale, x as i32, y as i32, w, h))
                .unwrap();
            assert_eq!((part.width, part.height), (w, h));
            for row in 0..h {
                let src = (row * w * 4) as usize;
                let dst = (((y + row) * full_w + x) * 4) as usize;
                stitched[dst..dst + (w * 4) as usize]
                    .copy_from_slice(&part.rgba[src..src + (w * 4) as usize]);
            }
        }
    }
    diff_summary(&stitched, &full.rgba, full_w, tolerance)
}

/// 인접 타일을 이어 붙인 그림이 쪽 전체를 한 번에 그린 그림과 같은지 확인합니다.
///
/// 텍스트만 있는 쪽(3쪽)은 픽셀 단위로 완전히 같아야 하고, 경로·이미지가 섞인 쪽은
/// [`PATH_AA_TOLERANCE`] 이하의 안티앨리어싱 차이만 허용합니다. 회전·CropBox 쪽과
/// 정수·비정수 배율, 쪽 끝에 걸치는 자투리 타일을 함께 봅니다.
#[test]
fn tiles_stitch_into_full_page() {
    let f = fixture();
    let doc = open_sample();
    for scale in [1.0_f32, 1.37, 0.43, 2.0, 2.9] {
        for tiles in [(256_u32, 256_u32), (200, 150), (97, 61)] {
            let diff = stitch_and_compare(&f.engine, doc, 3, scale, tiles, 0);
            assert!(
                diff.is_none(),
                "텍스트 쪽, 배율 {scale}, 타일 {tiles:?}: {}",
                diff.unwrap_or_default()
            );
        }
    }
    for page in [0_u32, 1, 2] {
        for scale in [1.0_f32, 1.37, 0.43, 2.0] {
            for tiles in [(256_u32, 256_u32), (200, 150)] {
                let diff =
                    stitch_and_compare(&f.engine, doc, page, scale, tiles, PATH_AA_TOLERANCE);
                assert!(
                    diff.is_none(),
                    "쪽 {page}, 배율 {scale}, 타일 {tiles:?}: {}",
                    diff.unwrap_or_default()
                );
            }
        }
    }
    f.engine.close_document(doc).unwrap();
}

/// 두 RGBA 버퍼에서 채널 차이가 `tolerance` 를 넘는 픽셀을 요약합니다. 없으면 `None` 입니다.
fn diff_summary(actual: &[u8], expected: &[u8], width: u32, tolerance: u8) -> Option<String> {
    let mut count = 0;
    let mut max = 0;
    let (mut x0, mut y0, mut x1, mut y1) = (u32::MAX, u32::MAX, 0, 0);
    let mut samples = Vec::new();
    for (index, (a, e)) in actual
        .as_chunks::<4>()
        .0
        .iter()
        .zip(expected.as_chunks::<4>().0)
        .enumerate()
    {
        let delta = a.iter().zip(e).map(|(p, q)| p.abs_diff(*q)).max().unwrap();
        if delta <= tolerance {
            continue;
        }
        let (x, y) = (index as u32 % width, index as u32 / width);
        count += 1;
        max = max.max(delta);
        (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
        if samples.len() < 8 {
            samples.push(format!("({x},{y}) {a:?}≠{e:?}"));
        }
    }
    (count > 0).then(|| {
        format!(
            "{count} 픽셀 다름, 범위 ({x0},{y0})-({x1},{y1}), 최대 채널 차 {max}, 예: {}",
            samples.join(" ")
        )
    })
}

/// 타일이 RGBA·불투명이고, 쪽 밖 영역은 흰색이며, 주석 포함 여부가 반영되는지 확인합니다.
#[test]
fn tile_pixels_are_rgba_opaque_with_white_outside() {
    let f = fixture();
    let doc = open_sample();
    let page = f
        .engine
        .render_tile(tile(doc, 0, 1.0, 0, 0, 612, 792))
        .unwrap();
    assert_eq!(page.rgba.len(), 612 * 792 * 4);
    assert!(
        page.rgba.as_chunks::<4>().0.iter().all(|p| p[3] == 255),
        "알파는 모두 255 여야 합니다"
    );
    // 빨간 사각형(72,450)-(192,530)의 가운데 → 장치 좌표 (132, 792-490)
    assert_eq!(
        pixel(&page, 132, 302),
        [255, 0, 0, 255],
        "R·G·B·A 순서여야 합니다"
    );
    assert_eq!(
        pixel(&page, 5, 5),
        [255, 255, 255, 255],
        "바탕은 흰색이어야 합니다"
    );

    // 오른쪽으로 50px 삐져나간 타일: 쪽 안 50px 은 원본과 같고 바깥은 흰색
    let edge = f
        .engine
        .render_tile(tile(doc, 0, 1.0, 612 - 50, 300, 100, 20))
        .unwrap();
    for y in 0..20 {
        for x in 0..100 {
            let expected = if x < 50 {
                pixel(&page, 612 - 50 + x, 300 + y)
            } else {
                [255, 255, 255, 255]
            };
            assert_eq!(pixel(&edge, x, y), expected, "({x},{y})");
        }
    }
    // 쪽과 전혀 겹치지 않는 타일은 모두 흰색
    let outside = f
        .engine
        .render_tile(tile(doc, 0, 1.0, -500, -500, 64, 64))
        .unwrap();
    assert!(outside.rgba.iter().all(|&b| b == 255));

    // 외형 스트림이 없는 Square 주석(400,600)-(520,700), 테두리 4pt 빨강 → 왼쪽 테두리 (401, 792-650)
    let mut without = tile(doc, 0, 1.0, 380, 80, 160, 130);
    without.with_annotations = false;
    let without = f.engine.render_tile(without).unwrap();
    let with = f
        .engine
        .render_tile(tile(doc, 0, 1.0, 380, 80, 160, 130))
        .unwrap();
    assert_eq!(pixel(&without, 21, 62), [255, 255, 255, 255]);
    let border = pixel(&with, 21, 62);
    assert!(
        border[0] > 200 && border[1] < 80 && border[2] < 80,
        "주석 포함 렌더에 빨간 테두리가 보여야 합니다: {border:?}"
    );
    f.engine.close_document(doc).unwrap();
}

/// 잘못된 타일 요청이 거절되는지 확인합니다.
#[test]
fn invalid_tile_requests_are_rejected() {
    let f = fixture();
    let doc = open_sample();
    let invalid = |request: TileRequest| {
        matches!(
            f.engine.render_tile(request),
            Err(CoreError::InvalidArgument(_))
        )
    };
    assert!(invalid(tile(doc, 0, 0.0, 0, 0, 10, 10)));
    assert!(invalid(tile(doc, 0, -1.0, 0, 0, 10, 10)));
    assert!(invalid(tile(doc, 0, f32::NAN, 0, 0, 10, 10)));
    assert!(invalid(tile(doc, 0, 1.0, 0, 0, 0, 10)));
    assert!(invalid(tile(doc, 0, 1.0, 0, 0, 5000, 5000)));
    assert!(invalid(tile(doc, 0, 10_000.0, 0, 0, 10, 10)));
    assert!(matches!(
        f.engine.render_tile(tile(doc, 9, 1.0, 0, 0, 10, 10)),
        Err(CoreError::PageOutOfRange { .. })
    ));
    assert!(matches!(
        f.engine
            .render_tile(tile(doc + 10_000, 0, 1.0, 0, 0, 10, 10)),
        Err(CoreError::UnknownDocument(_))
    ));
    // 없는 번호 취소는 무시되고 이후 요청은 정상입니다.
    f.engine.cancel_renders(doc, &[1, 2, 3]);
    f.engine.cancel_renders(doc + 10_000, &[1]);
    assert!(
        f.engine
            .render_tile(tile(doc, 0, 1.0, 0, 0, 10, 10))
            .is_ok()
    );
    f.engine.close_document(doc).unwrap();
}

/// 썸네일 디스크 캐시: 두 번째 요청은 디스크에서 읽고, 파일이 바뀌면 새로 그리는지 확인합니다.
#[test]
fn thumbnail_disk_cache_hits_and_invalidates() {
    let f = fixture();
    let path = f.dir.join("thumb.pdf");
    fs::copy(&f.sample, &path).unwrap();
    let doc = f.engine.open_document(&path).unwrap().doc_id;

    let first = f.engine.render_thumbnail(doc, 0, 120).unwrap();
    assert_eq!(
        (first.width, first.height),
        (93, 120),
        "긴 변이 120 이어야 합니다"
    );
    assert!(first.rgba.as_chunks::<4>().0.iter().all(|p| p[3] == 255));
    let landscape = f.engine.render_thumbnail(doc, 1, 120).unwrap();
    assert_eq!((landscape.width, landscape.height), (120, 93));
    assert!(matches!(
        f.engine.render_thumbnail(doc, 0, 0),
        Err(CoreError::InvalidArgument(_))
    ));

    let cached = find_cache_files(&f.cache, "0-120.jpg");
    assert_eq!(
        cached.len(),
        1,
        "썸네일 파일이 하나 생겨야 합니다: {cached:?}"
    );

    // 캐시 파일을 같은 크기의 파란 그림으로 바꿔 두면 두 번째 요청은 그 그림을 돌려줘야 합니다(적중).
    write_solid_jpeg(&cached[0], 93, 120, [0, 0, 255]);
    let second = f.engine.render_thumbnail(doc, 0, 120).unwrap();
    let center = pixel(&second, 46, 60);
    assert!(
        center[2] > 200 && center[0] < 60,
        "디스크 캐시에서 읽어야 합니다: {center:?}"
    );
    f.engine.close_document(doc).unwrap();

    // 파일 수정 시각이 바뀌면 키가 달라져 새로 그립니다(무효화).
    let later = SystemTime::now() + Duration::from_secs(5);
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(later)
        .unwrap();
    let doc = f.engine.open_document(&path).unwrap().doc_id;
    let third = f.engine.render_thumbnail(doc, 0, 120).unwrap();
    assert_eq!(third.rgba, first.rgba, "새로 그린 썸네일이어야 합니다");
    assert_eq!(find_cache_files(&f.cache, "0-120.jpg").len(), 2);
    f.engine.close_document(doc).unwrap();
}

/// 캐시 폴더에서 이름이 같은 파일을 모두 찾습니다.
fn find_cache_files(cache: &Path, name: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for dir in fs::read_dir(cache.join("thumbnails")).unwrap().flatten() {
        let candidate = dir.path().join(name);
        if candidate.is_file() {
            found.push(candidate);
        }
    }
    found
}

/// 단색 JPEG 을 씁니다.
fn write_solid_jpeg(path: &Path, width: u32, height: u32, rgb: [u8; 3]) {
    let data: Vec<u8> = (0..width * height).flat_map(|_| rgb).collect();
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 90)
        .encode(&data, width, height, image::ExtendedColorType::Rgb8)
        .unwrap();
    fs::write(path, bytes).unwrap();
}

/// 목차가 책갈피 트리를 그대로 옮기는지 확인합니다(직접 대상, GoTo 동작, 대상 없음).
#[test]
fn outline_mirrors_bookmark_tree() {
    let f = fixture();
    let doc = open_sample();
    let outline = f.engine.outline(doc).unwrap();
    let simplify = |nodes: &[OutlineNode]| -> Vec<(String, Option<u32>, usize)> {
        nodes
            .iter()
            .map(|n| (n.title.clone(), n.page, n.children.len()))
            .collect()
    };
    assert_eq!(
        simplify(&outline),
        vec![
            ("Chapter 1".to_owned(), Some(0), 1),
            ("No target".to_owned(), None, 0),
            ("Crop".to_owned(), Some(2), 0),
        ]
    );
    assert_eq!(
        simplify(&outline[0].children),
        vec![("1.1 회전 쪽".to_owned(), Some(1), 0)]
    );
    f.engine.close_document(doc).unwrap();

    let many = f.dir.join("no-outline.pdf");
    fs::write(&many, test_pdf::many_pages_pdf(2)).unwrap();
    let doc = f.engine.open_document(&many).unwrap().doc_id;
    assert!(f.engine.outline(doc).unwrap().is_empty());
    f.engine.close_document(doc).unwrap();
}

/// 한글·영문 검색, 대소문자·단어 단위 옵션, 묶음 이어 받기를 확인합니다.
#[test]
fn search_finds_korean_and_english() {
    let f = fixture();
    let doc = open_sample();
    let search = |query: &str, options: SearchOptions, from: u32, count: u32| {
        f.engine.search(doc, query, options, from, count).unwrap()
    };
    let any = SearchOptions::default();

    let ko = search("자바스크립트", any, 0, 5);
    assert_eq!(ko.next_page, None);
    let pages: Vec<u32> = ko.hits.iter().map(|h| h.page).collect();
    assert_eq!(pages, vec![0, 1, 2]);
    for hit in &ko.hits {
        assert!(!hit.rects.is_empty());
        assert!(hit.snippet.contains("자바스크립트"), "{}", hit.snippet);
    }
    let rect = ko.hits[0].rects[0];
    assert!(
        rect.bottom > 610.0 && rect.top < 650.0 && rect.left > 72.0,
        "{rect:?}"
    );

    let insensitive = search("javascript", any, 0, 5);
    assert_eq!(
        insensitive.hits.iter().map(|h| h.page).collect::<Vec<_>>(),
        vec![0, 1]
    );
    let case = SearchOptions {
        match_case: true,
        whole_word: false,
    };
    assert!(search("javascript", case, 0, 5).hits.is_empty());
    assert_eq!(search("JavaScript", case, 0, 5).hits.len(), 2);
    let word = SearchOptions {
        match_case: false,
        whole_word: true,
    };
    assert!(search("Java", word, 0, 5).hits.is_empty());
    assert_eq!(search("Java", any, 0, 5).hits.len(), 2);

    let first = search("자바스크립트", any, 0, 2);
    assert_eq!(first.next_page, Some(2));
    assert_eq!(first.hits.len(), 2);
    let rest = search("자바스크립트", any, 2, 10);
    assert_eq!(rest.next_page, None);
    assert_eq!(rest.hits.len(), 1);

    let at_end = search("fox", any, 5, 1);
    assert!(at_end.hits.is_empty() && at_end.next_page.is_none());
    assert!(matches!(
        f.engine.search(doc, "fox", any, 6, 1),
        Err(CoreError::PageOutOfRange { .. })
    ));
    let empty = search("", any, 0, 5);
    assert!(empty.hits.is_empty() && empty.next_page.is_none());
    assert!(
        search("fox", any, 4, 1).hits.is_empty(),
        "텍스트 없는 쪽은 결과가 없습니다"
    );
    f.engine.close_document(doc).unwrap();
}

/// 두 점 사이 텍스트 선택이 글자 범위·줄 단위 사각형을 돌려주는지 확인합니다.
#[test]
fn text_rects_selects_between_points() {
    let f = fixture();
    let doc = open_sample();
    let find = |query: &str| {
        f.engine
            .search(doc, query, SearchOptions::default(), 0, 1)
            .unwrap()
            .hits
            .remove(0)
            .rects[0]
    };
    let quick = find("quick");
    let fox = find("fox");
    let lazy = find("lazy");
    let mid = |r: PdfRect| (r.bottom + r.top) / 2.0;

    let from = PdfPoint {
        x: quick.left + 1.0,
        y: mid(quick),
    };
    let to = PdfPoint {
        x: fox.right - 1.0,
        y: mid(fox),
    };
    let one_line = f.engine.text_rects(doc, 0, from, to).unwrap();
    assert_eq!(one_line.text, "quick brown fox");
    assert!(!one_line.rects.is_empty());
    for rect in &one_line.rects {
        assert!(rect.bottom >= quick.bottom - 1.0 && rect.top <= quick.top + 1.0);
    }
    let reversed = f.engine.text_rects(doc, 0, to, from).unwrap();
    assert_eq!(reversed.text, one_line.text);

    let two_lines = f
        .engine
        .text_rects(
            doc,
            0,
            from,
            PdfPoint {
                x: lazy.right - 1.0,
                y: mid(lazy),
            },
        )
        .unwrap();
    assert_eq!(two_lines.text, "quick brown fox jumps\nover the lazy");
    assert!(two_lines.rects.len() >= 2);

    // 글자에서 먼 점이면 가장 가까운 글자를 씁니다.
    let far = f
        .engine
        .text_rects(
            doc,
            0,
            PdfPoint { x: 0.0, y: 792.0 },
            PdfPoint { x: 0.0, y: 715.0 },
        )
        .unwrap();
    assert_eq!(far.text, "T");

    let none = f
        .engine
        .text_rects(
            doc,
            4,
            PdfPoint { x: 0.0, y: 0.0 },
            PdfPoint { x: 300.0, y: 400.0 },
        )
        .unwrap();
    assert!(none.text.is_empty() && none.rects.is_empty());
    assert!(matches!(
        f.engine.text_rects(
            doc,
            0,
            PdfPoint {
                x: f32::NAN,
                y: 0.0
            },
            to
        ),
        Err(CoreError::InvalidArgument(_))
    ));
    f.engine.close_document(doc).unwrap();
}

/// 여러 스레드가 동시에 여러 종류의 요청을 보내도 결과가 한 스레드에서 얻은 기준값과 같은지 확인합니다.
#[test]
fn concurrent_calls_from_many_threads() {
    let f = fixture();
    let doc = open_sample();
    let requests: Vec<TileRequest> = (0..3)
        .map(|page| tile(doc, page, 0.8, 40, 60, 300, 200))
        .collect();
    let expected_tiles: Vec<Vec<u8>> = requests
        .iter()
        .map(|r| f.engine.render_tile(r.clone()).unwrap().rgba)
        .collect();
    let expected_hits = f
        .engine
        .search(doc, "자바스크립트", SearchOptions::default(), 0, 5)
        .unwrap()
        .hits
        .len();
    let expected_info = f.engine.page_info(doc, 2).unwrap().crop_box;
    let expected_thumb = f.engine.render_thumbnail(doc, 4, 64).unwrap().rgba;

    let workers: Vec<_> = (0..8)
        .map(|worker| {
            let requests = requests.clone();
            let expected_tiles = expected_tiles.clone();
            let expected_thumb = expected_thumb.clone();
            thread::spawn(move || {
                let engine = &fixture().engine;
                for round in 0..20 {
                    let index = (worker + round) % 3;
                    let mut request = requests[index].clone();
                    request.request_id = (worker * 1000 + round) as u64;
                    let bitmap = engine.render_tile(request).unwrap();
                    assert_eq!(bitmap.rgba, expected_tiles[index]);
                    match round % 4 {
                        0 => {
                            let hits = engine
                                .search(doc, "자바스크립트", SearchOptions::default(), 0, 5)
                                .unwrap();
                            assert_eq!(hits.hits.len(), expected_hits);
                        }
                        1 => {
                            assert_eq!(engine.page_info(doc, 2).unwrap().crop_box, expected_info)
                        }
                        2 => {
                            let thumb = engine.render_thumbnail(doc, 4, 64).unwrap();
                            assert_eq!(thumb.rgba.len(), expected_thumb.len());
                        }
                        _ => {
                            let selection = engine
                                .text_rects(
                                    doc,
                                    0,
                                    PdfPoint { x: 80.0, y: 710.0 },
                                    PdfPoint { x: 200.0, y: 710.0 },
                                )
                                .unwrap();
                            assert!(!selection.text.is_empty());
                        }
                    }
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().expect("작업 스레드가 패닉하면 안 됩니다");
    }
    f.engine.close_document(doc).unwrap();
}
