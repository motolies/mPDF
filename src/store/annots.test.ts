import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { resetViewerDouble } from '../chrome/testing/viewer-double';
import { setBackend, type AnnotOp, type Annotation, type AnnotationChunk, type Backend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import {
  ANNOT_HIGHLIGHT_MODE_PREF_KEY,
  ANNOT_STICKY_PREF_KEY,
  ANNOT_STYLES_PREF_KEY,
  DEFAULT_STYLES,
  kindsForTool,
  strokeWidthLimits,
} from './annot-styles';
import { DEFAULT_REST_TOOL, newAnnotationId, primaryKindForTool, resetAnnotStore, useAnnotStore } from './annots';
import { resetCloseGuards } from './close-guard';
import { resetDocsStore, useDocsStore } from './docs';
import { createMemoryStorage, setPrefStorage, type PrefStorage } from './prefs';

/** 시험용 주석을 만듭니다. */
function annot(id: string, page = 0, overrides: Partial<Annotation> = {}): Annotation {
  return {
    id,
    page,
    kind: 'square',
    rect: { left: 10, bottom: 10, right: 60, top: 60 },
    quads: [],
    points: [],
    style: { ...DEFAULT_STYLES.square },
    contents: '',
    textLines: [],
    modified: '2026-01-01T00:00:00Z',
    foreign: false,
    ...overrides,
  };
}

/** 대기 중인 약속들이 처리되도록 몇 번 양보합니다. */
async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

/**
 * 시험용 백엔드입니다. 목 백엔드를 바탕으로 호출을 기록하고, 파일에 저장된 주석을 직접 정할 수 있습니다.
 * `applyGate` 를 주면 applyAnnotationOps 가 그 약속이 풀릴 때까지 기다립니다.
 */
function annotBackend(options: { fileAnnotations?: Annotation[]; recoverable?: AnnotOp[] } = {}) {
  const mock = createMockBackend();
  const calls: Array<{ name: string; args: unknown[] }> = [];
  let file = options.fileAnnotations ?? [];
  const applied: AnnotOp[][] = [];
  let applyImpl: (ops: AnnotOp[]) => Promise<void> = async (ops) => {
    applied.push(ops);
  };
  const backend: Backend = {
    ...mock,
    openDocument: async (path) => ({
      ...(await mock.openDocument(path)),
      recoverableOps: options.recoverable?.length ?? 0,
    }),
    listAnnotations: async (_docId, fromPage, pageCount): Promise<AnnotationChunk> => {
      calls.push({ name: 'listAnnotations', args: [fromPage, pageCount] });
      const end = Math.min(40, fromPage + pageCount);
      return { annotations: file.filter((a) => a.page >= fromPage && a.page < end), nextPage: end < 40 ? end : null };
    },
    applyAnnotationOps: (_docId, ops) => {
      calls.push({ name: 'applyAnnotationOps', args: [ops] });
      return applyImpl(ops);
    },
    takeRecoveredOps: async () => {
      calls.push({ name: 'takeRecoveredOps', args: [] });
      return { ops: options.recoverable ?? [], docState: null };
    },
    discardRecoveredOps: async () => {
      calls.push({ name: 'discardRecoveredOps', args: [] });
    },
    save: async () => {
      calls.push({ name: 'save', args: [] });
      return { fileSize: 1234, mode: 'incremental', appliedOps: 0 };
    },
    saveAs: async (docId, path) => {
      calls.push({ name: 'saveAs', args: [path] });
      return { docId, path, pageCount: 40, fileSize: 999, recoverableOps: 0 };
    },
    pickSavePath: async (name) => `/saved/${name.replace('.pdf', '-사본.pdf')}`,
  };
  return {
    backend,
    calls,
    applied,
    names: () => calls.map((call) => call.name),
    setFile: (next: Annotation[]) => {
      file = next;
    },
    setApply: (impl: (ops: AnnotOp[]) => Promise<void>) => {
      applyImpl = impl;
    },
  };
}

/** 문서를 열고 탭 id 를 돌려줍니다. */
async function openTab(path = '/a.pdf'): Promise<string> {
  const tabId = await useDocsStore.getState().openPath(path);
  if (!tabId) throw new Error('탭을 열지 못했습니다');
  return tabId;
}

/** 탭의 한 쪽 주석 id 목록입니다. */
function idsOn(tabId: string, page: number): string[] | undefined {
  return useAnnotStore.getState().tabs.get(tabId)?.byPage.get(page)?.map((a) => a.id);
}

/** 탭 상태입니다. */
function tabState(tabId: string) {
  const state = useAnnotStore.getState().tabs.get(tabId);
  if (!state) throw new Error('탭 상태가 없습니다');
  return state;
}

let storage: PrefStorage;

beforeEach(() => {
  storage = createMemoryStorage();
  setPrefStorage(storage);
  resetDocsStore();
  resetCloseGuards();
  resetViewerDouble();
  resetAnnotStore();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setBackend(null);
  setPrefStorage(null);
});

describe('쪽 지연 읽기와 미저장 연산 겹치기', () => {
  it('쪽을 한 번만 읽고, 읽는 중 중복 요청은 거릅니다', async () => {
    const { backend, calls } = annotBackend({ fileAnnotations: [annot('f1', 3), annot('f2', 4)] });
    setBackend(backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();

    store.ensurePage(tabId, 3);
    store.ensurePage(tabId, 3);
    await flush();
    store.ensurePage(tabId, 3);

    expect(calls.filter((call) => call.name === 'listAnnotations')).toEqual([{ name: 'listAnnotations', args: [3, 1] }]);
    expect(idsOn(tabId, 3)).toEqual(['f1']);
    expect(idsOn(tabId, 4)).toBeUndefined();
  });

  it('개별 쪽 응답보다 전체 목록이 먼저 오면 미저장 변경까지 포함해 목록을 완성합니다', async () => {
    const { backend } = annotBackend({ fileAnnotations: [annot('saved', 3)] });
    const list = backend.listAnnotations;
    let finish!: (chunk: AnnotationChunk) => void;
    backend.listAnnotations = (...args) => args[2] === 1 ? new Promise((resolve) => { finish = resolve; }) : list(...args);
    setBackend(backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 3);
    store.commit(tabId, [{ type: 'create', annotation: annot('pending', 3) }]);
    await store.loadAllAnnotations(tabId);
    expect(useAnnotStore.getState().listings.get(tabId)?.status).toBe('done');
    expect(idsOn(tabId, 3)).toEqual(['saved', 'pending']);
    const snapshot = tabState(tabId).byPage;
    finish({ annotations: [], nextPage: null });
    await flush();
    expect(tabState(tabId).byPage).toBe(snapshot);
  });

  it('아직 읽지 않은 쪽에 대한 미저장 연산은 그 쪽을 읽을 때 겹칩니다', async () => {
    const { backend } = annotBackend({ fileAnnotations: [annot('f1', 2)] });
    setBackend(backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 2);
    await flush();

    // 2쪽 주석을 지우고 5쪽(아직 안 읽음)에 새로 만듭니다.
    store.commit(tabId, [
      { type: 'delete', id: 'f1', page: 2 },
      { type: 'create', annotation: annot('n5', 5) },
    ]);
    expect(idsOn(tabId, 2)).toEqual([]);
    expect(idsOn(tabId, 5)).toBeUndefined();

    store.ensurePage(tabId, 5);
    await flush();
    expect(idsOn(tabId, 5)).toEqual(['n5']);
  });

  it('쪽을 읽는 사이 저장이 끝나면 저장 전 파일을 읽었을 수 있으므로 다시 읽습니다', async () => {
    const env = annotBackend();
    let releaseList: () => void = () => {};
    const originalList = env.backend.listAnnotations;
    let gate = false;
    env.backend.listAnnotations = async (...args) => {
      if (gate) await new Promise<void>((resolve) => (releaseList = resolve));
      return originalList(...args);
    };
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    store.commit(tabId, [{ type: 'create', annotation: annot('x', 7) }]);
    await flush();

    gate = true;
    store.ensurePage(tabId, 7); // 저장 전 파일(빈 7쪽)을 읽는 중
    await store.save(tabId);
    gate = false;
    env.setFile([annot('x', 7)]); // 저장된 파일에는 x 가 있음
    releaseList();
    await flush(20);

    expect(idsOn(tabId, 7)).toEqual(['x']);
    expect(env.calls.filter((call) => call.name === 'listAnnotations' && call.args[0] === 7)).toHaveLength(2);
  });
});

describe('commit·실행 취소·다시 실행', () => {
  it('create/update/delete 를 되돌리고 다시 실행하면 처음 상태와 같아집니다', async () => {
    const { backend } = annotBackend({ fileAnnotations: [annot('a', 0), annot('b', 0)] });
    setBackend(backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    const initial = tabState(tabId).byPage.get(0);

    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0) }]);
    store.commit(tabId, [{ type: 'update', annotation: annot('a', 0, { contents: '수정' }) }]);
    store.commit(tabId, [{ type: 'delete', id: 'b', page: 0 }]);
    const edited = tabState(tabId).byPage.get(0);
    expect(edited?.map((a) => a.id)).toEqual(['a', 'c']);
    expect(edited?.[0]?.contents).toBe('수정');

    store.undo(tabId);
    store.undo(tabId);
    store.undo(tabId);
    expect(tabState(tabId).byPage.get(0)?.map((a) => [a.id, a.contents])).toEqual(initial?.map((a) => [a.id, a.contents]));
    expect(tabState(tabId)).toMatchObject({ canUndo: false, canRedo: true, dirty: false });

    store.redo(tabId);
    store.redo(tabId);
    store.redo(tabId);
    expect(tabState(tabId).byPage.get(0)).toEqual(edited);
    expect(tabState(tabId)).toMatchObject({ canUndo: true, canRedo: false, dirty: true });
  });

  it('실행 취소는 되돌리는 연산을 새 연산으로 코어에 보냅니다', async () => {
    const env = annotBackend();
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();

    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0) }]);
    store.undo(tabId);
    store.redo(tabId);
    await flush(20);

    expect(env.applied.map((ops) => ops.map((op) => op.type))).toEqual([['create'], ['delete'], ['create']]);
  });

  it('새 commit 은 다시 실행 기록을 비웁니다', async () => {
    setBackend(annotBackend().backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0) }]);
    store.undo(tabId);
    expect(tabState(tabId).canRedo).toBe(true);

    store.commit(tabId, [{ type: 'create', annotation: annot('d', 0) }]);
    expect(tabState(tabId).canRedo).toBe(false);
    store.redo(tabId);
    expect(idsOn(tabId, 0)).toEqual(['d']);
  });

  it('읽기 전용(foreign) 주석을 바꾸는 연산은 무시하고 기록·전송하지 않습니다', async () => {
    const env = annotBackend({ fileAnnotations: [annot('theirs', 0, { foreign: true })] });
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();

    store.commit(tabId, [{ type: 'update', annotation: annot('theirs', 0, { contents: '수정 시도' }) }]);
    store.commit(tabId, [{ type: 'delete', id: 'theirs', page: 0 }]);
    store.select(tabId, 'theirs');
    store.deleteSelected(tabId);
    await flush();

    expect(idsOn(tabId, 0)).toEqual(['theirs']);
    expect(tabState(tabId)).toMatchObject({ canUndo: false, dirty: false });
    expect(env.applied).toEqual([]);
  });

  it('modified 는 commit 때 채우고, 선택한 주석이 지워지면 선택을 풉니다', async () => {
    setBackend(annotBackend().backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0, { modified: '' }) }]);
    const created = tabState(tabId).byPage.get(0)?.find((a) => a.id === 'c');
    expect(Date.parse(created?.modified ?? '')).not.toBeNaN();

    store.select(tabId, 'c');
    store.deleteSelected(tabId);
    expect(tabState(tabId).selectedId).toBeNull();
    store.undo(tabId);
    expect(idsOn(tabId, 0)).toContain('c');
  });

  it('아직 commit 하지 않은 초안을 편집 중이면 다른 commit 이 와도 편집을 끝내지 않고, 편집 중이던 주석이 지워지면 끝냅니다', async () => {
    setBackend(annotBackend({ fileAnnotations: [annot('a', 0)] }).backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();

    store.setEditing(tabId, 'draft-text-box');
    store.commit(tabId, [{ type: 'create', annotation: annot('other', 0) }]);
    expect(tabState(tabId).editingId).toBe('draft-text-box');

    store.setEditing(tabId, 'a');
    store.commit(tabId, [{ type: 'delete', id: 'a', page: 0 }]);
    expect(tabState(tabId).editingId).toBeNull();
  });

  it('도구 유지 모드가 아니면 주석을 만든 뒤 쉬는 도구로 돌아가고, 유지 모드면 그대로입니다', async () => {
    setBackend(annotBackend().backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();

    store.setTool('square');
    store.commit(tabId, [{ type: 'create', annotation: annot(newAnnotationId(), 0) }]);
    expect(useAnnotStore.getState().tool).toBe('hand');

    store.setRestTool('select');
    store.setTool('square');
    store.commit(tabId, [{ type: 'create', annotation: annot(newAnnotationId(), 0) }]);
    expect(useAnnotStore.getState().tool).toBe('select');

    store.setToolSticky(true);
    store.setTool('square');
    store.commit(tabId, [{ type: 'create', annotation: annot(newAnnotationId(), 0) }]);
    expect(useAnnotStore.getState().tool).toBe('square');
  });

  it('미리보기 뒤 commit 하면 미리보기 전 모습으로 돌아가는 한 단계가 되고, 코어에는 최종값만 갑니다', async () => {
    const env = annotBackend({ fileAnnotations: [annot('a', 0)] });
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    const original = tabState(tabId).byPage.get(0)?.[0];

    for (const opacity of [0.9, 0.7, 0.5]) {
      store.previewAnnotation(tabId, annot('a', 0, { style: { ...DEFAULT_STYLES.square, opacity } }));
    }
    expect(tabState(tabId).byPage.get(0)?.[0]?.style.opacity).toBe(0.5);
    expect(env.applied).toEqual([]);

    store.commit(tabId, [{ type: 'update', annotation: annot('a', 0, { style: { ...DEFAULT_STYLES.square, opacity: 0.5 } }) }]);
    await flush();
    expect(env.applied).toHaveLength(1);
    store.undo(tabId);
    expect(tabState(tabId).byPage.get(0)?.[0]).toEqual(original);
    expect(tabState(tabId).canUndo).toBe(false);
  });
});

