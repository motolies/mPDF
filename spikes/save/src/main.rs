//! M0 저장 방식 스파이크 (측정용, 버려도 되는 코드)
//!
//! 하위 명령:
//!   run      한 번의 측정(열기 → [렌더] → 주석 추가 → 저장 → 검증)을 수행하고 JSON 한 줄을 출력합니다.
//!   bench    run을 자식 프로세스로 반복 실행해 결과를 모아 JSON 파일로 씁니다(실행마다 피크 메모리 분리).
//!   chain    주석 추가 → 저장 → 다시 열기 → 수정 → 저장을 여러 번 반복하며 구조·렌더를 검증합니다.
//!   replace  PDFium이 원본을 연 상태에서 임시 파일 + rename 교체와 같은 핸들 재저장을 검증합니다.
//!   filtered 증분 구간 객체 구성 집계 + 기존 이미지 XObject를 뺀 축소 증분 검증
//!   validate 파일 끝 xref 구조를 검사합니다.

mod delta;
mod ffi;
mod xref;

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::BufWriter;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use pdfium_render::prelude::*;
use serde_json::{json, Map, Value};

use ffi::{CountingAccess, Mem, MemSampler, Sink, SinkKind, FPDF_INCREMENTAL, FPDF_NO_INCREMENTAL};

/// 경과 시간을 밀리초로 반환합니다.
fn ms(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0
}

/// 메모리 값을 MiB 단위 JSON으로 만듭니다.
fn mem_json(m: Mem) -> Value {
    let mb = |v: u64| (v as f64 / 1048576.0 * 10.0).round() / 10.0;
    json!({"resident_mb": mb(m.resident), "footprint_mb": mb(m.footprint), "max_rss_mb": mb(m.max_rss), "lifetime_max_footprint_mb": mb(m.lifetime_max_footprint)})
}

/// 간단한 `--키 값` 인자 해석기입니다. 같은 키를 여러 번 주면 모두 보관합니다.
struct Opts(BTreeMap<String, Vec<String>>);

impl Opts {
    /// 인자 목록을 해석합니다.
    fn parse(args: &[String]) -> Opts {
        let mut m: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut i = 0;
        while i < args.len() {
            let k = args[i].trim_start_matches("--").to_string();
            let v = args.get(i + 1).cloned().unwrap_or_default();
            m.entry(k).or_default().push(v);
            i += 2;
        }
        Opts(m)
    }
    /// 값을 가져오거나 기본값을 씁니다.
    fn get(&self, k: &str, d: &str) -> String {
        self.0.get(k).and_then(|v| v.last().cloned()).unwrap_or_else(|| d.to_string())
    }
    /// 같은 키의 모든 값을 가져옵니다.
    fn all(&self, k: &str) -> Vec<String> {
        self.0.get(k).cloned().unwrap_or_default()
    }
}

/// 직접 연 문서 세션입니다. 필드는 선언 순서대로 해제되므로 doc(FPDF_CloseDocument)이 access보다 먼저 해제됩니다.
struct Session<'a> {
    doc: PdfDocument<'a>,
    /// 저장에 쓸 원시 문서 핸들(doc과 같은 핸들)
    handle: FPDF_DOCUMENT,
    access: Box<CountingAccess>,
}

/// FPDF_LoadCustomDocument로 문서를 열고, 같은 핸들을 load_pdf_from_handle로 고수준 객체에 감쌉니다.
///
/// 핸들을 따로 보관해 두었다가 FPDF_SaveAsCopy에 플래그와 함께 넘기는 것이 이 스파이크의 핵심 우회입니다.
fn open_session<'a>(pdfium: &'a Pdfium, path: &Path) -> Result<Session<'a>, String> {
    let mut access = CountingAccess::open(path).map_err(|e| format!("파일 열기 실패: {e}"))?;
    let handle = unsafe { pdfium.bindings().FPDF_LoadCustomDocument(&mut access.access, None) };
    if handle.is_null() {
        let err = unsafe { pdfium.bindings().FPDF_GetLastError() };
        return Err(format!("FPDF_LoadCustomDocument 실패: 오류 코드 {err}"));
    }
    let doc = unsafe { pdfium.load_pdf_from_handle(handle) }.map_err(|e| format!("{e:?}"))?;
    Ok(Session { doc, handle, access })
}

/// 쪽 크기에 비례한 주석 사각형을 계산합니다(가로 30~70%, 세로 fy0~fy1).
fn annot_rect(page: &PdfPage, fy0: f32, fy1: f32) -> PdfRect {
    let (w, h) = (page.width().value, page.height().value);
    PdfRect::new_from_values(h * fy0, w * 0.3, h * fy1, w * 0.7)
}

/// 지정 쪽에 주석 1개를 추가합니다. kind: square | highlight. regen_auto=false면 쪽 내용 재생성을 막습니다.
fn add_annotation(doc: &PdfDocument, page_idx: PdfPageIndex, kind: &str, regen_auto: bool, fy: (f32, f32), text: &str) -> Result<(), String> {
    let mut page = doc.pages().get(page_idx).map_err(|e| format!("쪽 열기: {e:?}"))?;
    page.set_content_regeneration_strategy(if regen_auto {
        PdfPageContentRegenerationStrategy::AutomaticOnEveryChange
    } else {
        PdfPageContentRegenerationStrategy::Manual
    });
    let rect = annot_rect(&page, fy.0, fy.1);
    let e = |e: PdfiumError| format!("{e:?}");
    match kind {
        "square" => {
            let mut a = page.annotations_mut().create_square_annotation().map_err(e)?;
            a.set_bounds(rect).map_err(e)?;
            a.set_stroke_color(PdfColor::new(220, 20, 20, 255)).map_err(e)?;
            a.set_fill_color(PdfColor::new(255, 40, 40, 255)).map_err(e)?;
            a.set_contents(text).map_err(e)?;
        }
        "highlight" => {
            let mut a = page.annotations_mut().create_highlight_annotation().map_err(e)?;
            a.attachment_points_mut().create_attachment_point_at_end(PdfQuadPoints::from_rect(&rect)).map_err(e)?;
            a.set_bounds(rect).map_err(e)?;
            a.set_stroke_color(PdfColor::new(255, 230, 0, 255)).map_err(e)?;
            a.set_contents(text).map_err(e)?;
        }
        _ => return Err(format!("알 수 없는 주석 종류 {kind}")),
    }
    Ok(())
}

