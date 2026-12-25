//! 쪽을 RGBA 픽셀로 그리는 함수와 렌더 크기 계산입니다.
//!
//! 타일은 "쪽 전체를 `full_width × full_height` 로 그렸다고 할 때 그 그림의 `(x, y)` 에서
//! `width × height` 영역"입니다. PDFium 의 `FPDF_RenderPageBitmap(start_x = -x, start_y = -y,
//! size_x = full_width, size_y = full_height)` 가 정확히 이 의미이므로, 같은 쪽·같은 배율의 모든
//! 타일이 같은 `full_width`·`full_height` 를 쓰면 인접 타일이 같은 좌표계를 공유합니다.
//! 그래서 전체 크기는 열 때 기록한 쪽 크기와 배율만으로 계산합니다([`full_size`]).
//!
//! # 보기 회전
//!
//! 보기 회전(`TileRequest.rotate`)은 `FPDF_RenderPageBitmap` 의 `rotate` 인자(0~3, 시계 방향 90도 단위)로
//! 넘깁니다. 이때 `size_x`·`size_y` 는 회전한 뒤의 장치 사각형 크기이므로, 90·270 도면 쪽 전체 크기의
//! 가로·세로를 바꿔 넘깁니다([`rotated_size`]). 쪽의 /Rotate 는 PDFium 이 표시 크기에 이미 반영했으므로
//! 보기 회전은 그 위에 더해집니다. 타일 좌표·경계 여백은 모두 회전한 그림 기준이라 그대로 씁니다.
//!
//! # 경계 여백
//!
//! PDFium(AGG)은 비트맵의 **왼쪽·위 경계에 걸쳐 잘리는 글리프**를 다르게(약 1픽셀 밀려) 그리고,
//! **마지막 열·행에서 시작하는 글리프**는 빠뜨립니다. 그대로 두면 타일 경계를 지나는 글자 가운데에
//! 이음매가 보이므로, 쪽 안쪽 타일은 왼쪽·위로 [`EDGE_MARGIN`], 오른쪽·아래로 [`TRAIL_MARGIN`]
//! 픽셀을 더 그린 뒤 잘라냅니다. 여백 경계에서 잘린 글리프의 손상은 그 글리프 상자 안에 머물고,
//! 비트맵으로 그리는 글리프는 여백보다 작으므로 잘라낸 결과에 닿지 않습니다. PDFium 은 장치 크기
//! 약 50px 를 넘는 글자를 비트맵이 아닌 경로로 그립니다(시험 문서로 2.08배(49.9px)는 비트맵,
//! 2.2배(52.8px)는 경로임을 확인했습니다).
//!
//! 경로(선·면)와 이미지는 비트맵 경계에서 잘릴 때 안티앨리어싱 값이 1~2단계 달라질 수 있습니다
//! (래스터라이저가 잘린 지점에서 변을 다시 계산하는 반올림 차이). 눈에 보이지 않는 수준이며,
//! 쪽 원점부터 그리지 않는 한 어떤 타일 방식으로도 없앨 수 없습니다.

use std::os::raw::{c_int, c_void};

use pdfium_render::prelude::{FPDF_PAGE, PdfiumError, PdfiumInternalError, PdfiumLibraryBindings};

use crate::CoreError;
use crate::types::PageSize;

/// fpdfview.h `FPDF_ANNOT`: 사용자 상호작용이 필요 없는 주석(위젯·팝업 제외)을 함께 그립니다.
const FPDF_ANNOT: c_int = 0x01;
/// fpdfview.h `FPDF_REVERSE_BYTE_ORDER`: BGRA 대신 RGBA 바이트 순서로 그립니다.
const FPDF_REVERSE_BYTE_ORDER: c_int = 0x10;
/// fpdfview.h `FPDFBitmap_BGRA`: 픽셀당 4바이트, 알파 포함 형식입니다.
const FPDF_BITMAP_BGRA: c_int = 4;

/// 쪽 전체 렌더 크기(한 변)의 상한입니다. PDFium 래스터라이저의 고정소수점 좌표 범위 안에 둡니다.
pub(crate) const MAX_RENDER_SIDE: i64 = 1 << 18;
/// 타일 하나의 픽셀 수 상한(4096×4096, RGBA 64MB)입니다.
pub(crate) const MAX_TILE_PIXELS: u64 = 4096 * 4096;
/// 쪽 안쪽 타일을 왼쪽·위로 더 그리는 여백(픽셀)입니다. 비트맵으로 그리는 가장 큰 글리프보다 커야 합니다.
pub(crate) const EDGE_MARGIN: i64 = 64;
/// 쪽 안쪽 타일을 오른쪽·아래로 더 그리는 여백(픽셀)입니다. 타일의 마지막 열·행이 비트맵의
/// 마지막 열·행이 되지 않게 합니다.
pub(crate) const TRAIL_MARGIN: i64 = 8;

/// 쪽 표시 크기(pt)와 배율로 쪽 전체 렌더 크기(픽셀)를 계산합니다. 각 변은 최소 1 입니다.
pub(crate) fn full_size(size: PageSize, scale: f32) -> (i64, i64) {
    let side = |points: f32| ((points as f64) * (scale as f64)).round().max(1.0) as i64;
    (side(size.width), side(size.height))
}

