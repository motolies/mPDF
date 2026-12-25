// 쪽 개요의 탭별 편집 상태 스토어입니다(편집 모델 + 실행 취소 기록 + 선택 + 적용 중 여부).
// 개요를 닫았다 열거나 탭을 오가도 적용하지 않은 편집이 남아 있고, 탭이 닫히면 지웁니다.
// 편집 항목에는 새로 끼울 빈 쪽도 들어갑니다(`edit-model.ts`). 빈 쪽이 빠지면(빼기·실행 취소·되돌리기) 선택에서도 뺍니다.
// 나누기 대화상자가 개요에서 고른 쪽을 미리 채울 때도 이 스토어를 읽습니다.
import { create } from 'zustand';

import { useDocsStore } from '../store/docs';
import { readPref, writePref } from '../store/prefs';
import { initialEdit, isEdited, type EditState } from './edit-model';
import type { ThumbSize } from './grid-layout';
import { emptySelection, pruneSelection, type Selection } from './selection';

/** 실행 취소 기록의 최대 단계 수입니다. */
export const EDIT_HISTORY_LIMIT = 200;
/** 썸네일 크기 설정 키입니다. */
export const THUMB_SIZE_PREF_KEY = 'mpdf.overview.thumbSize';

/** 탭 하나의 쪽 편집 상태입니다. */
export interface TabEditor {
  /** 편집을 시작한 문서의 쪽 수입니다. 문서 쪽 수가 바뀌면 새로 시작합니다. */
  pageCount: number;
  past: readonly EditState[];
  present: EditState;
  future: readonly EditState[];
  selection: Selection;
  /** 적용 흐름(확인·저장·쓰기)이 진행 중이면 true 입니다. 그동안 편집 명령을 받지 않습니다. */
  busy: boolean;
  /** 실제로 일하는 중(저장·파일 쓰기)일 때 화면에 보일 문구입니다. 묻는 동안에는 null 입니다. */
  progress: string | null;
  /** 적용할 때마다 늘어납니다. 같은 문서 id 의 썸네일을 새로 받는 데 씁니다. */
  revision: number;
  /**
   * 보조기기에 읽어 줄 최근 안내입니다. 같은 문구도 다시 읽도록 번호를 붙입니다.
   * `visible` 이면 화면(위쪽 막대의 요약 자리)에도 잠깐 보입니다. 편집 결과처럼 화면에서 이미 보이는 변화는 읽기만 합니다.
   */
  status: { id: number; text: string; visible: boolean } | null;
}

export interface PagesState {
  /** 탭 id → 편집 상태입니다. */
  tabs: ReadonlyMap<string, TabEditor>;
  /** 썸네일 크기입니다(모든 탭 공통, 설정에 기억). */
  thumbSize: ThumbSize;

  /** 탭의 편집 상태를 준비합니다. 없거나 문서 쪽 수가 바뀌었으면 새로 만들고 `focus` 쪽에 포커스를 둡니다. */
  ensureTab(tabId: string, pageCount: number, focus?: number): void;
  /**
   * 편집을 한 단계 적용합니다. 바뀐 것이 있으면 실행 취소 기록에 남기고 true 입니다.
   * `status` 는 보조기기에 읽어 줄 문구입니다(바뀐 것이 있을 때만).
   */
  edit(tabId: string, change: (state: EditState) => EditState, status?: string): boolean;
  undo(tabId: string): boolean;
  redo(tabId: string): boolean;
  /** 모든 편집을 버리고 처음 상태로 되돌립니다. 실행 취소 기록도 비웁니다. */
  revert(tabId: string): void;
  setSelection(tabId: string, selection: Selection): void;
  /** 적용 흐름 진행 여부를 바꿉니다. 끝나면(false) 진행 문구도 지웁니다. */
  setBusy(tabId: string, busy: boolean): void;
  /** 진행 문구를 바꿉니다(null 이면 지움). */
  setProgress(tabId: string, progress: string | null): void;
  /** 적용을 마친 뒤 새 쪽 수로 다시 시작합니다(기록·선택을 비우고 번호를 올림). */
  restartAfterApply(tabId: string, pageCount: number, focus: number): void;
  /** 안내를 읽어 주고 화면의 요약 자리에도 잠깐 보입니다(이동하지 않은 까닭, 적용 결과 등). */
  announce(tabId: string, text: string): void;
  setThumbSize(size: ThumbSize): void;
}

let statusSeq = 0;

/** 저장된 썸네일 크기를 읽습니다. 형식이 틀리면 '보통' 입니다. */
function loadThumbSize(): ThumbSize {
  const value = readPref(THUMB_SIZE_PREF_KEY);
  return value === 'small' || value === 'large' || value === 'medium' ? value : 'medium';
}

/** 새 편집 상태를 만듭니다. */
function createEditor(pageCount: number, focus: number, revision = 0): TabEditor {
  const page = Math.max(0, Math.min(pageCount - 1, focus));
  return {
    pageCount,
    past: [],
    present: initialEdit(pageCount),
    future: [],
    selection: emptySelection(pageCount > 0 ? page : null),
    busy: false,
    progress: null,
    revision,
    status: null,
  };
}

/** 편집 상태가 바뀐 뒤, 목록에서 빠진 항목(빈 쪽)을 선택에서 뺍니다. */
function keepSelection(selection: Selection, before: EditState, after: EditState): Selection {
  if (before.items.length === after.items.length) return selection;
  const order = (state: EditState) => state.items.map((item) => item.source);
  return pruneSelection(selection, order(after), order(before));
}

