//! 저장 통합 시험이 함께 쓰는 도우미입니다(시험 문서 생성, PDFium 바인딩, 주석 추가·확인).
//!
//! 문서 종류별 생성기:
//! - 고전 xref 표: `test_pdf::sample_pdf()`(5쪽, 외형 없는 Square 1개)
//! - xref 스트림(+객체 스트림): lopdf `save_with_options`
//! - 압축(FlateDecode + PNG 예측자) xref 스트림: 위 결과의 xref 스트림 데이터를 다시 인코딩
//! - 선형화 구조: 첫 쪽 xref 구간이 파일 앞에 있고 `/Prev` 로 본 xref 를 가리키는 문서(직접 작성)
//! - 다중 증분: lopdf `IncrementalDocument` 로 갱신 2회
//! - 암호화: lopdf RC4-128(V2), AES-128(V4), AES-256(V5)
//! - 혼합형(`/XRefStm`), startxref 오류, 오프셋 밀림, 끝 줄바꿈 없음
//! - JPEG·Flate 이미지가 든 문서(증분 축소 시험)
#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use lopdf::encryption::crypt_filters::{Aes128CryptFilter, Aes256CryptFilter, CryptFilter};
use lopdf::{
    Document, EncryptionState, EncryptionVersion, IncrementalDocument, Object, Permissions,
    SaveOptions,
};
use mpdf_core::{CoreError, PdfiumLibrary, dev_library_path};
use pdfium_render::prelude::*;

/// 이 시험 바이너리에서 한 번만 바인딩한 PDFium 입니다.
pub fn pdfium() -> &'static Pdfium {
    static LIBRARY: OnceLock<PdfiumLibrary> = OnceLock::new();
    LIBRARY
        .get_or_init(|| {
            let libs = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/libs");
            PdfiumLibrary::bind(dev_library_path(libs).unwrap()).expect("PDFium 바인딩")
        })
        .pdfium()
}

/// PDFium 을 쓰는 시험을 하나씩 돌립니다(오류 코드 등 전역 상태가 섞이지 않게).
pub fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// 시험마다 비운 작업 폴더를 만듭니다.
pub fn work_dir(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join("mpdf-save")
        .join(name);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// 폴더에 남은 저장 임시 파일 이름입니다.
pub fn leftovers(dir: &Path, marker: &str) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.contains(marker))
        .collect()
}

/// 지정 쪽에 Square 주석 하나를 저수준 API 로 추가합니다(`mutate` 로 씁니다).
pub fn add_square(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page_index: i32,
    text: &str,
) -> Result<(), CoreError> {
    unsafe {
        let page = bindings.FPDF_LoadPage(doc, page_index);
        if page.is_null() {
            return Err(CoreError::InvalidArgument(format!(
                "쪽 {page_index} 를 열지 못했습니다"
            )));
        }
        let annot = bindings.FPDFPage_CreateAnnot(page, 5); // FPDF_ANNOT_SQUARE
        let rect = FS_RECTF {
            left: 100.0,
            bottom: 100.0,
            right: 220.0,
            top: 180.0,
        };
        let ok = !annot.is_null()
            && bindings.FPDFAnnot_SetRect(annot, &rect) != 0
            && bindings.FPDFAnnot_SetColor(annot, 0, 220, 20, 20, 255) != 0
            && bindings.FPDFAnnot_SetStringValue_str(annot, "Contents", text) != 0;
        if !annot.is_null() {
            bindings.FPDFPage_CloseAnnot(annot);
        }
        bindings.FPDF_ClosePage(page);
        if ok {
            Ok(())
        } else {
            Err(CoreError::InvalidArgument(
                "주석을 만들지 못했습니다".into(),
            ))
        }
    }
}