/// 보기 회전 각도(0·90·180·270)를 PDFium 회전 값(시계 방향 90도 단위 0~3)으로 바꿉니다.
/// 그 밖의 각도는 `InvalidArgument` 입니다.
pub(crate) fn quarter_turns(rotate: u16) -> Result<c_int, CoreError> {
    match rotate {
        0 | 90 | 180 | 270 => Ok(c_int::from(rotate / 90)),
        _ => Err(CoreError::InvalidArgument(format!(
            "보기 회전은 0, 90, 180, 270 중 하나여야 합니다: {rotate}"
        ))),
    }
}

/// 쪽을 그린 뒤 `turns`(시계 방향 90도 단위)만큼 돌린 그림의 전체 크기(픽셀)입니다.
/// 반올림한 뒤 가로·세로를 바꾸므로 회전하지 않은 [`full_size`] 와 변의 값이 같습니다.
pub(crate) fn rotated_size(size: PageSize, scale: f32, turns: c_int) -> (i64, i64) {
    let (width, height) = full_size(size, scale);
    if turns % 2 == 1 {
        (height, width)
    } else {
        (width, height)
    }
}

/// 쪽 전체를 그리고 `turns`(시계 방향 90도 단위)만큼 돌려 `full` 크기가 된 그림에서
/// `(x, y, width, height)` 영역을 RGBA 로 그립니다. `full` 은 [`rotated_size`] 의 값입니다.
///
/// 바탕은 불투명 흰색이고 쪽 밖 영역은 흰색으로 남습니다. 쪽 안쪽 경계를 가진 타일은
/// 모듈 설명의 이유로 그 방향에 여백을 더해 그린 뒤 잘라냅니다.
///
/// `with_annotations` 가 참이면 주석을 함께 그립니다. 이때 PDFium 은 외형 스트림(AP)이 없는
/// 주석에 AP 를 생성해 **문서의 메모리 상태를 바꿉니다**. M1 은 저장하지 않으므로 문제없지만,
/// M2 에서 증분 저장을 하면 이렇게 생성된 AP 가 함께 기록될 수 있습니다.
#[allow(clippy::too_many_arguments)]
pub(crate) fn render_region(
    bindings: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    full: (i64, i64),
    turns: c_int,
    x: i64,
    y: i64,
    width: u32,
    height: u32,
    with_annotations: bool,
) -> Result<Vec<u8>, CoreError> {
    // 쪽 경계와 맞닿은 방향은 전체 렌더와 같은 경계를 쓰므로 여백이 필요 없습니다.
    let left = x.clamp(0, EDGE_MARGIN);
    let top = y.clamp(0, EDGE_MARGIN);
    let right = (full.0 - (x + width as i64)).clamp(0, TRAIL_MARGIN);
    let bottom = (full.1 - (y + height as i64)).clamp(0, TRAIL_MARGIN);
    if left == 0 && top == 0 && right == 0 && bottom == 0 {
        return render_raw(
            bindings,
            page,
            full,
            turns,
            x,
            y,
            width,
            height,
            with_annotations,
        );
    }

    let wide = width + (left + right) as u32;
    let tall = height + (top + bottom) as u32;
    let work = render_raw(
        bindings,
        page,
        full,
        turns,
        x - left,
        y - top,
        wide,
        tall,
        with_annotations,
    )?;
    let (row_bytes, work_stride) = (width as usize * 4, wide as usize * 4);
    let mut rgba = Vec::with_capacity(row_bytes * height as usize);
    for row in 0..height as usize {
        let start = (row + top as usize) * work_stride + left as usize * 4;
        rgba.extend_from_slice(&work[start..start + row_bytes]);
    }
    Ok(rgba)
}

/// 비트맵 하나에 그대로 그립니다. 흰색·불투명으로 채운 버퍼를 PDFium 에 외부 버퍼로 넘겨
/// 복사 없이 그 위에 그리게 합니다.
#[allow(clippy::too_many_arguments)]
fn render_raw(
    bindings: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    full: (i64, i64),
    turns: c_int,
    x: i64,
    y: i64,
    width: u32,
    height: u32,
    with_annotations: bool,
) -> Result<Vec<u8>, CoreError> {
    let stride = width as usize * 4;
    let mut rgba = vec![0xFF_u8; stride * height as usize];
    let as_int = |value: i64| {
        c_int::try_from(value)
            .map_err(|_| CoreError::InvalidArgument(format!("렌더 좌표가 너무 큽니다: {value}")))
    };
    let (full_width, full_height) = (as_int(full.0)?, as_int(full.1)?);
    let (start_x, start_y) = (as_int(-x)?, as_int(-y)?);

    let mut flags = FPDF_REVERSE_BYTE_ORDER;
    if with_annotations {
        flags |= FPDF_ANNOT;
    }

    unsafe {
        let bitmap = bindings.FPDFBitmap_CreateEx(
            as_int(width as i64)?,
            as_int(height as i64)?,
            FPDF_BITMAP_BGRA,
            rgba.as_mut_ptr() as *mut c_void,
            as_int(stride as i64)?,
        );
        if bitmap.is_null() {
            return Err(CoreError::Pdfium(PdfiumError::PdfiumLibraryInternalError(
                PdfiumInternalError::Unknown,
            )));
        }
        bindings.FPDF_RenderPageBitmap(
            bitmap,
            page,
            start_x,
            start_y,
            full_width,
            full_height,
            turns,
            flags,
        );
        // 외부 버퍼를 쓴 비트맵은 버퍼를 해제하지 않으므로 rgba 는 그대로 남습니다.
        bindings.FPDFBitmap_Destroy(bitmap);
    }
    Ok(rgba)
}
