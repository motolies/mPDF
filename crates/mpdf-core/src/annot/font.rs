//! 텍스트 박스 글꼴을 찾고, 쓰인 글자만 담은 서브셋 CID 글꼴을 만듭니다.
//!
//! 글꼴 선택 기준(M2):
//! - TrueType 윤곽(`glyf`)이어야 합니다. PDFium `FPDFText_LoadCidType2Font` 는 CIDFontType2(TrueType)만
//!   받습니다. macOS 기본 한글 글꼴 중 Apple SD Gothic Neo 는 CFF 윤곽이라 쓰지 않습니다.
//! - 한글과 영문 글리프가 모두 있어야 합니다.
//! - 임베드 제한(OS/2 `fsType`)이 없거나 편집 가능 임베드여야 합니다. AppleGothic 은 OS/2 표가 없어
//!   제한이 선언돼 있지 않고(개인 사용 전제), 맑은 고딕은 편집 가능 임베드로 알려져 있습니다(미검증).
//!
//! 글꼴 파일은 저장할 때만 읽고 보관하지 않습니다(유휴 메모리 목표).

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;

use crate::CoreError;
use crate::types::TextBoxFont;

use super::geometry::LINE_HEIGHT;

/// 찾은 글꼴 파일입니다.
#[derive(Debug, Clone)]
pub(super) struct FontSource {
    pub(super) path: PathBuf,
    /// 글꼴 모음(.ttc) 안의 순번입니다. 단일 파일이면 0 입니다.
    pub(super) index: u32,
    /// CSS `font-family` 이름입니다.
    pub(super) family: &'static str,
}

