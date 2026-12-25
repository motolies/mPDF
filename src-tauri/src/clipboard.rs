//! 꺼내기 도구가 고른 글자와 쪽 영역 그림을 클립보드에 넣습니다(`arboard`).
//!
//! - 그림 값을 만드는 부분([`image_data`])과 클립보드에 쓰는 부분([`copy_text`], [`copy_image`])을 나눕니다.
//!   클립보드에 쓰면 사용자의 클립보드를 덮어쓰므로 자동 시험은 앞부분만 확인하고, 실제 쓰기 시험은
//!   `#[ignore]` 로 둡니다.
//! - 클립보드 호출은 잠깐 막힐 수 있으므로 명령이 블로킹 풀에서 부릅니다. 매번 새로 열고 닫습니다
//!   (macOS·Windows 는 열어 둘 필요가 없습니다).

use std::borrow::Cow;

use arboard::{Clipboard, ImageData};
use mpdf_core::types::Bitmap;

use crate::error::CommandError;

/// 글자를 클립보드에 넣습니다.
pub fn copy_text(text: &str) -> Result<(), CommandError> {
    open()?
        .set_text(text)
        .map_err(|error| CommandError::other(format!("글자를 클립보드에 넣지 못했습니다: {error}")))
}

/// 그림을 클립보드에 넣습니다.
pub fn copy_image(bitmap: Bitmap) -> Result<(), CommandError> {
    let image = image_data(bitmap)?;
    open()?
        .set_image(image)
        .map_err(|error| CommandError::other(format!("그림을 클립보드에 넣지 못했습니다: {error}")))
}

/// 렌더한 RGBA 그림을 클립보드 그림 값으로 바꿉니다. 바이트는 복사하지 않고 넘깁니다.
/// 길이가 `너비 × 높이 × 4` 와 다르면 `other` 오류입니다.
fn image_data(bitmap: Bitmap) -> Result<ImageData<'static>, CommandError> {
    let width = bitmap.width as usize;
    let height = bitmap.height as usize;
    if width == 0 || height == 0 || bitmap.rgba.len() != width * height * 4 {
        return Err(CommandError::other(format!(
            "그림 크기가 맞지 않습니다: {width}×{height} 에 {}바이트",
            bitmap.rgba.len()
        )));
    }
    Ok(ImageData {
        width,
        height,
        bytes: Cow::Owned(bitmap.rgba),
    })
}

/// 시스템 클립보드를 엽니다.
fn open() -> Result<Clipboard, CommandError> {
    Clipboard::new()
        .map_err(|error| CommandError::other(format!("클립보드를 열지 못했습니다: {error}")))
}

#[cfg(test)]
mod tests {
    use mpdf_core::ErrorKind;

    use super::*;

    /// 시험용 그림입니다. 픽셀마다 값이 달라 순서가 바뀌면 드러납니다.
    fn bitmap(width: u32, height: u32) -> Bitmap {
        let len = (width * height * 4) as usize;
        Bitmap {
            width,
            height,
            rgba: (0..len).map(|i| (i % 251) as u8).collect(),
        }
    }

    /// 크기와 바이트를 그대로 옮깁니다.
    #[test]
    fn image_data_keeps_size_and_bytes() {
        let source = bitmap(3, 2);
        let expected = source.rgba.clone();
        let image = image_data(source).unwrap();
        assert_eq!((image.width, image.height), (3, 2));
        assert_eq!(image.bytes.as_ref(), expected.as_slice());
    }

    /// 길이가 맞지 않거나 빈 그림은 거절합니다.
    #[test]
    fn image_data_rejects_inconsistent_bitmaps() {
        let mut short = bitmap(2, 2);
        short.rgba.pop();
        let empty = Bitmap {
            width: 0,
            height: 4,
            rgba: Vec::new(),
        };
        for broken in [short, empty] {
            let error = image_data(broken).unwrap_err();
            assert_eq!(error.code, ErrorKind::Other);
            assert!(error.message.contains("크기가 맞지 않습니다"));
        }
    }

    /// 실제 클립보드에 글자와 그림을 넣고 다시 읽습니다. 사용자의 클립보드를 덮어쓰므로 직접 실행할 때만
    /// 돌립니다: `cargo test -p mpdf clipboard -- --ignored`.
    #[test]
    #[ignore = "사용자의 클립보드를 덮어씁니다"]
    fn writes_text_and_image_to_the_system_clipboard() {
        copy_text("mPDF 클립보드 시험").unwrap();
        assert_eq!(
            Clipboard::new().unwrap().get_text().unwrap(),
            "mPDF 클립보드 시험"
        );

        copy_image(bitmap(4, 3)).unwrap();
        let image = Clipboard::new().unwrap().get_image().unwrap();
        assert_eq!((image.width, image.height), (4, 3));
    }
}
