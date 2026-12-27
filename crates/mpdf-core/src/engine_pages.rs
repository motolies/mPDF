//! `Engine` 의 쪽 작업 메서드입니다(M3).
//!
//! 이 파일의 공개 시그니처는 앱 셸(`src-tauri`)과 맺은 계약입니다. 본문만 채우고
//! 시그니처를 바꿔야 하면 팀장에게 먼저 알립니다. 값의 의미는 `types.rs` 의 쪽 작업 절을 따릅니다.
//!
//! 구성(PDFium 쪽 구현과 그 근거는 `pages.rs`):
//! - 쪽 편집은 문서의 저장 잠금과 편집 상태 잠금을 끝날 때까지 쥡니다. 그래서 그사이 들어온 저장·주석
//!   연산은 쪽 편집이 끝난 뒤 새 쪽 구성으로 처리·검사됩니다.
//! - 추출·나누기는 문서의 저장 잠금을 쥐어 호출자가 검사한 쪽 구성과 워커가 읽는 파일이 같게 합니다.
//!   워커는 첫 단계에서 보기용 핸들이 연 파일을 붙잡아(파일 디스크립터 복제) 끝까지 그 내용을 씁니다.
//! - 새 파일은 같은 폴더의 임시 파일에 다 쓴 뒤 이름 바꾸기로 옮깁니다. 실패·취소되면 이 호출이 만든
//!   임시 파일과(나누기는) 이미 옮겨 놓은 출력 파일을 지웁니다.
//! - 썸네일 캐시 정리는 호출 스레드에서 합니다(`thumb_cache.rs`).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, mpsc};

use crate::CoreError;
use crate::document::same_file;
use crate::engine::{DocEntry, Engine, lock};
use crate::pages;
use crate::queue::{ExportOutput, ExportSource, ExportTask, Job, PageSel, Priority, SaveFailure};
use crate::thumb_cache::ThumbCache;
use crate::types::{AnnotOp, CacheInfo, DocId, DocState, DocumentInfo, PageEdit, PageRange};

/// 나누기 출력 이름의 일련번호 최소 자릿수입니다(`-001`).
const SPLIT_NUMBER_WIDTH: usize = 3;