/// 문서의 쪽 K개를 고르게 골라 저해상도로 렌더합니다(보기 중 상태 흉내).
fn render_pages(doc: &PdfDocument, k: PdfPageIndex) -> Result<(), String> {
    let n = doc.pages().len();
    let cfg = PdfRenderConfig::new().set_target_width(400);
    for i in 0..k.min(n) {
        let idx = (i as i64 * n as i64 / k.min(n) as i64) as PdfPageIndex;
        let page = doc.pages().get(idx).map_err(|e| format!("{e:?}"))?;
        page.render_with_config(&cfg).map_err(|e| format!("{e:?}"))?;
    }
    Ok(())
}

/// 저장 결과와 단계별 시간입니다.
struct SaveOutcome {
    info: Map<String, Value>,
}

/// 세션을 지정한 방식으로 저장합니다.
///
/// mode:
///   full        flags=0 전체 저장 → 같은 폴더 임시 파일 → fsync → rename
///   inc         FPDF_INCREMENTAL 출력 전체(원본 + 증분) → 임시 파일 → fsync → rename
///   noinc       FPDF_NO_INCREMENTAL → 임시 파일 → fsync → rename
///   append      FPDF_INCREMENTAL 출력 중 원본 길이 S 이후만 메모리에 모음 → base를 clonefile → S로 자름 → 증분 구간 덧붙임 → fsync → rename
///   append-verify  append와 같고, 버리는 앞 구간을 원본과 바이트 비교
///   append-copy    append와 같고, clonefile 대신 실제 복사(복제 미지원 파일 시스템 흉내)
///   append-inplace 원본(base)에 증분 구간을 직접 덧붙임(복사·rename 없음)
///
/// base는 앞 S바이트가 PDFium이 연 원본과 같은 파일(보통 연 파일 자신)입니다.
fn save_session(sess: &mut Session, mode: &str, base: &Path, out: &Path) -> Result<SaveOutcome, String> {
    let bindings = sess.doc.bindings();
    let s_len = sess.access.len();
    let mut info = Map::new();
    sess.access.reset_counters();
    let t_all = Instant::now();
    let tmp = out.with_extension("pdf.tmp");
    match mode {
        "full" | "inc" | "noinc" => {
            let flags = match mode {
                "full" => 0,
                "inc" => FPDF_INCREMENTAL,
                _ => FPDF_NO_INCREMENTAL,
            };
            let f = File::create(&tmp).map_err(|e| e.to_string())?;
            let mut sink = Sink::new(SinkKind::File(BufWriter::with_capacity(1 << 20, f)));
            let t = Instant::now();
            let ok = bindings.is_true(unsafe { bindings.FPDF_SaveAsCopy(sess.handle, &mut sink.fw, flags) });
            info.insert("pdfium_save_ms".into(), json!(ms(t)));
            if !ok || sink.failed {
                return Err(format!("FPDF_SaveAsCopy 실패 ok={ok} sink_failed={}", sink.failed));
            }
            let t = Instant::now();
            let SinkKind::File(w) = std::mem::replace(&mut sink.kind, SinkKind::Delta { skip: 0, verify: None, delta: vec![] }) else { unreachable!() };
            let f = w.into_inner().map_err(|e| e.to_string())?;
            info.insert("flush_ms".into(), json!(ms(t)));
            let t = Instant::now();
            f.sync_all().map_err(|e| e.to_string())?;
            info.insert("fsync_ms".into(), json!(ms(t)));
            let t = Instant::now();
            ffi::full_fsync(&f).map_err(|e| e.to_string())?;
            info.insert("fullfsync_ms".into(), json!(ms(t)));
            drop(f);
            let t = Instant::now();
            fs::rename(&tmp, out).map_err(|e| format!("rename 실패: {e}"))?;
            ffi::fsync_dir(out.parent().unwrap()).map_err(|e| e.to_string())?;
            info.insert("rename_ms".into(), json!(ms(t)));
            info.insert("passed_bytes".into(), json!(sink.passed));
            info.insert("write_calls".into(), json!(sink.calls));
        }
        "append" | "append-verify" | "append-copy" | "append-inplace" => {
            let verify = if mode == "append-verify" { Some(File::open(base).map_err(|e| e.to_string())?) } else { None };
            let mut sink = Sink::new(SinkKind::Delta { skip: s_len, verify, delta: Vec::with_capacity(1 << 20) });
            let t = Instant::now();
            let ok = bindings.is_true(unsafe { bindings.FPDF_SaveAsCopy(sess.handle, &mut sink.fw, FPDF_INCREMENTAL) });
            info.insert("pdfium_save_ms".into(), json!(ms(t)));
            if !ok || sink.failed {
                return Err(format!("FPDF_SaveAsCopy 실패 ok={ok} sink_failed={}", sink.failed));
            }
            if sink.passed < s_len {
                return Err(format!("PDFium 출력({})이 원본 길이({s_len})보다 짧음: 증분 출력이 아님", sink.passed));
            }
            let SinkKind::Delta { delta, .. } = std::mem::replace(&mut sink.kind, SinkKind::Delta { skip: 0, verify: None, delta: vec![] }) else { unreachable!() };
            info.insert("passed_bytes".into(), json!(sink.passed));
            info.insert("write_calls".into(), json!(sink.calls));
            info.insert("delta_bytes".into(), json!(delta.len()));
            if mode == "append-verify" {
                info.insert("prefix_mismatch_bytes".into(), json!(sink.mismatch));
            }
            let target = if mode == "append-inplace" {
                base.to_path_buf()
            } else {
                let t = Instant::now();
                if mode == "append-copy" {
                    ffi::plain_copy(base, &tmp).map_err(|e| e.to_string())?;
                } else {
                    ffi::clonefile(base, &tmp).map_err(|e| format!("clonefile 실패: {e}"))?;
                }
                info.insert("clone_ms".into(), json!(ms(t)));
                tmp.clone()
            };
            let t = Instant::now();
            let f = OpenOptions::new().write(true).open(&target).map_err(|e| e.to_string())?;
            let cur = f.metadata().map_err(|e| e.to_string())?.len();
            if cur != s_len {
                // 같은 핸들로 두 번째 저장할 때: 이전 증분 구간을 잘라 원본 길이로 되돌린 뒤 누적 증분을 덧붙임
                if mode == "append-inplace" {
                    return Err(format!("append-inplace: 대상 길이 {cur} != 원본 길이 {s_len}"));
                }
                f.set_len(s_len).map_err(|e| e.to_string())?;
                info.insert("truncated_from".into(), json!(cur));
            }
            f.write_all_at_end(&delta).map_err(|e| e.to_string())?;
            info.insert("append_ms".into(), json!(ms(t)));
            let t = Instant::now();
            f.sync_all().map_err(|e| e.to_string())?;
            info.insert("fsync_ms".into(), json!(ms(t)));
            let t = Instant::now();
            ffi::full_fsync(&f).map_err(|e| e.to_string())?;
            info.insert("fullfsync_ms".into(), json!(ms(t)));
            drop(f);
            if mode != "append-inplace" {
                let t = Instant::now();
                fs::rename(&tmp, out).map_err(|e| format!("rename 실패: {e}"))?;
                ffi::fsync_dir(out.parent().unwrap()).map_err(|e| e.to_string())?;
                info.insert("rename_ms".into(), json!(ms(t)));
            }
        }
        _ => return Err(format!("알 수 없는 저장 방식 {mode}")),
    }
    // fullfsync는 별도 항목으로 두고, 기본 합계는 fsync 기준으로 계산
    let total_full = ms(t_all);
    let full = info.get("fullfsync_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
    info.insert("save_total_ms".into(), json!(((total_full - full) * 1000.0).round() / 1000.0));
    info.insert("save_total_with_fullfsync_ms".into(), json!(total_full));
    info.insert("save_read_bytes".into(), json!(sess.access.bytes_read));
    info.insert("save_read_calls".into(), json!(sess.access.calls));
    Ok(SaveOutcome { info })
}

/// 파일 끝에 바이트를 덧붙이는 도우미 트레이트입니다.
trait WriteAtEnd {
    /// 현재 길이 위치에 데이터를 씁니다.
    fn write_all_at_end(&self, data: &[u8]) -> std::io::Result<()>;
}

impl WriteAtEnd for File {
    /// pwrite로 파일 끝에 데이터를 씁니다.
    fn write_all_at_end(&self, data: &[u8]) -> std::io::Result<()> {
        use std::os::unix::fs::FileExt;
        let len = self.metadata()?.len();
        self.write_all_at(data, len)
    }
}

/// 다시 열어 주석 목록을 확인하고, 주석 중심 픽셀을 주석 포함/제외로 렌더해 비교합니다.
fn check_output(pdfium: &Pdfium, path: &Path, page_idx: PdfPageIndex) -> Value {
    let t = Instant::now();
    let doc = match pdfium.load_pdf_from_file(path, None) {
        Ok(d) => d,
        Err(e) => return json!({"reopen_ok": false, "error": format!("{e:?}")}),
    };
    let reopen_ms = ms(t);
    let page = match doc.pages().get(page_idx) {
        Ok(p) => p,
        Err(e) => return json!({"reopen_ok": false, "error": format!("{e:?}")}),
    };
    let mut annots = Vec::new();
    for a in page.annotations().iter() {
        let b = a.bounds().ok();
        annots.push(json!({
            "type": format!("{:?}", a.annotation_type()),
            "contents": a.contents(),
            "bounds": b.map(|r| [r.left().value, r.bottom().value, r.right().value, r.top().value]),
        }));
    }
    // 주석 중심 픽셀 비교
    let mut visible = Vec::new();
    let (pw, ph) = (page.width().value, page.height().value);
    for a in page.annotations().iter() {
        if let Ok(r) = a.bounds() {
            let cx = (r.left().value + r.right().value) / 2.0;
            let cy = (r.bottom().value + r.top().value) / 2.0;
            let px = |with: bool| -> Option<[u8; 4]> {
                let cfg = PdfRenderConfig::new().set_target_width(600).render_annotations(with);
                let bmp = page.render_with_config(&cfg).ok()?;
                let (w, h) = (bmp.width() as usize, bmp.height() as usize);
                let x = ((cx / pw) * w as f32) as usize;
                let y = ((1.0 - cy / ph) * h as f32) as usize;
                let rgba = bmp.as_rgba_bytes();
                let o = (y.min(h - 1) * w + x.min(w - 1)) * 4;
                Some([rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]])
            };
            visible.push(json!({"with_annots_rgba": px(true), "without_annots_rgba": px(false)}));
        }
    }
    json!({"reopen_ok": true, "reopen_ms": reopen_ms, "pages": doc.pages().len(), "annots": annots, "center_pixels": visible})
}