/// 파일을 PDFium 으로 다시 열어 지정 쪽 주석의 (종류 번호, /Contents) 목록을 돌려줍니다.
pub fn annotations(path: &Path, page_index: i32) -> Result<Vec<(i32, String)>, String> {
    let bindings = pdfium().bindings();
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    unsafe {
        let doc = bindings.FPDF_LoadMemDocument64(&bytes, None);
        if doc.is_null() {
            return Err(format!(
                "PDFium 이 열지 못했습니다(오류 {})",
                bindings.FPDF_GetLastError()
            ));
        }
        let page = bindings.FPDF_LoadPage(doc, page_index);
        let mut out = Vec::new();
        if !page.is_null() {
            for i in 0..bindings.FPDFPage_GetAnnotCount(page) {
                let annot = bindings.FPDFPage_GetAnnot(page, i);
                let subtype = bindings.FPDFAnnot_GetSubtype(annot);
                let mut buf = vec![0u16; 512];
                let n = bindings.FPDFAnnot_GetStringValue(
                    annot,
                    "Contents",
                    buf.as_mut_ptr(),
                    (buf.len() * 2) as _,
                );
                let units = (n as usize / 2).saturating_sub(1).min(buf.len());
                out.push((subtype, String::from_utf16_lossy(&buf[..units])));
                bindings.FPDFPage_CloseAnnot(annot);
            }
            bindings.FPDF_ClosePage(page);
        }
        bindings.FPDF_CloseDocument(doc);
        Ok(out)
    }
}

/// 주석을 빼고 쪽 내용만 렌더한 픽셀의 간단한 해시입니다(암호화 문서의 본문 복호화 확인용).
pub fn page_content_hash(path: &Path, page_index: u16) -> u64 {
    let doc = pdfium().load_pdf_from_file(path, None).expect("열기");
    let page = doc.pages().get(page_index as i32).expect("쪽");
    let bitmap = page
        .render_with_config(
            &PdfRenderConfig::new()
                .set_target_width(200)
                .render_annotations(false),
        )
        .expect("렌더");
    bitmap
        .as_raw_bytes()
        .iter()
        .fold(0xcbf29ce484222325u64, |h, &b| {
            (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
        })
}

/// 객체 번호를 미리 잡고 나중에 내용을 채우는 최소 PDF 작성기입니다(고전 xref 표).
pub struct Builder {
    objects: Vec<Option<Vec<u8>>>,
}

impl Builder {
    /// 빈 작성기를 만듭니다.
    pub fn new() -> Self {
        Self {
            objects: Vec::new(),
        }
    }

    /// 객체 번호를 하나 잡습니다(1부터).
    pub fn reserve(&mut self) -> usize {
        self.objects.push(None);
        self.objects.len()
    }

    /// 잡아 둔 번호에 내용을 채웁니다.
    pub fn set(&mut self, number: usize, body: impl Into<Vec<u8>>) {
        self.objects[number - 1] = Some(body.into());
    }

    /// 번호를 잡고 내용을 채웁니다.
    pub fn add(&mut self, body: impl Into<Vec<u8>>) -> usize {
        let number = self.reserve();
        self.set(number, body);
        number
    }

    /// 스트림 객체를 추가합니다.
    pub fn add_stream(&mut self, dict_extra: &str, data: &[u8]) -> usize {
        let number = self.reserve();
        self.set(number, stream_body(dict_extra, data));
        number
    }

    /// 객체들의 본문을 돌려줍니다(선형화 작성기에 넘깁니다).
    pub fn into_bodies(self) -> Vec<Vec<u8>> {
        self.objects
            .into_iter()
            .map(|b| b.expect("모든 객체를 채워야 합니다"))
            .collect()
    }

    /// 고전 xref 표 파일을 만듭니다.
    pub fn finish(self, root: usize) -> Vec<u8> {
        let mut out = b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n".to_vec();
        let mut offsets = Vec::new();
        for (index, body) in self.into_bodies().into_iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
            out.extend_from_slice(&body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len() + 1).as_bytes(),
        );
        for offset in &offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root {root} 0 R /ID [<0011223344556677> <0011223344556677>] >>\nstartxref\n{xref}\n%%EOF\n",
                offsets.len() + 1
            )
            .as_bytes(),
        );
        out
    }
}

impl Default for Builder {
    /// 빈 작성기입니다.
    fn default() -> Self {
        Self::new()
    }
}

/// 스트림 객체 본문을 만듭니다.
pub fn stream_body(dict_extra: &str, data: &[u8]) -> Vec<u8> {
    let mut body = format!("<< /Length {} {dict_extra} >>\nstream\n", data.len()).into_bytes();
    body.extend_from_slice(data);
    body.extend_from_slice(b"\nendstream");
    body
}

