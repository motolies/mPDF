//! `Engine` 의 주석·저장 메서드입니다(M2).
//!
//! 이 파일의 공개 시그니처는 앱 셸(`src-tauri`)과 맺은 계약입니다. 본문만 채우고
//! 시그니처를 바꿔야 하면 팀장에게 먼저 알립니다. 값의 의미는 `types.rs` 의 주석 절을 따릅니다.
//!
//! 규칙:
//! - 보기용 핸들에는 주석을 쓰지 않습니다. 미저장 연산은 문서별 목록과 저널에만 쌓습니다.
//! - 저장은 새로 연 저장 전용 핸들에 미저장 연산을 적용해 `save` 모듈로 기록하고,
//!   끝나면 보기용 핸들을 다시 엽니다(쪽 캐시도 비웁니다).
//! - mPDF 가 만든 주석은 보기용 핸들에서 숨겨 타일에 그려지지 않게 합니다.
//!
//! 편집 상태와 저널:
//! - 문서별 [`EditState`] 는 미저장 연산(`pending`), 지난 실행에서 남아 결정을 기다리는 연산(`recovered`),
//!   현재 저널 키를 가집니다. 저널 파일 내용은 언제나 `recovered` 다음 `pending` 순서입니다.
//! - 저널 읽기·쓰기는 호출 스레드에서 편집 상태 잠금 안에서 하고, PDFium 작업만 워커로 보냅니다.
//! - 저장은 시작할 때의 미저장 연산 묶음(일련번호로 표시)만 기록합니다. 저장하는 동안 들어온 연산은
//!   미저장으로 남고, 저장이 끝나면 새 파일 키의 저널로 옮겨 적습니다.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, PoisonError, mpsc};

use crate::CoreError;
use crate::document::same_file;
use crate::engine::{DocEntry, Engine, lock};
use crate::queue::{Job, ListTask, Priority, SaveFailure, Saved};
use crate::thumb_cache::ThumbCache;
use crate::types::{
    AnnotOp, Annotation, AnnotationChunk, DocId, DocumentInfo, SaveMode, SaveOutcome, TextBoxFont,
};

/// 문서 하나의 편집 상태입니다. `DocEntry::edits` 잠금 안에서만 읽고 씁니다.
pub(crate) struct EditState {
    /// 미저장 연산(일련번호, 연산)을 적용 순서대로 둡니다.
    pending: Vec<(u64, AnnotOp)>,
    next_seq: u64,
    /// 지난 실행의 저널에서 읽었고 아직 되살리거나 버리지 않은 연산입니다.
    recovered: Vec<AnnotOp>,
    /// 현재 파일의 저널 키입니다. 저장으로 파일이 바뀌면 새 키로 바뀝니다.
    pub(crate) journal_key: String,
    /// `list_annotations` 로 알게 된 남의 주석 id 입니다. 이 id 를 바꾸는 연산은 거절합니다.
    foreign_ids: HashSet<String>,
    /// 문서를 닫았으면 true 입니다. 닫힌 뒤 끝난 저장이 저널을 되살리지 않게 합니다.
    pub(crate) closed: bool,
}

impl EditState {
    /// 지난 실행에서 남은 연산을 복구 대기로 둔 새 편집 상태를 만듭니다.
    pub(crate) fn new(journal_key: String, recovered: Vec<AnnotOp>) -> Self {
        Self {
            pending: Vec::new(),
            next_seq: 0,
            recovered,
            journal_key,
            foreign_ids: HashSet::new(),
            closed: false,
        }
    }

    /// 미저장 연산을 뒤에 덧붙입니다.
    fn push(&mut self, ops: impl IntoIterator<Item = AnnotOp>) {
        for op in ops {
            self.pending.push((self.next_seq, op));
            self.next_seq += 1;
        }
    }