/// `run` 하위 명령: 측정 1회를 수행하고 JSON 한 줄을 출력합니다.
fn cmd_run(o: &Opts) -> Result<Value, String> {
    let m0 = ffi::mem_now();
    let lib = o.get("lib", "");
    let input = PathBuf::from(o.get("input", ""));
    let out = PathBuf::from(o.get("out", ""));
    let mode = o.get("mode", "inc");
    let loader = o.get("loader", "custom");
    let page_idx: PdfPageIndex = o.get("page", "0").parse().unwrap();
    let render_k: PdfPageIndex = o.get("render-pages", "0").parse().unwrap();
    let regen_auto = o.get("regen", "manual") == "auto";
    let check = o.get("check", "0") == "1";
    let kind = o.get("annot", "square");
    let input_len = fs::metadata(&input).map_err(|e| e.to_string())?.len();

    let pdfium = Pdfium::new(Pdfium::bind_to_library(&lib).map_err(|e| format!("{e:?}"))?);
    let m_bind = ffi::mem_now();
    let mut r = Map::new();
    r.insert("mode".into(), json!(mode));
    r.insert("input".into(), json!(input.file_name().unwrap().to_string_lossy()));
    r.insert("input_bytes".into(), json!(input_len));
    r.insert("loader".into(), json!(loader));
    r.insert("render_pages".into(), json!(render_k));
    r.insert("regen".into(), json!(if regen_auto { "auto" } else { "manual" }));
    r.insert("mem_start".into(), mem_json(m0));
    r.insert("mem_after_bind".into(), mem_json(m_bind));

    // 열기 비용(Q6): pdfium-render 고수준 load_pdf_from_file 경로
    if loader == "file" {
        let t = Instant::now();
        let doc = pdfium.load_pdf_from_file(&input, None).map_err(|e| format!("{e:?}"))?;
        r.insert("open_ms".into(), json!(ms(t)));
        r.insert("pages".into(), json!(doc.pages().len()));
        r.insert("mem_after_open".into(), mem_json(ffi::mem_now()));
        let t = Instant::now();
        let page = doc.pages().get(0).map_err(|e| format!("{e:?}"))?;
        page.render_with_config(&PdfRenderConfig::new().set_target_width(1240)).map_err(|e| format!("{e:?}"))?;
        r.insert("first_render_ms".into(), json!(ms(t)));
        r.insert("mem_after_first_render".into(), mem_json(ffi::mem_now()));
        return Ok(Value::Object(r));
    }

    let t = Instant::now();
    let mut sess = open_session(&pdfium, &input)?;
    r.insert("open_ms".into(), json!(ms(t)));
    r.insert("open_read_bytes".into(), json!(sess.access.bytes_read));
    r.insert("open_read_calls".into(), json!(sess.access.calls));
    r.insert("pages".into(), json!(sess.doc.pages().len()));
    r.insert("mem_after_open".into(), mem_json(ffi::mem_now()));

    if mode == "open" {
        sess.access.reset_counters();
        let t = Instant::now();
        let page = sess.doc.pages().get(0).map_err(|e| format!("{e:?}"))?;
        page.render_with_config(&PdfRenderConfig::new().set_target_width(1240)).map_err(|e| format!("{e:?}"))?;
        drop(page);
        r.insert("first_render_ms".into(), json!(ms(t)));
        r.insert("first_render_read_bytes".into(), json!(sess.access.bytes_read));
        r.insert("mem_after_first_render".into(), mem_json(ffi::mem_now()));
        return Ok(Value::Object(r));
    }

    if render_k > 0 {
        sess.access.reset_counters();
        let t = Instant::now();
        render_pages(&sess.doc, render_k)?;
        r.insert("render_ms".into(), json!(ms(t)));
        r.insert("render_read_bytes".into(), json!(sess.access.bytes_read));
        r.insert("mem_after_render".into(), mem_json(ffi::mem_now()));
    }

    let t = Instant::now();
    add_annotation(&sess.doc, page_idx, &kind, regen_auto, (0.4, 0.6), "mPDF spike annotation")?;
    r.insert("annot_ms".into(), json!(ms(t)));
    let m_pre = ffi::mem_now();
    r.insert("mem_before_save".into(), mem_json(m_pre));

    let sampler = MemSampler::start();
    let outcome = save_session(&mut sess, &mode, &input, &out);
    let (peak_res, peak_fp) = sampler.finish();
    let outcome = outcome?;
    let m_post = ffi::mem_now();
    r.insert("save".into(), Value::Object(outcome.info));
    r.insert("mem_after_save".into(), mem_json(m_post));
    r.insert("save_peak_resident_mb".into(), json!((peak_res as f64 / 1048576.0 * 10.0).round() / 10.0));
    r.insert("save_peak_footprint_mb".into(), json!((peak_fp as f64 / 1048576.0 * 10.0).round() / 10.0));
    r.insert("save_peak_resident_delta_mb".into(), json!(((peak_res as f64 - m_pre.resident as f64) / 1048576.0 * 10.0).round() / 10.0));
    drop(sess);

    let final_path = if mode == "append-inplace" { input.clone() } else { out.clone() };
    let out_len = fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
    r.insert("out_bytes".into(), json!(out_len));
    r.insert("out_growth_bytes".into(), json!(out_len as i64 - input_len as i64));
    if check {
        r.insert("check".into(), check_output(&pdfium, &final_path, page_idx));
        r.insert("xref".into(), xref::validate(&final_path));
        if mode != "full" && mode != "noinc" && mode != "append-inplace" {
            r.insert("prefix_identical_to_input".into(), json!(xref::prefix_equal(&final_path, &input, input_len).ok()));
        }
        r.insert("eof_markers".into(), json!(xref::count_eof(&final_path).ok()));
    }
    Ok(Value::Object(r))
}

