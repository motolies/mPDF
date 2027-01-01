//! M0 S3 주석 스파이크 실행기입니다.
//! 사용법: cargo run --release -- <명령>
//! 사전 준비: swift/pdfkit_tool.swift 를 스크래치에 컴파일하고 `pdfkit_tool fixtures <스크래치>/fixtures` 로 시험 문서를 만듭니다.
//! 경로는 빌드할 때 환경 변수로 정합니다: `MPDF_REAL_FILE`(실제 스캔 책), `MPDF_ANNOT_SCRATCH`, `MPDF_PDFIUM_LIB`(src/common.rs).
//!   prepare     실제 스캔 책 앞 3쪽을 스크래치에 복사합니다(원본은 읽기만 합니다).
//!   text        검토 질문 7(텍스트 레이어 사각형)
//!   roundtrip   검토 질문 1·2·5(8종 왕복, 저수준)
//!   highlevel   검토 질문 1 보조(고수준 API 범위 + AP 있는 주석 색 쓰기 충돌 확인)
//!   ap          검토 질문 5 보조(AP 동작 세부)
//!   line        검토 질문 3(Line 방식 비교)
//!   freetext    검토 질문 4(FreeText 한글, /DR 방식, 서브셋 Stamp)
//!   freetext-ko FreeText 로 바꾼 글상자의 재저장·PDFKit 편집·저장 출력 치환(결과는 스크래치에만 씁니다)
//!   preserve    검토 질문 6(기존 주석 보존)
//!   extra       PDFKit 재저장 후 키 보존, 스캔 쪽 영역 형광펜
//!   lopdf-book  lopdf 로 526MB 원본 읽기 비용(읽기 전용)
//!   inspect <pdf>  원시 주석 딕셔너리 요약
//!   all         lopdf-book 을 뺀 실험을 의존 순서대로 모두 실행하고 결과 JSON 을 씁니다.

mod common;
mod exp_ap;
mod exp_extra;
mod exp_freetext;
mod exp_freetext_ko;
mod exp_highlevel;
mod exp_line;
mod exp_preserve;
mod exp_roundtrip;
mod exp_text;
mod inspect;
mod raw;

use common::*;
use serde_json::{json, Map, Value};

/// 실제 스캔 책 앞 3쪽을 새 PDF 로 복사합니다. 원본 파일은 열기만 하고 수정하지 않습니다.
fn prepare(ctx: &Ctx) -> Value {
    let dst = format!("{SCRATCH}/fixtures/book3.pdf");
    if std::path::Path::new(&dst).exists() {
        return json!({ "book3": dst, "skipped": "already exists" });
    }
    let src = ctx.pdfium.load_pdf_from_file(BOOK, None).expect("책 열기 실패");
    let pages = src.pages().len();
    let mut out = ctx.pdfium.create_new_pdf().unwrap();
    out.pages_mut().copy_page_range_from_document(&src, 0..=2, 0).expect("쪽 복사 실패");
    out.save_to_file(&dst).unwrap();
    json!({ "book3": dst, "sourcePages": pages, "bytes": std::fs::metadata(&dst).unwrap().len() })
}

/// 결과 JSON 을 저장소 results 폴더에 씁니다. 커밋하는 파일이라 스크래치 절대 경로는 자리 표시로 바꿉니다.
fn write_result(name: &str, v: &Value) {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/results");
    std::fs::create_dir_all(dir).ok();
    let p = format!("{dir}/{name}");
    let text = serde_json::to_string_pretty(v).unwrap().replace(SCRATCH, "<scratch>/annot");
    std::fs::write(&p, text).unwrap();
    println!("결과 기록: {p}");
}

fn main() {
    ensure_dirs();
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(String::as_str).unwrap_or("all");
    let ctx = Ctx::new();
    match cmd {
        "prepare" => println!("{}", prepare(&ctx)),
        "text" => write_result("q7-text-rects.json", &exp_text::run(&ctx)),
        "roundtrip" => write_result("q1-q2-q5-roundtrip.json", &exp_roundtrip::run(&ctx)),
        "inspect" => println!("{}", serde_json::to_string_pretty(&inspect::inspect(&args[2])).unwrap()),
        "listraw" => {
            // 임의 PDF 의 1쪽 주석을 저수준 API 로 읽습니다(외부 주석 읽기 범위 확인용).
            let (doc, h) = ctx.open(&args[2]);
            println!("{}", serde_json::to_string_pretty(&common::list_raw(&ctx.raw(), h, 0)).unwrap());
            drop(doc);
        }
        "highlevel" => {
            let mut v = exp_highlevel::run(&ctx);
            v["colorAfterAp_childProcess"] = exp_highlevel::run_color_after_ap_child();
            write_result("q1-highlevel.json", &v);
        }
        "hl-color-after-ap" => exp_highlevel::color_after_ap(&ctx, &args[2]),
        "ap" => write_result("q5-ap.json", &exp_ap::run(&ctx)),
        "line" => write_result("q3-line.json", &exp_line::run(&ctx)),
        "lopdf-book" => println!("{}", exp_line::lopdf_load_book()),
        "freetext" => {
            let mut v = exp_freetext::run(&ctx);
            v["DR_trick"] = exp_freetext::dr_trick(&ctx);
            v["F5_stampSubset"] = exp_freetext::stamp_subset(&ctx);
            write_result("q4-freetext-ko.json", &v);
        }
        "freetext-dr" => println!("{}", serde_json::to_string_pretty(&exp_freetext::dr_trick(&ctx)).unwrap()),
        "freetext-subset" => println!("{}", serde_json::to_string_pretty(&exp_freetext::stamp_subset(&ctx)).unwrap()),
        "freetext-ko" => exp_freetext_ko::run(&ctx),
        "preserve" => write_result("q6-preserve.json", &exp_preserve::run(&ctx)),
        "extra" => write_result("extra-pdfkit-resave-scan.json", &exp_extra::run(&ctx)),
        "all" => {
            // 순서가 중요합니다: highlevel·extra 는 roundtrip·line·freetext 의 출력 파일을 입력으로 씁니다.
            let mut m = Map::new();
            m.insert("prepare".into(), prepare(&ctx));
            write_result("q7-text-rects.json", &exp_text::run(&ctx));
            write_result("q1-q2-q5-roundtrip.json", &exp_roundtrip::run(&ctx));
            let mut hl = exp_highlevel::run(&ctx);
            hl["colorAfterAp_childProcess"] = exp_highlevel::run_color_after_ap_child();
            write_result("q1-highlevel.json", &hl);
            write_result("q5-ap.json", &exp_ap::run(&ctx));
            write_result("q3-line.json", &exp_line::run(&ctx));
            let mut ft = exp_freetext::run(&ctx);
            ft["DR_trick"] = exp_freetext::dr_trick(&ctx);
            ft["F5_stampSubset"] = exp_freetext::stamp_subset(&ctx);
            write_result("q4-freetext-ko.json", &ft);
            write_result("q6-preserve.json", &exp_preserve::run(&ctx));
            write_result("extra-pdfkit-resave-scan.json", &exp_extra::run(&ctx));
            println!("{}", Value::Object(m));
        }
        other => eprintln!("알 수 없는 명령: {other}"),
    }
}