describe('여러 선택', () => {
  /** 0쪽에 a·b·c, 1쪽에 d, 0쪽에 남의 주석 theirs 가 있는 탭을 엽니다. */
  async function openWithAnnotations() {
    const env = annotBackend({
      fileAnnotations: [annot('a', 0), annot('b', 0), annot('c', 0), annot('d', 1), annot('theirs', 0, { foreign: true })],
    });
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    store.ensurePage(tabId, 1);
    await flush();
    return { env, tabId, store };
  }

  it('selectMany 는 읽기 전용·모르는 id·중복을 빼고, selectedId 는 마지막 원소입니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.selectMany(tabId, ['a', 'theirs', 'nope', 'b', 'a']);
    expect(tabState(tabId)).toMatchObject({ selectedIds: ['a', 'b'], selectedId: 'b' });
    expect(store.selectedAnnotations(tabId).map((a) => a.id)).toEqual(['a', 'b']);
    expect(store.selectedAnnotation(tabId)?.id).toBe('b');

    store.selectMany(tabId, []);
    expect(tabState(tabId)).toMatchObject({ selectedIds: [], selectedId: null });
  });

  it('쪽이 섞이면 마지막 것의 쪽만 남기고, select 는 하나로 바꿉니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.selectMany(tabId, ['a', 'b', 'd']);
    expect(tabState(tabId).selectedIds).toEqual(['d']);

    store.selectMany(tabId, ['a', 'b']);
    store.select(tabId, 'c');
    expect(tabState(tabId)).toMatchObject({ selectedIds: ['c'], selectedId: 'c' });
    store.select(tabId, 'theirs');
    expect(tabState(tabId)).toMatchObject({ selectedIds: ['theirs'], selectedId: 'theirs' });
    store.select(tabId, null);
    expect(tabState(tabId)).toMatchObject({ selectedIds: [], selectedId: null });
  });

  it('deleteSelected 는 고른 것을 한 번에 지워 실행 취소 한 단계가 되고, 되돌려도 선택은 비어 있습니다', async () => {
    const { env, tabId, store } = await openWithAnnotations();
    store.selectMany(tabId, ['a', 'c']);
    store.deleteSelected(tabId);
    await flush();

    expect(idsOn(tabId, 0)).toEqual(['b', 'theirs']);
    expect(tabState(tabId)).toMatchObject({ selectedIds: [], selectedId: null });
    expect(env.applied).toHaveLength(1);
    expect(env.applied[0]?.map((op) => op.type)).toEqual(['delete', 'delete']);

    store.undo(tabId);
    expect(idsOn(tabId, 0)?.sort()).toEqual(['a', 'b', 'c', 'theirs']);
    expect(tabState(tabId).canUndo).toBe(false);
  });

  it('여러 선택 중 일부가 지워지면 그것만 선택에서 빠지고 selectedId 를 다시 맞춥니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.selectMany(tabId, ['a', 'b', 'c']);
    store.commit(tabId, [{ type: 'delete', id: 'c', page: 0 }]);
    expect(tabState(tabId)).toMatchObject({ selectedIds: ['a', 'b'], selectedId: 'b' });
    // 선택과 무관한 주석이 바뀌면 선택 배열을 그대로 둡니다.
    const before = tabState(tabId).selectedIds;
    store.commit(tabId, [{ type: 'update', annotation: annot('d', 1, { contents: '메모' }) }]);
    expect(tabState(tabId).selectedIds).toBe(before);
  });

  it('restyleSelection 은 미리보기 뒤 한 번에 commit 해 실행 취소 한 단계로 모두 되돌립니다', async () => {
    const { env, tabId, store } = await openWithAnnotations();
    store.selectMany(tabId, ['a', 'b']);
    const originals = store.selectedAnnotations(tabId);

    store.restyleSelection(tabId, { strokeWidth: 5 }, true);
    store.restyleSelection(tabId, { strokeWidth: 7 }, true);
    expect(store.selectedAnnotations(tabId).map((a) => a.style.strokeWidth)).toEqual([7, 7]);
    expect(env.applied).toEqual([]);

    store.restyleSelection(tabId, { strokeWidth: 7, color: '#2f9e44' });
    await flush();
    expect(env.applied).toHaveLength(1);
    expect(store.selectedAnnotations(tabId).map((a) => [a.style.strokeWidth, a.style.color])).toEqual([
      [7, '#2f9e44'],
      [7, '#2f9e44'],
    ]);
    // 패치에 없는 항목(불투명도)은 주석마다 그대로입니다.
    expect(store.selectedAnnotations(tabId).map((a) => a.style.opacity)).toEqual(originals.map((a) => a.style.opacity));

    store.undo(tabId);
    expect(store.selectedAnnotations(tabId)).toEqual(originals);
    expect(tabState(tabId).canUndo).toBe(false);
  });

  it('선택이 바뀌면 남은 미리보기를 되돌리고, selectedAnnotations 는 같은 상태면 같은 배열입니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.selectMany(tabId, ['a', 'b']);
    store.restyleSelection(tabId, { opacity: 0.3 }, true);
    expect(store.selectedAnnotations(tabId)).toBe(store.selectedAnnotations(tabId));

    store.selectMany(tabId, ['c']);
    expect(tabState(tabId).byPage.get(0)?.filter((a) => a.style.opacity === 0.3)).toEqual([]);
    expect(store.selectedAnnotations(tabId)).toBe(store.selectedAnnotations(tabId));
  });
});

