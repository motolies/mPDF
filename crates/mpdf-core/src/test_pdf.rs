//! 테스트용 소형 PDF 를 바이트로 직접 만듭니다.
//!
//! 단위 테스트(`crate::test_pdf`)와 통합 테스트(`#[path]` 로 이 파일을 포함)가 함께 씁니다.
//! 그래서 이 파일은 크레이트의 다른 항목에 의존하지 않습니다.
//! 앱 셸(`src-tauri`)의 글자 인식 시험도 `#[path]` 로 포함해 `sample_pdf` 0쪽 영문 두 줄(기준선 700·670pt)과
//! 1쪽 "Rotated page JavaScript" 줄 위치에 기댑니다. 그 내용을 바꾸면 셸 시험도 함께 확인합니다.
//!
//! `sample_pdf` 의 쪽 구성:
//! - 0쪽: 612×792. 영문·한글 텍스트, 빨간 사각형(72,450)-(192,530), 선·곡선, 확대 그린 이미지,
//!   외형 스트림(AP)이 없는 Square 주석(400,600)-(520,700).
//! - 1쪽: /Rotate 90, MediaBox 612×792 → 표시 792×612. 영문·한글 텍스트.
//! - 2쪽: MediaBox 612×792, CropBox [50 100 450 600] → 표시 400×500. 영문·한글 텍스트.
//! - 3쪽: MediaBox 를 쪽 트리(/Pages)에서 물려받음(595×842). 영문 텍스트.
//! - 4쪽: 300×400. 도형만 있고 텍스트 없음.
//!
//! 목차: "Chapter 1"(0쪽) ─ "1.1 회전 쪽"(GoTo 동작, 1쪽) / "No target"(대상 없음) / "Crop"(2쪽)
#![allow(dead_code)]

use std::collections::BTreeSet;

/// 0쪽 영문 첫 줄입니다.
pub const LINE_EN_1: &str = "The quick brown fox jumps";
/// 0쪽 영문 둘째 줄입니다.
pub const LINE_EN_2: &str = "over the lazy dog.";
/// 0쪽 한글 줄입니다.
pub const LINE_KO: &str = "기본 자바스크립트 한글 검색";
/// 0쪽 영문 셋째 줄입니다.
pub const LINE_EN_3: &str = "JavaScript search test line.";

/// 객체 번호를 미리 잡고 나중에 내용을 채우는 최소 PDF 작성기입니다.
struct Builder {
    objects: Vec<Option<Vec<u8>>>,
}

impl Builder {
    /// 빈 작성기를 만듭니다.
    fn new() -> Self {
        Self {
            objects: Vec::new(),
        }
    }

    /// 객체 번호를 하나 잡습니다(1부터).
    fn reserve(&mut self) -> usize {
        self.objects.push(None);
        self.objects.len()
    }

    /// 잡아 둔 번호에 객체 내용을 채웁니다.
    fn set(&mut self, number: usize, body: impl Into<Vec<u8>>) {
        self.objects[number - 1] = Some(body.into());
    }

    /// 번호를 잡고 바로 내용을 채웁니다.
    fn add(&mut self, body: impl Into<Vec<u8>>) -> usize {
        let number = self.reserve();
        self.set(number, body);
        number
    }

    /// 스트림 객체를 추가합니다.
    fn add_stream(&mut self, dict_extra: &str, data: &[u8]) -> usize {
        let mut body = format!("<< /Length {} {dict_extra} >>\nstream\n", data.len()).into_bytes();
        body.extend_from_slice(data);
        body.extend_from_slice(b"\nendstream");
        self.add(body)
    }

    /// 헤더·객체·교차 참조표·트레일러를 이어 붙여 파일 바이트를 만듭니다.
    fn finish(self, root: usize) -> Vec<u8> {
        let mut out = b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n".to_vec();
        let mut offsets = Vec::with_capacity(self.objects.len());
        for (index, body) in self.objects.into_iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
            out.extend_from_slice(&body.expect("모든 객체를 채워야 합니다"));
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", offsets.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for offset in &offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root {root} 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                offsets.len() + 1
            )
            .as_bytes(),
        );
        out
    }
}