/// 숫자 JSON 값들을 (최소, 중앙값, 최대, 평균)으로 요약합니다.
fn summarize(vals: &[f64]) -> Value {
    let mut v = vals.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = v.len();
    if n == 0 {
        return Value::Null;
    }
    let med = if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 };
    let mean = v.iter().sum::<f64>() / n as f64;
    let r = |x: f64| (x * 1000.0).round() / 1000.0;
    json!({"min": r(v[0]), "median": r(med), "max": r(v[n - 1]), "mean": r(mean), "n": n})
}

/// JSON 객체를 평탄화해 숫자 필드만 `a.b.c` 경로로 모읍니다.
fn flatten_numbers(prefix: &str, v: &Value, out: &mut BTreeMap<String, f64>) {
    match v {
        Value::Object(m) => {
            for (k, x) in m {
                let p = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                flatten_numbers(&p, x, out);
            }
        }
        Value::Number(n) => {
            if let Some(f) = n.as_f64() {
                out.insert(prefix.to_string(), f);
            }
        }
        _ => {}
    }
}

/// `bench` 하위 명령: 문서 × 설정 × 반복을 자식 프로세스로 실행해 요약 JSON을 씁니다.
fn cmd_bench(o: &Opts) -> Result<Value, String> {
    let lib = o.get("lib", "");
    let reps: usize = o.get("reps", "3").parse().unwrap();
    let work = PathBuf::from(o.get("work", ""));
    let json_out = PathBuf::from(o.get("json", ""));
    let only: Vec<String> = o.all("only");
    let exe = std::env::current_exe().unwrap();
    // 설정: (이름, run 추가 인자)
    let configs: Vec<(&str, Vec<&str>)> = vec![
        ("open-custom", vec!["--mode", "open"]),
        ("open-file", vec!["--mode", "open", "--loader", "file"]),
        ("full", vec!["--mode", "full"]),
        ("noinc", vec!["--mode", "noinc"]),
        ("inc", vec!["--mode", "inc"]),
        ("append", vec!["--mode", "append"]),
        ("append-verify", vec!["--mode", "append-verify"]),
        ("append-copy", vec!["--mode", "append-copy"]),
        ("append-inplace", vec!["--mode", "append-inplace"]),
        ("inc-regen-auto", vec!["--mode", "inc", "--regen", "auto"]),
        ("append-after-render50", vec!["--mode", "append", "--render-pages", "50"]),
    ];
    let mut results = Vec::new();
    for d in o.all("doc") {
        let (name, path) = d.split_once('=').ok_or("doc는 이름=경로 형식")?;
        for (cname, extra) in &configs {
            if !only.is_empty() && !only.iter().any(|x| x == cname) {
                continue;
            }
            let mut runs = Vec::new();
            for rep in 0..reps {
                let out = work.join(format!("out-{name}-{cname}-{rep}.pdf"));
                // append-inplace는 입력을 바꾸므로 실행마다 복제본을 만들어 씁니다.
                let input = if *cname == "append-inplace" {
                    let p = work.join(format!("in-{name}-{rep}.pdf"));
                    ffi::clonefile(Path::new(path), &p).map_err(|e| e.to_string())?;
                    p
                } else {
                    PathBuf::from(path)
                };
                let mut cmd = Command::new(&exe);
                cmd.arg("run").args(["--lib", &lib, "--input", input.to_str().unwrap(), "--out", out.to_str().unwrap()]);
                cmd.args(extra.iter());
                // 첫 반복에서만 검증(재열기·xref·앞부분 비교)을 수행합니다. 측정이 끝난 뒤 수행하므로 수치에는 영향이 없습니다.
                cmd.args(["--check", if rep == 0 { "1" } else { "0" }]);
                let outp = cmd.output().map_err(|e| e.to_string())?;
                let stdout = String::from_utf8_lossy(&outp.stdout);
                let line = stdout.lines().last().unwrap_or("").to_string();
                let v: Value = serde_json::from_str(&line).unwrap_or_else(|_| json!({"error": "파싱 실패", "stdout": stdout, "stderr": String::from_utf8_lossy(&outp.stderr)}));
                eprintln!("[{name}/{cname}#{rep}] {}", short(&v));
                runs.push(v);
                let _ = fs::remove_file(&out);
                let _ = fs::remove_file(out.with_extension("pdf.tmp"));
                if *cname == "append-inplace" {
                    let _ = fs::remove_file(&input);
                }
            }
            // 숫자 필드 요약
            let mut acc: BTreeMap<String, Vec<f64>> = BTreeMap::new();
            for r in &runs {
                let mut flat = BTreeMap::new();
                flatten_numbers("", r, &mut flat);
                for (k, v) in flat {
                    if k.starts_with("check.") || k.starts_with("xref.") {
                        continue;
                    }
                    acc.entry(k).or_default().push(v);
                }
            }
            let summary: Map<String, Value> = acc.iter().map(|(k, v)| (k.clone(), summarize(v))).collect();
            results.push(json!({"doc": name, "doc_path": path, "config": cname, "args": extra, "reps": reps, "summary": summary, "runs": runs}));
        }
    }
    let report = json!({
        "spike": "M0 S2 save",
        "generated_by": "spikes/save bench",
        "conditions": {
            "os": String::from_utf8_lossy(&Command::new("sw_vers").arg("-productVersion").output().map(|o| o.stdout).unwrap_or_default()).trim(),
            "machine": String::from_utf8_lossy(&Command::new("sysctl").args(["-n", "machdep.cpu.brand_string"]).output().map(|o| o.stdout).unwrap_or_default()).trim(),
            "pdfium": "chromium/8179 (src-tauri/libs/mac-arm64)",
            "pdfium_render": "0.9.8 (thread_safe)",
            "reps_per_config": reps,
            "page_cache": "warm (입력 파일이 직전 실행에서 읽혀 페이지 캐시에 있음, 콜드 캐시는 미측정)",
            "process": "설정·반복마다 별도 자식 프로세스(피크 메모리 분리)",
            "annotation": "1쪽(인덱스 0) 중앙 Square 1개, 내용 재생성 Manual(별도 표기 제외)",
            "fs": "APFS, 출력은 입력과 같은 볼륨의 스크래치 폴더",
        },
        "results": results,
    });
    if let Some(p) = json_out.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    fs::write(&json_out, serde_json::to_string_pretty(&report).unwrap()).map_err(|e| e.to_string())?;
    Ok(json!({"written": json_out}))
}