/// 작은 JPEG 바이트를 만듭니다(쪽마다 다른 무늬).
pub fn jpeg(seed: u8, size: u32) -> Vec<u8> {
    let mut pixels = Vec::with_capacity((size * size * 3) as usize);
    for y in 0..size {
        for x in 0..size {
            pixels.extend_from_slice(&[
                (x as u8).wrapping_mul(seed),
                (y as u8).wrapping_add(seed),
                seed,
            ]);
        }
    }
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 80)
        .encode(&pixels, size, size, image::ExtendedColorType::Rgb8)
        .unwrap();
    out
}

/// 쪽마다 JPEG 이미지(DCTDecode)를 깔고, 1쪽에는 Flate 이미지도 둔 3쪽 문서입니다.
pub fn image_pdf() -> Vec<u8> {
    let mut b = Builder::new();
    let catalog = b.reserve();
    let pages = b.reserve();
    let font = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
    let mut kids = Vec::new();
    for index in 0..3u8 {
        let data = jpeg(index * 40 + 7, 256);
        let image = b.add_stream(
            "/Type /XObject /Subtype /Image /Width 256 /Height 256 /ColorSpace /DeviceRGB \
             /BitsPerComponent 8 /Filter /DCTDecode",
            &data,
        );
        let mut xobjects = format!("/Im0 {image} 0 R");
        let mut content = format!(
            "q 400 0 0 400 100 200 cm /Im0 Do Q BT /F1 18 Tf 72 100 Td (Image page {index}) Tj ET\n"
        );
        if index == 1 {
            let raw: Vec<u8> = (0..32 * 32 * 3).map(|i| (i % 251) as u8).collect();
            let deflated = miniz_oxide::deflate::compress_to_vec_zlib(&raw, 6);
            let flate = b.add_stream(
                "/Type /XObject /Subtype /Image /Width 32 /Height 32 /ColorSpace /DeviceRGB \
                 /BitsPerComponent 8 /Filter /FlateDecode",
                &deflated,
            );
            xobjects.push_str(&format!(" /Im1 {flate} 0 R"));
            content.push_str("q 100 0 0 100 450 650 cm /Im1 Do Q\n");
        }
        let stream = b.add_stream("", content.as_bytes());
        let page = b.add(format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 612 792] \
             /Resources << /Font << /F1 {font} 0 R >> /XObject << {xobjects} >> >> /Contents {stream} 0 R >>"
        ));
        kids.push(format!("{page} 0 R"));
    }
    b.set(
        pages,
        format!("<< /Type /Pages /Kids [{}] /Count 3 >>", kids.join(" ")),
    );
    b.set(catalog, format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    b.finish(catalog)
}

/// lopdf 로 다시 저장합니다(객체 스트림·xref 스트림 선택).
pub fn resave(bytes: &[u8], object_streams: bool, xref_streams: bool) -> Vec<u8> {
    let mut doc = Document::load_mem(bytes).unwrap();
    let options = SaveOptions::builder()
        .use_object_streams(object_streams)
        .use_xref_streams(xref_streams)
        .build();
    let mut out = Vec::new();
    doc.save_with_options(&mut out, options).unwrap();
    out
}

