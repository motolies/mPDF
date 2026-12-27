//! 선택 영역의 글자 복사와 문서 OCR용 낱말 위치 인식을 함께 처리합니다.
//!
//! - 영역 복사는 그 영역만 인식하고 결과를 저장하지 않습니다. 줄은 위에서 아래 순서로 줄바꿈해 잇고, 글자를 찾지
//!   못하면 빈 문자열입니다.
//! - macOS: Vision 의 글자 인식 요청(`VNRecognizeTextRequest`)을 씁니다. 인식 언어는 한국어·영어, 정확도
//!   우선, 언어 교정을 켭니다. 한국어는 요청 판 3(macOS 13+)부터 되므로 판을 3으로 고정합니다(앱의 최소
//!   macOS 는 15). 메인 스레드가 필요 없으므로 명령의 블로킹 풀 스레드에서 돌리고, 그리기만 PDFium 워커에
//!   맡깁니다(인식하는 동안 워커를 막지 않습니다).
//! - 그 밖의 OS: 그리기 전에 `unsupported` 오류로 거절합니다.

use mpdf_core::types::{Bitmap, OcrWord};
use mpdf_core::{Engine, ErrorKind};

use crate::error::CommandError;
use crate::region::{self, RegionRequest};

/// 지원하지 않는 OS 에서 돌려주는 문구입니다.
const UNSUPPORTED_MESSAGE: &str = "이 운영체제에서는 글자 인식을 지원하지 않습니다";

/// 인식한 줄 하나입니다. 위치는 Vision 관례대로 그림 크기에 대한 비율(0~1)이고 원점은 왼쪽 아래입니다.
#[derive(Debug, serde::Serialize, serde::Deserialize, Clone)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) struct RecognizedLine {
    pub(crate) text: String,
    /// 줄 상자의 위쪽 변입니다(클수록 그림의 위).
    top: f64,
    /// 줄 상자의 왼쪽 변입니다.
    left: f64,
    pub(crate) confidence: f32,
    pub(crate) words: Vec<OcrWord>,
}

/// 낱말 위치를 유지하면서 인식 문자열에 실제로 있던 공백을 사이에 배치합니다.
pub(crate) fn spaced(words: &[OcrWord], text: &str) -> Vec<OcrWord> {
    let mut out = Vec::new();
    let mut rest = text;
    for (i, w) in words.iter().enumerate() {
        let Some((gap, tail)) = rest.split_once(&w.text) else {
            return words.to_vec();
        };
        rest = tail;
        if i > 0 && !gap.is_empty() && gap.chars().all(char::is_whitespace) {
            let prev = &words[i - 1];
            let left = prev.right.min(w.left - (w.right - w.left) * 0.01).max(0.);
            if left < w.left {
                out.push(OcrWord {
                    text: " ".repeat(gap.chars().count()),
                    left,
                    right: w.left,
                    top: prev.top,
                    bottom: prev.bottom,
                });
            }
        }
        out.push(w.clone());
    }
    out
}

/// 문서 인식용 낱말을 위에서 아래로 정렬합니다. 같은 위치에 겹친 후보는 신뢰도가 높은 것을 남깁니다.
pub(crate) fn recognize_page(bitmap: &Bitmap) -> Result<Vec<OcrWord>, CommandError> {
    scan_lines(bitmap).map(|v| {
        v.into_iter()
            .flat_map(|line| spaced(&line.words, &line.text))
            .collect()
    })
}

/// 좌우 열이 분명히 갈라진 쪽은 열별로 읽고, 줄 신뢰도를 별도로 남깁니다.
pub(crate) fn scan_lines(bitmap: &Bitmap) -> Result<Vec<RecognizedLine>, CommandError> {
    let mut lines = platform::recognize_lines(bitmap.width, bitmap.height, &bitmap.rgba, true)?;
    lines.sort_by(|a, b| {
        b.top
            .total_cmp(&a.top)
            .then(a.left.total_cmp(&b.left))
            .then(b.confidence.total_cmp(&a.confidence))
    });
    lines.dedup_by(|a, b| a.top == b.top && a.left == b.left && a.text == b.text);
    let left = lines
        .iter()
        .filter(|line| line.words.last().is_some_and(|w| w.right < 0.49))
        .count();
    let right = lines.iter().filter(|line| line.left > 0.51).count();
    if left >= 3 && right >= 3 && left + right == lines.len() {
        lines.sort_by_key(|line| line.left > 0.51);
    }
    Ok(lines)
}

