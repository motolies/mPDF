//! IPC 명령이 프런트로 보내는 오류입니다.
//!
//! - JSON 모양은 `{ "code": "<종류>", "message": "<원문>" }` 이고 프런트 `src/ipc/types.ts` 의 `IpcError` 와
//!   짝을 이룹니다. Tauri 는 `Serialize` 오류를 그대로 JSON 값으로 바꿔 `invoke` 를 거절합니다.
//! - `code` 는 `mpdf_core::ErrorKind`(kebab-case)이며 화면이 사용자 문구를 고르는 데 씁니다.
//! - `message` 는 개발자용 원문입니다. 화면은 '자세히' 로만 보여 줍니다. 취소는 `code` 가 `cancelled`,
//!   `message` 가 `"cancelled"`(프런트 `CANCELLED`) 입니다.

use std::io;

use mpdf_core::{CoreError, ErrorKind};
use serde::Serialize;

/// 명령 오류입니다. 모든 IPC 명령이 `Result<T, CommandError>` 로 돌려줍니다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CommandError {
    pub code: ErrorKind,
    pub message: String,
}

impl CommandError {
    /// 종류와 메시지로 오류를 만듭니다.
    pub fn new(code: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// 종류를 정할 수 없는 오류(`other`)를 만듭니다.
    pub fn other(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Other, message)
    }

    /// PDF 엔진을 쓸 수 없다는 오류를 만듭니다. 엔진 시작 실패는 원인과 상관없이 이 종류입니다.
    pub fn engine_unavailable(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::EngineUnavailable, message)
    }

    /// 입출력 오류를 `"{context}: {error}"` 메시지로 감싸되 종류(없음·권한·공간)는 살립니다.
    pub fn io(context: &str, error: &io::Error) -> Self {
        Self::new(ErrorKind::of_io(error), format!("{context}: {error}"))
    }
}

/// 코어 오류는 그 종류와 표시 문자열을 그대로 씁니다.
impl From<CoreError> for CommandError {
    fn from(error: CoreError) -> Self {
        Self::new(error.kind(), error.to_string())
    }
}

/// 입출력 오류는 종류를 살리고 표시 문자열을 메시지로 씁니다.
impl From<io::Error> for CommandError {
    fn from(error: io::Error) -> Self {
        Self::new(ErrorKind::of_io(&error), error.to_string())
    }
}

/// 문자열 오류(셸 내부 사유)는 `other` 입니다.
impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::other(message)
    }
}

/// 문자열 오류(셸 내부 사유)는 `other` 입니다.
impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        Self::other(message)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// 프런트가 받는 JSON 모양은 `{ code, message }` 두 필드뿐입니다.
    #[test]
    fn serializes_as_code_and_message() {
        let error = CommandError::from(CoreError::Io(io::Error::new(
            io::ErrorKind::NotFound,
            "없음",
        )));
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            json!({ "code": "not-found", "message": "입출력 오류: 없음" })
        );
    }

    /// 취소는 프런트 `CANCELLED` 와 같은 메시지를 유지합니다(기존 `message === CANCELLED` 비교 호환).
    #[test]
    fn cancelled_keeps_legacy_message() {
        assert_eq!(
            serde_json::to_value(CommandError::from(CoreError::Cancelled)).unwrap(),
            json!({ "code": "cancelled", "message": "cancelled" })
        );
    }

    /// 코어 오류는 종류를, 문자열은 `other` 를 씁니다.
    #[test]
    fn conversions_keep_or_default_the_kind() {
        assert_eq!(
            CommandError::from(CoreError::FileChanged).code,
            ErrorKind::FileChanged
        );
        assert_eq!(
            CommandError::from(CoreError::WorkerGone).code,
            ErrorKind::EngineUnavailable
        );
        assert_eq!(
            CommandError::from("작업 스레드 오류"),
            CommandError::other("작업 스레드 오류")
        );
        assert_eq!(CommandError::from(String::from("x")).code, ErrorKind::Other);
        assert_eq!(
            CommandError::from(io::Error::from(io::ErrorKind::StorageFull)).code,
            ErrorKind::DiskFull
        );
    }

    /// 문맥을 붙인 입출력 오류도 종류를 잃지 않습니다.
    #[test]
    fn io_with_context_keeps_kind() {
        let error = CommandError::io(
            "책갈피를 저장하지 못했습니다",
            &io::Error::new(io::ErrorKind::PermissionDenied, "읽기 전용"),
        );
        assert_eq!(error.code, ErrorKind::PermissionDenied);
        assert_eq!(error.message, "책갈피를 저장하지 못했습니다: 읽기 전용");
    }
}