/// 진행 로그용 짧은 요약 문자열을 만듭니다.
fn short(v: &Value) -> String {
    let g = |p: &str| v.pointer(p).cloned().unwrap_or(Value::Null);
    format!(
        "open={}ms save_total={}ms pdfium={}ms out={} delta={} peak_res={}MB err={}",
        g("/open_ms"),
        g("/save/save_total_ms"),
        g("/save/pdfium_save_ms"),
        g("/out_bytes"),
        g("/save/delta_bytes"),
        g("/save_peak_resident_mb"),
        g("/error")
    )
}

/// qlmanage(-t)로 PDFKit 계열 썸네일을 만들고 결과 PNG 경로·크기를 반환합니다.
fn quicklook_thumb(pdf: &Path, out_dir: &Path, tag: &str) -> Value {
    let tmpdir = out_dir.join(format!("ql-{tag}"));
    let _ = fs::remove_dir_all(&tmpdir);
    fs::create_dir_all(&tmpdir).ok();
    let t = Instant::now();
    let st = Command::new("qlmanage").args(["-t", "-s", "800", "-o"]).arg(&tmpdir).arg(pdf).output();
    let png = tmpdir.join(format!("{}.png", pdf.file_name().unwrap().to_string_lossy()));
    let size = fs::metadata(&png).map(|m| m.len()).ok();
    let dest = out_dir.join(format!("thumb-{tag}.png"));
    if size.is_some() {
        let _ = fs::rename(&png, &dest);
    }
    let _ = fs::remove_dir_all(&tmpdir);
    json!({
        "ok": size.is_some(),
        "png": if size.is_some() { Some(dest.to_string_lossy().to_string()) } else { None },
        "png_bytes": size,
        "ms": ms(t),
        "qlmanage_stdout": st.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default(),
    })
}