    /// 복구 대기 연산을 미저장 연산 앞에 올립니다(먼저 일어난 연산이므로 앞에 둡니다).
    fn promote_recovered(&mut self) -> Vec<AnnotOp> {
        let recovered = std::mem::take(&mut self.recovered);
        let mut promoted: Vec<(u64, AnnotOp)> = Vec::with_capacity(recovered.len());
        for op in &recovered {
            promoted.push((self.next_seq, op.clone()));
            self.next_seq += 1;
        }
        promoted.append(&mut self.pending);
        self.pending = promoted;
        recovered
    }

    /// 지금의 미저장 연산 묶음(일련번호, 연산)을 복사합니다.
    fn snapshot(&self) -> (HashSet<u64>, Vec<AnnotOp>) {
        let seqs = self.pending.iter().map(|(seq, _)| *seq).collect();
        let ops = self.pending.iter().map(|(_, op)| op.clone()).collect();
        (seqs, ops)
    }

    /// 저장한 연산을 미저장 목록에서 뺍니다.
    fn remove_saved(&mut self, seqs: &HashSet<u64>) {
        self.pending.retain(|(seq, _)| !seqs.contains(seq));
    }

    /// 저널에 있어야 할 내용(복구 대기 다음 미저장 연산)입니다.
    fn journal_content(&self) -> Vec<AnnotOp> {
        self.recovered
            .iter()
            .cloned()
            .chain(self.pending.iter().map(|(_, op)| op.clone()))
            .collect()
    }

    /// 미저장 연산이나 결정을 기다리는 복구 연산이 있으면 참입니다. 둘 다 지금 쪽 번호를 가리키므로
    /// 쪽 편집 전에 저장하거나 버려야 합니다.
    pub(crate) fn has_unsaved(&self) -> bool {
        !self.pending.is_empty() || !self.recovered.is_empty()
    }

    /// 미저장 연산 수입니다.
    #[cfg(test)]
    pub(crate) fn pending_len(&self) -> usize {
        self.pending.len()
    }
}

impl Engine {
    /// `from_page` 부터 최대 `page_count` 쪽의 주석을 파일에 저장된 상태 그대로 읽습니다.
    /// 미저장 연산은 반영하지 않습니다.
    ///
    /// 화면에 보이는 쪽의 오버레이에 쓰므로 타일과 같은 우선순위로 처리하고, 아직 읽지 않은 쪽을
    /// 열 때마다 큐에 양보해 긴 목록이 타일을 막지 않게 합니다. `page_count` 가 0 이면 1쪽으로 봅니다.
    pub fn list_annotations(
        &self,
        doc: DocId,
        from_page: u32,
        page_count: u32,
    ) -> Result<AnnotationChunk, CoreError> {
        let entry = self.entry(doc)?;
        let total = entry.page_sizes.len() as u32;
        if from_page > total {
            return Err(CoreError::PageOutOfRange {
                page: from_page,
                page_count: total,
            });
        }
        if from_page == total {
            return Ok(AnnotationChunk {
                annotations: Vec::new(),
                next_page: None,
            });
        }
        let end = from_page.saturating_add(page_count.max(1)).min(total);
        let chunk = self.call(Priority::Tile, Some(doc), None, |reply| {
            Job::ListAnnotations(ListTask {
                doc,
                start: from_page,
                next: from_page,
                end,
                page_count: total,
                generation: u64::MAX,
                found: Vec::new(),
                reply,
            })
        })?;
        let mut edits = lock(&entry.edits);
        for annotation in chunk.annotations.iter().filter(|a| a.foreign) {
            edits.foreign_ids.insert(annotation.id.clone());
        }
        Ok(chunk)
    }

