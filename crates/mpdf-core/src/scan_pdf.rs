//! 공통 용지를 쓰는 스캔 PDF입니다. 좌표 단위는 pt, 원점은 왼쪽 아래입니다.
mod text;
use crate::types::OcrWord;
use lopdf::{Document, Object, Stream, dictionary};
use serde::{Deserialize, Serialize};
use std::{
    io::{Seek, Write},
    path::Path,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
#[derive(Clone, Serialize, Deserialize)]
pub struct Placement {
    pub matrix: [f64; 6],
    pub clip: [f64; 4],
}
impl Placement {
    fn prefix(&self) -> Result<String> {
        let [a, b, c, d, e, f] = self.matrix;
        let [x, y, w, h] = self.clip;
        if self
            .matrix
            .iter()
            .chain(&self.clip)
            .any(|n| !n.is_finite() || n.abs() > 1e6)
            || w <= 0.
            || h <= 0.
            || a * d - b * c <= 0.
        {
            return Err("배치 크기나 위치가 잘못되었습니다".into());
        }
        Ok(format!(
            "q {x:.6} {y:.6} {w:.6} {h:.6} re W n {a:.9} {b:.9} {c:.9} {d:.9} {e:.6} {f:.6} cm\n"
        ))
    }
}
pub struct Raster<'a> {
    pub bytes: &'a [u8],
    pub width: u32,
    pub height: u32,
    pub gray: bool,
    pub lossless: bool,
}
/// 압축된 그림은 즉시 기록하고 객체 위치와 쪽별 그리기 명령만 남깁니다.
pub struct Writer<W> {
    out: W,
    offsets: Vec<u64>,
    paper: [f64; 2],
    pages: Vec<(String, String)>,
}
impl<W: Write + Seek> Writer<W> {
    pub fn new(mut out: W, paper: [f64; 2]) -> Result<Self> {
        out.write_all(b"%PDF-1.7\n%\xff\xff\xff\xff\n")?;
        let mut s = Self {
            out,
            paper,
            offsets: vec![0; 3],
            pages: vec![],
        };
        s.object(1, "<< /Type /Catalog /Pages 2 0 R >>", None)?;
        Ok(s)
    }
    fn object(&mut self, id: usize, dict: &str, bytes: Option<&[u8]>) -> Result<()> {
        let offset = self.out.stream_position()?;
        if id == self.offsets.len() {
            self.offsets.push(offset)
        } else {
            self.offsets[id] = offset
        }
        writeln!(self.out, "{id} 0 obj\n{dict}")?;
        if let Some(data) = bytes {
            self.out.write_all(b"stream\n")?;
            self.out.write_all(data)?;
            self.out.write_all(b"\nendstream\n")?
        }
        writeln!(self.out, "endobj")?;
        Ok(())
    }
    pub fn push(&mut self, p: &Placement, image: Option<Raster<'_>>) -> Result<()> {
        let mut resources = String::new();
        let mut ops = String::new();
        if let Some(im) = image {
            let id = self.offsets.len();
            let color = if im.gray { "DeviceGray" } else { "DeviceRGB" };
            let filter = if im.lossless {
                "FlateDecode"
            } else {
                "DCTDecode"
            };
            self.object(id,&format!("<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /{color} /BitsPerComponent 8 /Filter /{filter} /Length {} >>",im.width,im.height,im.bytes.len()),Some(im.bytes))?;
            resources = format!("/XObject << /Im {id} 0 R >>");
            ops = p.prefix()? + "/Im Do Q";
        }
        self.pages.push((resources, ops));
        Ok(())
    }
    pub fn finish(self) -> Result<()> {
        self.finish_with_ocr(&[], || Ok(()))
    }
    /// 이미지는 한 번만 기록하고, 인식이 끝난 뒤 글자와 쪽 사전을 완성합니다.
    pub fn finish_with_ocr(
        mut self,
        layer: &[(u32, Vec<OcrWord>)],
        mut check: impl FnMut() -> Result<()>,
    ) -> Result<()> {
        if !layer.is_empty()
            && (layer.len() != self.pages.len()
                || layer.iter().enumerate().any(|(i, (n, _))| *n as usize != i))
        {
            return Err("인식 결과와 출력 쪽 순서가 다릅니다".into());
        }
        crate::ocr_copy::validate_layer(layer, self.pages.len())?;
        let [w, h] = self.paper;
        let pages = std::mem::take(&mut self.pages);
        let count = pages.len();
        let mut refs = String::new();
        let mut fonts = layer.chunks(crate::pages::PASS_PAGE_LOADS);
        let mut font = None;
        for (i, (mut resources, mut ops)) in pages.into_iter().enumerate() {
            check()?;
            if i % crate::pages::PASS_PAGE_LOADS == 0 {
                font = self.font(fonts.next().unwrap_or_default())?;
            }
            if let Some(f) = &font {
                f.append(self.paper, &layer[i].1, &mut resources, &mut ops)?;
            }
            let content = self.offsets.len();
            let bytes = miniz_oxide::deflate::compress_to_vec_zlib(ops.as_bytes(), 1);
            self.object(
                content,
                &format!("<< /Filter /FlateDecode /Length {} >>", bytes.len()),
                Some(&bytes),
            )?;
            let id = self.offsets.len();
            refs.push_str(&format!("{id} 0 R "));
            self.object(id,&format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w:.6} {h:.6}] /CropBox [0 0 {w:.6} {h:.6}] /Resources << {resources} >> /Contents {content} 0 R >>"),None)?;
        }
        self.object(
            2,
            &format!("<< /Type /Pages /Count {} /Kids [{refs}] >>", count),
            None,
        )?;
        let xref = self.out.stream_position()?;
        let n = self.offsets.len();
        writeln!(self.out, "xref\n0 {n}\n0000000000 65535 f ")?;
        for offset in &self.offsets[1..] {
            writeln!(self.out, "{offset:010} 00000 n ")?
        }
        writeln!(
            self.out,
            "trailer\n<< /Size {n} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF"
        )?;
        self.out.flush()?;
        Ok(())
    }
}
/// 기존 객체와 스트림을 유지하고 앞뒤에 변환과 복원 명령만 붙입니다.
pub fn transform(
    source: &Path,
    target: &Path,
    paper: [f64; 2],
    pages: &[(usize, Placement)],
) -> Result<()> {
    let mut doc = Document::load(source)?;
    if doc.is_encrypted()
        || doc
            .objects
            .values()
            .filter_map(|o| o.as_dict().ok())
            .any(|d| d.has(b"ByteRange") || d.has(b"SigFlags"))
    {
        return Err("서명·암호화 문서는 변환할 수 없습니다".into());
    }
    let ids: Vec<_> = doc.get_pages().into_values().collect();
    let mut order: Vec<_> = pages.iter().map(|v| v.0).collect();
    order.sort_unstable();
    if !order.into_iter().eq(0..ids.len()) {
        return Err("기존 PDF의 쪽 수를 복원하세요".into());
    }
    if pages.iter().enumerate().any(|(i, (j, _))| i != *j) {
        reorder(&mut doc, &ids, pages)?
    }
    let map = pages.iter().map(|(i, p)| (ids[*i], p)).collect();
    for obj in doc.objects.values_mut() {
        destinations(obj, &map)?
    }
    let mut visited = std::collections::HashSet::new();
    for (index, p) in pages {
        let id = ids[*index];
        let [a, b, c, d, e, f] = p.matrix;
        let page = doc.get_dictionary(id)?;
        if page.has(b"UserUnit") {
            return Err("사용자 단위가 있는 PDF는 지원하지 않습니다".into());
        }
        let annotations = match page.get(b"Annots") {
            Ok(obj) => doc.dereference(obj)?.1.as_array()?.clone(),
            Err(_) => vec![],
        };
        for obj in annotations {
            let annot_id = obj.as_reference()?;
            if !visited.insert(annot_id) {
                return Err("여러 쪽이 같은 주석을 참조합니다".into());
            }
            let annot = doc.get_object_mut(annot_id)?.as_dict_mut()?;
            if b.abs() + c.abs() > 1e-7
                || a < 0.
                || annot.has(b"InkList")
                || annot.has(b"Vertices")
                || annot.has(b"L")
                || annot.has(b"CL")
            {
                return Err(
                    format!("{}쪽 회전을 해제하거나 특수 주석을 확인하세요", index + 1).into(),
                );
            }
            for k in [b"Rect".as_slice(), b"QuadPoints"] {
                if annot.has(k) {
                    let values = annot.get_mut(k)?.as_array_mut()?;
                    for xy in values.as_chunks_mut::<2>().0 {
                        xy[0] = Object::Real(xy[0].as_float_f64()? * a + e);
                        xy[1] = Object::Real(xy[1].as_float_f64()? * d + f)
                    }
                }
            }
        }
        let mut contents = vec![Object::Reference(
            doc.add_object(Stream::new(dictionary! {}, p.prefix()?.into_bytes())),
        )];
        let old = doc.get_page_contents(id);
        if let Ok(value) = doc.get_dictionary(id)?.get(b"Contents") {
            let count = match doc.dereference(value)?.1 {
                Object::Array(v) => v.len(),
                Object::Stream(_) => 1,
                Object::Null => 0,
                _ => return Err("잘못된 PDF 콘텐츠입니다".into()),
            };
            if count != old.len()
                || old
                    .iter()
                    .any(|id| doc.get_object(*id).and_then(Object::as_stream).is_err())
            {
                return Err(format!("{}쪽 콘텐츠를 확인할 수 없습니다", index + 1).into());
            }
        }
        contents.extend(old.into_iter().map(Object::Reference));
        contents.push(Object::Reference(
            doc.add_object(Stream::new(dictionary! {}, b"\nQ".to_vec())),
        ));
        let page = doc.get_object_mut(id)?.as_dict_mut()?;
        let bounds = vec![
            0.into(),
            0.into(),
            Object::Real(paper[0]),
            Object::Real(paper[1]),
        ];
        page.set("Contents", contents);
        page.set("MediaBox", bounds.clone());
        page.set("CropBox", bounds);
        page.set("Rotate", 0);
    }
    doc.save(target)?;
    Ok(())
}
/// 페이지 참조가 있는 내부 링크와 목차의 도착 좌표를 같은 행렬로 옮깁니다.
fn destinations(
    object: &mut Object,
    map: &std::collections::HashMap<lopdf::ObjectId, &Placement>,
) -> Result<()> {
    match object {
        Object::Array(values) => {
            if let Some(p) = values
                .first()
                .and_then(|v| v.as_reference().ok())
                .and_then(|id| map.get(&id))
                && let Some(kind) = values.get(1).and_then(|v| v.as_name().ok())
            {
                let [a, b, c, d, e, f] = p.matrix;
                let coords: &[usize] = match kind {
                    b"XYZ" => &[2, 3],
                    b"FitH" | b"FitBH" => &[3],
                    b"FitV" | b"FitBV" => &[2],
                    b"FitR" => &[2, 3, 4, 5],
                    _ => &[],
                };
                if !coords.is_empty() && (b.abs() + c.abs() > 1e-7 || a <= 0.) {
                    return Err("내부 링크 대상 쪽의 회전을 해제하세요".into());
                }
                let horizontal = matches!(kind, b"FitH" | b"FitBH");
                for &i in coords {
                    if let Some(value) = values.get_mut(if horizontal { 2 } else { i })
                        && !matches!(value, Object::Null)
                    {
                        let old = value.as_float_f64()?;
                        *value = Object::Real(if i % 2 == 0 { a * old + e } else { d * old + f });
                    }
                }
            }
            for value in values {
                destinations(value, map)?
            }
        }
        Object::Dictionary(d) => {
            for (_, v) in d.iter_mut() {
                destinations(v, map)?
            }
        }
        _ => {}
    }
    Ok(())
}
/// 쪽 객체 ID를 유지하고 상속하던 리소스를 개별 쪽으로 복사합니다.
fn reorder(
    doc: &mut Document,
    ids: &[lopdf::ObjectId],
    pages: &[(usize, Placement)],
) -> Result<()> {
    if doc.catalog()?.has(b"PageLabels") || doc.catalog()?.has(b"StructTreeRoot") {
        return Err("쪽 이름이나 구조 태그가 있는 PDF는 원래 순서를 유지하세요".into());
    }
    let root = doc.catalog()?.get(b"Pages")?.as_reference()?;
    for &id in ids {
        let mut current = id;
        let mut visited = std::collections::HashSet::new();
        let resources = loop {
            if !visited.insert(current) {
                return Err("PDF 쪽 트리가 순환합니다".into());
            }
            let node = doc.get_dictionary(current)?;
            if let Ok(r) = node.get(b"Resources") {
                break r.clone();
            }
            if current == root {
                break Object::Dictionary(dictionary! {});
            }
            current = node.get(b"Parent")?.as_reference()?;
        };
        let page = doc.get_dictionary_mut(id)?;
        page.set("Parent", root);
        page.set("Resources", resources);
    }
    let kids = pages
        .iter()
        .map(|(i, _)| Object::Reference(ids[*i]))
        .collect::<Vec<_>>();
    let tree = doc.get_dictionary_mut(root)?;
    tree.set("Kids", kids);
    tree.set("Count", pages.len() as i64);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    /// 순서 변경 뒤에도 링크가 같은 쪽의 같은 내용을 가리켜야 합니다.
    #[test]
    fn preserves_links_and_annotation_positions() -> Result<()> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp/scan");
        std::fs::create_dir_all(&root)?;
        let dir = tempfile::tempdir_in(root)?;
        let input = dir.path().join("linked.pdf");
        let output = dir.path().join("transformed.pdf");
        let mut doc = Document::with_version("1.7");
        let tree = doc.new_object_id();
        let page = || dictionary! {"Type"=>"Page","Parent"=>tree,"MediaBox"=>vec![0.into(),0.into(),100.into(),200.into()]};
        let first = doc.add_object(page());
        let second = doc.add_object(page());
        let link=doc.add_object(dictionary!{"Type"=>"Annot","Subtype"=>"Link","Rect"=>vec![10.into(),20.into(),30.into(),40.into()],"Dest"=>vec![second.into(),Object::Name(b"XYZ".to_vec()),10.into(),120.into(),Object::Null]});
        doc.get_dictionary_mut(first)?
            .set("Annots", vec![link.into()]);
        doc.objects.insert(
            tree,
            dictionary! {"Type"=>"Pages","Count"=>2,"Kids"=>vec![first.into(),second.into()]}
                .into(),
        );
        let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>tree});
        doc.trailer.set("Root", catalog);
        doc.save(&input)?;
        let p = Placement {
            matrix: [0.5, 0., 0., 0.5, 5., 7.],
            clip: [5., 7., 50., 100.],
        };
        transform(&input, &output, [80., 130.], &[(1, p.clone()), (0, p)])?;
        let result = Document::load(output)?;
        assert_eq!(
            result.get_pages().into_values().collect::<Vec<_>>(),
            [second, first]
        );
        let annotation = result.get_dictionary(link)?;
        let dest = annotation.get(b"Dest")?.as_array()?;
        assert_eq!(dest[0].as_reference()?, second);
        assert_eq!(dest[3].as_float()?, 67.);
        let rect = annotation
            .get(b"Rect")?
            .as_array()?
            .iter()
            .map(Object::as_float)
            .collect::<lopdf::Result<Vec<_>>>()?;
        assert_eq!(rect, [10., 17., 20., 27.]);
        Ok(())
    }
}