impl Engine {
    /// 쪽 편집(순서 변경·삭제·회전·빈 쪽 끼우기)을 파일에 씁니다.
    ///
    /// `target` 이 `None` 이면 열린 파일을 바꾸고, 있으면 그 경로에 새로 쓴 뒤 세션이 그 파일을 가리키게 합니다.
    /// 끝나면 보기용 핸들을 다시 열고 쪽 캐시·쪽 크기를 새로 만듭니다. `DocId` 는 그대로입니다.
    /// 미저장 변경(주석 연산·문서 상태 묶음)이 남아 있거나, 쪽 목록이 비었거나, 같은 쪽이 두 번 있거나, 범위를 벗어나면
    /// `CoreError::InvalidArgument` 입니다. 실패하면 파일과 세션은 바뀌지 않습니다.
    ///
    /// 결정을 기다리는 복구 연산(`take_recovered_ops`/`discard_recovered_ops` 전)도 지금 쪽 번호를 가리키므로
    /// 미저장 연산으로 봅니다. 회전 각도는 0·90·180·270 이 아니면 `InvalidArgument` 입니다. 빈 쪽의 자리가
    /// 결과 범위를 벗어나거나 겹치거나, 크기가 0 이하이거나 14400pt 를 넘어도 `InvalidArgument` 입니다. 대상·외부 변경
    /// 규칙은 `save_as` 와 같습니다(같은 파일이면 제자리, 다른 탭에서 열린 파일은 `TargetOpenElsewhere`,
    /// 제자리인데 다른 프로그램이 파일을 바꿨으면 `FileChanged`). 바꿀 것이 없으면 파일을 쓰지 않습니다.
    ///
    /// `doc_state` 는 **편집 뒤** 쪽 번호로 만든 문서 상태 묶음입니다. 쪽 편집과 한 번에 기록하므로 책갈피가 옛
    /// 쪽 번호로 남는 파일은 생기지 않습니다. 값은 편집 뒤 쪽 수로 검사하고(`InvalidArgument`), `None` 이면
    /// 파일의 묶음을 건드리지 않습니다. 응답의 `doc_state` 는 쓴 뒤 파일에 든 묶음입니다.
    pub fn apply_page_edits(
        &self,
        doc: DocId,
        edit: PageEdit,
        target: Option<&Path>,
        doc_state: Option<DocState>,
    ) -> Result<DocumentInfo, CoreError> {
        let save_lock = Arc::clone(&self.entry(doc)?.save_lock);
        let _saving = lock(&save_lock);
        // 앞선 저장·쪽 편집이 문서 정보를 바꿨을 수 있으므로 잠금을 얻은 뒤 다시 읽습니다.
        let entry = self.entry(doc)?;
        pages::validate_edit(entry.page_sizes.len() as u32, &edit)?;
        if let Some(state) = &doc_state {
            state
                .validate((edit.pages.len() + edit.blanks.len()) as u32)
                .map_err(CoreError::InvalidArgument)?;
        }
        let mut edits = lock(&entry.edits);
        if edits.closed {
            return Err(CoreError::UnknownDocument(doc));
        }
        if edits.has_unsaved() {
            return Err(CoreError::InvalidArgument(
                "저장하지 않은 변경(또는 복구를 기다리는 변경)이 있어 쪽을 편집할 수 없습니다. \
                 먼저 저장하거나 버려 주세요."
                    .into(),
            ));
        }

        let (reply, response) = mpsc::sync_channel(1);
        self.queue.push(
            Priority::Control,
            Some(doc),
            None,
            Job::EditPages {
                doc,
                edit,
                target: target.map(Path::to_path_buf),
                doc_state,
                reply,
            },
        );
        let result = response.recv().unwrap_or(Err(SaveFailure {
            error: CoreError::WorkerGone,
            written: None,
            closed: false,
        }));
        let saved = match result {
            Ok(saved) => saved,
            Err(failure) => {
                if failure.closed {
                    edits.closed = true;
                    self.docs
                        .write()
                        .unwrap_or_else(PoisonError::into_inner)
                        .remove(&doc);
                }
                return Err(failure.error);
            }
        };

        let key = ThumbCache::doc_key(&saved.path, saved.opened.file_size, saved.opened.modified);
        let old_key = std::mem::replace(&mut edits.journal_key, key.clone());
        if old_key != key {
            // 미저장·복구 연산이 없으므로 새 키로 옮길 저널 내용은 없습니다.
            let _ = self.journal.remove(&old_key);
        }
        // 제자리로 썼으면 같은 경로의 옛 쪽 그림을 지웁니다. 키는 파일 크기·수정 시각으로 바뀌지만
        // (증분 저장은 언제나 파일이 커짐), 수정 시각 해상도가 낮은 파일 시스템에서 키가 같게 나와도
        // 옛 그림을 돌려주지 않게 키와 상관없이 지웁니다(`applied` 0 은 쓰지 않은 경우).
        if saved.path == entry.path && saved.applied > 0 {
            self.thumbs.remove_doc(&entry.thumb_key);
        }
        let updated = Arc::new(DocEntry {
            page_sizes: saved.opened.page_sizes,
            thumb_key: key,
            path: saved.path,
            file_size: saved.opened.file_size,
            encrypted: saved.opened.encrypted,
            doc_state: saved.opened.doc_state,
            edits: Arc::clone(&entry.edits),
            save_lock: Arc::clone(&entry.save_lock),
        });
        // 쪽 편집하는 동안 문서가 닫혔으면 되살리지 않습니다.
        if let Some(slot) = self
            .docs
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .get_mut(&doc)
        {
            *slot = Arc::clone(&updated);
        }
        Ok(DocumentInfo {
            doc_id: doc,
            path: updated.path.to_string_lossy().into_owned(),
            page_count: updated.page_sizes.len() as u32,
            file_size: updated.file_size,
            encrypted: updated.encrypted,
            recoverable_ops: 0,
            doc_state: updated.doc_state.clone(),
        })
    }