    /// 미저장 연산을 순서대로 기록합니다(저널에도 남깁니다). 파일은 바뀌지 않습니다.
    ///
    /// 연산 묶음은 모두 받아들이거나 모두 거절합니다. 쪽 범위, 유한하지 않은 좌표·값, 빈 id,
    /// 색 형식(`#rrggbb`), 남의 주석(`foreign`)을 만들거나 바꾸는 연산을 검사합니다.
    /// 저널에 쓰지 못하면 연산을 받아들이지 않고 입출력 오류를 돌려줍니다.
    pub fn apply_annotation_ops(&self, doc: DocId, ops: Vec<AnnotOp>) -> Result<(), CoreError> {
        let entry = self.entry(doc)?;
        let mut edits = lock(&entry.edits);
        if edits.closed {
            return Err(CoreError::UnknownDocument(doc));
        }
        // 쪽 편집(M3)은 끝날 때까지 이 잠금을 쥐고 문서 정보를 바꾸므로, 잠금을 얻은 뒤의 쪽 수로 검사합니다.
        let page_count = self.entry(doc)?.page_sizes.len() as u32;
        for (index, op) in ops.iter().enumerate() {
            validate_op(op, page_count)
                .and_then(|()| check_not_foreign(op, &edits.foreign_ids))
                .map_err(|reason| CoreError::InvalidArgument(format!("연산 {index}: {reason}")))?;
        }
        if ops.is_empty() {
            return Ok(());
        }
        self.journal.append(&edits.journal_key, &ops)?;
        edits.push(ops);
        Ok(())
    }

    /// 지난 실행에서 남은 미저장 연산을 돌려줍니다. 돌려준 연산은 계속 미저장 상태로 남습니다.
    ///
    /// 되살린 연산은 그사이 새로 적용한 연산보다 앞에 놓입니다. 두 번째 호출은 빈 목록입니다.
    pub fn take_recovered_ops(&self, doc: DocId) -> Result<Vec<AnnotOp>, CoreError> {
        let entry = self.entry(doc)?;
        let mut edits = lock(&entry.edits);
        if edits.closed {
            return Err(CoreError::UnknownDocument(doc));
        }
        // 저널 내용(복구 대기 다음 미저장)은 순서가 그대로이므로 다시 쓰지 않습니다.
        Ok(edits.promote_recovered())
    }

    /// 지난 실행에서 남은 미저장 연산과 그 저널을 버립니다.
    ///
    /// 그사이 새로 적용한 연산은 남기고 저널을 그 연산들로 다시 씁니다.
    pub fn discard_recovered_ops(&self, doc: DocId) -> Result<(), CoreError> {
        let entry = self.entry(doc)?;
        let mut edits = lock(&entry.edits);
        if edits.closed {
            return Err(CoreError::UnknownDocument(doc));
        }
        if edits.recovered.is_empty() {
            return Ok(());
        }
        let remaining: Vec<AnnotOp> = edits.pending.iter().map(|(_, op)| op.clone()).collect();
        self.journal.rewrite(&edits.journal_key, &remaining)?;
        edits.recovered.clear();
        Ok(())
    }

    /// 미저장 연산을 파일에 기록합니다. 성공하면 미저장 연산과 저널을 비웁니다.
    ///
    /// 미저장 연산이 없으면 파일을 건드리지 않고 `applied_ops: 0`(지금 파일 크기, `Incremental`)을
    /// 돌려줍니다. 실패하면 미저장 연산·저널·보기용 핸들을 그대로 둡니다.
    pub fn save(&self, doc: DocId) -> Result<SaveOutcome, CoreError> {
        let save_lock = Arc::clone(&self.entry(doc)?.save_lock);
        let _saving = lock(&save_lock);
        self.save_locked(doc, None).map(|(outcome, _)| outcome)
    }