describe('탭 다시 읽기(reloadTab)', () => {
  it('저장본·쪽별 주석·선택·편집·실행 취소 기록을 버리고, 다시 읽으면 파일의 새 내용을 보여 줍니다', async () => {
    const env = annotBackend({ fileAnnotations: [annot('a', 0), annot('b', 1)] });
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    store.ensurePage(tabId, 1);
    await flush();
    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0) }]);
    expect(await store.save(tabId)).toBe(true);
    store.selectMany(tabId, ['a', 'c']);
    store.setEditing(tabId, 'c');
    expect(tabState(tabId).canUndo).toBe(true);

    // 쪽 편집(0쪽과 1쪽 순서 바꿈)으로 파일의 쪽 내용이 바뀌었습니다.
    env.setFile([annot('b', 0), annot('a', 1), annot('c', 1)]);
    store.reloadTab(tabId);
    expect(tabState(tabId)).toMatchObject({
      selectedIds: [],
      selectedId: null,
      editingId: null,
      canUndo: false,
      canRedo: false,
      dirty: false,
    });
    expect(tabState(tabId).byPage.size).toBe(0);

    store.ensurePage(tabId, 0);
    store.ensurePage(tabId, 1);
    await flush();
    expect(idsOn(tabId, 0)).toEqual(['b']);
    expect(idsOn(tabId, 1)).toEqual(['a', 'c']);
    // 옛 쪽 번호를 가리키는 실행 취소 기록은 남아 있지 않습니다.
    store.undo(tabId);
    expect(idsOn(tabId, 1)).toEqual(['a', 'c']);
  });

  it('다시 읽기 전에 시작한 쪽 읽기는 결과를 버리고 새 세대로 다시 읽습니다', async () => {
    const env = annotBackend({ fileAnnotations: [annot('old', 2)] });
    const original = env.backend.listAnnotations;
    let release: () => void = () => {};
    let hold = true;
    env.backend.listAnnotations = async (...args) => {
      const chunk = await original(...args);
      if (hold) {
        hold = false;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return chunk;
    };
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();

    store.ensurePage(tabId, 2); // 쪽 편집 전 파일을 읽는 중에 멈춥니다.
    await flush();
    env.setFile([annot('new', 2)]);
    store.reloadTab(tabId);
    release();
    await flush(20);

    expect(idsOn(tabId, 2)).toEqual(['new']);
    expect(env.calls.filter((call) => call.name === 'listAnnotations' && call.args[0] === 2)).toHaveLength(2);
  });

  it('목록 패널용 전체 읽기를 했었다면 새 파일 기준으로 다시 시작하고, 진행 중이던 옛 읽기는 그만둡니다', async () => {
    const env = annotBackend({ fileAnnotations: [annot('p1', 1), annot('p30', 30)] });
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    await store.loadAllAnnotations(tabId);
    expect(idsOn(tabId, 30)).toEqual(['p30']);

    env.setFile([annot('p1', 30), annot('p30', 1)]);
    store.reloadTab(tabId);
    expect(useAnnotStore.getState().listings.get(tabId)?.status).toBe('loading');
    await flush(20);

    expect(idsOn(tabId, 1)).toEqual(['p30']);
    expect(idsOn(tabId, 30)).toEqual(['p1']);
    expect(useAnnotStore.getState().listings.get(tabId)).toMatchObject({ status: 'done', scannedPages: 40 });
    expect(env.calls.filter((call) => call.name === 'listAnnotations' && call.args[1] === 50)).toHaveLength(2);
  });

  it('저장하지 않은 연산이 남아 있으면 경고만 남기고 아무것도 버리지 않습니다', async () => {
    const env = annotBackend({ fileAnnotations: [annot('a', 0)] });
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    store.commit(tabId, [{ type: 'create', annotation: annot('draft', 0) }]);
    store.select(tabId, 'draft');
    const before = tabState(tabId);

    store.reloadTab(tabId);

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('저장하지 않은 주석 연산 1개'));
    expect(tabState(tabId)).toBe(before);
    expect(tabState(tabId)).toMatchObject({ dirty: true, canUndo: true, selectedId: 'draft' });
    expect(idsOn(tabId, 0)).toEqual(['a', 'draft']);
  });

  it('쪽이 줄어 없어진 쪽은 옛 읽기가 끝나도 다시 읽지 않습니다', async () => {
    const env = annotBackend({ fileAnnotations: [annot('x', 35)] });
    const original = env.backend.listAnnotations;
    let release: () => void = () => {};
    let hold = true;
    env.backend.listAnnotations = async (...args) => {
      const chunk = await original(...args);
      if (hold) {
        hold = false;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return chunk;
    };
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 35);
    await flush();

    // 쪽 편집으로 10쪽만 남은 문서가 되었습니다(크롬이 탭 문서를 바꾼 뒤 reloadTab 을 부름).
    const tab = useDocsStore.getState().tabs[0]!;
    useDocsStore.setState({ tabs: [{ ...tab, doc: { ...tab.doc, pageCount: 10 }, pageSizes: tab.pageSizes.slice(0, 10) }] });
    store.reloadTab(tabId);
    release();
    await flush(20);

    expect(idsOn(tabId, 35)).toBeUndefined();
    expect(env.calls.filter((call) => call.name === 'listAnnotations' && call.args[0] === 35)).toHaveLength(1);
  });
});

