//! 합성 문서 검증기: PDFium으로 열어 첫 쪽·마지막 쪽을 렌더하고 결과를 출력합니다.
//!
//! 사용법: verify <libpdfium.dylib 경로> <pdf> [<pdf> ...]
//! 모든 파일이 통과하면 종료 코드 0, 하나라도 실패하면 1입니다.

use std::time::Instant;

use pdfium_render::prelude::*;

/// 한 문서를 열어 첫 쪽·마지막 쪽을 렌더하고, 픽셀이 단색이 아닌지(그림이 실제로 그려졌는지) 확인합니다.
fn verify(pdfium: &Pdfium, path: &str) -> Result<(), String> {
    let t0 = Instant::now();
    let doc = pdfium.load_pdf_from_file(path, None).map_err(|e| format!("열기 실패: {e:?}"))?;
    let n = doc.pages().len();
    let open_ms = t0.elapsed().as_secs_f64() * 1000.0;
    if n == 0 {
        return Err("쪽이 없습니다".into());
    }
    let cfg = PdfRenderConfig::new().set_target_width(1240);
    for idx in [0, n - 1] {
        let t1 = Instant::now();
        let page = doc.pages().get(idx).map_err(|e| format!("{idx}쪽 열기 실패: {e:?}"))?;
        let bmp = page.render_with_config(&cfg).map_err(|e| format!("{idx}쪽 렌더 실패: {e:?}"))?;
        let bytes = bmp.as_raw_bytes();
        // 밝기 분포 확인: 종이(밝음)와 잉크(어두움)가 모두 있어야 정상 렌더로 봅니다.
        let (mut dark, mut light) = (0usize, 0usize);
        for px in bytes.chunks_exact(4) {
            let l = (px[0] as u32 + px[1] as u32 + px[2] as u32) / 3;
            if l < 100 {
                dark += 1;
            } else if l > 180 {
                light += 1;
            }
        }
        let total = bytes.len() / 4;
        println!(
            "  {path} p{}/{n}: {}x{} 렌더 {:.0}ms, 어두운 픽셀 {:.2}%, 밝은 픽셀 {:.1}%",
            idx + 1,
            bmp.width(),
            bmp.height(),
            t1.elapsed().as_secs_f64() * 1000.0,
            dark as f64 * 100.0 / total as f64,
            light as f64 * 100.0 / total as f64
        );
        if dark == 0 || light == 0 {
            return Err(format!("{idx}쪽이 단색입니다(이미지 미표시 의심)"));
        }
    }
    println!("  {path}: {n}쪽, 열기 {open_ms:.0}ms -> OK");
    Ok(())
}

/// 인자로 받은 모든 PDF를 검증합니다.
fn main() {
    let mut args = std::env::args().skip(1);
    let lib = args.next().expect("libpdfium 경로가 필요합니다");
    let pdfium = Pdfium::new(Pdfium::bind_to_library(&lib).expect("PDFium 바인딩 실패"));
    let mut ok = true;
    for p in args {
        if let Err(e) = verify(&pdfium, &p) {
            println!("  {p}: 실패 - {e}");
            ok = false;
        }
    }
    std::process::exit(if ok { 0 } else { 1 });
}
