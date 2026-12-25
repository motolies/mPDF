// 삭제 단추(주석 목록 줄, 속성 막대, 책갈피 줄)의 확인 흐름입니다.
// 단추로 지울 때만 무엇을 지우는지 확인 창(`askConfirm`, 기본 포커스는 취소)으로 묻고, 확인했을 때만 지웁니다.
// - 주석: 기존 스토어 동작(`commit` 의 delete)으로 지워 실행 취소로 되돌릴 수 있습니다. 읽기 전용(다른 프로그램이 만든) 주석은 빼고 지웁니다.
// - 책갈피: 되돌리기가 없으므로 문구에 '되돌릴 수 없습니다' 를 넣습니다.
// 주석을 고르고 Delete 키로 지우는 것은 묻지 않고 바로 지웁니다(`annot-commands.ts`).
import type { AnnotOp, Annotation, Bookmark } from '../ipc';
import { bookmarkLabel, docViewOf, useAnnotStore, useBookmarkStore } from '../store';
import { KIND_LABELS } from './annot-meta';
import { annotationExcerpt } from './annot-list-rows';
import { askConfirm, type ConfirmRequest } from './dialogs';
import { pageLabelText } from './page-labels';
import { formatCombo } from './shortcuts';

/** 확인 문구에 넣을 발췌의 최대 글자 수입니다. */
const EXCERPT_LIMIT = 30;

/** 주석 목록·속성 막대에 삭제 단추를 둘 수 있는 주석인지 확인합니다(읽기 전용 주석은 지울 수 없음). */
export function canDeleteAnnotation(annotation: Annotation): boolean {
  return !annotation.foreign;
}

/** 책갈피 삭제 확인의 내용입니다. */
export function bookmarkDeleteRequest(bookmark: Bookmark, bookPageStart: number | null): ConfirmRequest {
  return {
    title: '책갈피 지우기',
    message: `‘${bookmarkLabel(bookmark, bookPageStart)}’ 책갈피를 지울까요? 되돌릴 수 없습니다.`,
    confirmLabel: '지우기',
  };
}

/** 주석 삭제 확인의 내용입니다. 하나면 쪽·종류·발췌를, 여러 개면 개수를 보여 줍니다. */
export function annotationDeleteRequest(annotations: readonly Annotation[], bookPageStart: number | null): ConfirmRequest {
  const undo = `${formatCombo('Mod+Z')}로 되돌릴 수 있습니다.`;
  const only = annotations.length === 1 ? annotations[0] : undefined;
  if (!only) {
    return {
      title: '주석 지우기',
      message: `선택한 주석 ${annotations.length}개를 지울까요? ${undo}`,
      confirmLabel: `${annotations.length}개 지우기`,
    };
  }
  const kind = KIND_LABELS[only.kind];
  const excerpt = annotationExcerpt(only, EXCERPT_LIMIT);
  // 내용이 없으면 발췌가 종류 이름과 같으므로 되풀이하지 않습니다.
  const quoted = excerpt === kind ? '' : `(‘${excerpt}’)`;
  return {
    title: '주석 지우기',
    message: `${pageLabelText(only.page, bookPageStart)}의 이 ${kind} 주석${quoted}을 지울까요? ${undo}`,
    confirmLabel: '지우기',
  };
}

/** 책갈피를 지울지 묻고, 확인하면 지웁니다. 지웠으면 true 입니다. */
export async function confirmDeleteBookmark(tabId: string, bookmark: Bookmark): Promise<boolean> {
  const confirmed = await askConfirm(bookmarkDeleteRequest(bookmark, docViewOf(tabId).bookPageStart));
  if (!confirmed) return false;
  await useBookmarkStore.getState().remove(tabId, bookmark.page);
  return true;
}

/**
 * 주석을 지울지 묻고, 확인하면 한 번의 실행 취소 단계로 지웁니다. 지웠으면 true 입니다.
 * 읽기 전용 주석은 빼며, 지울 것이 없으면 묻지 않습니다. 묻는 사이 이미 지워진 주석은 스토어가 건너뜁니다.
 */
export async function confirmDeleteAnnotations(tabId: string, annotations: readonly Annotation[]): Promise<boolean> {
  const targets = annotations.filter(canDeleteAnnotation);
  if (targets.length === 0) return false;
  const confirmed = await askConfirm(annotationDeleteRequest(targets, docViewOf(tabId).bookPageStart));
  if (!confirmed) return false;
  const ops: AnnotOp[] = targets.map((annotation) => ({ type: 'delete', id: annotation.id, page: annotation.page }));
  useAnnotStore.getState().commit(tabId, ops);
  return true;
}