/// 한글 글꼴(UniKS-UCS2-H)용 2바이트 코드 16진 문자열을 만들고 쓰인 글자를 기록합니다.
fn ucs2_hex(text: &str, used: &mut BTreeSet<u16>) -> String {
    let mut hex = String::from("<");
    for unit in text.encode_utf16() {
        used.insert(unit);
        hex.push_str(&format!("{unit:04X}"));
    }
    hex.push('>');
    hex
}

/// 책갈피 제목용 UTF-16BE(BOM 포함) 16진 문자열입니다.
fn utf16be_hex(text: &str) -> String {
    let mut hex = String::from("<FEFF");
    for unit in text.encode_utf16() {
        hex.push_str(&format!("{unit:04X}"));
    }
    hex.push('>');
    hex
}

/// 쓰인 코드를 같은 유니코드로 잇는 ToUnicode CMap 입니다.
fn to_unicode_cmap(used: &BTreeSet<u16>) -> Vec<u8> {
    let mut cmap = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    let codes: Vec<u16> = used.iter().copied().collect();
    for chunk in codes.chunks(100) {
        cmap.push_str(&format!("{} beginbfchar\n", chunk.len()));
        for code in chunk {
            cmap.push_str(&format!("<{code:04X}> <{code:04X}>\n"));
        }
        cmap.push_str("endbfchar\n");
    }
    cmap.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    cmap.into_bytes()
}

/// 64×64 RGB 그라데이션 이미지 바이트입니다.
fn gradient_image() -> Vec<u8> {
    let mut data = Vec::with_capacity(64 * 64 * 3);
    for y in 0..64_u32 {
        for x in 0..64_u32 {
            data.extend_from_slice(&[(x * 4) as u8, (y * 4) as u8, ((x + y) * 2) as u8]);
        }
    }
    data
}

