//! 책갈피(Outlines) 트리를 그대로 옮깁니다.
//!
//! 대상 쪽은 책갈피의 `/Dest` 를 먼저 보고, 없으면 `/A` 의 GoTo 동작에서 찾습니다.
//! 손상된 문서의 순환 참조와 지나치게 깊은 트리에 대비해 방문 표시와 깊이·개수 상한을 둡니다.

use std::collections::HashSet;
use std::os::raw::c_ulong;

use pdfium_render::prelude::{FPDF_BOOKMARK, FPDF_DOCUMENT, PdfiumLibraryBindings};

use crate::types::OutlineNode;

/// fpdf_doc.h `PDFACTION_GOTO`
const PDFACTION_GOTO: c_ulong = 1;
/// 트리 깊이 상한입니다.
const MAX_DEPTH: usize = 64;
/// 전체 항목 수 상한입니다.
const MAX_NODES: usize = 100_000;

/// 문서의 책갈피 트리를 읽습니다. 책갈피가 없으면 빈 목록입니다.
pub(crate) fn read(
    bindings: &dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page_count: u32,
) -> Vec<OutlineNode> {
    let mut walker = Walker {
        bindings,
        doc,
        page_count,
        visited: HashSet::new(),
    };
    walker.children(std::ptr::null_mut(), 0)
}

/// 트리를 내려가며 방문한 책갈피를 기억하는 도우미입니다.
struct Walker<'b> {
    bindings: &'b dyn PdfiumLibraryBindings,
    doc: FPDF_DOCUMENT,
    page_count: u32,
    visited: HashSet<usize>,
}

impl Walker<'_> {
    /// `parent` 의 자식 목록을 읽습니다. `parent` 가 null 이면 최상위 목록입니다.
    fn children(&mut self, parent: FPDF_BOOKMARK, depth: usize) -> Vec<OutlineNode> {
        let mut nodes = Vec::new();
        let mut current = unsafe { self.bindings.FPDFBookmark_GetFirstChild(self.doc, parent) };
        while !current.is_null() {
            if self.visited.len() >= MAX_NODES || !self.visited.insert(current as usize) {
                break;
            }
            let children = if depth + 1 < MAX_DEPTH {
                self.children(current, depth + 1)
            } else {
                Vec::new()
            };
            nodes.push(OutlineNode {
                title: self.title(current),
                page: self.target_page(current),
                children,
            });
            current = unsafe { self.bindings.FPDFBookmark_GetNextSibling(self.doc, current) };
        }
        nodes
    }

    /// 책갈피 제목을 읽습니다. PDFium 은 NUL 로 끝나는 UTF-16LE 바이트열을 돌려줍니다.
    fn title(&self, bookmark: FPDF_BOOKMARK) -> String {
        let needed = unsafe {
            self.bindings
                .FPDFBookmark_GetTitle(bookmark, std::ptr::null_mut(), 0)
        };
        if needed <= 2 {
            return String::new();
        }
        let mut bytes = vec![0_u8; needed as usize];
        let written = unsafe {
            self.bindings.FPDFBookmark_GetTitle(
                bookmark,
                bytes.as_mut_ptr().cast(),
                needed as c_ulong,
            )
        };
        let len = (written as usize).min(bytes.len());
        let units: Vec<u16> = bytes[..len]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .take_while(|&unit| unit != 0)
            .collect();
        String::from_utf16_lossy(&units)
    }

    /// 책갈피의 대상 쪽 번호(0부터)입니다. 대상이 없거나 범위를 벗어나면 `None` 입니다.
    fn target_page(&self, bookmark: FPDF_BOOKMARK) -> Option<u32> {
        let b = self.bindings;
        let mut dest = unsafe { b.FPDFBookmark_GetDest(self.doc, bookmark) };
        if dest.is_null() {
            let action = unsafe { b.FPDFBookmark_GetAction(bookmark) };
            if !action.is_null() && unsafe { b.FPDFAction_GetType(action) } == PDFACTION_GOTO {
                dest = unsafe { b.FPDFAction_GetDest(self.doc, action) };
            }
        }
        if dest.is_null() {
            return None;
        }
        let index = unsafe { b.FPDFDest_GetDestPageIndex(self.doc, dest) };
        u32::try_from(index)
            .ok()
            .filter(|&page| page < self.page_count)
    }
}