/// 플랫폼별 후보 글꼴 목록입니다(앞의 것부터 씁니다).
fn candidates() -> Vec<(PathBuf, u32, &'static str)> {
    let mut list = Vec::new();
    if cfg!(target_os = "macos") {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        for dir in [
            Some(PathBuf::from("/System/Library/Fonts/Supplemental")),
            Some(PathBuf::from("/Library/Fonts")),
            home.map(|h| h.join("Library/Fonts")),
        ]
        .into_iter()
        .flatten()
        {
            list.push((dir.join("AppleGothic.ttf"), 0, "AppleGothic"));
        }
    } else if cfg!(target_os = "windows") {
        // Windows 는 미검증입니다. 맑은 고딕(TrueType)을 먼저, 없으면 굴림(.ttc 0번)을 씁니다.
        let windir = std::env::var_os("WINDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let fonts = windir.join("Fonts");
        list.push((fonts.join("malgun.ttf"), 0, "Malgun Gothic"));
        list.push((fonts.join("gulim.ttc"), 0, "Gulim"));
    }
    list
}

/// 텍스트 박스 글꼴 파일을 찾습니다. 없으면 입출력 오류(NotFound)입니다.
pub(super) fn locate() -> Result<FontSource, CoreError> {
    let tried = candidates();
    for (path, index, family) in &tried {
        if path.is_file() {
            return Ok(FontSource {
                path: path.clone(),
                index: *index,
                family,
            });
        }
    }
    let list: Vec<String> = tried
        .iter()
        .map(|(p, _, _)| p.display().to_string())
        .collect();
    Err(CoreError::Io(io::Error::new(
        io::ErrorKind::NotFound,
        format!("텍스트 박스 글꼴을 찾지 못했습니다: {}", list.join(", ")),
    )))
}

/// 프런트에 알려 줄 글꼴 정보입니다.
pub(super) fn text_box_font() -> Result<TextBoxFont, CoreError> {
    let source = locate()?;
    Ok(TextBoxFont {
        family: source.family.to_owned(),
        line_height: LINE_HEIGHT,
    })
}

/// 글꼴 파일을 읽어 둔 것입니다. 한 번 저장하는 동안만 씁니다.
pub(super) struct LoadedFont {
    data: Vec<u8>,
    index: u32,
    /// 글꼴 단위(em)당 오름(위쪽) 비율입니다.
    pub(super) ascent: f32,
    /// 글꼴 단위(em)당 내림(아래쪽, 양수) 비율입니다.
    pub(super) descent: f32,
}

impl LoadedFont {
    /// 찾은 글꼴 파일을 읽고 줄 배치 지표를 계산합니다.
    pub(super) fn load(source: &FontSource) -> Result<Self, CoreError> {
        let data = std::fs::read(&source.path)?;
        let face = ttf_parser::Face::parse(&data, source.index).map_err(|e| {
            CoreError::InvalidArgument(format!(
                "글꼴을 읽지 못했습니다({}): {e}",
                source.path.display()
            ))
        })?;
        if face.tables().glyf.is_none() {
            return Err(CoreError::InvalidArgument(format!(
                "TrueType 윤곽이 아닌 글꼴은 쓸 수 없습니다: {}",
                source.path.display()
            )));
        }
        let em = face.units_per_em().max(1) as f32;
        let ascent = face.ascender() as f32 / em;
        let descent = -(face.descender() as f32) / em;
        Ok(Self {
            data,
            index: source.index,
            ascent,
            descent,
        })
    }

    /// 줄 하나의 기준선이 줄 상자 위쪽에서 얼마나 아래에 있는지(글꼴 크기 배수)입니다.
    ///
    /// CSS 와 같은 규칙입니다: 줄 상자 높이 = 글꼴 크기 × `LINE_HEIGHT`, 남는 높이를 위아래로 반씩 나누고
    /// (half-leading) 그 아래에 오름만큼 내려간 곳이 기준선입니다.
    pub(super) fn baseline_offset(&self) -> f32 {
        let content = self.ascent + self.descent;
        (LINE_HEIGHT - content) / 2.0 + self.ascent
    }

    /// 쓰인 글자만 담은 서브셋을 만듭니다. 글꼴에 없는 글자는 0번 글리프(.notdef)로 그립니다.
    pub(super) fn subset(&self, lines: &[String]) -> Result<Subset, CoreError> {
        let face = ttf_parser::Face::parse(&self.data, self.index)
            .map_err(|e| CoreError::InvalidArgument(format!("글꼴을 읽지 못했습니다: {e}")))?;
        let mut remapper = subsetter::GlyphRemapper::new();
        let glyph_lines: Vec<Vec<(char, u16)>> = lines
            .iter()
            .map(|line| {
                line.chars()
                    .filter(|c| !c.is_control())
                    .map(|c| {
                        let gid = face.glyph_index(c).map(|g| g.0).unwrap_or(0);
                        remapper.remap(gid);
                        (c, gid)
                    })
                    .collect()
            })
            .collect();
        let data = subsetter::subset(&self.data, self.index, &remapper).map_err(|e| {
            CoreError::InvalidArgument(format!("글꼴 서브셋을 만들지 못했습니다: {e}"))
        })?;

        // 새 글리프 번호를 그대로 CID 로 씁니다(subsetter 규약). CIDToGIDMap 은 항등입니다.
        let mut unicode: BTreeMap<u16, char> = BTreeMap::new();
        let codes: Vec<Vec<u32>> = glyph_lines
            .iter()
            .map(|line| {
                line.iter()
                    .map(|(c, gid)| {
                        let cid = remapper.get(*gid).unwrap_or(0);
                        if *gid != 0 {
                            unicode.entry(cid).or_insert(*c);
                        }
                        cid as u32
                    })
                    .collect()
            })
            .collect();
        let count = remapper.num_gids() as u32;
        let cid_to_gid = (0..count)
            .flat_map(|cid| [(cid >> 8) as u8, (cid & 0xff) as u8])
            .collect();
        Ok(Subset {
            data,
            to_unicode: to_unicode_cmap(&unicode),
            cid_to_gid,
            codes,
        })
    }
}

/// 서브셋 글꼴과 줄별 CID 목록입니다.
pub(super) struct Subset {
    pub(super) data: Vec<u8>,
    pub(super) to_unicode: String,
    pub(super) cid_to_gid: Vec<u8>,
    /// 줄마다 그릴 CID 목록입니다(`lines` 와 같은 순서).
    pub(super) codes: Vec<Vec<u32>>,
}

/// CID → 유니코드 ToUnicode CMap 을 만듭니다(복사·검색용).
pub(crate) fn to_unicode_cmap(map: &BTreeMap<u16, char>) -> String {
    let mut out = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    let entries: Vec<(&u16, &char)> = map.iter().collect();
    for chunk in entries.chunks(100) {
        out.push_str(&format!("{} beginbfchar\n", chunk.len()));
        for (cid, c) in chunk {
            let utf16: String = c
                .encode_utf16(&mut [0; 2])
                .iter()
                .map(|u| format!("{u:04X}"))
                .collect();
            out.push_str(&format!("<{cid:04X}> <{utf16}>\n"));
        }
        out.push_str("endbfchar\n");
    }
    out.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    out
}