/// 모듈 설명에 적은 5쪽짜리 시험 문서를 만듭니다.
pub fn sample_pdf() -> Vec<u8> {
    let mut b = Builder::new();
    let mut used = BTreeSet::new();

    let catalog = b.reserve();
    let pages = b.reserve();
    let outlines = b.reserve();
    let page_ids: Vec<usize> = (0..5).map(|_| b.reserve()).collect();

    let f1 =
        b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    let descriptor = b.add(
        "<< /Type /FontDescriptor /FontName /HYGoThic-Medium /Flags 6 \
         /FontBBox [-6 -145 1003 880] /ItalicAngle 0 /Ascent 880 /Descent -120 \
         /CapHeight 880 /StemV 93 >>",
    );
    let cid_font = b.add(format!(
        "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HYGoThic-Medium \
         /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 1 >> \
         /FontDescriptor {descriptor} 0 R /DW 1000 >>"
    ));
    let to_unicode = b.reserve();
    let f2 = b.add(format!(
        "<< /Type /Font /Subtype /Type0 /BaseFont /HYGoThic-Medium /Encoding /UniKS-UCS2-H \
         /DescendantFonts [{cid_font} 0 R] /ToUnicode {to_unicode} 0 R >>"
    ));
    let image = b.add_stream(
        "/Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &gradient_image(),
    );
    let resources =
        format!("<< /Font << /F1 {f1} 0 R /F2 {f2} 0 R >> /XObject << /Im1 {image} 0 R >> >>");

    // 0쪽: 텍스트·도형·이미지·주석
    let content0 = format!(
        "BT /F1 24 Tf 72 700 Td ({LINE_EN_1}) Tj 0 -30 Td ({LINE_EN_2}) Tj ET\n\
         BT /F2 20 Tf 72 620 Td {} Tj ET\n\
         BT /F1 14 Tf 72 590 Td ({LINE_EN_3}) Tj ET\n\
         q 1 0 0 rg 72 450 120 80 re f Q\n\
         q 0 0 1 RG 0.7 w 72 440 m 540 380 l S Q\n\
         q 0 0.6 0 RG 2.3 w 300 500 m 380 560 460 440 540 500 c S Q\n\
         q 0.5 g 72 200 m 200 330 l 250 210 l h f Q\n\
         q 121.3 0 0 91.7 330.4 280.2 cm /Im1 Do Q\n",
        ucs2_hex(LINE_KO, &mut used)
    );
    let c0 = b.add_stream("", content0.as_bytes());
    let annot = b.add(
        "<< /Type /Annot /Subtype /Square /Rect [400 600 520 700] /C [1 0 0] \
         /BS << /W 4 >> /F 4 >>",
    );
    b.set(
        page_ids[0],
        format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 612 792] /Resources {resources} \
             /Contents {c0} 0 R /Annots [{annot} 0 R] >>"
        ),
    );

    // 1쪽: 90도 회전
    let content1 = format!(
        "BT /F1 18 Tf 72 700 Td (Rotated page JavaScript) Tj ET\n\
         BT /F2 18 Tf 72 660 Td {} Tj ET\n\
         q 0 0 1 rg 72 72 100 50 re f Q\n",
        ucs2_hex("회전 쪽 자바스크립트", &mut used)
    );
    let c1 = b.add_stream("", content1.as_bytes());
    b.set(
        page_ids[1],
        format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 612 792] /Rotate 90 \
             /Resources {resources} /Contents {c1} 0 R >>"
        ),
    );

    // 2쪽: CropBox
    let content2 = format!(
        "BT /F1 18 Tf 100 500 Td (Cropped page) Tj ET\n\
         BT /F2 18 Tf 100 460 Td {} Tj ET\n\
         q 0 0.5 0 rg 20 150 200 100 re f Q\n",
        ucs2_hex("자르기 쪽 자바스크립트", &mut used)
    );
    let c2 = b.add_stream("", content2.as_bytes());
    b.set(
        page_ids[2],
        format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 612 792] /CropBox [50 100 450 600] \
             /Resources {resources} /Contents {c2} 0 R >>"
        ),
    );

    // 3쪽: MediaBox 상속
    let c3 = b.add_stream("", b"BT /F1 16 Tf 72 760 Td (Inherited media box) Tj ET\n");
    b.set(
        page_ids[3],
        format!("<< /Type /Page /Parent {pages} 0 R /Resources {resources} /Contents {c3} 0 R >>"),
    );

    // 4쪽: 텍스트 없음
    let c4 = b.add_stream(
        "",
        b"q 0.2 0.4 0.8 rg 30 30 240 340 re f Q\nq 1 1 0 RG 3 w 30 30 m 270 370 l S Q\n",
    );
    b.set(
        page_ids[4],
        format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 400] /Resources {resources} \
             /Contents {c4} 0 R >>"
        ),
    );

    b.set(to_unicode, {
        let cmap = to_unicode_cmap(&used);
        let mut body = format!("<< /Length {} >>\nstream\n", cmap.len()).into_bytes();
        body.extend_from_slice(&cmap);
        body.extend_from_slice(b"\nendstream");
        body
    });

    let kids: Vec<String> = page_ids.iter().map(|id| format!("{id} 0 R")).collect();
    b.set(
        pages,
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} /MediaBox [0 0 595 842] >>",
            kids.join(" "),
            page_ids.len()
        ),
    );

    // 목차
    let chapter = b.reserve();
    let child = b.reserve();
    let no_target = b.reserve();
    let crop = b.reserve();
    b.set(
        outlines,
        format!("<< /Type /Outlines /First {chapter} 0 R /Last {crop} 0 R /Count 4 >>"),
    );
    b.set(
        chapter,
        format!(
            "<< /Title (Chapter 1) /Parent {outlines} 0 R /Next {no_target} 0 R \
             /First {child} 0 R /Last {child} 0 R /Count 1 /Dest [{} 0 R /XYZ 0 792 0] >>",
            page_ids[0]
        ),
    );
    b.set(
        child,
        format!(
            "<< /Title {} /Parent {chapter} 0 R /A << /S /GoTo /D [{} 0 R /Fit] >> >>",
            utf16be_hex("1.1 회전 쪽"),
            page_ids[1]
        ),
    );
    b.set(
        no_target,
        format!(
            "<< /Title (No target) /Parent {outlines} 0 R /Prev {chapter} 0 R /Next {crop} 0 R >>"
        ),
    );
    b.set(
        crop,
        format!(
            "<< /Title (Crop) /Parent {outlines} 0 R /Prev {no_target} 0 R /Dest [{} 0 R /Fit] >>",
            page_ids[2]
        ),
    );

    b.set(
        catalog,
        format!("<< /Type /Catalog /Pages {pages} 0 R /Outlines {outlines} 0 R >>"),
    );
    b.finish(catalog)
}