/// PDFKIT_CHECK 환경 변수에 지정한 pdfkit-check(Swift) 실행 파일로 PDFKit 파싱·렌더 결과를 얻습니다.
fn pdfkit_check(path: &Path, work: &Path, tag: &str) -> Value {
    let Ok(exe) = std::env::var("PDFKIT_CHECK") else {
        return json!("PDFKIT_CHECK 미지정");
    };
    let png = work.join(format!("pdfkit-{tag}.png"));
    match Command::new(exe).arg(path).arg(&png).arg("0").output() {
        Ok(o) => {
            let s = String::from_utf8_lossy(&o.stdout);
            serde_json::from_str(s.lines().last().unwrap_or("")).unwrap_or_else(|_| json!({"raw": s}))
        }
        Err(e) => json!({"error": e.to_string()}),
    }
}

/// 저장 후 공통 검증(xref 구조, %%EOF 수, PDFium 재열기·주석, QuickLook 썸네일, PDFKit)을 수행합니다.
fn validate_all(pdfium: &Pdfium, path: &Path, work: &Path, tag: &str) -> Value {
    json!({
        "file_bytes": fs::metadata(path).map(|m| m.len()).ok(),
        "xref": xref::validate(path),
        "eof_markers": xref::count_eof(path).ok(),
        "pdfium": check_output(pdfium, path, 0),
        "quicklook": quicklook_thumb(path, work, tag),
        "pdfkit": pdfkit_check(path, work, tag),
    })
}

/// `chain` 하위 명령(Q3): 다시 열기를 사이에 둔 연속 증분 저장(append 흐름)을 검증합니다.
///
/// 1회차: Square 추가 / 2회차: 1회차 주석 이동·내용 수정 + Highlight 추가 / 3회차: Highlight 삭제 + Square 추가.
/// 각 회차는 열린 상태에서 임시 파일 + rename으로 원본을 교체한 뒤 문서를 닫습니다.
fn cmd_chain(o: &Opts) -> Result<Value, String> {
    let lib = o.get("lib", "");
    let src = PathBuf::from(o.get("input", ""));
    let work = PathBuf::from(o.get("work", ""));
    let mode = o.get("mode", "append");
    let tag = o.get("tag", "chain");
    let pdfium = Pdfium::new(Pdfium::bind_to_library(&lib).map_err(|e| format!("{e:?}"))?);
    let file = work.join(format!("{tag}.pdf"));
    ffi::clonefile(&src, &file).map_err(|e| e.to_string())?;
    let orig_len = fs::metadata(&file).unwrap().len();
    let mut rounds = Vec::new();
    for round in 1..=3 {
        let before = fs::metadata(&file).unwrap().len();
        let mut sess = open_session(&pdfium, &file)?;
        let mut ops = Vec::new();
        match round {
            1 => {
                add_annotation(&sess.doc, 0, "square", false, (0.4, 0.6), "round1 square")?;
                ops.push("add square".to_string());
            }
            2 => {
                let mut page = sess.doc.pages().get(0).map_err(|e| format!("{e:?}"))?;
                page.set_content_regeneration_strategy(PdfPageContentRegenerationStrategy::Manual);
                let mut a = page.annotations().get(0).map_err(|e| format!("{e:?}"))?;
                let r = a.bounds().map_err(|e| format!("{e:?}"))?;
                let moved = PdfRect::new_from_values(r.bottom().value + 100.0, r.left().value, r.top().value + 100.0, r.right().value);
                ops.push(format!("move annot0 up 100pt: {:?}", a.set_bounds(moved).map_err(|e| format!("{e:?}"))));
                ops.push(format!("set contents annot0: {:?}", a.set_contents("round2 modified").map_err(|e| format!("{e:?}"))));
                ops.push(format!("set stroke color annot0 (blue): {:?}", a.set_stroke_color(PdfColor::new(20, 20, 220, 255)).map_err(|e| format!("{e:?}"))));
                drop(a);
                drop(page);
                add_annotation(&sess.doc, 0, "highlight", false, (0.15, 0.25), "round2 highlight")?;
                ops.push("add highlight".to_string());
            }
            _ => {
                let mut page = sess.doc.pages().get(0).map_err(|e| format!("{e:?}"))?;
                page.set_content_regeneration_strategy(PdfPageContentRegenerationStrategy::Manual);
                // annotations()는 쪽 차용 수명을 갖는 주석을 돌려주므로 삭제에는 annotations_mut()를 씁니다.
                let annots = page.annotations_mut();
                let n = annots.len();
                let last = annots.get(n - 1).map_err(|e| format!("{e:?}"))?;
                let ty = format!("{:?}", last.annotation_type());
                let res = annots.delete_annotation(last).map_err(|e| format!("{e:?}"));
                ops.push(format!("delete last annot ({ty}): {res:?}"));
                drop(page);
                add_annotation(&sess.doc, 0, "square", false, (0.7, 0.8), "round3 square")?;
                ops.push("add square".to_string());
            }
        }
        let t = Instant::now();
        // 열린 원본 자신을 base로 삼아 같은 경로로 교체(임시 파일 + rename)
        let outcome = save_session(&mut sess, &mode, &file, &file)?;
        let save_ms = ms(t);
        let nlink_after = sess.access_nlink();
        drop(sess);
        let after = fs::metadata(&file).unwrap().len();
        rounds.push(json!({
            "round": round,
            "ops": ops,
            "size_before": before,
            "size_after": after,
            "growth": after as i64 - before as i64,
            "save_ms": save_ms,
            "save": Value::Object(outcome.info),
            "open_fd_nlink_after_rename": nlink_after,
            "prefix_preserved_vs_original": xref::prefix_equal(&file, &src, orig_len).ok(),
            "validate": validate_all(&pdfium, &file, &work, &format!("{tag}-r{round}")),
        }));
    }
    Ok(json!({"test": "chain", "mode": mode, "input": src, "original_bytes": orig_len, "rounds": rounds}))
}

