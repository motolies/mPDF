//! 저장하지 않은 주석 연산을 남기는 저널 파일입니다.
//!
//! 배치: `<data_dir>/journal/<문서 키>.jsonl`. `data_dir` 은 앱 셸이 넘기는 보존되는 앱 데이터 폴더이고
//! 하위 폴더 `journal/` 은 코어가 붙입니다. 문서 키는 썸네일 캐시와 같은 방식
//! (정규화한 경로 + 파일 크기 + 수정 시각의 해시)이라 파일이 바뀌면 옛 저널은 자연히 적용되지 않습니다.
//!
//! 형식: 한 줄에 연산 하나, `{"v":1,"op":{...}}`. 추가 쓰기 뒤 flush 합니다.
//! 읽을 때 해석하지 못한 줄(쓰다 끊긴 마지막 줄 등)은 건너뛰고 나머지를 살립니다.
//!
//! 한계(fsync): 연산마다 fsync 하면 사용자 동작마다 수 ms~수십 ms 가 들어 flush 만 합니다.
//! flush 한 내용은 OS 가 가지고 있으므로 앱이 비정상 종료해도 남지만, OS 가 멈추거나 전원이
//! 꺼지면 아직 디스크에 내려가지 않은 마지막 연산 몇 개를 잃을 수 있습니다.
//!
//! 읽기·쓰기는 PDFium 워커가 아니라 호출 스레드에서 하고, 문서별 잠금 안에서만 부릅니다.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::types::AnnotOp;

/// 줄 형식 버전입니다. 형식이 바뀌면 올리고, 다른 버전의 줄은 읽지 않습니다.
const LINE_VERSION: u32 = 1;

/// 임시 파일 이름을 겹치지 않게 만드는 일련번호입니다.
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 저널 한 줄입니다.
#[derive(Serialize, Deserialize)]
struct Line {
    v: u32,
    op: AnnotOp,
}

/// 저널 파일들이 놓인 폴더입니다.
pub(crate) struct Journal {
    dir: PathBuf,
}