/// 쪽마다 "JavaScript page N" 한 줄이 있는 `count` 쪽 문서를 만듭니다(검색 양보 시험용).
pub fn many_pages_pdf(count: usize) -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let font =
        b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    let mut kids = Vec::with_capacity(count);
    for index in 0..count {
        let content = format!("BT /F1 18 Tf 72 700 Td (JavaScript page {index}) Tj ET\n");
        let stream = b.add_stream("", content.as_bytes());
        let page = b.add(format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 400] \
             /Resources << /Font << /F1 {font} 0 R >> >> /Contents {stream} 0 R >>"
        ));
        kids.push(format!("{page} 0 R"));
    }
    b.set(
        pages,
        format!(
            "<< /Type /Pages /Kids [{}] /Count {count} >>",
            kids.join(" ")
        ),
    );
    b.set(catalog, format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    b.finish(catalog)
}

/// 쪽 트리 중간 노드가 상속 속성을 가진 4쪽 문서를 만듭니다(쪽 옮기기 시험용).
///
/// - 루트 `/Pages`: `/MediaBox [0 0 600 800]`
/// - 노드 A(0·1쪽): `/Rotate 90`, `/Resources`(글꼴·이미지) → 두 쪽은 표시 800×600, 자원은 A 에서 물려받음
/// - 노드 B(2·3쪽): `/MediaBox [0 0 300 400]`, `/Resources` → 2쪽은 300×400
/// - 3쪽은 자기 `/MediaBox [0 0 350 450]`·`/Resources` 를 가집니다(대조군).
///
/// 쪽마다 "Nested page N" 글자와 이미지(`/Im1`) 하나를 그립니다.
pub fn nested_tree_pdf() -> Vec<u8> {
    nested_tree(true)
}

/// [`nested_tree_pdf`] 와 같되 노드 A 에 `/Resources` 가 없고 0·1쪽이 자기 자원을 가집니다.
/// 2쪽(노드 B 의 자원을 물려받음)을 노드 A 로 옮기면 자원을 잃습니다(옮기기 검증 시험용).
pub fn nested_tree_unshared_pdf() -> Vec<u8> {
    nested_tree(false)
}

/// 중간 노드 상속 시험 문서입니다. `shared_a` 면 노드 A 가 자원을 물려줍니다.
fn nested_tree(shared_a: bool) -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let root = b.reserve();
    let node_a = b.reserve();
    let node_b = b.reserve();
    let font =
        b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    let image = b.add_stream(
        "/Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &gradient_image(),
    );
    let resources = format!("<< /Font << /F1 {font} 0 R >> /XObject << /Im1 {image} 0 R >> >>");
    let mut pages = Vec::new();
    for index in 0..4 {
        let content = format!(
            "BT /F1 18 Tf 20 20 Td (Nested page {index}) Tj ET\nq 50 0 0 50 100 100 cm /Im1 Do Q\n"
        );
        let stream = b.add_stream("", content.as_bytes());
        let (parent, own) = match index {
            0 | 1 if shared_a => (node_a, String::new()),
            0 | 1 => (node_a, format!("/Resources {resources}")),
            2 => (node_b, String::new()),
            _ => (
                node_b,
                format!("/MediaBox [0 0 350 450] /Resources {resources}"),
            ),
        };
        pages.push(b.add(format!(
            "<< /Type /Page /Parent {parent} 0 R {own} /Contents {stream} 0 R >>"
        )));
    }
    let node_a_resources = if shared_a {
        format!("/Resources {resources}")
    } else {
        String::new()
    };
    b.set(
        node_a,
        format!(
            "<< /Type /Pages /Parent {root} 0 R /Kids [{} 0 R {} 0 R] /Count 2 /Rotate 90 \
             {node_a_resources} >>",
            pages[0], pages[1]
        ),
    );
    b.set(
        node_b,
        format!(
            "<< /Type /Pages /Parent {root} 0 R /Kids [{} 0 R {} 0 R] /Count 2 \
             /MediaBox [0 0 300 400] /Resources {resources} >>",
            pages[2], pages[3]
        ),
    );
    b.set(
        root,
        format!(
            "<< /Type /Pages /Kids [{node_a} 0 R {node_b} 0 R] /Count 4 /MediaBox [0 0 600 800] >>"
        ),
    );
    b.set(catalog, format!("<< /Type /Catalog /Pages {root} 0 R >>"));
    b.finish(catalog)
}

