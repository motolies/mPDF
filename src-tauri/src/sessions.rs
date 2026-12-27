//! 열린 문서 세션마다 지금 가리키는 파일 경로를 기록합니다.
//!
//! 코어는 세션의 경로를 공개하지 않으므로, 셸이 경로를 돌려주는 명령(`open_document`, `save_as`,
//! `apply_page_edits`)의 응답으로 기록하고 `close_document` 에서 지웁니다. 인쇄처럼 세션의 현재 파일이
//! 필요한 명령이 씁니다.

use std::collections::HashMap;
use std::sync::Mutex;

use mpdf_core::types::{DocId, DocumentInfo};

use crate::json_store;

/// 세션 번호 → 현재 파일 경로입니다.
#[derive(Debug, Default)]
pub struct SessionPaths(Mutex<HashMap<DocId, String>>);

impl SessionPaths {
    /// 명령 응답의 세션 경로를 기록합니다(새로 열었거나 경로가 바뀐 경우).
    pub fn record(&self, info: &DocumentInfo) {
        json_store::lock(&self.0).insert(info.doc_id, info.path.clone());
    }

    /// 닫힌 세션을 지웁니다.
    pub fn forget(&self, doc: DocId) {
        json_store::lock(&self.0).remove(&doc);
    }

    /// 세션의 현재 파일 경로입니다. 모르는 세션이면 `None` 입니다.
    pub fn path(&self, doc: DocId) -> Option<String> {
        json_store::lock(&self.0).get(&doc).cloned()
    }
}

/// 문서 열기를 한 번에 하나씩만 하게 하는 잠금입니다. "이미 열려 있는지 확인"과 "열고 소유 창을 기록"을 한
/// 묶음으로 만들어, 두 창이 같은 파일을 동시에 열어도 세션이 하나만 생기게 합니다. 열기는 어차피 PDFium 워커
/// 하나가 차례로 처리하므로 느려지지 않습니다.
#[derive(Debug, Default)]
pub struct OpenGate(pub tokio::sync::Mutex<()>);

#[cfg(test)]
mod tests {
    use super::*;

    /// 시험용 문서 정보입니다.
    fn info(doc_id: DocId, path: &str) -> DocumentInfo {
        DocumentInfo {
            doc_id,
            path: path.to_owned(),
            page_count: 1,
            file_size: 1,
            encrypted: false,
            recoverable_ops: 0,
            doc_state: None,
        }
    }

    /// 열면 기록하고, 경로가 바뀌면 새 경로로, 닫으면 지웁니다.
    #[test]
    fn tracks_current_path_per_session() {
        let sessions = SessionPaths::default();
        sessions.record(&info(1, "/a.pdf"));
        sessions.record(&info(2, "/b.pdf"));
        assert_eq!(sessions.path(1).as_deref(), Some("/a.pdf"));

        // 다른 이름으로 저장·쪽 편집(새 경로)은 같은 세션 번호로 경로만 바꿉니다.
        sessions.record(&info(1, "/a-copy.pdf"));
        assert_eq!(sessions.path(1).as_deref(), Some("/a-copy.pdf"));

        sessions.forget(1);
        assert_eq!(sessions.path(1), None);
        assert_eq!(sessions.path(2).as_deref(), Some("/b.pdf"));
    }
}