/// 마지막 xref 스트림의 데이터를 PNG Up 예측자 + FlateDecode 로 다시 인코딩합니다.
///
/// xref 스트림이 파일의 마지막 객체여야 합니다(lopdf 출력). 객체 시작 위치는 바뀌지 않으므로
/// startxref 와 다른 오프셋은 그대로입니다.
pub fn compress_last_xref_stream(bytes: &[u8]) -> Vec<u8> {
    let text = bytes;
    let obj_at = rfind(text, b"/Type/XRef").expect("xref 스트림");
    let dict_start = text[..obj_at].windows(2).rposition(|w| w == b"<<").unwrap();
    let dict_end = obj_at + find(&text[obj_at..], b">>").unwrap() + 2;
    let dict = String::from_utf8_lossy(&text[dict_start..dict_end]).to_string();
    let widths: Vec<usize> = between(&dict, "/W[", "]")
        .split_whitespace()
        .map(|v| v.parse().unwrap())
        .collect();
    let length: usize = after_number(&dict, "/Length");
    let data_start = dict_end + find(&text[dict_end..], b"stream").unwrap() + 6;
    let data_start = if text[data_start] == b'\r' {
        data_start + 2
    } else {
        data_start + 1
    };
    let rows = &text[data_start..data_start + length];
    let columns: usize = widths.iter().sum();
    let mut predicted = Vec::new();
    let mut prev = vec![0u8; columns];
    for row in rows.chunks(columns) {
        predicted.push(2);
        for i in 0..columns {
            predicted.push(row[i].wrapping_sub(prev[i]));
        }
        prev = row.to_vec();
    }
    let compressed = miniz_oxide::deflate::compress_to_vec_zlib(&predicted, 6);
    let new_dict = dict
        .replace(
            &format!("/Length {length}"),
            &format!("/Length {}", compressed.len()),
        )
        .replace(
            ">>",
            &format!("/Filter/FlateDecode/DecodeParms<</Columns {columns}/Predictor 12>>>>"),
        );
    let mut out = text[..dict_start].to_vec();
    out.extend_from_slice(new_dict.as_bytes());
    out.extend_from_slice(b"stream\n");
    out.extend_from_slice(&compressed);
    out.extend_from_slice(b"\nendstream\nendobj\n");
    // xref 스트림 객체의 시작 위치는 그대로이므로 원래 startxref 값을 다시 씁니다.
    let sx = rfind(text, b"startxref").unwrap();
    let value: u64 = String::from_utf8_lossy(&text[sx + 9..])
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    out.extend_from_slice(format!("startxref\n{value}\n%%EOF\n").as_bytes());
    out
}

/// 문자열에서 `start` 와 `end` 사이 부분입니다.
fn between<'a>(text: &'a str, start: &str, end: &str) -> &'a str {
    let from = text.find(start).unwrap() + start.len();
    let to = from + text[from..].find(end).unwrap();
    &text[from..to]
}

/// `key` 뒤의 정수입니다.
fn after_number(text: &str, key: &str) -> usize {
    let from = text.find(key).unwrap() + key.len();
    text[from..]
        .trim_start()
        .split(|c: char| !c.is_ascii_digit())
        .next()
        .unwrap()
        .parse()
        .unwrap()
}

/// 바이트열 검색입니다.
pub fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// 바이트열 역방향 검색입니다.
pub fn rfind(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).rposition(|w| w == needle)
}

/// lopdf 증분 갱신을 한 번 덧붙입니다(Info 사전 교체). 이전 xref 형식을 따릅니다.
pub fn add_lopdf_increment(prev: Vec<u8>, title: &str) -> Vec<u8> {
    let prev_doc = Document::load_mem(&prev).unwrap();
    let mut inc = IncrementalDocument::create_from(prev, prev_doc);
    let info = inc
        .new_document
        .add_object(lopdf::dictionary! { "Title" => Object::string_literal(title) });
    inc.new_document.trailer.set("Info", info);
    let mut out = Vec::new();
    inc.save_to(&mut out).unwrap();
    out
}

/// 암호 방식입니다.
#[derive(Debug, Clone, Copy)]
pub enum Cipher {
    Rc4_128,
    Aes128,
    Aes256,
}

/// 사용자 암호 없이(빈 암호) 열리는 암호화 문서를 만듭니다.
pub fn encrypt(bytes: &[u8], cipher: Cipher) -> Vec<u8> {
    let mut doc = Document::load_mem(bytes).unwrap();
    let id = Object::string_literal("0123456789abcdef");
    doc.trailer.set("ID", Object::Array(vec![id.clone(), id]));
    let key = [0x42u8; 32];
    let state = match cipher {
        Cipher::Rc4_128 => EncryptionState::try_from(EncryptionVersion::V2 {
            document: &doc,
            owner_password: "owner",
            user_password: "",
            key_length: 128,
            permissions: Permissions::all(),
        }),
        Cipher::Aes128 => {
            let filter: Arc<dyn CryptFilter> = Arc::new(Aes128CryptFilter);
            EncryptionState::try_from(EncryptionVersion::V4 {
                document: &doc,
                encrypt_metadata: true,
                crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), filter)]),
                stream_filter: b"StdCF".to_vec(),
                string_filter: b"StdCF".to_vec(),
                owner_password: "owner",
                user_password: "",
                permissions: Permissions::all(),
            })
        }
        Cipher::Aes256 => {
            let filter: Arc<dyn CryptFilter> = Arc::new(Aes256CryptFilter);
            EncryptionState::try_from(EncryptionVersion::V5 {
                encrypt_metadata: true,
                crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), filter)]),
                file_encryption_key: &key,
                stream_filter: b"StdCF".to_vec(),
                string_filter: b"StdCF".to_vec(),
                owner_password: "owner",
                user_password: "",
                permissions: Permissions::all(),
            })
        }
    }
    .unwrap();
    doc.encrypt(&state).unwrap();
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