/// 내부 링크·책갈피가 있는 4쪽(300×400) 문서를 만듭니다(쪽 작업의 링크·책갈피 확인용).
///
/// - 0쪽: 2쪽으로 가는 링크(`/Dest`, 앞으로), 외부 URI 링크
/// - 2쪽: 0쪽으로 가는 링크(`/A` GoTo, 뒤로)
/// - 3쪽: 1쪽으로 가는 링크(`/Dest`, 뒤로)
/// - 책갈피: "P0"~"P3" 이 각 쪽을 가리킵니다.
///
/// 쪽마다 "Linked page N" 글자가 있습니다. 링크 사각형은 모두 (20,300)-(120,330) 입니다.
pub fn linked_pdf() -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let outlines = b.reserve();
    let page_ids: Vec<usize> = (0..4).map(|_| b.reserve()).collect();
    let font =
        b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    let rect = "/Rect [20 300 120 330] /Border [0 0 0]";
    let link_dest =
        |to: usize| format!("<< /Type /Annot /Subtype /Link {rect} /Dest [{to} 0 R /Fit] >>");
    let forward = b.add(link_dest(page_ids[2]));
    let uri = b.add(
        "<< /Type /Annot /Subtype /Link /Rect [150 300 250 330] /Border [0 0 0] \
         /A << /S /URI /URI (https://example.com/) >> >>",
    );
    let back_action = b.add(format!(
        "<< /Type /Annot /Subtype /Link {rect} /A << /S /GoTo /D [{} 0 R /Fit] >> >>",
        page_ids[0]
    ));
    let back_dest = b.add(link_dest(page_ids[1]));
    let annots: [Vec<usize>; 4] = [
        vec![forward, uri],
        vec![],
        vec![back_action],
        vec![back_dest],
    ];
    for (index, page) in page_ids.iter().enumerate() {
        let content = format!("BT /F1 18 Tf 20 360 Td (Linked page {index}) Tj ET\n");
        let stream = b.add_stream("", content.as_bytes());
        let list: Vec<String> = annots[index].iter().map(|id| format!("{id} 0 R")).collect();
        b.set(
            *page,
            format!(
                "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 400] \
                 /Resources << /Font << /F1 {font} 0 R >> >> /Contents {stream} 0 R /Annots [{}] >>",
                list.join(" ")
            ),
        );
    }
    let kids: Vec<String> = page_ids.iter().map(|id| format!("{id} 0 R")).collect();
    b.set(
        pages,
        format!("<< /Type /Pages /Kids [{}] /Count 4 >>", kids.join(" ")),
    );
    let items: Vec<usize> = (0..4).map(|_| b.reserve()).collect();
    for (index, item) in items.iter().enumerate() {
        let prev = if index > 0 {
            format!("/Prev {} 0 R", items[index - 1])
        } else {
            String::new()
        };
        let next = if index + 1 < items.len() {
            format!("/Next {} 0 R", items[index + 1])
        } else {
            String::new()
        };
        b.set(
            *item,
            format!(
                "<< /Title (P{index}) /Parent {outlines} 0 R {prev} {next} /Dest [{} 0 R /Fit] >>",
                page_ids[index]
            ),
        );
    }
    b.set(
        outlines,
        format!(
            "<< /Type /Outlines /First {} 0 R /Last {} 0 R /Count 4 >>",
            items[0], items[3]
        ),
    );
    b.set(
        catalog,
        format!("<< /Type /Catalog /Pages {pages} 0 R /Outlines {outlines} 0 R >>"),
    );
    b.finish(catalog)
}

