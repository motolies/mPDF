//! 새 이미지 PDF의 글자층입니다. 기존 PDF에 추가할 때와 같은 글꼴과 유니코드 표를 사용합니다.
use super::{Result, Writer};
use crate::types::OcrWord;
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::io::{Seek, Write};

pub(super) struct Font {
    id: usize,
    codes: BTreeMap<char, u16>,
}

impl<W: Write + Seek> Writer<W> {
    /// 한 묶음에서 서로 다른 문자만 수집하고 모든 문자에 같은 보이지 않는 글리프를 연결합니다.
    pub(super) fn font(&mut self, layer: &[(u32, Vec<OcrWord>)]) -> Result<Option<Font>> {
        let mut codes = BTreeMap::new();
        for (_, words) in layer {
            for ch in words.iter().flat_map(|w| w.text.chars()) {
                let next = codes.len() + 1;
                codes.entry(ch).or_insert(u16::try_from(next)?);
            }
        }
        if codes.is_empty() {
            return Ok(None);
        }
        let cmap =
            crate::annot::font::to_unicode_cmap(&codes.iter().map(|(&ch, &id)| (id, ch)).collect());
        let glyphs: Vec<u8> = (0..=codes.len())
            .flat_map(|i| u16::from(i != 0).to_be_bytes())
            .collect();
        let ttf = crate::ocr_font::ocr_ttf(None);
        let file = self.offsets.len();
        self.object(
            file,
            &format!("<< /Length {0} /Length1 {0} >>", ttf.len()),
            Some(&ttf),
        )?;
        let descriptor = file + 1;
        self.object(descriptor,&format!("<< /Type /FontDescriptor /FontName /mPDFOCR /Flags 4 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 800 /StemV 80 /FontFile2 {file} 0 R >>"),None)?;
        let map = descriptor + 1;
        self.object(
            map,
            &format!("<< /Length {} >>", glyphs.len()),
            Some(&glyphs),
        )?;
        let unicode = map + 1;
        self.object(
            unicode,
            &format!("<< /Length {} >>", cmap.len()),
            Some(cmap.as_bytes()),
        )?;
        let cid = unicode + 1;
        self.object(cid,&format!("<< /Type /Font /Subtype /CIDFontType2 /BaseFont /mPDFOCR /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor {descriptor} 0 R /DW 1000 /CIDToGIDMap {map} 0 R >>"),None)?;
        let id = cid + 1;
        self.object(id,&format!("<< /Type /Font /Subtype /Type0 /BaseFont /mPDFOCR /Encoding /Identity-H /DescendantFonts [{cid} 0 R] /ToUnicode {unicode} 0 R >>"),None)?;
        Ok(Some(Font { id, codes }))
    }
}
impl Font {
    /// 인식 영역의 왼쪽 위 기준 좌표를 각 낱말의 PDF 기준선으로 옮깁니다.
    pub(super) fn append(
        &self,
        paper: [f64; 2],
        words: &[OcrWord],
        resources: &mut String,
        ops: &mut String,
    ) -> Result<()> {
        if words.is_empty() {
            return Ok(());
        }
        write!(resources, " /Font << /OCR {} 0 R >>", self.id)?;
        ops.push_str("\nBT /OCR 1 Tf 3 Tr\n");
        let [w, h] = paper;
        for word in words {
            let x = f64::from(word.left) * w;
            let dx = (f64::from(word.right) * w - x) / word.text.chars().count() as f64;
            let dy = f64::from(word.bottom - word.top) * h;
            let y = (1. - f64::from(word.bottom)) * h + 0.2 * dy;
            write!(ops, "{dx:.7} 0 0 {dy:.7} {x:.7} {y:.7} Tm <")?;
            for ch in word.text.chars() {
                write!(ops, "{:04X}", self.codes[&ch])?;
            }
            ops.push_str("> Tj\n");
        }
        ops.push_str("ET\n");
        Ok(())
    }
}