/// 선형화 구조 문서를 만듭니다.
///
/// 실제 스캔 책과 같은 배치입니다: 선형화 사전(첫 객체) → 첫 쪽 xref 구간(번호 7~12) + trailer
/// (`/Prev` = 본 xref) → 첫 쪽 객체 → 나머지 객체(1~6) → 본 xref 구간(0~6) → 파일 끝 startxref 는
/// 첫 쪽 xref 구간을 가리킵니다. `/L` 은 실제 파일 길이와 같아 PDFium 이 선형화 문서로 인식합니다.
pub fn linearized_pdf() -> Vec<u8> {
    let font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string();
    let content = |n: usize| {
        stream_body(
            "",
            format!("BT /F1 24 Tf 72 700 Td (Linearized page {n}) Tj ET\n").as_bytes(),
        )
    };
    let page = |contents: usize| {
        format!(
            "<< /Type /Page /Parent 1 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 11 0 R >> >> /Contents {contents} 0 R >>"
        )
    };
    // 본 구간 객체 1~6
    let main: Vec<Vec<u8>> = vec![
        b"<< /Type /Pages /Kids [9 0 R 2 0 R 4 0 R] /Count 3 >>".to_vec(),
        page(3).into_bytes(),
        content(1),
        page(5).into_bytes(),
        content(2),
        b"<< /Title (linearized) >>".to_vec(),
    ];
    // 첫 쪽 구간 객체 8~12 (7 은 선형화 사전)
    let first: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 1 0 R >>".to_vec(),
        page(10).into_bytes(),
        content(0),
        font.into_bytes(),
        stream_body("/S 0", &[0u8; 8]),
    ];
    let placeholder = "0000000000";
    let lin = format!(
        "<< /Linearized 1 /L {p} /H [{p} {p}] /O 9 /E {p} /N 3 /T {p} >>",
        p = placeholder
    );
    let mut out = b"%PDF-1.5\n%\xE2\xE3\xCF\xD3\n".to_vec();
    let lin_at = out.len();
    out.extend_from_slice(format!("7 0 obj\n{lin}\nendobj\n").as_bytes());
    let first_xref_at = out.len();
    let first_xref_len = 5 + 4 + 20 * 6; // "xref\n" + "7 6\n" + 항목
    let trailer_a = format!(
        "trailer\n<< /Size 13 /Root 8 0 R /Info 6 0 R /Prev {placeholder} /ID [<00112233> <00112233>] >>\nstartxref\n0\n%%EOF\n"
    );
    let objects_start = first_xref_at + first_xref_len + trailer_a.len();
    // 객체 위치 계산
    let mut offsets = BTreeMap::new();
    let mut body = Vec::new();
    for (i, obj) in first.iter().enumerate() {
        offsets.insert(8 + i, objects_start + body.len());
        body.extend_from_slice(format!("{} 0 obj\n", 8 + i).as_bytes());
        body.extend_from_slice(obj);
        body.extend_from_slice(b"\nendobj\n");
    }
    let first_page_end = objects_start + body.len();
    for (i, obj) in main.iter().enumerate() {
        offsets.insert(1 + i, objects_start + body.len());
        body.extend_from_slice(format!("{} 0 obj\n", 1 + i).as_bytes());
        body.extend_from_slice(obj);
        body.extend_from_slice(b"\nendobj\n");
    }
    offsets.insert(7, lin_at);
    let main_xref_at = objects_start + body.len();
    let mut xref_a = String::from("xref\n7 6\n");
    for n in 7..=12 {
        xref_a.push_str(&format!("{:010} 00000 n\r\n", offsets[&n]));
    }
    assert_eq!(xref_a.len(), first_xref_len);
    out.extend_from_slice(xref_a.as_bytes());
    out.extend_from_slice(
        trailer_a
            .replace(placeholder, &format!("{main_xref_at:010}"))
            .as_bytes(),
    );
    assert_eq!(out.len(), objects_start);
    out.extend_from_slice(&body);
    let mut xref_b = String::from("xref\n0 7\n0000000000 65535 f\r\n");
    for n in 1..=6 {
        xref_b.push_str(&format!("{:010} 00000 n\r\n", offsets[&n]));
    }
    out.extend_from_slice(xref_b.as_bytes());
    out.extend_from_slice(
        format!("trailer\n<< /Size 7 >>\nstartxref\n{first_xref_at}\n%%EOF\n").as_bytes(),
    );
    // 선형화 사전 자리값 채우기(같은 폭)
    let hint_at = offsets[&12];
    let hint_len = offsets[&1] - hint_at;
    // /T 는 본 xref 표 첫 항목 앞 공백 문자의 위치입니다("xref\n0 7" 다음 줄바꿈).
    let filled = format!(
        "<< /Linearized 1 /L {:010} /H [{:010} {:010}] /O 9 /E {:010} /N 3 /T {:010} >>",
        out.len(),
        hint_at,
        hint_len,
        first_page_end,
        main_xref_at + 8
    );
    assert_eq!(filled.len(), lin.len());
    let at = lin_at + "7 0 obj\n".len();
    out[at..at + filled.len()].copy_from_slice(filled.as_bytes());
    out
}