/// 윤곽이 하나도 없는(모든 글리프가 빈) TrueType 글꼴을 만듭니다.
///
/// OCR 텍스트 층에 흔히 쓰이는 Tesseract `GlyphLessFont` 와 같은 구조입니다. 이런 글꼴은 PDFium 의
/// 글리프 윤곽 기준 글자 상자가 넓이 0 이 되어, 윤곽 기준 사각형(`FPDFText_GetRect`)으로는 강조할 수
/// 없습니다. 글자 폭은 PDF 의 `/DW` 가 정하고 높이는 글꼴 설명의 `/Ascent`·`/Descent` 가 정합니다.
pub fn glyphless_ttf(num_glyphs: u16) -> Vec<u8> {
    let u16b = |v: u16| v.to_be_bytes().to_vec();
    let i16b = |v: i16| v.to_be_bytes().to_vec();
    let u32b = |v: u32| v.to_be_bytes().to_vec();
    let cat = |parts: Vec<Vec<u8>>| parts.concat();

    let head = cat(vec![
        u32b(0x0001_0000),
        u32b(0x0001_0000),
        u32b(0),
        u32b(0x5F0F_3CF5),
        u16b(0x000B),
        u16b(1000),
        vec![0; 16],
        i16b(0),
        i16b(-200),
        i16b(1000),
        i16b(800),
        u16b(0),
        u16b(8),
        i16b(2),
        i16b(0),
        i16b(0),
    ]);
    let hhea = cat(vec![
        u32b(0x0001_0000),
        i16b(800),
        i16b(-200),
        i16b(0),
        u16b(1000),
        i16b(0),
        i16b(0),
        i16b(0),
        i16b(1),
        i16b(0),
        i16b(0),
        vec![0; 8],
        i16b(0),
        u16b(num_glyphs),
    ]);
    let maxp = cat(vec![
        u32b(0x0001_0000),
        u16b(num_glyphs),
        vec![0; 8],
        u16b(2),
        vec![0; 18],
    ]);
    let hmtx: Vec<u8> = (0..num_glyphs)
        .flat_map(|_| cat(vec![u16b(1000), i16b(0)]))
        .collect();
    let loca = vec![0_u8; (num_glyphs as usize + 1) * 2];
    let glyf = vec![0_u8; 4];
    let cmap = cat(vec![u16b(0), u16b(0)]);
    let name = cat(vec![u16b(0), u16b(0), u16b(6)]);
    let post = cat(vec![
        u32b(0x0003_0000),
        u32b(0),
        i16b(-100),
        i16b(50),
        vec![0; 20],
    ]);

    // 표 이름 순서(ASCII)대로 둡니다.
    let tables: Vec<(&[u8; 4], Vec<u8>)> = vec![
        (b"cmap", cmap),
        (b"glyf", glyf),
        (b"head", head),
        (b"hhea", hhea),
        (b"hmtx", hmtx),
        (b"loca", loca),
        (b"maxp", maxp),
        (b"name", name),
        (b"post", post),
    ];
    let count = tables.len() as u16;
    let mut power = 1_u16;
    let mut selector = 0_u16;
    while power * 2 <= count {
        power *= 2;
        selector += 1;
    }
    let mut out = cat(vec![
        u32b(0x0001_0000),
        u16b(count),
        u16b(power * 16),
        u16b(selector),
        u16b(count * 16 - power * 16),
    ]);
    let mut offset = 12 + 16 * tables.len();
    let mut body = Vec::new();
    for (tag, data) in &tables {
        let mut padded = data.clone();
        padded.resize(data.len().div_ceil(4) * 4, 0);
        let checksum = padded.as_chunks::<4>().0.iter().fold(0_u32, |sum, word| {
            sum.wrapping_add(u32::from_be_bytes(*word))
        });
        out.extend_from_slice(*tag);
        out.extend(u32b(checksum));
        out.extend(u32b(offset as u32));
        out.extend(u32b(data.len() as u32));
        offset += padded.len();
        body.extend(padded);
    }
    out.extend(body);
    out
}

/// [`glyphless_pdf`] 의 첫 줄입니다(왼쪽 아래 72,700, 24pt, 글자 폭 1em).
pub const GLYPHLESS_LINE: &str = "자바스크립트 검색";