describe('지우개 도구', () => {
  it('주석 종류가 아니므로 만드는 종류·대표 종류가 없습니다', () => {
    expect(kindsForTool('eraser', 'free')).toEqual([]);
    expect(primaryKindForTool('eraser')).toBeNull();
  });

  it('지우개로 지워도(create 가 없음) 도구 유지 모드와 무관하게 지우개가 남습니다', async () => {
    setBackend(annotBackend({ fileAnnotations: [annot('a', 0)] }).backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    store.setToolSticky(false);
    store.setTool('eraser');
    store.commit(tabId, [{ type: 'delete', id: 'a', page: 0 }]);
    expect(useAnnotStore.getState().tool).toBe('eraser');
  });
});

describe('손 도구와 쉬는 도구', () => {
  /** 주석이 있는 문서를 열고 0·1쪽을 읽습니다. 't' 는 텍스트 상자, 'theirs' 는 읽기 전용입니다. */
  async function openWithAnnotations(path = '/a.pdf') {
    const env = annotBackend({
      fileAnnotations: [annot('a', 0), annot('b', 0), annot('t', 0, { kind: 'freeText' }), annot('d', 1), annot('theirs', 0, { foreign: true })],
    });
    setBackend(env.backend);
    const tabId = await openTab(path);
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    store.ensurePage(tabId, 1);
    await flush();
    return { env, tabId, store };
  }

  /** 지금 도구입니다(스토어 스냅숏은 도구가 바뀌어도 그대로이므로 매번 새로 읽음). */
  const tool = () => useAnnotStore.getState().tool;

  it('시작 도구와 쉬는 도구는 손 도구이고, 손 도구는 만드는 종류가 없습니다', () => {
    expect(DEFAULT_REST_TOOL).toBe('hand');
    expect(useAnnotStore.getState()).toMatchObject({ tool: 'hand', restTool: 'hand' });
    expect(kindsForTool('hand', 'free')).toEqual([]);
    expect(primaryKindForTool('hand')).toBeNull();
  });

  it('손 도구로 바꾸면 모든 탭의 선택·편집 대상을 풀고, 기록하지 않은 미리보기를 되돌립니다', async () => {
    const { env, tabId, store } = await openWithAnnotations();
    const other = await openTab('/b.pdf');
    store.ensurePage(other, 0);
    await flush();

    store.selectMany(tabId, ['a', 'b']);
    store.restyleSelection(tabId, { strokeWidth: 9 }, true);
    store.select(other, 'a');
    store.setEditing(other, 't');
    expect(tool()).toBe('select');
    expect(tabState(tabId).byPage.get(0)?.find((a) => a.id === 'a')?.style.strokeWidth).toBe(9);

    store.setTool('hand');
    expect(tool()).toBe('hand');
    for (const id of [tabId, other]) {
      expect(tabState(id)).toMatchObject({ selectedIds: [], selectedId: null, editingId: null });
    }
    expect(tabState(tabId).byPage.get(0)?.find((a) => a.id === 'a')?.style.strokeWidth).toBe(DEFAULT_STYLES.square.strokeWidth);
    await flush();
    expect(env.applied).toEqual([]);
    expect(tabState(tabId).canUndo).toBe(false);
  });

  it('이미 손 도구이고 풀 것이 없으면 손 도구로 다시 바꿔도 구독자에게 알리지 않습니다', () => {
    const listener = vi.fn();
    const off = useAnnotStore.subscribe(listener);
    useAnnotStore.getState().setTool('hand');
    off();
    expect(listener).not.toHaveBeenCalled();
  });

  it('목록 탐색은 편집 선택을 풀고 현재 도구와 변경 이력을 유지합니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    const note = [...tabState(tabId).byPage.values()].flat().find((a) => a.id === 'theirs')!;
    for (const current of ['hand', 'extract', 'select', 'note'] as const) {
      store.setTool(current);
      if (current === 'select') store.selectMany(tabId, ['a', 'b']);
      const before = tabState(tabId);
      store.locateAnnotation(tabId, note);
      expect(tool()).toBe(current);
      expect(tabState(tabId)).toMatchObject({
        listTarget: { id: note.id, page: note.page }, selectedIds: [], selectedId: null, editingId: null,
        dirty: before.dirty, canUndo: before.canUndo,
      });
    }
    store.select(tabId, 'a');
    expect(tabState(tabId).listTarget).toBeUndefined();
  });

  it('손 도구에서 주석을 고르거나 편집 대상을 정하면 선택 도구로 바뀌고, 풀기만 하면 손 도구에 머뭅니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.select(tabId, null);
    store.selectMany(tabId, []);
    // 읽기 전용·모르는 id 만 넘기면 고를 것이 없으므로 그대로입니다.
    store.selectMany(tabId, ['theirs', 'nope']);
    store.setEditing(tabId, null);
    expect(tool()).toBe('hand');

    // 명시적으로 선택하는 경로입니다.
    store.select(tabId, 'theirs');
    expect(tool()).toBe('select');
    expect(tabState(tabId).selectedId).toBe('theirs');

    store.setTool('hand');
    store.selectMany(tabId, ['a', 'b']);
    expect(tool()).toBe('select');
    expect(tabState(tabId).selectedIds).toEqual(['a', 'b']);

    store.setTool('hand');
    store.setEditing(tabId, 't');
    expect(tool()).toBe('select');
    expect(tabState(tabId).editingId).toBe('t');
  });

  it('꺼내기 도구도 주석을 건드리지 않는 도구라 바꾸면 선택·편집이 풀리고, 고르면 선택 도구로 바뀝니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    expect(kindsForTool('extract', 'free')).toEqual([]);
    expect(primaryKindForTool('extract')).toBeNull();

    store.selectMany(tabId, ['a', 'b']);
    store.restyleSelection(tabId, { strokeWidth: 9 }, true);
    store.setTool('extract');
    expect(tool()).toBe('extract');
    expect(tabState(tabId)).toMatchObject({ selectedIds: [], selectedId: null, editingId: null });
    expect(tabState(tabId).byPage.get(0)?.find((a) => a.id === 'a')?.style.strokeWidth).toBe(DEFAULT_STYLES.square.strokeWidth);

    store.select(tabId, null);
    expect(tool()).toBe('extract');
    store.select(tabId, 'a');
    expect(tool()).toBe('select');
    expect(tabState(tabId).selectedId).toBe('a');

    store.setTool('extract');
    store.setEditing(tabId, 't');
    expect(tool()).toBe('select');
    expect(tabState(tabId).editingId).toBe('t');
  });

  it('손 도구가 아닌 도구에서는 고르기가 도구를 바꾸지 않습니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.setTool('square');
    store.select(tabId, 'a');
    store.selectMany(tabId, ['a', 'b']);
    store.setEditing(tabId, 't');
    expect(tool()).toBe('square');
  });

  it('쉬는 도구가 손이면 주석을 만든 뒤 손 도구로 돌아가며 선택이 풀립니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.setTool('square');
    store.select(tabId, 'a');
    store.commit(tabId, [{ type: 'create', annotation: annot('new', 0) }]);
    expect(tool()).toBe('hand');
    expect(tabState(tabId)).toMatchObject({ selectedIds: [], selectedId: null });
    expect(idsOn(tabId, 0)).toContain('new');
  });

  it('손·선택 도구에서 들어온 create 는 도구를 바꾸지 않습니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.commit(tabId, [{ type: 'create', annotation: annot('x', 0) }]);
    expect(tool()).toBe('hand');
    store.setTool('select');
    store.commit(tabId, [{ type: 'create', annotation: annot('y', 0) }]);
    expect(tool()).toBe('select');
  });

  it('setRestTool 은 지금 도구가 예전 쉬는 도구일 때만 지금 도구도 바꿉니다', async () => {
    const { tabId, store } = await openWithAnnotations();
    store.setRestTool('select');
    expect(useAnnotStore.getState()).toMatchObject({ tool: 'select', restTool: 'select' });

    // 선택 도구에서 쉬는 도구를 손으로 바꾸면 손 도구가 되어 선택이 풀립니다.
    store.select(tabId, 'a');
    store.setRestTool('hand');
    expect(useAnnotStore.getState()).toMatchObject({ tool: 'hand', restTool: 'hand' });
    expect(tabState(tabId).selectedId).toBeNull();

    // 그리기 도구를 쓰는 중이면 쉬는 도구만 바뀝니다.
    store.setTool('square');
    store.setRestTool('select');
    expect(useAnnotStore.getState()).toMatchObject({ tool: 'square', restTool: 'select' });
  });

  it('resetAnnotStore 는 쉬는 도구와 도구를 기본값으로 되돌립니다', () => {
    useAnnotStore.getState().setRestTool('select');
    useAnnotStore.getState().setTool('ink');
    resetAnnotStore();
    expect(useAnnotStore.getState()).toMatchObject({ tool: 'hand', restTool: 'hand' });
  });
});

