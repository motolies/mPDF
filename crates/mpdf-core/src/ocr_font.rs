/// OCR용 단일폭 TrueType 글꼴을 만듭니다. /Rotate 90인 쪽에서 윤곽 없는 글자를
/// PDFium이 검색 대상에서 빼므로 모든 CID에 한 개의 사각 윤곽을 공유합니다.
/// 렌더 모드 3이라 화면에는 그리지 않습니다. 윤곽 없는 기존 PDF를 재현하는
/// 시험만 빈 글리프 수를 지정합니다.
pub fn ocr_ttf(empty_glyphs: Option<u16>) -> Vec<u8> {
    let outline = empty_glyphs.is_none();
    let num_glyphs = empty_glyphs.unwrap_or(2);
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
        if outline {
            vec![0, 4, 0, 1, 0, 0, 0, 0]
        } else {
            vec![0; 8]
        },
        u16b(2),
        vec![0; 18],
    ]);
    let hmtx: Vec<u8> = (0..num_glyphs)
        .flat_map(|_| cat(vec![u16b(1000), i16b(0)]))
        .collect();
    let (loca, glyf) = if outline {
        let glyph = cat(vec![
            i16b(1),
            i16b(0),
            i16b(-200),
            i16b(1000),
            i16b(800),
            u16b(3),
            u16b(0),
            vec![1; 4],
            i16b(0),
            i16b(1000),
            i16b(0),
            i16b(-1000),
            i16b(-200),
            i16b(0),
            i16b(1000),
            i16b(0),
        ]);
        (
            cat(vec![u16b(0), u16b(0), u16b((glyph.len() / 2) as u16)]),
            glyph,
        )
    } else {
        (vec![0_u8; (num_glyphs as usize + 1) * 2], vec![0_u8; 4])
    };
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