/// 윤곽 없는 글꼴로 보이지 않는 텍스트 층(렌더 모드 3, OCR 흉내)만 얹은 1쪽(612×792) 문서를 만듭니다.
///
/// - 1줄: [`GLYPHLESS_LINE`] 을 (72,700)에서 24pt 로.
/// - 2줄: 같은 줄 높이(기준선 660)에 "AB"(72~120)와 멀리 떨어진 "CD"(400~448).
pub fn glyphless_pdf() -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let page = b.reserve();

    // 쓰인 글자마다 CID 를 1부터 매깁니다(Identity CIDToGIDMap 이라 글리프 번호와 같습니다).
    let text = format!("{GLYPHLESS_LINE}ABCD");
    let mut chars: Vec<char> = Vec::new();
    for ch in text.chars() {
        if !chars.contains(&ch) {
            chars.push(ch);
        }
    }
    let cid_hex = |s: &str| -> String {
        let mut hex = String::from("<");
        for ch in s.chars() {
            let cid = chars.iter().position(|&c| c == ch).unwrap() + 1;
            hex.push_str(&format!("{cid:04X}"));
        }
        hex.push('>');
        hex
    };
    let mut cmap = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    cmap.push_str(&format!("{} beginbfchar\n", chars.len()));
    for (index, ch) in chars.iter().enumerate() {
        let mut units = [0_u16; 2];
        let unicode: String = ch
            .encode_utf16(&mut units)
            .iter()
            .map(|u| format!("{u:04X}"))
            .collect();
        cmap.push_str(&format!("<{:04X}> <{unicode}>\n", index + 1));
    }
    cmap.push_str("endbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");

    let font_bytes = glyphless_ttf(chars.len() as u16 + 1);
    let font_file = b.add_stream(&format!("/Length1 {}", font_bytes.len()), &font_bytes);
    let descriptor = b.add(format!(
        "<< /Type /FontDescriptor /FontName /GlyphLessFont /Flags 5 /FontBBox [0 -200 1000 800] \
         /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 800 /StemV 80 /FontFile2 {font_file} 0 R >>"
    ));
    let cid_font = b.add(format!(
        "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /GlyphLessFont \
         /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> \
         /FontDescriptor {descriptor} 0 R /DW 1000 /CIDToGIDMap /Identity >>"
    ));
    let to_unicode = b.add_stream("", cmap.as_bytes());
    let font = b.add(format!(
        "<< /Type /Font /Subtype /Type0 /BaseFont /GlyphLessFont /Encoding /Identity-H \
         /DescendantFonts [{cid_font} 0 R] /ToUnicode {to_unicode} 0 R >>"
    ));
    let content = format!(
        "BT 3 Tr /F1 24 Tf 72 700 Td {} Tj ET\n\
         BT 3 Tr /F1 24 Tf 72 660 Td {} Tj 328 0 Td {} Tj ET\n",
        cid_hex(GLYPHLESS_LINE),
        cid_hex("AB"),
        cid_hex("CD")
    );
    let contents = b.add_stream("", content.as_bytes());
    b.set(
        page,
        format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 612 792] \
             /Resources << /Font << /F1 {font} 0 R >> >> /Contents {contents} 0 R >>"
        ),
    );
    b.set(
        pages,
        format!("<< /Type /Pages /Kids [{page} 0 R] /Count 1 >>"),
    );
    b.set(catalog, format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    b.finish(catalog)
}

/// 네 모서리에 색이 다른 30pt 정사각형이 있는 2쪽(200×300) 문서를 만듭니다(보기 회전 시험용).
///
/// - 모서리 색(사용자 공간 기준): 왼쪽 위 빨강, 오른쪽 위 초록, 오른쪽 아래 파랑, 왼쪽 아래 검정.
/// - 0쪽은 회전 없음, 1쪽은 같은 내용에 `/Rotate 90`(표시 300×200)입니다.
pub fn corners_pdf() -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let content = b"q 1 0 0 rg 0 270 30 30 re f Q\n\
                    q 0 1 0 rg 170 270 30 30 re f Q\n\
                    q 0 0 1 rg 170 0 30 30 re f Q\n\
                    q 0 0 0 rg 0 0 30 30 re f Q\n";
    let mut kids = Vec::new();
    for rotate in ["", "/Rotate 90"] {
        let stream = b.add_stream("", content);
        let page = b.add(format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 200 300] {rotate} \
             /Resources << >> /Contents {stream} 0 R >>"
        ));
        kids.push(format!("{page} 0 R"));
    }
    b.set(
        pages,
        format!("<< /Type /Pages /Kids [{}] /Count 2 >>", kids.join(" ")),
    );
    b.set(catalog, format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    b.finish(catalog)
}