    /// 미저장 연산을 반영한 사본을 `path` 에 쓰고, 이 세션이 그 파일을 가리키게 바꿉니다.
    /// 원본 파일은 바뀌지 않습니다.
    ///
    /// 미저장 연산이 없어도 사본을 씁니다. `path` 가 지금 파일과 같은 파일이면(심볼릭 링크·대소문자·
    /// `./` 가 다른 경로 포함) 제자리 저장과 같고 외부 변경 검사도 제자리 저장 규칙(`FileChanged`)을
    /// 따릅니다. 다른 탭(세션)에서 열려 있는 파일이면 `TargetOpenElsewhere` 로 거절합니다.
    /// 원본 쪽 저널은 지우고, 남은 연산(저장 중 들어온 연산·복구 대기 연산)은 새 파일의 저널로 옮깁니다.
    pub fn save_as(&self, doc: DocId, path: &Path) -> Result<DocumentInfo, CoreError> {
        let save_lock = Arc::clone(&self.entry(doc)?.save_lock);
        let _saving = lock(&save_lock);
        // 같은 파일을 고른 경우는 제자리 저장과 같습니다(미저장 연산이 없으면 아무것도 하지 않습니다).
        let current = self.entry(doc)?;
        let target = (!same_file(&current.path, path)).then_some(path);
        let (_, entry) = self.save_locked(doc, target)?;
        let recoverable_ops = lock(&entry.edits).recovered.len() as u32;
        Ok(DocumentInfo {
            doc_id: doc,
            path: entry.path.to_string_lossy().into_owned(),
            page_count: entry.page_sizes.len() as u32,
            file_size: entry.file_size,
            recoverable_ops,
        })
    }

    /// 텍스트 박스에 쓰는 글꼴 정보를 돌려줍니다.
    ///
    /// `annot` 모듈 규칙(워커 스레드 전용)을 따라 워커에서 읽습니다.
    pub fn text_box_font(&self) -> Result<TextBoxFont, CoreError> {
        self.call(Priority::Control, None, None, |reply| Job::TextBoxFont {
            reply,
        })
    }

    /// 저장 잠금을 쥔 상태에서 저장하고, 결과와 갱신된 문서 정보를 돌려줍니다.
    ///
    /// `target` 이 없으면 제자리 저장이고 미저장 연산이 없으면 아무것도 하지 않습니다.
    fn save_locked(
        &self,
        doc: DocId,
        target: Option<&Path>,
    ) -> Result<(SaveOutcome, Arc<DocEntry>), CoreError> {
        // 앞선 저장이 문서 정보를 바꿨을 수 있으므로 잠금을 얻은 뒤 다시 읽습니다.
        let entry = self.entry(doc)?;
        let (seqs, ops) = {
            let edits = lock(&entry.edits);
            if edits.closed {
                return Err(CoreError::UnknownDocument(doc));
            }
            edits.snapshot()
        };
        if ops.is_empty() && target.is_none() {
            let outcome = SaveOutcome {
                file_size: entry.file_size,
                mode: SaveMode::Incremental,
                applied_ops: 0,
            };
            return Ok((outcome, entry));
        }

        let (reply, response) = mpsc::sync_channel(1);
        self.queue.push(
            Priority::Control,
            Some(doc),
            None,
            Job::Save {
                doc,
                ops,
                target: target.map(Path::to_path_buf),
                reply,
            },
        );
        let result = response.recv().unwrap_or(Err(SaveFailure {
            error: CoreError::WorkerGone,
            written: None,
            closed: false,
        }));

        match result {
            Ok(saved) => Ok(self.finish_save(doc, &entry, &seqs, saved)),
            Err(failure) => {
                self.finish_failed_save(doc, &entry, &seqs, &failure);
                Err(failure.error)
            }
        }
    }