impl Session<'_> {
    /// PDFium이 읽고 있는 파일(열린 fd)의 링크 수를 반환합니다. rename으로 교체되면 0이 됩니다.
    fn access_nlink(&self) -> Option<u64> {
        self.access.file_metadata().ok().map(|m| m.nlink())
    }
}

/// `replace` 하위 명령(Q5): PDFium이 원본을 연 상태에서 rename 교체가 되는지, 이후 같은 핸들이 유효한지,
/// 같은 핸들로 다시 저장할 때 어떤 방식이 올바른지 확인합니다.
fn cmd_replace(o: &Opts) -> Result<Value, String> {
    let lib = o.get("lib", "");
    let src = PathBuf::from(o.get("input", ""));
    let work = PathBuf::from(o.get("work", ""));
    let tag = o.get("tag", "replace");
    let pdfium = Pdfium::new(Pdfium::bind_to_library(&lib).map_err(|e| format!("{e:?}"))?);
    let file = work.join(format!("{tag}.pdf"));
    ffi::clonefile(&src, &file).map_err(|e| e.to_string())?;
    let s_len = fs::metadata(&file).unwrap().len();
    let mut steps = Vec::new();

    let mut sess = open_session(&pdfium, &file)?;
    let n_pages = sess.doc.pages().len();
    let ino_open = fs::metadata(&file).unwrap().ino();
    add_annotation(&sess.doc, 0, "square", false, (0.4, 0.6), "A")?;
    // 1) 열린 상태에서 임시 파일 + rename 교체
    let r1 = save_session(&mut sess, "append", &file, &file);
    steps.push(json!({
        "step": "1. 열린 상태에서 annot A 저장(clonefile→append→rename으로 원본 교체)",
        "ok": r1.is_ok(),
        "detail": r1.as_ref().map(|x| Value::Object(x.info.clone())).unwrap_or_else(|e| json!(e)),
        "inode_before": ino_open,
        "inode_after": fs::metadata(&file).unwrap().ino(),
        "open_fd_nlink": sess.access_nlink(),
        "file_bytes": fs::metadata(&file).unwrap().len(),
    }));

    // 2) 교체 뒤 같은 핸들로 렌더·주석 조회가 되는지
    sess.access.reset_counters();
    let render = (|| -> Result<Value, String> {
        let cfg = PdfRenderConfig::new().set_target_width(600);
        let mut res = Vec::new();
        for idx in [0, n_pages - 1, n_pages / 2] {
            let p = sess.doc.pages().get(idx).map_err(|e| format!("{e:?}"))?;
            let bmp = p.render_with_config(&cfg).map_err(|e| format!("{e:?}"))?;
            res.push(json!({"page": idx, "w": bmp.width(), "annots": p.annotations().len()}));
        }
        Ok(json!(res))
    })();
    steps.push(json!({
        "step": "2. 교체 뒤 같은 핸들로 렌더(첫·끝·가운데 쪽)와 주석 조회",
        "ok": render.is_ok() && !sess.access.failed,
        "detail": render.unwrap_or_else(|e| json!(e)),
        "read_bytes_after_replace": sess.access.bytes_read,
        "read_failed": sess.access.failed,
    }));

    // 3) 같은 핸들로 annot B 추가 후 다시 저장: (a) 순진한 덧붙임, (b) 원본 길이로 자른 뒤 누적 증분 덧붙임
    add_annotation(&sess.doc, 0, "square", false, (0.7, 0.8), "B")?;
    // (a) 현재 파일(S + 1차 증분) 뒤에 2차 출력의 증분 구간을 그대로 덧붙임 → 별도 파일
    let naive = work.join(format!("{tag}-naive.pdf"));
    {
        let mut sink = Sink::new(SinkKind::Delta { skip: s_len, verify: None, delta: vec![] });
        let b = sess.doc.bindings();
        let ok = b.is_true(unsafe { b.FPDF_SaveAsCopy(sess.handle, &mut sink.fw, FPDF_INCREMENTAL) });
        let SinkKind::Delta { delta, .. } = std::mem::replace(&mut sink.kind, SinkKind::Delta { skip: 0, verify: None, delta: vec![] }) else { unreachable!() };
        ffi::clonefile(&file, &naive).map_err(|e| e.to_string())?;
        let f = OpenOptions::new().write(true).open(&naive).map_err(|e| e.to_string())?;
        f.write_all_at_end(&delta).map_err(|e| e.to_string())?;
        drop(f);
        steps.push(json!({
            "step": "3a. 같은 핸들 2차 저장의 증분 구간을 현재 파일(1차 반영본) 뒤에 그대로 덧붙임(잘못된 방식 확인용)",
            "pdfium_ok": ok,
            "delta2_bytes": delta.len(),
            "validate": validate_all(&pdfium, &naive, &work, &format!("{tag}-naive")),
        }));
    }
    // (b) 올바른 방식: base를 S로 잘라 누적 증분을 붙인 뒤 rename
    let r3 = save_session(&mut sess, "append", &file, &file);
    steps.push(json!({
        "step": "3b. 같은 핸들 2차 저장: 원본 길이 S로 잘라 누적 증분(A+B)을 덧붙이고 rename",
        "ok": r3.is_ok(),
        "detail": r3.as_ref().map(|x| Value::Object(x.info.clone())).unwrap_or_else(|e| json!(e)),
        "validate": validate_all(&pdfium, &file, &work, &format!("{tag}-samehandle")),
    }));
    drop(sess);

    // 4) 권장 흐름(Windows 포함): 닫기 → (교체는 이미 완료) → 다시 열기 → 수정 → 저장
    let mut sess = open_session(&pdfium, &file)?;
    let len_reopen = sess.access.len();
    add_annotation(&sess.doc, 0, "highlight", false, (0.15, 0.25), "C")?;
    let r4 = save_session(&mut sess, "append", &file, &file);
    drop(sess);
    steps.push(json!({
        "step": "4. 닫고 다시 연 뒤 annot C 추가 저장(새 원본 길이 기준 증분)",
        "reopened_len": len_reopen,
        "ok": r4.is_ok(),
        "detail": r4.as_ref().map(|x| Value::Object(x.info.clone())).unwrap_or_else(|e| json!(e)),
        "validate": validate_all(&pdfium, &file, &work, &format!("{tag}-reopen")),
    }));
    let _ = fs::remove_file(&naive);
    Ok(json!({"test": "replace", "input": src, "original_bytes": s_len, "steps": steps}))
}

