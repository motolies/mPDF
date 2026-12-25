//! 쪽의 한 영역을 그림으로 그립니다(그림으로 복사, 글자 인식이 함께 씀).
//!
//! - 요청 모양은 프런트 `RegionRequest`(`src/ipc/types.ts`)이고 뜻은 타일 요청과 같습니다. 셸이 취소 번호를
//!   붙여 코어 `TileRequest` 로 바꾸고 `Engine::render_tile` 을 그대로 씁니다.
//! - 취소 번호는 프런트가 쓰지 않는 범위(2^60 부터)에서 셸이 발급합니다. 프런트 번호는 JavaScript 의 안전한
//!   정수(2^53 미만) 안에서 1부터 늘어나므로 겹치지 않습니다. 셸이 이 번호를 취소하는 일은 없습니다.
//! - 한 변이 [`MAX_REGION_SIDE`] 를 넘으면 그리기 전에 거절합니다. 그 밖의 검사(쪽 번호·배율·0 크기·보기
//!   회전 값)는 코어가 합니다.
//! - 기존 주석(다른 프로그램이 만든 것)은 함께 그립니다. mPDF 가 만든 주석은 타일에 그려지지 않으므로
//!   그림에 들어가지 않습니다(계약).

use std::sync::atomic::{AtomicU64, Ordering};

use mpdf_core::Engine;
use mpdf_core::types::{Bitmap, DocId, TileRequest};
use serde::Deserialize;

use crate::error::CommandError;

/// 영역 그림 한 변의 최대 픽셀 수입니다. 프런트 계약(`RegionRequest`)과 같습니다.
pub const MAX_REGION_SIDE: u32 = 4096;

/// 셸이 발급하는 취소 번호의 시작값입니다. 프런트 번호(2^53 미만)와 겹치지 않습니다.
const REQUEST_ID_BASE: u64 = 1 << 60;
const _: () = assert!(REQUEST_ID_BASE > 1 << 53, "프런트 번호 범위와 겹칩니다");

/// 다음에 발급할 취소 번호입니다.
static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(REQUEST_ID_BASE);

/// 쪽의 한 영역을 가리키는 요청입니다. 프런트의 `RegionRequest` 와 짝을 이룹니다.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionRequest {
    pub doc_id: DocId,
    pub page: u32,
    pub scale: f32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    /// 보기 회전(시계 방향)입니다. 생략하면 0 이고, 값 검사는 코어가 합니다.
    #[serde(default)]
    pub rotate: u16,
}

impl RegionRequest {
    /// 크기를 검사하고 셸이 발급한 취소 번호를 붙여 코어 타일 요청으로 바꿉니다.
    /// 한 변이 [`MAX_REGION_SIDE`] 를 넘으면 `other` 오류입니다.
    pub fn to_tile_request(&self) -> Result<TileRequest, CommandError> {
        if self.width > MAX_REGION_SIDE || self.height > MAX_REGION_SIDE {
            return Err(CommandError::other(format!(
                "영역이 너무 큽니다: {}×{} (한 변 최대 {MAX_REGION_SIDE} 픽셀)",
                self.width, self.height
            )));
        }
        Ok(TileRequest {
            doc_id: self.doc_id,
            page: self.page,
            scale: self.scale,
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
            request_id: NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed),
            with_annotations: true,
            rotate: self.rotate,
        })
    }
}

/// 영역을 그려 RGBA 그림으로 돌려줍니다. 엔진을 부르므로 블로킹 풀에서 부릅니다.
pub fn render(engine: &Engine, request: &RegionRequest) -> Result<Bitmap, CommandError> {
    let tile = request.to_tile_request()?;
    engine.render_tile(tile).map_err(CommandError::from)
}

#[cfg(test)]
mod tests {
    use mpdf_core::ErrorKind;
    use serde_json::json;

    use super::*;

    /// 시험용 요청입니다.
    fn request(width: u32, height: u32) -> RegionRequest {
        RegionRequest {
            doc_id: 3,
            page: 2,
            scale: 4.0,
            x: -5,
            y: 10,
            width,
            height,
            rotate: 90,
        }
    }

    /// 프런트가 보내는 camelCase 모양을 받고, 보기 회전을 생략하면 0 입니다.
    #[test]
    fn deserializes_front_shape_with_default_rotation() {
        let parsed: RegionRequest = serde_json::from_value(json!({
            "docId": 3, "page": 2, "scale": 4.0, "x": -5, "y": 10,
            "width": 100, "height": 50, "rotate": 90
        }))
        .unwrap();
        assert_eq!(parsed, request(100, 50));

        let plain: RegionRequest = serde_json::from_value(json!({
            "docId": 1, "page": 0, "scale": 1.0, "x": 0, "y": 0, "width": 1, "height": 1
        }))
        .unwrap();
        assert_eq!(plain.rotate, 0);
    }

    /// 타일 요청으로 옮길 때 값을 그대로 두고, 주석을 함께 그리며, 셸 범위의 서로 다른 번호를 붙입니다.
    #[test]
    fn converts_to_tile_request_with_shell_request_ids() {
        let first = request(4096, 4096).to_tile_request().unwrap();
        let second = request(10, 10).to_tile_request().unwrap();
        assert_eq!(
            (
                first.doc_id,
                first.page,
                first.x,
                first.y,
                first.width,
                first.height
            ),
            (3, 2, -5, 10, 4096, 4096)
        );
        assert_eq!(first.scale, 4.0);
        assert_eq!(first.rotate, 90);
        assert!(first.with_annotations);
        assert!(first.request_id >= REQUEST_ID_BASE);
        assert_ne!(first.request_id, second.request_id);
    }

    /// 한 변이 4096 을 넘으면 그리기 전에 거절합니다.
    #[test]
    fn rejects_regions_over_the_side_limit() {
        for (width, height) in [(4097, 10), (10, 4097)] {
            let error = request(width, height).to_tile_request().unwrap_err();
            assert_eq!(error.code, ErrorKind::Other);
            assert!(error.message.contains("너무 큽니다"), "{}", error.message);
        }
    }
}