/// 여러 종류의 링크가 있는 2쪽(300×400) 문서를 만듭니다(링크 읽기 시험용). 1쪽에는 링크가 없습니다.
///
/// 0쪽 주석(이 순서):
/// - `/Dest [1쪽 /XYZ 50 250 0]` (10,10)-(60,30)
/// - `/Dest [1쪽 /XYZ null 200 null]` (70,10)-(120,30)
/// - `/A` GoTo `[1쪽 /FitH 100]` (130,10)-(180,30)
/// - `/Dest /chap`(카탈로그 `/Dests` 의 이름 → `[1쪽 /XYZ 10 20 0]`) (190,10)-(240,30)
/// - `/A` URI `mailto:someone@example.com`, 사각형 꼭짓점이 뒤집힌 `[290 60 250 40]`
/// - 넣지 않아야 할 것: GoToR(다른 파일), Launch, JavaScript, 없는 쪽 번호 `/Dest [99 /Fit]`, 빈 URI,
///   대상 없는 링크, 링크가 아닌 메모 주석
pub fn link_cases_pdf() -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let page0 = b.reserve();
    let page1 = b.reserve();
    let link = |rect: &str, body: &str| {
        format!("<< /Type /Annot /Subtype /Link /Rect [{rect}] /Border [0 0 0] {body} >>")
    };
    let bodies = [
        link("10 10 60 30", &format!("/Dest [{page1} 0 R /XYZ 50 250 0]")),
        link(
            "70 10 120 30",
            &format!("/Dest [{page1} 0 R /XYZ null 200 null]"),
        ),
        link(
            "130 10 180 30",
            &format!("/A << /S /GoTo /D [{page1} 0 R /FitH 100] >>"),
        ),
        link("190 10 240 30", "/Dest /chap"),
        link(
            "290 60 250 40",
            "/A << /S /URI /URI (mailto:someone@example.com) >>",
        ),
        link(
            "10 50 60 70",
            "/A << /S /GoToR /F (other.pdf) /D [0 /Fit] >>",
        ),
        link("70 50 120 70", "/A << /S /Launch /F (app.exe) >>"),
        link(
            "130 50 180 70",
            "/A << /S /JavaScript /JS (app.alert\\(1\\)) >>",
        ),
        link("190 50 240 70", "/Dest [99 /Fit]"),
        link("10 90 60 110", "/A << /S /URI /URI () >>"),
        link("70 90 120 110", ""),
        "<< /Type /Annot /Subtype /Text /Rect [130 90 150 110] /Contents (memo) >>".to_string(),
    ];
    let annots: Vec<String> = bodies
        .into_iter()
        .map(|body| format!("{} 0 R", b.add(body)))
        .collect();
    for (page, list) in [(page0, annots.join(" ")), (page1, String::new())] {
        b.set(
            page,
            format!(
                "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 400] /Resources << >> \
                 /Annots [{list}] >>"
            ),
        );
    }
    b.set(
        pages,
        format!("<< /Type /Pages /Kids [{page0} 0 R {page1} 0 R] /Count 2 >>"),
    );
    b.set(
        catalog,
        format!(
            "<< /Type /Catalog /Pages {pages} 0 R /Dests << /chap [{page1} 0 R /XYZ 10 20 0] >> >>"
        ),
    );
    b.finish(catalog)
}

/// 쪽 트리 루트가 `/CropBox [0 0 100 100]` 을 물려주는 2쪽 문서를 만듭니다(빈 쪽이 CropBox 를 물려받지
/// 않는지 확인용). 루트 `/MediaBox` 는 300×400 이고 두 쪽 모두 표시 100×100 입니다. 쪽마다 "Crop tree N" 글자가 있습니다.
pub fn cropped_tree_pdf() -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let font =
        b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    let mut kids = Vec::new();
    for index in 0..2 {
        let content = format!("BT /F1 12 Tf 10 50 Td (Crop tree {index}) Tj ET\n");
        let stream = b.add_stream("", content.as_bytes());
        let page = b.add(format!(
            "<< /Type /Page /Parent {pages} 0 R /Resources << /Font << /F1 {font} 0 R >> >> \
             /Contents {stream} 0 R >>"
        ));
        kids.push(format!("{page} 0 R"));
    }
    b.set(
        pages,
        format!(
            "<< /Type /Pages /Kids [{}] /Count 2 /MediaBox [0 0 300 400] /CropBox [0 0 100 100] >>",
            kids.join(" ")
        ),
    );
    b.set(catalog, format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    b.finish(catalog)
}
