// `AnnotStore` 계약을 만족하는 테스트 대역입니다. 크롬 트랙의 실제 스토어(src/store/annots.ts)가
// 완성되기 전 오버레이 개발·하니스·테스트에서 씁니다. 실제 스토어의 동작 규칙(계약 주석)을 그대로 따릅니다.
import { createStore, type StoreApi } from 'zustand';

import type { AnnotKind, AnnotOp, AnnotStyle, Annotation, Backend, DocId } from '../../ipc';
import type { AnnotStore, AnnotTabState, RestTool, Tool } from '../contract';
import { isReadOnlyTool, toolAfterCreate, toolAfterRestChange, toolForSelecting } from '../tool-mode';

/** 대역 기본 모양입니다(색상 프리셋 첫 번째 값 기준). */
export const FAKE_DEFAULT_STYLES: Record<AnnotKind, AnnotStyle> = {
  highlight: { color: '#ffd400', fillColor: null, opacity: 0.5, strokeWidth: 1, fontSize: 14 },
  underline: { color: '#e5243b', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 14 },
  strikeout: { color: '#e5243b', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 14 },
  areaHighlight: { color: '#ffd400', fillColor: null, opacity: 0.5, strokeWidth: 1, fontSize: 14 },
  marker: { color: '#ffd400', fillColor: null, opacity: 0.4, strokeWidth: 12, fontSize: 14 },
  freeText: { color: '#1d1d1f', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 14 },
  square: { color: '#e5243b', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 14 },
  circle: { color: '#0a66d8', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 14 },
  line: { color: '#e5243b', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 14 },
  arrow: { color: '#0a66d8', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 14 },
  ink: { color: '#1a7f37', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 14 },
  note: { color: '#ffd400', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 14 },
};

/** 대역이 기록한 내용입니다(테스트에서 확인용). */
export interface FakeStoreLog {
  commits: Array<{ tabId: string; ops: AnnotOp[] }>;
}

/** 실행 취소 한 단계입니다. `redo` 는 원래 연산, `undo` 는 되돌리는 연산입니다. */
interface HistoryEntry {
  redo: AnnotOp[];
  undo: AnnotOp[];
}

/** 빈 탭 상태입니다. */
function emptyTab(): AnnotTabState {
  return {
    byPage: new Map(),
    selectedId: null,
    selectedIds: [],
    editingId: null,
    canUndo: false,
    canRedo: false,
    dirty: false,
    saving: false,
  };
}

/** 선택을 `ids` 로 바꾼 탭 상태입니다. `selectedId` 는 마지막 원소입니다. */
function withSelection(tab: AnnotTabState, ids: readonly string[]): AnnotTabState {
  return { ...tab, selectedIds: [...ids], selectedId: ids.at(-1) ?? null };
}

/** 연산 적용 뒤 사라진 주석을 선택·편집에서 뺍니다(실제 스토어와 같은 규칙). */
function pruneSelection(before: AnnotTabState, after: AnnotTabState): AnnotTabState {
  const removed = (id: string | null) => id !== null && findAnnotation(before, id) !== undefined && findAnnotation(after, id) === undefined;
  const kept = after.selectedIds.filter((id) => !removed(id));
  const next = kept.length === after.selectedIds.length ? after : withSelection(after, kept);
  return removed(next.editingId) ? { ...next, editingId: null } : next;
}

/** 쪽별 목록에서 id 로 주석을 찾습니다. */
function findAnnotation(tab: AnnotTabState, id: string): Annotation | undefined {
  for (const list of tab.byPage.values()) {
    const found = list.find((annotation) => annotation.id === id);
    if (found) return found;
  }
  return undefined;
}