/// 쪽 영역을 그려 글자를 인식합니다. 엔진을 부르므로 블로킹 풀에서 부릅니다.
pub fn recognize_region(engine: &Engine, request: &RegionRequest) -> Result<String, CommandError> {
    if cfg!(not(target_os = "macos")) {
        return Err(CommandError::new(
            ErrorKind::Unsupported,
            UNSUPPORTED_MESSAGE,
        ));
    }
    let bitmap = region::render(engine, request)?;
    platform::recognize_lines(bitmap.width, bitmap.height, &bitmap.rgba, false).map(join_lines)
}

/// 줄을 위에서 아래(같은 높이면 왼쪽에서 오른쪽) 순서로 정렬해 줄바꿈으로 잇습니다. 빈 줄은 뺍니다.
fn join_lines(mut lines: Vec<RecognizedLine>) -> String {
    lines.retain(|line| !line.text.trim().is_empty());
    lines.sort_by(|a, b| b.top.total_cmp(&a.top).then(a.left.total_cmp(&b.left)));
    lines
        .iter()
        .map(|line| line.text.trim())
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(target_os = "macos")]
mod platform {
    use mpdf_core::types::OcrWord;
    use objc2::AllocAnyThread;
    use objc2::rc::autoreleasepool;
    use objc2_core_foundation::CGRect;
    use objc2_core_foundation::{CFData, CFRetained};
    use objc2_core_graphics::{
        CGBitmapInfo, CGColorRenderingIntent, CGColorSpace, CGDataProvider, CGImage,
        CGImageAlphaInfo,
    };
    use objc2_foundation::{NSArray, NSDictionary, NSRange, NSString};
    use objc2_vision::{
        VNImageRequestHandler, VNRecognizeTextRequest, VNRecognizeTextRequestRevision3,
        VNRecognizedText, VNRequest, VNRequestTextRecognitionLevel,
    };

    use super::RecognizedLine;
    use crate::error::CommandError;

    /// 인식 언어입니다(우선순위 순).
    const LANGUAGES: [&str; 2] = ["ko-KR", "en-US"];

    /// RGBA 그림(행 우선, 픽셀당 4바이트)에서 글자 줄을 인식합니다. 글자가 없으면 빈 목록입니다.
    /// 만든 Objective-C 객체는 이 함수 안의 자동 해제 풀에서 모두 풀립니다(블로킹 풀 스레드에는 풀이 없음).
    pub(super) fn recognize_lines(
        width: u32,
        height: u32,
        rgba: &[u8],
        with_words: bool,
    ) -> Result<Vec<RecognizedLine>, CommandError> {
        autoreleasepool(|_| {
            let image = cg_image(width, height, rgba)?;
            let request = VNRecognizeTextRequest::new();
            // SAFETY: 판 3은 macOS 13 부터 있고 앱의 최소 macOS 는 15 입니다.
            unsafe { request.setRevision(VNRecognizeTextRequestRevision3) };
            let languages = LANGUAGES.map(NSString::from_str);
            request.setRecognitionLanguages(&NSArray::from_retained_slice(&languages));
            request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
            request.setUsesLanguageCorrection(true);

            let options = NSDictionary::new();
            // SAFETY: 새로 할당한 처리기를 방금 만든 그림과 빈 선택 사항으로 초기화합니다.
            let handler = unsafe {
                VNImageRequestHandler::initWithCGImage_options(
                    VNImageRequestHandler::alloc(),
                    &image,
                    &options,
                )
            };
            let base: &VNRequest = &request;
            handler
                .performRequests_error(&NSArray::from_slice(&[base]))
                .map_err(|error| {
                    CommandError::other(format!(
                        "글자를 인식하지 못했습니다: {}",
                        error.localizedDescription()
                    ))
                })?;

            let observations = request
                .results()
                .map(|list| list.to_vec())
                .unwrap_or_default();
            Ok(observations
                .iter()
                .filter_map(|observation| {
                    let best = observation.topCandidates(1).to_vec().into_iter().next()?;
                    // SAFETY: 인식 요청이 돌려준 관측의 상자 조회입니다.
                    let bounds = unsafe { observation.boundingBox() };
                    let text = best.string().to_string();
                    let words = if with_words {
                        word_boxes(&best, &text, bounds)
                    } else {
                        Vec::new()
                    };
                    Some(RecognizedLine {
                        text,
                        words,
                        confidence: best.confidence(),
                        top: bounds.origin.y + bounds.size.height,
                        left: bounds.origin.x,
                    })
                })
                .collect())
        })
    }