    /// 고른 쪽 범위들을 순서대로 이어 `target` 에 새 파일로 씁니다. 쓴 쪽 수를 돌려줍니다.
    ///
    /// 열린 문서와 원본 파일은 바뀌지 않습니다. `target` 이 열린 문서의 파일이면 거절합니다.
    ///
    /// 범위가 비었거나, `first > last` 이거나, 범위를 벗어나거나, 범위끼리 겹치면(같은 쪽 두 번)
    /// `InvalidArgument` 입니다. 열린 문서의 파일이면 `TargetOpenElsewhere` 입니다. 미저장 주석 연산은
    /// 들어가지 않습니다(파일에 저장된 상태를 씁니다). `target` 에 이미 파일이 있으면 덮어씁니다.
    pub fn extract_pages(
        &self,
        doc: DocId,
        ranges: Vec<PageRange>,
        target: &Path,
    ) -> Result<u32, CoreError> {
        self.extract(doc, ranges, target, false)
    }

    /// 지정한 쪽을 원본 순서로 복사하고 미저장 주석도 사본에 반영합니다.
    /// 원본 세션의 변경·저널은 그대로 두고 기존 추출과 마찬가지로 문서 상태는 옮기지 않습니다.
    pub fn export_annotated_pages(
        &self,
        doc: DocId,
        ranges: Vec<PageRange>,
        target: &Path,
    ) -> Result<u32, CoreError> {
        self.extract(doc, ranges, target, true)
    }

    /// 저장 잠금 안에서 원본 쪽과 사본에 쓸 주석을 확정한 뒤 워커에 맡깁니다.
    fn extract(
        &self,
        doc: DocId,
        ranges: Vec<PageRange>,
        target: &Path,
        annotated: bool,
    ) -> Result<u32, CoreError> {
        let save_lock = Arc::clone(&self.entry(doc)?.save_lock);
        let _saving = lock(&save_lock);
        let entry = self.entry(doc)?;
        let mut pages = range_pages(&ranges, entry.page_sizes.len() as u32)?;
        let target = self.output_target(target)?;
        let mut annotations = std::collections::BTreeMap::<u32, Vec<AnnotOp>>::new();
        if annotated {
            pages.sort_unstable();
            let ops = {
                let edits = lock(&entry.edits);
                if edits.closed {
                    return Err(CoreError::UnknownDocument(doc));
                }
                edits.pending_annotations()
            };
            for mut op in ops {
                let page = match &mut op {
                    AnnotOp::Create { annotation } | AnnotOp::Update { annotation } => {
                        &mut annotation.page
                    }
                    AnnotOp::Delete { page, .. } => page,
                };
                if let Ok(index) = pages.binary_search(page) {
                    *page = index as u32;
                    annotations.entry(*page).or_default().push(op);
                }
            }
        }
        let output = ExportOutput {
            temp: pages::temp_path(&target),
            target,
            parts: vec![(0, PageSel::List(pages))],
            annotations,
        };
        let counts = self.export(ExportSource::Doc(doc), vec![output], false, Some(doc))?;
        Ok(counts[0])
    }