describe('저장 시점과 dirty', () => {
  it('저장 후 실행 취소하면 다시 dirty, 다시 실행하면 해제되고, 새 commit 뒤에는 저장 시점으로 돌아갈 수 없습니다', async () => {
    setBackend(annotBackend().backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();

    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0) }]);
    expect(tabState(tabId).dirty).toBe(true);
    expect(useDocsStore.getState().tabs[0]?.dirty).toBe(true);

    expect(await store.save(tabId)).toBe(true);
    expect(tabState(tabId).dirty).toBe(false);
    expect(useDocsStore.getState().tabs[0]?.dirty).toBe(false);
    expect(tabState(tabId).canUndo).toBe(true);

    store.undo(tabId);
    expect(tabState(tabId).dirty).toBe(true);
    store.redo(tabId);
    expect(tabState(tabId).dirty).toBe(false);

    store.undo(tabId);
    store.commit(tabId, [{ type: 'create', annotation: annot('d', 0) }]);
    expect(tabState(tabId).dirty).toBe(true);
    store.undo(tabId);
    expect(tabState(tabId).dirty).toBe(true);
  });

  it('저장하면 탭 문서의 파일 크기를 갱신하고, 바뀐 것이 없으면 저장을 부르지 않습니다', async () => {
    const env = annotBackend();
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();

    expect(await store.save(tabId)).toBe(true);
    expect(env.names()).not.toContain('save');

    store.ensurePage(tabId, 0);
    await flush();
    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0) }]);
    await store.save(tabId);
    expect(useDocsStore.getState().tabs[0]?.doc.fileSize).toBe(1234);
  });

  it('저장 중에 다시 저장하면 진행 중인 저장을 함께 씁니다', async () => {
    const env = annotBackend();
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0) }]);

    const first = store.save(tabId);
    const second = store.save(tabId);
    expect(tabState(tabId).saving).toBe(true);
    expect(second).toBe(first);
    await first;
    expect(env.names().filter((name) => name === 'save')).toHaveLength(1);
    expect(tabState(tabId).saving).toBe(false);
  });

  it('다른 이름으로 저장하면 탭의 문서·제목과 최근 파일을 바꿉니다', async () => {
    const env = annotBackend();
    setBackend(env.backend);
    const tabId = await openTab('/docs/원본.pdf');
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();
    store.commit(tabId, [{ type: 'create', annotation: annot('c', 0) }]);

    expect(await store.saveAs(tabId)).toBe(true);

    const tab = useDocsStore.getState().tabs[0];
    expect(tab?.doc.path).toBe('/saved/원본-사본.pdf');
    expect(tab?.title).toBe('원본-사본.pdf');
    expect(tab?.dirty).toBe(false);
    // 목 백엔드는 같은 밀리초의 기록 순서를 보장하지 않으므로 포함 여부만 봅니다.
    expect(useDocsStore.getState().recentFiles.map((recent) => recent.path)).toContain('/saved/원본-사본.pdf');
  });

  it('저장 대화상자를 취소하면 false 이고 아무것도 바꾸지 않습니다', async () => {
    const env = annotBackend();
    env.backend.pickSavePath = async () => null;
    setBackend(env.backend);
    const tabId = await openTab();
    expect(await useAnnotStore.getState().saveAs(tabId)).toBe(false);
    expect(env.names()).not.toContain('saveAs');
  });
});

