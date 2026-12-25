//! 외부 명령 실행입니다. 테스트에서 가짜로 바꿀 수 있게 트레이트로 둡니다.

use std::ffi::OsStr;
use std::io;
use std::process::{Command, Stdio};

/// 끝난 명령의 결과입니다.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandOutput {
    /// 종료 코드입니다. 신호로 끝났으면 없습니다.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl CommandOutput {
    /// 종료 코드가 0 인지입니다.
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }

    /// 기록에 남길 실패 설명입니다.
    pub(crate) fn failure(&self) -> String {
        let code = self
            .code
            .map_or_else(|| "신호".to_string(), |code| code.to_string());
        format!("종료 코드 {code}: {}", self.stderr.trim())
    }
}

/// 외부 명령 실행기입니다. `program` 은 언제나 절대 경로입니다.
pub trait CommandRunner: Send + Sync {
    /// 명령을 끝까지 실행합니다. 실행 자체를 못 했을 때만 오류입니다.
    fn run(&self, program: &str, args: &[&OsStr]) -> io::Result<CommandOutput>;
}

/// 시스템의 명령을 그대로 실행합니다.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemRunner;

impl CommandRunner for SystemRunner {
    fn run(&self, program: &str, args: &[&OsStr]) -> io::Result<CommandOutput> {
        let output = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .output()?;
        Ok(CommandOutput {
            code: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }
}