/// 고전 문서 뒤에 `/XRefStm` 을 가진 갱신을 덧붙인 혼합형 문서를 만듭니다.
pub fn hybrid_pdf(classic: &[u8]) -> Vec<u8> {
    let tail = String::from_utf8_lossy(&classic[classic.len() - 64..]).to_string();
    let prev: u64 = tail
        .split("startxref")
        .nth(1)
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let size: u64 = {
        let t = String::from_utf8_lossy(&classic[classic.len() - 300..]).to_string();
        after_number(&t, "/Size") as u64
    };
    let mut out = classic.to_vec();
    let stm_at = out.len() as u64;
    let mut row = vec![1u8];
    row.extend_from_slice(&(stm_at as u32).to_be_bytes());
    row.extend_from_slice(&[0, 0]);
    out.extend_from_slice(
        format!("{size} 0 obj\n<< /Type /XRef /Size {} /W [1 4 2] /Index [{size} 1] /Length 7 >>\nstream\n", size + 1).as_bytes(),
    );
    out.extend_from_slice(&row);
    out.extend_from_slice(b"\nendstream\nendobj\n");
    let xref_at = out.len();
    out.extend_from_slice(
        format!(
            "xref\n0 1\n0000000000 65535 f\r\n{size} 1\n{stm_at:010} 00000 n\r\n\
             trailer\n<< /Size {} /Root 1 0 R /Prev {prev} /XRefStm {stm_at} >>\nstartxref\n{xref_at}\n%%EOF\n",
            size + 1
        )
        .as_bytes(),
    );
    out
}

/// 파일 끝 startxref 값을 `delta` 만큼 틀리게 바꿉니다(PDFium 이 복구해 엽니다).
pub fn break_startxref(bytes: &[u8], delta: i64) -> Vec<u8> {
    let at = rfind(bytes, b"startxref").unwrap();
    let rest = String::from_utf8_lossy(&bytes[at + 9..]).to_string();
    let value: i64 = rest.split_whitespace().next().unwrap().parse().unwrap();
    let mut out = bytes[..at].to_vec();
    out.extend_from_slice(format!("startxref\n{}\n%%EOF\n", value + delta).as_bytes());
    out
}

/// 머리 뒤에 쓰레기 바이트를 넣어 모든 객체 오프셋을 밉니다(PDFium 이 복구해 엽니다).
pub fn shift_offsets(bytes: &[u8]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n%garbage-garbage\n".to_vec();
    out.extend_from_slice(&bytes[9..]);
    out
}