    /// 문서를 `pages_per_file` 쪽씩 잘라 `target_dir` 에 `<base_name>-001.pdf` 식의 이름으로 씁니다.
    ///
    /// 만든 파일 경로를 순서대로 돌려줍니다. 같은 이름의 파일이 이미 있으면 아무것도 쓰지 않고 거절합니다.
    /// 중간에 실패하면 이번에 만든 파일을 지웁니다.
    ///
    /// 추출과 같이 파일에 저장된 상태를 쓰고 미저장 주석 연산은 넣지 않습니다.
    /// 일련번호는 1부터이고 최소 세 자리(파일이 1000개 이상이면 그 자릿수)입니다. `pages_per_file` 이 0
    /// 이거나 `base_name` 이 비었거나 경로 구분자를 품으면 `InvalidArgument`, 이미 있는 이름은
    /// `Io(AlreadyExists)` 입니다.
    pub fn split_every(
        &self,
        doc: DocId,
        pages_per_file: u32,
        target_dir: &Path,
        base_name: &str,
    ) -> Result<Vec<PathBuf>, CoreError> {
        if pages_per_file == 0 {
            return Err(CoreError::InvalidArgument(
                "파일당 쪽 수는 1 이상이어야 합니다".into(),
            ));
        }
        check_base_name(base_name)?;
        if !target_dir.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("저장할 폴더가 없습니다: {}", target_dir.display()),
            )
            .into());
        }
        let save_lock = Arc::clone(&self.entry(doc)?.save_lock);
        let _saving = lock(&save_lock);
        let page_count = self.entry(doc)?.page_sizes.len() as u32;
        let parts = page_count.div_ceil(pages_per_file);
        let width = SPLIT_NUMBER_WIDTH.max(parts.to_string().len());
        let names: Vec<PathBuf> = (1..=parts)
            .map(|number| target_dir.join(format!("{base_name}-{number:0width$}.pdf")))
            .collect();
        if let Some(existing) = names.iter().find(|path| fs::symlink_metadata(path).is_ok()) {
            return Err(pages::already_exists(existing).into());
        }
        let outputs = names
            .iter()
            .enumerate()
            .map(|(index, name)| {
                let first = index as u32 * pages_per_file;
                let last = (first + pages_per_file).min(page_count);
                ExportOutput {
                    target: name.clone(),
                    annotations: Default::default(),
                    temp: pages::temp_path(name),
                    parts: vec![(0, PageSel::List((first..last).collect()))],
                }
            })
            .collect();
        self.export(ExportSource::Doc(doc), outputs, true, Some(doc))?;
        Ok(names)
    }

    /// 여러 PDF 를 순서대로 이어 `target` 에 새 파일로 씁니다. 합친 쪽 수를 돌려줍니다.
    ///
    /// 원본들은 바뀌지 않습니다. `target` 이 원본 중 하나이면 거절합니다.
    ///
    /// 원본이 없거나 `target` 이 원본 중 하나이면 `InvalidArgument`, 열린 문서의 파일이면
    /// `TargetOpenElsewhere` 입니다. 원본은 디스크에 저장된 상태를 씁니다. `target` 에 이미 파일이 있으면
    /// 덮어씁니다. 같은 파일을 두 번 넣을 수 있지만, 그러면 우리 주석 id 가 결과 파일 안에서 겹칩니다.
    pub fn merge_files(&self, sources: Vec<PathBuf>, target: &Path) -> Result<u32, CoreError> {
        if sources.is_empty() {
            return Err(CoreError::InvalidArgument("합칠 파일이 없습니다".into()));
        }
        if let Some(source) = sources.iter().find(|source| same_file(source, target)) {
            return Err(CoreError::InvalidArgument(format!(
                "합칠 파일 중 하나에는 쓸 수 없습니다: {}",
                source.display()
            )));
        }
        let target = self.output_target(target)?;
        let output = ExportOutput {
            temp: pages::temp_path(&target),
            target,
            annotations: Default::default(),
            parts: (0..sources.len())
                .map(|index| (index, PageSel::All))
                .collect(),
        };
        let counts = self.export(ExportSource::Files(sources), vec![output], false, None)?;
        Ok(counts[0])
    }

    /// 디스크에 쌓인 데이터 크기를 돌려줍니다.
    ///
    /// 썸네일을 동시에 쓰거나 지우는 중이어도 됩니다(그 순간의 대략적인 크기입니다).
    pub fn cache_info(&self) -> Result<CacheInfo, CoreError> {
        Ok(CacheInfo {
            thumbnail_bytes: self.thumbs.total_bytes(),
        })
    }

    /// 썸네일 캐시를 비웁니다. 지운 바이트 수를 돌려줍니다.
    ///
    /// 열린 문서의 썸네일 요청과 동시에 불러도 됩니다. 그 요청은 성공하고, 그 썸네일은 다시 캐시될 수 있습니다.
    pub fn clear_thumbnail_cache(&self) -> Result<u64, CoreError> {
        Ok(self.thumbs.clear()?)
    }

    /// 새 파일을 쓸 경로를 정합니다. 열린 문서의 파일이면 거절하고, 심볼릭 링크는 가리키는 파일로 풉니다.
    pub(crate) fn output_target(&self, target: &Path) -> Result<PathBuf, CoreError> {
        let open = self
            .docs
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .any(|entry| same_file(&entry.path, target));
        if open {
            return Err(CoreError::TargetOpenElsewhere);
        }
        pages::resolve_output(target)
    }

    /// 내보내기 작업을 워커에 맡기고 끝날 때까지 기다립니다. 실패·취소되면 이 호출이 만든 임시 파일과
    /// 이미 옮겨 놓은 출력 파일을 지웁니다(나누기의 "중간에 실패하면 만든 파일을 지움").
    fn export(
        &self,
        source: ExportSource,
        outputs: Vec<ExportOutput>,
        no_clobber: bool,
        doc: Option<DocId>,
    ) -> Result<Vec<u32>, CoreError> {
        let committed = Arc::new(Mutex::new(Vec::new()));
        let temps: Vec<PathBuf> = outputs.iter().map(|output| output.temp.clone()).collect();
        let result = self.call(Priority::Tile, doc, None, |reply| {
            Job::Export(ExportTask {
                source,
                outputs,
                no_clobber,
                committed: Arc::clone(&committed),
                progress: None,
                reply,
            })
        });
        if result.is_err() {
            for temp in &temps {
                let _ = fs::remove_file(temp);
            }
            for path in lock(&committed).iter() {
                let _ = fs::remove_file(path);
            }
        }
        result
    }
}