    /// 저장 성공 뒤 편집 상태·저널·문서 정보를 새 파일에 맞춥니다.
    fn finish_save(
        &self,
        doc: DocId,
        entry: &Arc<DocEntry>,
        seqs: &HashSet<u64>,
        saved: Saved,
    ) -> (SaveOutcome, Arc<DocEntry>) {
        let key = ThumbCache::doc_key(&saved.path, saved.opened.file_size, saved.opened.modified);
        self.move_journal(entry, seqs, key.clone());
        // 제자리 저장이면 옛 키의 파일 내용은 더는 없으므로 그 썸네일을 지웁니다(다른 이름으로 저장은 원본이 남음).
        if saved.path == entry.path && key != entry.thumb_key {
            self.thumbs.remove_doc(&entry.thumb_key);
        }
        let updated = Arc::new(DocEntry {
            page_sizes: saved.opened.page_sizes,
            thumb_key: key,
            path: saved.path,
            file_size: saved.opened.file_size,
            edits: Arc::clone(&entry.edits),
            save_lock: Arc::clone(&entry.save_lock),
        });
        let mut docs = self.docs.write().unwrap_or_else(PoisonError::into_inner);
        // 저장하는 동안 문서가 닫혔으면 되살리지 않습니다.
        if let Some(slot) = docs.get_mut(&doc) {
            *slot = Arc::clone(&updated);
        }
        let outcome = SaveOutcome {
            file_size: updated.file_size,
            mode: saved.mode,
            applied_ops: saved.applied,
        };
        (outcome, updated)
    }

    /// 저장 실패 뒤 정리합니다. 파일에 기록은 됐다면 그 연산을 미저장에서 빼고, 세션이 닫혔으면
    /// 문서 목록에서도 뺍니다. 기록하지 못한 연산과 그 저널은 그대로 둡니다.
    fn finish_failed_save(
        &self,
        doc: DocId,
        entry: &Arc<DocEntry>,
        seqs: &HashSet<u64>,
        failure: &SaveFailure,
    ) {
        if let Some(written) = &failure.written {
            let key = std::fs::metadata(written)
                .map(|meta| ThumbCache::doc_key(written, meta.len(), meta.modified().ok()))
                .unwrap_or_else(|_| lock(&entry.edits).journal_key.clone());
            self.move_journal(entry, seqs, key);
        }
        if failure.closed {
            lock(&entry.edits).closed = true;
            self.docs
                .write()
                .unwrap_or_else(PoisonError::into_inner)
                .remove(&doc);
        }
    }

    /// 저장한 연산을 미저장에서 빼고, 남은 연산을 새 키의 저널로 옮겨 적은 뒤 옛 저널을 지웁니다.
    ///
    /// 문서가 이미 닫혔으면 저널을 다시 만들지 않습니다. 새 저널을 쓰지 못하면 옛 저널을 남깁니다
    /// (파일 키가 달라 다음 실행에서는 적용되지 않지만 지우지는 않습니다).
    fn move_journal(&self, entry: &DocEntry, seqs: &HashSet<u64>, key: String) {
        let mut edits = lock(&entry.edits);
        edits.remove_saved(seqs);
        let old_key = std::mem::replace(&mut edits.journal_key, key.clone());
        if edits.closed {
            return;
        }
        let written = self.journal.rewrite(&key, &edits.journal_content());
        if written.is_ok() && old_key != key {
            let _ = self.journal.remove(&old_key);
        }
    }
}

/// 지난 실행의 저널에서 읽은 연산 가운데 이 문서에 맞지 않는 연산(쪽 범위·값 검사 실패)을 버립니다.
pub(crate) fn sanitize_recovered(ops: Vec<AnnotOp>, page_count: u32) -> Vec<AnnotOp> {
    ops.into_iter()
        .filter(|op| validate_op(op, page_count).is_ok())
        .collect()
}

/// 연산 하나의 값을 검사합니다. 문제가 있으면 이유를 돌려줍니다.
pub(crate) fn validate_op(op: &AnnotOp, page_count: u32) -> Result<(), String> {
    match op {
        AnnotOp::Create { annotation } | AnnotOp::Update { annotation } => {
            validate_annotation(annotation, page_count)
        }
        AnnotOp::Delete { id, page } => {
            check_id(id)?;
            check_page(*page, page_count)
        }
    }
}