    /// Vision의 왼쪽 아래 원점을 표시 쪽의 왼쪽 위 원점으로 옮깁니다.
    fn word(text: &str, rect: CGRect) -> Option<OcrWord> {
        let unit = |v: f64| v.clamp(0., 1.) as f32;
        let left = unit(rect.origin.x);
        let right = unit(rect.origin.x + rect.size.width);
        let bottom = unit(1. - rect.origin.y);
        let top = unit(1. - rect.origin.y - rect.size.height);
        (!text.is_empty() && left < right && top < bottom).then(|| OcrWord {
            text: text.to_owned(),
            left,
            top,
            right,
            bottom,
        })
    }

    /// 정확도 우선 모드의 위치 정밀도는 낱말 단위입니다. 범위 조회가 실패하거나 같은 상자가
    /// 반복되면 글자를 빠뜨리지 않도록 줄 전체와 그 위치를 한 번만 반환합니다.
    fn word_boxes(best: &VNRecognizedText, text: &str, bounds: CGRect) -> Vec<OcrWord> {
        let mut words: Vec<OcrWord> = Vec::new();
        let mut offset = 0;
        for part in text.split_inclusive(char::is_whitespace) {
            let token = part.trim_end();
            let range = NSRange::new(offset, token.encode_utf16().count());
            offset += part.encode_utf16().count();
            if token.is_empty() {
                continue;
            }
            // SAFETY: 인식 후보 문자열의 UTF-16 단위 범위와 그 낱말의 관측 상자입니다.
            let item = unsafe {
                best.boundingBoxForRange_error(range)
                    .ok()
                    .and_then(|obs| word(token, obs.boundingBox()))
            };
            match item {
                Some(item) if words.last().is_none_or(|prev| prev.left < item.left) => {
                    words.push(item)
                }
                _ => return word(text.trim(), bounds).into_iter().collect(),
            }
        }
        words
    }