/** 연산을 쪽별 목록에 적용합니다. 바뀐 쪽만 새 배열이 됩니다. 남의 주석을 건드리는 연산은 건너뜁니다. */
function applyOps(byPage: ReadonlyMap<number, readonly Annotation[]>, ops: readonly AnnotOp[]) {
  const next = new Map(byPage);
  for (const op of ops) {
    if (op.type === 'delete') {
      const list = next.get(op.page) ?? [];
      const target = list.find((annotation) => annotation.id === op.id);
      if (!target || target.foreign) continue;
      next.set(op.page, list.filter((annotation) => annotation.id !== op.id));
      continue;
    }
    const annotation = op.annotation;
    const list = next.get(annotation.page) ?? [];
    const index = list.findIndex((item) => item.id === annotation.id);
    if (op.type === 'create') {
      if (index < 0) next.set(annotation.page, [...list, annotation]);
    } else if (index >= 0 && !list[index]!.foreign) {
      const copy = [...list];
      copy[index] = annotation;
      next.set(annotation.page, copy);
    }
  }
  return next;
}

/** 연산들을 되돌리는 연산을 만듭니다(적용 전 상태 기준, 역순). */
function inverseOps(tab: AnnotTabState, ops: readonly AnnotOp[]): AnnotOp[] {
  const inverse: AnnotOp[] = [];
  for (const op of ops) {
    if (op.type === 'create') inverse.unshift({ type: 'delete', id: op.annotation.id, page: op.annotation.page });
    else {
      const id = op.type === 'delete' ? op.id : op.annotation.id;
      const before = findAnnotation(tab, id);
      if (!before) continue;
      inverse.unshift(op.type === 'delete' ? { type: 'create', annotation: before } : { type: 'update', annotation: before });
    }
  }
  return inverse;
}

/**
 * 대역 스토어를 만듭니다. `docIdOf` 로 탭 id 를 문서 세션 번호로 바꿔 백엔드(목)에서 주석을 읽고 연산을 보냅니다.
 * 쉬는 도구는 `restTool`(기본 'hand')이고, 시작 도구도 그 값입니다.
 */