/** 보조기기 안내 값을 만듭니다. `visible` 이면 화면에도 잠깐 보입니다. */
function nextStatus(text: string, visible = false): { id: number; text: string; visible: boolean } {
  statusSeq += 1;
  return { id: statusSeq, text, visible };
}

export const usePagesStore = create<PagesState>()((set, get) => {
  /** 탭 상태 하나를 바꿉니다. 탭이 없으면 아무것도 하지 않습니다. */
  function patch(tabId: string, change: (editor: TabEditor) => TabEditor | null): void {
    set((state) => {
      const current = state.tabs.get(tabId);
      if (!current) return state;
      const next = change(current);
      if (!next || next === current) return state;
      const tabs = new Map(state.tabs);
      tabs.set(tabId, next);
      return { tabs };
    });
  }

  return {
    tabs: new Map(),
    thumbSize: loadThumbSize(),

    ensureTab: (tabId, pageCount, focus = 0) => {
      const current = get().tabs.get(tabId);
      if (current && current.pageCount === pageCount) return;
      set((state) => {
        const tabs = new Map(state.tabs);
        tabs.set(tabId, createEditor(pageCount, focus, (current?.revision ?? 0) + (current ? 1 : 0)));
        return { tabs };
      });
    },

    edit: (tabId, change, status) => {
      let changed = false;
      patch(tabId, (editor) => {
        if (editor.busy) return null;
        const next = change(editor.present);
        if (next === editor.present) return null;
        changed = true;
        const past = [...editor.past, editor.present].slice(-EDIT_HISTORY_LIMIT);
        return {
          ...editor,
          past,
          present: next,
          future: [],
          selection: keepSelection(editor.selection, editor.present, next),
          status: status ? nextStatus(status) : editor.status,
        };
      });
      return changed;
    },

    undo: (tabId) => {
      let changed = false;
      patch(tabId, (editor) => {
        const previous = editor.past[editor.past.length - 1];
        if (editor.busy || !previous) return null;
        changed = true;
        return {
          ...editor,
          past: editor.past.slice(0, -1),
          present: previous,
          future: [editor.present, ...editor.future],
          selection: keepSelection(editor.selection, editor.present, previous),
          status: nextStatus('쪽 편집을 실행 취소했습니다.'),
        };
      });
      return changed;
    },

    redo: (tabId) => {
      let changed = false;
      patch(tabId, (editor) => {
        const [next, ...rest] = editor.future;
        if (editor.busy || !next) return null;
        changed = true;
        return {
          ...editor,
          past: [...editor.past, editor.present],
          present: next,
          future: rest,
          selection: keepSelection(editor.selection, editor.present, next),
          status: nextStatus('쪽 편집을 다시 실행했습니다.'),
        };
      });
      return changed;
    },

    revert: (tabId) => {
      patch(tabId, (editor) => {
        if (editor.busy) return null;
        if (!isEdited(editor.present) && editor.past.length === 0 && editor.future.length === 0) return null;
        const present = initialEdit(editor.pageCount);
        return {
          ...editor,
          past: [],
          present,
          future: [],
          selection: keepSelection(editor.selection, editor.present, present),
          status: nextStatus('쪽 편집을 모두 되돌렸습니다.'),
        };
      });
    },

    setSelection: (tabId, selection) => {
      patch(tabId, (editor) => (editor.selection === selection ? null : { ...editor, selection }));
    },

    setBusy: (tabId, busy) => {
      patch(tabId, (editor) =>
        editor.busy === busy && (busy || editor.progress === null) ? null : { ...editor, busy, progress: busy ? editor.progress : null },
      );
    },

    setProgress: (tabId, progress) => {
      patch(tabId, (editor) => (editor.progress === progress ? null : { ...editor, progress }));
    },

    restartAfterApply: (tabId, pageCount, focus) => {
      patch(tabId, (editor) => createEditor(pageCount, focus, editor.revision + 1));
    },

    announce: (tabId, text) => {
      patch(tabId, (editor) => ({ ...editor, status: nextStatus(text, true) }));
    },

    setThumbSize: (size) => {
      if (get().thumbSize === size) return;
      set({ thumbSize: size });
      writePref(THUMB_SIZE_PREF_KEY, size);
    },
  };
});

/** 탭의 적용하지 않은 편집이 있는지 확인합니다. */
export function hasPendingEdits(tabId: string): boolean {
  const editor = usePagesStore.getState().tabs.get(tabId);
  return Boolean(editor && isEdited(editor.present));
}

/** 닫힌 탭의 편집 상태를 지웁니다. */
function dropClosedTabs(): void {
  const open = new Set(useDocsStore.getState().tabs.map((tab) => tab.id));
  const tabs = usePagesStore.getState().tabs;
  const closed = [...tabs.keys()].filter((tabId) => !open.has(tabId));
  if (closed.length === 0) return;
  usePagesStore.setState((state) => {
    const next = new Map(state.tabs);
    for (const tabId of closed) next.delete(tabId);
    return { tabs: next };
  });
}

useDocsStore.subscribe((state, previous) => {
  if (state.tabs !== previous.tabs) dropClosedTabs();
});

/** 스토어를 처음으로 되돌립니다(테스트용). */
export function resetPagesStore(): void {
  usePagesStore.setState({ tabs: new Map(), thumbSize: loadThumbSize() });
}