impl Journal {
    /// `data_dir/journal` 을 쓰는 저널을 만듭니다. 폴더는 처음 쓸 때 만듭니다.
    pub(crate) fn new(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.join("journal"),
        }
    }

    /// 저널 파일들이 놓인 폴더입니다.
    #[cfg(test)]
    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    /// 문서 키의 저널 파일 경로입니다.
    pub(crate) fn path(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.jsonl"))
    }

    /// 저널에 남은 연산을 순서대로 읽습니다. 파일이 없으면 빈 목록이고, 해석하지 못한 줄은 건너뜁니다.
    pub(crate) fn load(&self, key: &str) -> Vec<AnnotOp> {
        self.load_path(&self.path(key))
    }

    /// 저널 파일 경로로 연산을 읽습니다([`Journal::load`] 와 같은 규칙).
    pub(crate) fn load_path(&self, path: &Path) -> Vec<AnnotOp> {
        let Ok(bytes) = fs::read(path) else {
            return Vec::new();
        };
        bytes
            .split(|&byte| byte == b'\n')
            .filter_map(|line| serde_json::from_slice::<Line>(line).ok())
            .filter(|line| line.v == LINE_VERSION)
            .map(|line| line.op)
            .collect()
    }

    /// 연산들을 저널 끝에 덧붙이고 flush 합니다.
    ///
    /// 이전 실행이 줄 중간에서 끊겨 파일이 줄바꿈으로 끝나지 않으면 줄바꿈을 먼저 넣어,
    /// 새 줄이 깨진 줄에 붙어 함께 버려지지 않게 합니다.
    pub(crate) fn append(&self, key: &str, ops: &[AnnotOp]) -> io::Result<()> {
        if ops.is_empty() {
            return Ok(());
        }
        fs::create_dir_all(&self.dir)?;
        let mut file = OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(self.path(key))?;
        let mut buffer = Vec::new();
        if !ends_with_newline(&mut file)? {
            buffer.push(b'\n');
        }
        for op in ops {
            encode_line(op, &mut buffer)?;
        }
        file.write_all(&buffer)?;
        file.flush()
    }

    /// 저널을 주어진 연산들로 통째로 바꿉니다. 연산이 없으면 파일을 지웁니다.
    ///
    /// 같은 폴더의 임시 파일에 쓴 뒤 이름을 바꾸므로 도중에 끊겨도 옛 저널이 남습니다.
    pub(crate) fn rewrite(&self, key: &str, ops: &[AnnotOp]) -> io::Result<()> {
        if ops.is_empty() {
            return self.remove(key);
        }
        fs::create_dir_all(&self.dir)?;
        let mut buffer = Vec::new();
        for op in ops {
            encode_line(op, &mut buffer)?;
        }
        let temp = self.dir.join(format!(
            ".tmp-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let result = (|| {
            let mut file = File::create(&temp)?;
            file.write_all(&buffer)?;
            file.flush()?;
            drop(file);
            fs::rename(&temp, self.path(key))
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }

    /// 저널 파일을 지웁니다. 없으면 아무것도 하지 않습니다.
    pub(crate) fn remove(&self, key: &str) -> io::Result<()> {
        match fs::remove_file(self.path(key)) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }
}

/// 연산 하나를 저널 한 줄(끝에 줄바꿈)로 덧붙입니다.
fn encode_line(op: &AnnotOp, buffer: &mut Vec<u8>) -> io::Result<()> {
    serde_json::to_writer(
        &mut *buffer,
        &Line {
            v: LINE_VERSION,
            op: op.clone(),
        },
    )
    .map_err(io::Error::other)?;
    buffer.push(b'\n');
    Ok(())
}

/// 파일이 비었거나 줄바꿈으로 끝나는지 확인합니다.
fn ends_with_newline(file: &mut File) -> io::Result<bool> {
    let len = file.metadata()?.len();
    if len == 0 {
        return Ok(true);
    }
    file.seek(SeekFrom::Start(len - 1))?;
    let mut last = [0_u8; 1];
    file.read_exact(&mut last)?;
    Ok(last[0] == b'\n')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{AnnotKind, AnnotStyle, Annotation, PdfRect};

    /// 시험용 사각형 주석 생성 연산입니다.
    fn create(id: &str) -> AnnotOp {
        AnnotOp::Create {
            annotation: Annotation {
                id: id.into(),
                page: 0,
                kind: AnnotKind::Square,
                rect: PdfRect {
                    left: 1.0,
                    bottom: 2.0,
                    right: 3.0,
                    top: 4.0,
                },
                quads: Vec::new(),
                points: Vec::new(),
                style: AnnotStyle {
                    color: "#ff0000".into(),
                    fill_color: None,
                    opacity: 1.0,
                    stroke_width: 1.0,
                    font_size: 12.0,
                },
                contents: "한글 내용".into(),
                text_lines: Vec::new(),
                modified: "2026-12-24T00:00:00Z".into(),
                foreign: false,
            },
        }
    }

    /// 덧붙인 연산을 순서대로 다시 읽고, 다시 쓰기·지우기가 반영되는지 확인합니다.
    #[test]
    fn append_load_rewrite_remove() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::new(dir.path());
        assert!(journal.load("k").is_empty(), "없는 저널은 빈 목록입니다");
        journal.append("k", &[create("a"), create("b")]).unwrap();
        journal
            .append(
                "k",
                &[AnnotOp::Delete {
                    id: "a".into(),
                    page: 0,
                }],
            )
            .unwrap();
        let loaded = journal.load("k");
        assert_eq!(loaded.len(), 3);
        assert_eq!(loaded[0], create("a"));
        assert!(matches!(&loaded[2], AnnotOp::Delete { id, .. } if id == "a"));

        journal.rewrite("k", &[create("c")]).unwrap();
        assert_eq!(journal.load("k"), vec![create("c")]);
        journal.rewrite("k", &[]).unwrap();
        assert!(
            !journal.path("k").exists(),
            "빈 목록으로 다시 쓰면 파일을 지워야 합니다"
        );
        journal.remove("k").unwrap();
    }

    /// 깨진 줄은 건너뛰고, 끊긴 마지막 줄 뒤에 덧붙인 연산도 살아남는지 확인합니다.
    #[test]
    fn corrupt_lines_are_skipped_and_truncated_tail_does_not_eat_next_op() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::new(dir.path());
        journal.append("k", &[create("a")]).unwrap();
        let mut file = OpenOptions::new()
            .append(true)
            .open(journal.path("k"))
            .unwrap();
        file.write_all(b"not json\n{\"v\":1,\"op\":{\"type\":\"crea")
            .unwrap();
        drop(file);
        journal.append("k", &[create("b")]).unwrap();
        let loaded = journal.load("k");
        assert_eq!(loaded, vec![create("a"), create("b")]);

        fs::write(
            journal.path("v"),
            b"{\"v\":99,\"op\":{\"type\":\"delete\",\"id\":\"x\",\"page\":0}}\n",
        )
        .unwrap();
        assert!(
            journal.load("v").is_empty(),
            "다른 버전의 줄은 읽지 않습니다"
        );
    }
}