export function createFakeAnnotStore(
  backend: Backend,
  docIdOf: (tabId: string) => DocId | undefined,
  restTool: RestTool = 'hand',
): { store: StoreApi<AnnotStore>; log: FakeStoreLog } {
  const log: FakeStoreLog = { commits: [] };
  const history = new Map<string, { past: HistoryEntry[]; future: HistoryEntry[] }>();
  const loading = new Set<string>();

  const store = createStore<AnnotStore>()((set, get) => {
    /** 탭 상태를 바꿉니다. */
    const updateTab = (tabId: string, patch: (tab: AnnotTabState) => AnnotTabState) => {
      const tabs = new Map(get().tabs);
      tabs.set(tabId, patch(tabs.get(tabId) ?? emptyTab()));
      set({ tabs });
    };
    /** 연산을 화면 상태와 백엔드에 반영합니다(기록은 호출자 몫). */
    const applyToTab = (tabId: string, ops: AnnotOp[]) => {
      updateTab(tabId, (tab) => pruneSelection(tab, { ...tab, byPage: applyOps(tab.byPage, ops), dirty: true }));
      const docId = docIdOf(tabId);
      if (docId !== undefined) void backend.applyAnnotationOps(docId, ops);
    };
    /** 실행 취소 가능 여부를 갱신합니다. */
    const refreshHistory = (tabId: string) => {
      const h = history.get(tabId);
      updateTab(tabId, (tab) => ({ ...tab, canUndo: (h?.past.length ?? 0) > 0, canRedo: (h?.future.length ?? 0) > 0 }));
    };
    /** 도구를 바꿉니다. 손·꺼내기 도구가 되면 모든 탭의 선택·편집 대상을 풉니다(실제 스토어와 같은 규칙). */
    const changeTool = (tool: Tool) => {
      if (!isReadOnlyTool(tool)) {
        set({ tool });
        return;
      }
      const tabs = new Map(get().tabs);
      for (const [tabId, tab] of tabs) tabs.set(tabId, { ...withSelection(tab, []), editingId: null });
      set({ tool, tabs });
    };
    /** 주석을 고르거나 편집 대상으로 정하기 전에 부릅니다. 손·꺼내기 도구면 선택 도구로 바꿉니다. */
    const leaveHandForSelecting = () => {
      const next = toolForSelecting(get().tool);
      if (next !== get().tool) changeTool(next);
    };

    return {
      tool: restTool as Tool,
      toolSticky: false,
      restTool,
      highlightMode: 'free',
      styles: { ...FAKE_DEFAULT_STYLES },
      tabs: new Map(),

      setTool: (tool) => changeTool(tool),
      setToolSticky: (toolSticky) => set({ toolSticky }),
      setRestTool: (next) => {
        const { tool, restTool: previous } = get();
        if (next === previous) return;
        set({ restTool: next });
        const nextTool = toolAfterRestChange(tool, previous, next);
        if (nextTool !== tool) changeTool(nextTool);
      },
      setHighlightMode: (highlightMode) => set({ highlightMode }),
      setStyle: (kind, patch) => set({ styles: { ...get().styles, [kind]: { ...get().styles[kind], ...patch } } }),

      ensurePage: (tabId, page) => {
        const key = `${tabId}:${page}`;
        if (get().tabs.get(tabId)?.byPage.has(page) || loading.has(key)) return;
        const docId = docIdOf(tabId);
        if (docId === undefined) return;
        loading.add(key);
        void backend.listAnnotations(docId, page, 1).then((chunk) => {
          loading.delete(key);
          updateTab(tabId, (tab) => {
            if (tab.byPage.has(page)) return tab;
            const byPage = new Map(tab.byPage);
            byPage.set(page, chunk.annotations.filter((annotation) => annotation.page === page));
            return { ...tab, byPage };
          });
        });
      },
      select: (tabId, id) => {
        if (id !== null) leaveHandForSelecting();
        updateTab(tabId, (tab) => withSelection(tab, id === null ? [] : [id]));
      },
      selectMany: (tabId, ids) => {
        // 계약: 읽기 전용은 넣지 않고, 같은 쪽 안에서만(쪽이 섞이면 마지막 것의 쪽만) 고릅니다.
        const tab = get().tabs.get(tabId) ?? emptyTab();
        const found = [...new Set(ids)]
          .map((id) => findAnnotation(tab, id))
          .filter((annotation): annotation is Annotation => annotation !== undefined && !annotation.foreign);
        const page = found.at(-1)?.page;
        const picked = found.filter((annotation) => annotation.page === page).map((annotation) => annotation.id);
        if (picked.length > 0) leaveHandForSelecting();
        updateTab(tabId, (current) => withSelection(current, picked));
      },
      setEditing: (tabId, id) => {
        if (id !== null) leaveHandForSelecting();
        updateTab(tabId, (tab) => ({ ...tab, editingId: id }));
      },

      commit: (tabId, ops) => {
        if (ops.length === 0) return;
        const tab = get().tabs.get(tabId) ?? emptyTab();
        const entry = { redo: ops, undo: inverseOps(tab, ops) };
        const h = history.get(tabId) ?? { past: [], future: [] };
        h.past.push(entry);
        h.future = [];
        history.set(tabId, h);
        log.commits.push({ tabId, ops });
        applyToTab(tabId, ops);
        refreshHistory(tabId);
        // 계약: 도구 유지 모드가 아니면 주석을 만든 뒤 쉬는 도구로 돌아갑니다.
        if (ops.some((op) => op.type === 'create')) {
          const { tool, toolSticky, restTool: rest } = get();
          const next = toolAfterCreate(tool, toolSticky, rest);
          if (next !== tool) changeTool(next);
        }
      },
      undo: (tabId) => {
        const h = history.get(tabId);
        const entry = h?.past.pop();
        if (!h || !entry) return;
        h.future.push(entry);
        applyToTab(tabId, entry.undo);
        refreshHistory(tabId);
      },
      redo: (tabId) => {
        const h = history.get(tabId);
        const entry = h?.future.pop();
        if (!h || !entry) return;
        h.past.push(entry);
        applyToTab(tabId, entry.redo);
        refreshHistory(tabId);
      },

      save: async (tabId) => {
        const docId = docIdOf(tabId);
        if (docId === undefined) return false;
        // 계약: 미저장 변경이 없으면 아무것도 하지 않고 true 입니다.
        if (!get().tabs.get(tabId)?.dirty) return true;
        await backend.save(docId);
        updateTab(tabId, (tab) => ({ ...tab, dirty: false }));
        return true;
      },
      saveAs: async () => false,
    };
  });
  return { store, log };
}