describe('연산 전송 순서와 실패 처리', () => {
  it('앞 전송이 끝나야 다음 전송을 보냅니다', async () => {
    const env = annotBackend();
    const releases: Array<() => void> = [];
    env.setApply(
      (ops) =>
        new Promise<void>((resolve) => {
          env.applied.push(ops);
          releases.push(resolve);
        }),
    );
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await flush();

    store.commit(tabId, [{ type: 'create', annotation: annot('1', 0) }]);
    store.commit(tabId, [{ type: 'create', annotation: annot('2', 0) }]);
    store.commit(tabId, [{ type: 'create', annotation: annot('3', 0) }]);
    await flush();
    expect(env.applied).toHaveLength(1);

    releases[0]?.();
    await flush();
    expect(env.applied).toHaveLength(2);
    releases[1]?.();
    await flush();
    releases[2]?.();
    await flush();
    expect(env.applied.map((ops) => (ops[0]?.type === 'create' ? ops[0].annotation.id : ''))).toEqual(['1', '2', '3']);
  });

  it('전송이 실패하면 알림을 띄우고 그 묶음부터 순서대로 다시 보내며, 보내지 못한 동안 저장은 실패하고 dirty 를 유지합니다', async () => {
    vi.useFakeTimers();
    const env = annotBackend();
    let failing = true;
    env.setApply(async (ops) => {
      if (failing) throw new Error('코어 응답 없음');
      env.applied.push(ops);
    });
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 0);
    await vi.advanceTimersByTimeAsync(0);

    store.commit(tabId, [{ type: 'create', annotation: annot('1', 0) }]);
    store.commit(tabId, [{ type: 'create', annotation: annot('2', 0) }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(useDocsStore.getState().notices[0]?.message).toContain('주석 변경을 임시 보관하지 못했습니다');

    expect(await store.save(tabId)).toBe(false);
    expect(env.names()).not.toContain('save');
    expect(tabState(tabId).dirty).toBe(true);

    // 저장 시도가 예약된 재시도를 바로 다시 보냈고 또 실패했으므로, 다음 재시도는 3초 뒤입니다.
    failing = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(env.applied.map((ops) => (ops[0]?.type === 'create' ? ops[0].annotation.id : ''))).toEqual(['1', '2']);
    expect(await store.save(tabId)).toBe(true);
    expect(tabState(tabId).dirty).toBe(false);
  });
});

describe('복구', () => {
  const recovered: AnnotOp[] = [{ type: 'create', annotation: annot('rec', 0) }];

  it('남은 연산이 있는 문서를 열면 복구를 묻고, 되살리면 다시 보내지 않고 화면에 겹쳐 dirty 로 둡니다', async () => {
    const env = annotBackend({ recoverable: recovered });
    setBackend(env.backend);
    const tabId = await openTab();
    expect(useAnnotStore.getState().recovery).toEqual([{ tabId, title: 'a.pdf', count: 1 }]);
    useAnnotStore.getState().ensurePage(tabId, 0);
    await flush();

    await useAnnotStore.getState().resolveRecovery(tabId, true);
    await flush();

    expect(useAnnotStore.getState().recovery).toEqual([]);
    expect(idsOn(tabId, 0)).toContain('rec');
    expect(tabState(tabId).dirty).toBe(true);
    expect(env.names()).toContain('takeRecoveredOps');
    expect(env.applied).toEqual([]);

    expect(await useAnnotStore.getState().save(tabId)).toBe(true);
    expect(tabState(tabId).dirty).toBe(false);
  });

  it('되살리지 않으면 남은 연산을 버립니다', async () => {
    const env = annotBackend({ recoverable: recovered });
    setBackend(env.backend);
    const tabId = await openTab();

    await useAnnotStore.getState().resolveRecovery(tabId, false);

    expect(env.names()).toContain('discardRecoveredOps');
    expect(env.names()).not.toContain('takeRecoveredOps');
    expect(tabState(tabId).dirty).toBe(false);
  });
});

describe('모양 기억과 탭 정리', () => {
  it('종류별 모양과 도구 유지 모드를 저장소에 기억하고 다시 읽습니다', () => {
    const store = useAnnotStore.getState();
    store.setStyle('square', { color: '#2f9e44', strokeWidth: 4 });
    store.setToolSticky(true);

    expect(JSON.parse(storage.getItem(ANNOT_STYLES_PREF_KEY) ?? '{}').square).toMatchObject({ color: '#2f9e44', strokeWidth: 4 });
    expect(storage.getItem(ANNOT_STICKY_PREF_KEY)).toBe('true');

    resetAnnotStore();
    expect(useAnnotStore.getState().styles.square).toMatchObject({ color: '#2f9e44', strokeWidth: 4 });
    expect(useAnnotStore.getState().styles.highlight).toEqual(DEFAULT_STYLES.highlight);
    expect(useAnnotStore.getState().toolSticky).toBe(true);
  });

  it('기존 글자색을 유지하고 새 상자는 흰 배경으로 시작하며 직접 고른 투명 배경은 기억합니다', () => {
    storage.setItem(ANNOT_STYLES_PREF_KEY, JSON.stringify({ freeText: { color: '#e03131', fillColor: null } }));
    resetAnnotStore();
    expect(useAnnotStore.getState().styles.freeText).toMatchObject({ color: '#e03131', fillColor: '#ffffff' });
    useAnnotStore.getState().setStyle('freeText', { fillColor: null });
    resetAnnotStore();
    expect(useAnnotStore.getState().styles.freeText.fillColor).toBeNull();
  });

  it('틀린 기억 값은 기본값으로 대신합니다', () => {
    storage.setItem(ANNOT_STYLES_PREF_KEY, JSON.stringify({ square: { color: 'red', opacity: 5, strokeWidth: 'x' } }));
    resetAnnotStore();
    expect(useAnnotStore.getState().styles.square).toEqual({ ...DEFAULT_STYLES.square, opacity: 1 });
  });

  it('형광펜 방식은 자유롭게가 기본이고, 바꾸면 기억하며, 틀린 값은 기본값으로 대신합니다', () => {
    expect(useAnnotStore.getState().highlightMode).toBe('free');
    expect(primaryKindForTool('highlight')).toBe('marker');

    useAnnotStore.getState().setHighlightMode('text');
    expect(storage.getItem(ANNOT_HIGHLIGHT_MODE_PREF_KEY)).toBe('"text"');
    resetAnnotStore();
    expect(useAnnotStore.getState().highlightMode).toBe('text');
    expect(primaryKindForTool('highlight')).toBe('highlight');

    storage.setItem(ANNOT_HIGHLIGHT_MODE_PREF_KEY, '"brush"');
    resetAnnotStore();
    expect(useAnnotStore.getState().highlightMode).toBe('free');
  });

  it('형광펜 도구가 만드는 종류는 방식을 따르고, 다른 도구는 그대로입니다', () => {
    expect(kindsForTool('highlight', 'free')).toEqual(['marker']);
    expect(kindsForTool('highlight', 'text')).toEqual(['highlight', 'areaHighlight']);
    expect(kindsForTool('ink', 'free')).toEqual(['ink']);
  });

  it('자유 형광펜의 굵기는 4~30pt, 나머지는 12pt 까지이고 다시 읽어도 유지합니다', () => {
    expect(DEFAULT_STYLES.marker).toMatchObject({ color: '#ffd400', opacity: 0.4, strokeWidth: 12 });
    const store = useAnnotStore.getState();
    store.setStyle('marker', { strokeWidth: 20 });
    store.setStyle('ink', { strokeWidth: 20 });
    resetAnnotStore();
    expect(useAnnotStore.getState().styles.marker.strokeWidth).toBe(20);
    expect(useAnnotStore.getState().styles.ink.strokeWidth).toBe(12);
    store.setStyle('marker', { strokeWidth: 99 });
    expect(useAnnotStore.getState().styles.marker.strokeWidth).toBe(30);
    store.setStyle('marker', { strokeWidth: 1 });
    expect(useAnnotStore.getState().styles.marker.strokeWidth).toBe(4);
    // 선이 없는 텍스트 상자의 0 은 그대로 둡니다.
    expect(useAnnotStore.getState().styles.freeText.strokeWidth).toBe(0);
  });

  it('여러 종류를 함께 고르면 굵기 입력 범위는 교집합입니다', () => {
    expect(strokeWidthLimits(['marker'])).toEqual({ min: 4, max: 30 });
    expect(strokeWidthLimits(['ink'])).toEqual({ min: 0.5, max: 12 });
    expect(strokeWidthLimits(['ink', 'marker'])).toEqual({ min: 4, max: 12 });
  });

  it('주석 검색과 발췌 조건은 문서별로 유지하고 탭을 닫으면 지웁니다', async () => {
    setBackend(annotBackend().backend);
    const first = await openTab();
    const filter = { query: '단원 2', colors: new Set(['#ffd400']), kinds: new Set(['note'] as const) };
    useAnnotStore.getState().setListFilter(first, filter);
    const second = await openTab('/b.pdf');
    expect(useAnnotStore.getState().listFilters.has(second)).toBe(false);
    useDocsStore.getState().activateTab(first);
    expect(useAnnotStore.getState().listFilters.get(first)).toEqual(filter);
    expect(useDocsStore.getState().tabs.find((tab) => tab.id === first)?.dirty).toBe(false);
    await useDocsStore.getState().closeTab(first);
    expect(useAnnotStore.getState().listFilters.has(first)).toBe(false);
  });

  it('탭이 닫히면 그 탭의 주석 상태를 지웁니다', async () => {
    setBackend(annotBackend().backend);
    const tabId = await openTab();
    expect(useAnnotStore.getState().tabs.has(tabId)).toBe(true);
    await useDocsStore.getState().closeTab(tabId);
    expect(useAnnotStore.getState().tabs.has(tabId)).toBe(false);
  });

  it('newAnnotationId 는 UUID 형식입니다', () => {
    expect(newAnnotationId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('목록 패널용 전체 읽기', () => {
  it('묶음 단위로 이어 읽어 모든 쪽을 채우고, 이미 읽은 쪽은 덮어쓰지 않습니다', async () => {
    const env = annotBackend({ fileAnnotations: [annot('p1', 1), annot('p30', 30)] });
    setBackend(env.backend);
    const tabId = await openTab();
    const store = useAnnotStore.getState();
    store.ensurePage(tabId, 1);
    await flush();
    store.commit(tabId, [{ type: 'delete', id: 'p1', page: 1 }]);

    await store.loadAllAnnotations(tabId);

    expect(env.calls.filter((call) => call.name === 'listAnnotations' && call.args[1] === 50)).toHaveLength(1);
    expect(tabState(tabId).byPage.size).toBe(40);
    expect(idsOn(tabId, 1)).toEqual([]);
    expect(idsOn(tabId, 30)).toEqual(['p30']);
    expect(useAnnotStore.getState().listings.get(tabId)).toMatchObject({ status: 'done', scannedPages: 40 });
  });
});