/// 남의 주석을 만들거나 바꾸거나 지우는 연산을 거절합니다.
fn check_not_foreign(op: &AnnotOp, foreign_ids: &HashSet<String>) -> Result<(), String> {
    let (id, marked_foreign) = match op {
        AnnotOp::Create { annotation } | AnnotOp::Update { annotation } => {
            (&annotation.id, annotation.foreign)
        }
        AnnotOp::Delete { id, .. } => (id, false),
    };
    if marked_foreign || foreign_ids.contains(id) {
        return Err(format!(
            "다른 프로그램이 만든 주석은 바꿀 수 없습니다: {id}"
        ));
    }
    Ok(())
}

/// 주석 값의 범위·형식을 검사합니다.
fn validate_annotation(annotation: &Annotation, page_count: u32) -> Result<(), String> {
    check_id(&annotation.id)?;
    check_page(annotation.page, page_count)?;
    let rect = annotation.rect;
    let rects = std::iter::once(rect).chain(annotation.quads.iter().copied());
    for r in rects {
        if ![r.left, r.bottom, r.right, r.top]
            .iter()
            .all(|v| v.is_finite())
        {
            return Err("사각형 좌표에 유한하지 않은 값이 있습니다".into());
        }
    }
    let points_finite = annotation
        .points
        .iter()
        .flatten()
        .all(|p| p.x.is_finite() && p.y.is_finite());
    if !points_finite {
        return Err("점 좌표에 유한하지 않은 값이 있습니다".into());
    }
    let style = &annotation.style;
    check_color(&style.color)?;
    if let Some(fill) = &style.fill_color {
        check_color(fill)?;
    }
    if !(0.0..=1.0).contains(&style.opacity) {
        return Err(format!("불투명도는 0~1 이어야 합니다: {}", style.opacity));
    }
    if !style.stroke_width.is_finite() || style.stroke_width < 0.0 {
        return Err(format!("선 굵기가 잘못됐습니다: {}", style.stroke_width));
    }
    if !style.font_size.is_finite() || style.font_size < 0.0 {
        return Err(format!("글꼴 크기가 잘못됐습니다: {}", style.font_size));
    }
    Ok(())
}

/// 주석 id 가 비어 있지 않은지 확인합니다.
fn check_id(id: &str) -> Result<(), String> {
    if id.trim().is_empty() {
        return Err("주석 id 가 비어 있습니다".into());
    }
    Ok(())
}

/// 쪽 번호가 문서 범위 안인지 확인합니다.
fn check_page(page: u32, page_count: u32) -> Result<(), String> {
    if page >= page_count {
        return Err(format!(
            "쪽 번호가 범위를 벗어났습니다: {page} (전체 {page_count}쪽)"
        ));
    }
    Ok(())
}