    /// RGBA 바이트를 복사해 CGImage 를 만듭니다. 알파는 쓰지 않습니다(쪽 그림은 불투명).
    fn cg_image(width: u32, height: u32, rgba: &[u8]) -> Result<CFRetained<CGImage>, CommandError> {
        let (width, height) = (width as usize, height as usize);
        if width == 0 || height == 0 || rgba.len() != width * height * 4 {
            return Err(CommandError::other(format!(
                "그림 크기가 맞지 않습니다: {width}×{height} 에 {}바이트",
                rgba.len()
            )));
        }
        let failed = || CommandError::other("인식할 그림을 만들지 못했습니다");
        let data = CFData::from_bytes(rgba);
        let provider = CGDataProvider::with_cf_data(Some(&data)).ok_or_else(failed)?;
        let space = CGColorSpace::new_device_rgb().ok_or_else(failed)?;
        // SAFETY: 8비트 4채널(RGBX) 행 우선 그림이며 길이는 위에서 확인했습니다. 색 변환표(decode)는 쓰지 않습니다.
        unsafe {
            CGImage::new(
                width,
                height,
                8,
                32,
                width * 4,
                Some(&space),
                CGBitmapInfo(CGImageAlphaInfo::NoneSkipLast.0),
                Some(&provider),
                std::ptr::null(),
                false,
                CGColorRenderingIntent::RenderingIntentDefault,
            )
        }
        .ok_or_else(failed)
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use mpdf_core::ErrorKind;

    use super::{RecognizedLine, UNSUPPORTED_MESSAGE};
    use crate::error::CommandError;

    /// 이 OS 에서는 글자 인식을 지원하지 않습니다.
    pub(super) fn recognize_lines(
        _width: u32,
        _height: u32,
        _rgba: &[u8],
        _with_words: bool,
    ) -> Result<Vec<RecognizedLine>, CommandError> {
        Err(CommandError::new(
            ErrorKind::Unsupported,
            UNSUPPORTED_MESSAGE,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 시험용 줄입니다.
    fn line(text: &str, top: f64, left: f64) -> RecognizedLine {
        RecognizedLine {
            text: text.to_owned(),
            top,
            left,
            confidence: 1.,
            words: vec![],
        }
    }

    /// Vision 좌표(왼쪽 아래 원점)를 위에서 아래, 같은 높이면 왼쪽에서 오른쪽 순서로 바꾸고 빈 줄은 뺍니다.
    #[test]
    fn joins_lines_top_to_bottom_then_left_to_right() {
        let lines = vec![
            line("셋째 줄", 0.2, 0.1),
            line("  ", 0.5, 0.1),
            line("첫 줄 오른쪽", 0.9, 0.6),
            line(" 첫 줄 왼쪽 ", 0.9, 0.1),
            line("둘째 줄", 0.6, 0.3),
        ];
        assert_eq!(
            join_lines(lines),
            "첫 줄 왼쪽\n첫 줄 오른쪽\n둘째 줄\n셋째 줄"
        );
        assert_eq!(join_lines(Vec::new()), "");
    }

    /// 지원하지 않는 OS 는 그리기 전에 `unsupported` 로 거절합니다.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn other_platforms_are_unsupported() {
        let error = platform::recognize_lines(1, 1, &[255; 4], false).unwrap_err();
        assert_eq!(error.code, ErrorKind::Unsupported);
    }

    /// 함께 쓰는 엔진과 시험 PDF 경로입니다.
    #[cfg(target_os = "macos")]
    struct Fixture {
        engine: Engine,
        sample: std::path::PathBuf,
    }

    /// 실제 엔진과 시험 PDF(코어 `test_pdf::sample_pdf`)를 처음 한 번 만들어 함께 씁니다(코어 시험의 `fixture` 와 같은 방식).
    ///
    /// pdfium-render 는 바인딩을 프로세스 전역에 한 번만 등록합니다. 시험마다 엔진을 따로 띄우면 두 시작이 우연히
    /// 겹칠 때만 통과하고, 늦게 시작한 쪽은 `PdfiumLibraryBindingsAlreadyInitialized` 로 실패합니다.
    /// 파일은 checkout 의 `target/tmp/mpdf-shell-ocr` 에 둡니다.
    #[cfg(target_os = "macos")]
    fn fixture() -> &'static Fixture {
        static FIXTURE: std::sync::OnceLock<Fixture> = std::sync::OnceLock::new();
        FIXTURE.get_or_init(|| {
            let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
            let dir = root
                .join("../target/tmp/mpdf-shell-ocr")
                .join(std::process::id().to_string());
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let sample = dir.join("sample.pdf");
            std::fs::write(&sample, crate::test_pdf::sample_pdf()).unwrap();
            let engine = Engine::start(
                mpdf_core::dev_library_path(root.join("libs"))
                    .expect("PDFium(scripts/fetch-pdfium.sh)"),
                dir.join("cache"),
                dir.join("data"),
            )
            .expect("엔진을 시작할 수 있어야 합니다");
            Fixture { engine, sample }
        })
    }

    /// 함께 쓰는 엔진에서 시험 PDF 를 엽니다.
    #[cfg(target_os = "macos")]
    fn engine_with_sample() -> (&'static Engine, mpdf_core::types::DocId) {
        let fixture = fixture();
        let doc_id = fixture
            .engine
            .open_document(&fixture.sample)
            .unwrap()
            .doc_id;
        (&fixture.engine, doc_id)
    }

    /// 실제 문서로 한글 인식을 확인합니다(무시 표시, 파일은 읽기만 합니다). 스캔 책처럼 한글이 그림으로 든 문서를 줍니다.
    /// `MPDF_OCR_FILE=<pdf 경로> [MPDF_OCR_PAGE=<0부터>] cargo test -p mpdf real_document -- --ignored --nocapture`
    /// 쪽의 가운데 띠(높이의 3분의 1)를 약 300dpi 로 그려 인식한 글자를 찍고, 한글이 들어 있는지 봅니다.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "실제 문서 경로(MPDF_OCR_FILE)가 필요합니다"]
    fn recognizes_korean_in_a_real_document() {
        let Some(file) = std::env::var_os("MPDF_OCR_FILE") else {
            eprintln!("MPDF_OCR_FILE 이 없어 건너뜁니다");
            return;
        };
        let page: u32 = std::env::var("MPDF_OCR_PAGE")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        let engine = &fixture().engine;
        let doc_id = engine
            .open_document(std::path::Path::new(&file))
            .unwrap()
            .doc_id;
        let size = engine.page_sizes(doc_id).unwrap()[page as usize];
        let limit = region::MAX_REGION_SIDE as f32;
        let scale = (300.0_f32 / 72.0).min(limit / size.width);
        let width = (size.width * scale).floor() as u32;
        let height = ((size.height * scale / 3.0).floor() as u32).min(region::MAX_REGION_SIDE);
        let request = RegionRequest {
            doc_id,
            page,
            scale,
            x: 0,
            y: height as i32,
            width,
            height,
            rotate: 0,
        };

        let started = std::time::Instant::now();
        let text = recognize_region(engine, &request).unwrap();
        eprintln!(
            "{}쪽 가운데 띠 {width}×{height}px, {:.0}ms, {}자:\n{text}",
            page + 1,
            started.elapsed().as_secs_f64() * 1000.0,
            text.chars().count()
        );
        assert!(
            text.chars().any(|c| ('가'..='힣').contains(&c)),
            "한글이 인식되지 않았습니다: {text:?}"
        );
    }

    /// 실제 엔진으로 시험 PDF 0쪽의 글자 줄 영역을 그려 Vision 으로 인식합니다. 영문 두 줄
    /// (`LINE_EN_1`·`LINE_EN_2`)이 그 순서대로 나와야 합니다. 마침표 같은 문장 부호는 인식이 흔들릴 수 있어
    /// 낱말만 봅니다. 한글 줄은 시험 PDF 가 글꼴을 싣지 않아 시스템 글꼴 대체에 따라 달라지므로 보지 않습니다.
    #[cfg(target_os = "macos")]
    #[test]
    fn recognizes_text_rendered_by_the_engine() {
        let (engine, doc_id) = engine_with_sample();

        // 0쪽(612×792pt)의 영문 두 줄은 아래쪽 기준 700pt·670pt 에 있습니다. 3배로 그려 그 띠만 자릅니다.
        let request = RegionRequest {
            doc_id,
            page: 0,
            scale: 3.0,
            x: 150,
            y: 120,
            width: 1500,
            height: 420,
            rotate: 0,
        };
        let text = recognize_region(engine, &request).unwrap();
        let first = text.find("quick brown fox");
        let second = text.find("lazy dog");
        assert!(
            matches!((first, second), (Some(a), Some(b)) if a < b),
            "인식 결과: {text:?}"
        );
    }

    /// 쪽 인식은 복사한 텍스트뿐 아니라 위에서 아래, 왼쪽에서 오른쪽으로 놓인 낱말 위치를 줍니다.
    #[cfg(target_os = "macos")]
    #[test]
    fn recognizes_word_positions() {
        let (engine, doc_id) = engine_with_sample();
        let bitmap = region::render(
            engine,
            &RegionRequest {
                doc_id,
                page: 0,
                scale: 3.,
                x: 150,
                y: 120,
                width: 1500,
                height: 420,
                rotate: 0,
            },
        )
        .unwrap();
        let words = recognize_page(&bitmap).unwrap();
        let find = |name: &str| words.iter().find(|w| w.text == name).unwrap();
        assert!(find("quick").right <= find("brown").left + 0.01);
        assert!(find("quick").bottom < find("lazy").top);
        assert!(words.iter().all(|w| 0. <= w.left
            && w.left < w.right
            && w.right <= 1.
            && 0. <= w.top
            && w.top < w.bottom
            && w.bottom <= 1.));
    }

    /// 보기 회전이 코어 그리기까지 전달됩니다. 시험 PDF 1쪽은 /Rotate 90 이라 글자가 누워 있고(표시 792×612pt),
    /// 보기 회전 270° 를 더하면 바로 섭니다. 돌린 그림은 폭·높이가 바뀌므로(2배: 1224×1584) 그 크기로 요청합니다.
    #[cfg(target_os = "macos")]
    #[test]
    fn view_rotation_reaches_the_renderer() {
        let (engine, doc_id) = engine_with_sample();
        let request = RegionRequest {
            doc_id,
            page: 1,
            scale: 2.0,
            x: 0,
            y: 0,
            width: 1224,
            height: 1584,
            rotate: 270,
        };
        let bitmap = region::render(engine, &request).unwrap();
        assert_eq!((bitmap.width, bitmap.height), (1224, 1584));
        let text = recognize_region(engine, &request).unwrap();
        assert!(text.contains("Rotated page"), "인식 결과: {text:?}");
    }

    /// 기존 글자층만 있는 범위에는 사본을 만들지 않습니다. 통지 수신이 끊겨도 작업을 정리합니다.
    #[cfg(target_os = "macos")]
    #[test]
    fn document_ocr_skip_and_cancel() {
        use crate::document_ocr::{Jobs, run};
        use mpdf_core::types::PageRange;
        let (engine, doc) = engine_with_sample();
        let out = fixture().sample.with_file_name("skipped.pdf");
        let jobs = Jobs::default();
        let pages = [PageRange { first: 0, last: 3 }];
        let err = run(
            engine,
            jobs.begin("cancel".into()).unwrap(),
            doc,
            &out,
            &pages,
            |_| false,
        )
        .unwrap_err();
        assert_eq!(err.code, ErrorKind::Cancelled);
        let mut updates = 0;
        run(
            engine,
            jobs.begin("skip".into()).unwrap(),
            doc,
            &out,
            &pages,
            |_| {
                updates += 1;
                true
            },
        )
        .unwrap();
        assert_eq!(updates, 4);
        assert!(!out.exists());
        engine.close_document(doc).unwrap();
    }

    /// 합성 스캔 책으로 렌더부터 저장·재열기·한영 검색까지 확인합니다.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "scripts/ocr-vision-bench.swift --sample 으로 만든 책이 필요합니다"]
    fn document_ocr_roundtrip() {
        use crate::document_ocr::{Jobs, run};
        use mpdf_core::types::PageRange;
        let count: u32 = std::env::var("MPDF_OCR_PAGES")
            .unwrap_or_else(|_| "1".into())
            .parse()
            .unwrap();
        let f = fixture();
        let engine = &f.engine;
        let input = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join(format!("../target/tmp/vision-bench/sample-{count}.pdf"));
        let out = f.sample.with_file_name("recognized.pdf");
        let doc = engine.open_document(&input).unwrap().doc_id;
        let lease = Jobs::default().begin("test".into()).unwrap();
        let started = std::time::Instant::now();
        let result = run(
            engine,
            lease,
            doc,
            &out,
            &[PageRange {
                first: 0,
                last: count - 1,
            }],
            |_| true,
        )
        .unwrap();
        eprintln!("{result:?}, {:?}", started.elapsed());
        let copy = engine.open_document(&out).unwrap();
        assert_eq!(copy.page_count, count);
        for query in ["한국어", "quick brown fox"] {
            for page in [0, count - 1] {
                let hits = engine
                    .search(copy.doc_id, query, Default::default(), page, 1)
                    .unwrap()
                    .hits;
                assert!(
                    hits.iter().any(|hit| !hit.rects.is_empty()),
                    "{query} {page}"
                );
            }
        }
        engine.close_document(copy.doc_id).unwrap();
        engine.close_document(doc).unwrap();
    }

    /// 같은 프로세스의 PDFium 엔진으로 새 책과 재출력을 검사합니다.
    #[cfg(target_os = "macos")]
    #[test]
    fn scan_book_roundtrip() {
        let f = fixture();
        crate::scan::verify_book(&f.engine, f.sample.parent().unwrap()).unwrap();
    }

    /// 한영 인식 후 기존 글자층을 보완해도 검색 건수가 유지되어야 합니다.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "scripts/ocr-vision-bench.swift --compare 및 --sample 1 필요"]
    fn scan_vision_roundtrip() {
        let f = fixture();
        crate::scan::verify_vision(&f.engine, f.sample.parent().unwrap()).unwrap();
    }
}