/// `filtered` 하위 명령(Q4 보조): PDFium 증분 구간의 객체 구성을 집계하고,
/// 원본에 이미 있던 이미지 XObject를 뺀 축소 증분을 덧붙여 유효성을 확인합니다.
fn cmd_filtered(o: &Opts) -> Result<Value, String> {
    let lib = o.get("lib", "");
    let src = PathBuf::from(o.get("input", ""));
    let work = PathBuf::from(o.get("work", ""));
    let tag = o.get("tag", "filtered");
    let render_k: PdfPageIndex = o.get("render-pages", "0").parse().unwrap();
    let pages: Vec<PdfPageIndex> = o.get("pages", "0").split(',').map(|x| x.parse().unwrap()).collect();
    let pdfium = Pdfium::new(Pdfium::bind_to_library(&lib).map_err(|e| format!("{e:?}"))?);
    let orig_xref = xref::validate(&src);
    let orig_size = orig_xref.pointer("/sections/0/size").and_then(|v| v.as_u64()).ok_or("원본 /Size 확인 실패")?;
    let s_len = fs::metadata(&src).unwrap().len();

    let sess = open_session(&pdfium, &src)?;
    if render_k > 0 {
        render_pages(&sess.doc, render_k)?;
    }
    for (i, p) in pages.iter().enumerate() {
        add_annotation(&sess.doc, *p, "square", false, (0.4, 0.6), &format!("filtered {i}"))?;
    }
    let mut sink = Sink::new(SinkKind::Delta { skip: s_len, verify: None, delta: Vec::new() });
    let b = sess.doc.bindings();
    let t = Instant::now();
    let ok = b.is_true(unsafe { b.FPDF_SaveAsCopy(sess.handle, &mut sink.fw, FPDF_INCREMENTAL) });
    let pdfium_ms = ms(t);
    let SinkKind::Delta { delta, .. } = std::mem::replace(&mut sink.kind, SinkKind::Delta { skip: 0, verify: None, delta: vec![] }) else { unreachable!() };
    drop(sess);
    if !ok {
        return Err("FPDF_SaveAsCopy 실패".into());
    }
    let t = Instant::now();
    let (objs, trailer) = delta::parse(&delta)?;
    let (small, dropped) = delta::filter_existing_images(&delta, &objs, &trailer, orig_size, s_len);
    let filter_ms = ms(t);

    // 두 변형을 각각 원본 복제본 뒤에 덧붙여 검증
    let mut variants = Vec::new();
    for (name, bytes) in [("pdfium_delta", &delta), ("filtered_delta", &small)] {
        let f = work.join(format!("{tag}-{name}.pdf"));
        ffi::clonefile(&src, &f).map_err(|e| e.to_string())?;
        OpenOptions::new().write(true).open(&f).map_err(|e| e.to_string())?.write_all_at_end(bytes).map_err(|e| e.to_string())?;
        // 주석을 단 모든 쪽의 주석 수 확인
        let doc = pdfium.load_pdf_from_file(&f, None).map_err(|e| format!("{e:?}"))?;
        let mut per_page = Vec::new();
        for p in &pages {
            let pg = doc.pages().get(*p).map_err(|e| format!("{e:?}"))?;
            let n = pg.annotations().len();
            let bmp = pg.render_with_config(&PdfRenderConfig::new().set_target_width(300)).map_err(|e| format!("{e:?}"))?;
            per_page.push(json!({"page": p, "annots": n, "render_w": bmp.width()}));
        }
        drop(doc);
        variants.push(json!({
            "variant": name,
            "appended_bytes": bytes.len(),
            "file": f,
            "xref": xref::validate(&f),
            "pages": per_page,
            "page0_check": check_output(&pdfium, &f, pages[0]),
        }));
    }
    Ok(json!({
        "test": "filtered",
        "input": src,
        "render_pages_before_save": render_k,
        "annotated_pages": pages,
        "original_size_entries": orig_size,
        "pdfium_save_ms": pdfium_ms,
        "filter_ms": filter_ms,
        "delta_objects": objs.len(),
        "breakdown": delta::breakdown(&objs, orig_size),
        "dropped_existing_image_bytes": dropped,
        "variants": variants,
    }))
}

/// 하위 명령을 분기합니다. 결과 JSON은 표준 출력 마지막 줄에 씁니다.
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd, rest) = args.split_first().expect("하위 명령이 필요합니다: run|bench|chain|replace|validate");
    let o = Opts::parse(rest);
    let res = match cmd.as_str() {
        "run" => cmd_run(&o),
        "bench" => cmd_bench(&o),
        "chain" => cmd_chain(&o),
        "replace" => cmd_replace(&o),
        "filtered" => cmd_filtered(&o),
        "validate" => Ok(xref::validate(Path::new(&o.get("file", "")))),
        _ => Err(format!("알 수 없는 하위 명령 {cmd}")),
    };
    match res {
        Ok(v) => println!("{}", serde_json::to_string(&v).unwrap()),
        Err(e) => {
            println!("{}", json!({"error": e}));
            std::process::exit(1);
        }
    }
}