/// 색이 `#rrggbb` 형식인지 확인합니다(대소문자 모두 받습니다).
fn check_color(color: &str) -> Result<(), String> {
    let valid = color.len() == 7
        && color.starts_with('#')
        && color[1..].chars().all(|c| c.is_ascii_hexdigit());
    if !valid {
        return Err(format!("색은 #rrggbb 형식이어야 합니다: {color}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{AnnotKind, AnnotStyle, PdfPoint, PdfRect};

    /// 검사를 통과하는 시험용 주석입니다.
    fn annotation(id: &str, page: u32) -> Annotation {
        Annotation {
            id: id.into(),
            page,
            kind: AnnotKind::Ink,
            rect: PdfRect {
                left: 10.0,
                bottom: 10.0,
                right: 50.0,
                top: 50.0,
            },
            quads: Vec::new(),
            points: vec![vec![
                PdfPoint { x: 10.0, y: 10.0 },
                PdfPoint { x: 50.0, y: 50.0 },
            ]],
            style: AnnotStyle {
                color: "#ff0000".into(),
                fill_color: Some("#00FF00".into()),
                opacity: 0.5,
                stroke_width: 2.0,
                font_size: 12.0,
            },
            contents: String::new(),
            text_lines: Vec::new(),
            modified: "2026-12-24T00:00:00Z".into(),
            foreign: false,
        }
    }

    /// 쪽 범위·NaN·빈 id·색 형식·불투명도를 검사하는지 확인합니다.
    #[test]
    fn validate_rejects_bad_values() {
        let ok = AnnotOp::Create {
            annotation: annotation("a", 1),
        };
        assert!(validate_op(&ok, 2).is_ok());
        assert!(validate_op(&ok, 1).is_err(), "쪽 범위");

        let mut nan = annotation("a", 0);
        nan.rect.left = f32::NAN;
        assert!(validate_op(&AnnotOp::Update { annotation: nan }, 1).is_err());
        let mut inf = annotation("a", 0);
        inf.points[0][1].y = f32::INFINITY;
        assert!(validate_op(&AnnotOp::Create { annotation: inf }, 1).is_err());
        let mut quad = annotation("a", 0);
        quad.quads.push(PdfRect {
            left: 0.0,
            bottom: f32::NAN,
            right: 1.0,
            top: 1.0,
        });
        assert!(validate_op(&AnnotOp::Create { annotation: quad }, 1).is_err());

        let blank = AnnotOp::Delete {
            id: "  ".into(),
            page: 0,
        };
        assert!(validate_op(&blank, 1).is_err(), "빈 id");
        let far = AnnotOp::Delete {
            id: "x".into(),
            page: 3,
        };
        assert!(validate_op(&far, 3).is_err());

        for color in ["red", "#ff00", "#gg0000", "ff0000f"] {
            let mut bad = annotation("a", 0);
            bad.style.color = color.into();
            assert!(
                validate_op(&AnnotOp::Create { annotation: bad }, 1).is_err(),
                "{color}"
            );
        }
        let mut opacity = annotation("a", 0);
        opacity.style.opacity = 1.5;
        assert!(
            validate_op(
                &AnnotOp::Create {
                    annotation: opacity
                },
                1
            )
            .is_err()
        );
        let mut width = annotation("a", 0);
        width.style.stroke_width = -1.0;
        assert!(validate_op(&AnnotOp::Create { annotation: width }, 1).is_err());
    }

    /// 남의 주석으로 표시됐거나 남의 주석 id 를 쓰는 연산을 거절하는지 확인합니다.
    #[test]
    fn foreign_changes_are_rejected() {
        let foreign: HashSet<String> = ["theirs".to_owned()].into();
        let mut marked = annotation("mine", 0);
        marked.foreign = true;
        assert!(check_not_foreign(&AnnotOp::Create { annotation: marked }, &foreign).is_err());
        let delete = AnnotOp::Delete {
            id: "theirs".into(),
            page: 0,
        };
        assert!(check_not_foreign(&delete, &foreign).is_err());
        let update = AnnotOp::Update {
            annotation: annotation("theirs", 0),
        };
        assert!(check_not_foreign(&update, &foreign).is_err());
        let mine = AnnotOp::Update {
            annotation: annotation("mine", 0),
        };
        assert!(check_not_foreign(&mine, &foreign).is_ok());
    }

    /// 되살린 연산이 미저장 앞에 놓이고, 저장한 묶음만 빠지며, 저널 내용 순서가 지켜지는지 확인합니다.
    #[test]
    fn edit_state_keeps_journal_order() {
        let op = |id: &str| AnnotOp::Create {
            annotation: annotation(id, 0),
        };
        let mut state = EditState::new("k".into(), vec![op("r1"), op("r2")]);
        state.push([op("n1")]);
        assert_eq!(state.journal_content(), vec![op("r1"), op("r2"), op("n1")]);
        let (seqs, saving) = state.snapshot();
        assert_eq!(saving, vec![op("n1")]);
        // 저장하는 동안 되살리기와 새 연산이 들어옵니다.
        assert_eq!(state.promote_recovered(), vec![op("r1"), op("r2")]);
        state.push([op("n2")]);
        state.remove_saved(&seqs);
        assert_eq!(state.journal_content(), vec![op("r1"), op("r2"), op("n2")]);
        assert!(state.promote_recovered().is_empty());
        assert_eq!(state.pending_len(), 3);
    }
}