/// 쪽 범위들을 쪽 번호 목록으로 펼칩니다. 비었거나, 뒤집혔거나, 범위를 벗어나거나, 겹치면 거절합니다.
fn range_pages(ranges: &[PageRange], page_count: u32) -> Result<Vec<u32>, CoreError> {
    if ranges.is_empty() {
        return Err(CoreError::InvalidArgument("쪽 범위가 비었습니다".into()));
    }
    let mut seen = vec![false; page_count as usize];
    let mut pages = Vec::new();
    for (index, range) in ranges.iter().enumerate() {
        if range.first > range.last {
            return Err(CoreError::InvalidArgument(format!(
                "{index}번째 범위의 시작이 끝보다 큽니다: {}~{}",
                range.first, range.last
            )));
        }
        if range.last >= page_count {
            return Err(CoreError::InvalidArgument(format!(
                "{index}번째 범위가 문서를 벗어났습니다: {}~{} (전체 {page_count}쪽)",
                range.first, range.last
            )));
        }
        for page in range.first..=range.last {
            if std::mem::replace(&mut seen[page as usize], true) {
                return Err(CoreError::InvalidArgument(format!(
                    "범위가 겹칩니다(같은 쪽이 두 번 있습니다): {page}"
                )));
            }
            pages.push(page);
        }
    }
    Ok(pages)
}

/// 나누기 파일 이름 앞부분을 검사합니다(비었거나 경로 구분자·NUL·`.`/`..` 이면 거절).
fn check_base_name(base_name: &str) -> Result<(), CoreError> {
    let bad = base_name.trim().is_empty()
        || base_name.contains(['/', '\\', '\0'])
        || base_name == "."
        || base_name == "..";
    if bad {
        return Err(CoreError::InvalidArgument(format!(
            "파일 이름으로 쓸 수 없는 값입니다: {base_name:?}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 범위를 순서대로 펼치고, 뒤집힘·범위 밖·겹침·빈 목록을 거절하는지 확인합니다.
    #[test]
    fn range_pages_validates() {
        let r = |first, last| PageRange { first, last };
        assert_eq!(
            range_pages(&[r(3, 4), r(0, 1)], 5).unwrap(),
            vec![3, 4, 0, 1]
        );
        for bad in [vec![], vec![r(2, 1)], vec![r(0, 5)], vec![r(0, 2), r(2, 3)]] {
            assert!(
                matches!(range_pages(&bad, 5), Err(CoreError::InvalidArgument(_))),
                "{bad:?}"
            );
        }
    }

    /// 나누기 이름 앞부분 검사입니다.
    #[test]
    fn base_name_rules() {
        assert!(check_base_name("책 1부").is_ok());
        for bad in ["", "  ", "a/b", "a\\b", ".", ".."] {
            assert!(check_base_name(bad).is_err(), "{bad:?}");
        }
    }
}
