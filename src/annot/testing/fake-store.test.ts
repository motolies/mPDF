import { describe, expect, it } from 'vitest';

import type { Annotation } from '../../ipc';
import { createMockBackend } from '../../ipc/mock';
import { createFakeAnnotStore } from './fake-store';

/** 테스트용 사각형 주석입니다. */
function square(id: string, page = 0, foreign = false): Annotation {
  return {
    id,
    page,
    kind: 'square',
    rect: { left: 0, bottom: 0, right: 10, top: 10 },
    quads: [],
    points: [],
    style: { color: '#000000', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 12 },
    contents: '',
    textLines: [],
    modified: '',
    foreign,
  };
}

describe('주석 스토어 대역', () => {
  it('commit 한 번이 실행 취소 한 단계이고 다시 실행으로 되돌아옵니다', () => {
    const { store, log } = createFakeAnnotStore(createMockBackend(), () => 1);
    const api = store.getState();
    api.commit('t', [{ type: 'create', annotation: square('a') }]);
    api.commit('t', [{ type: 'update', annotation: { ...square('a'), rect: { left: 5, bottom: 5, right: 20, top: 20 } } }]);
    expect(store.getState().tabs.get('t')?.byPage.get(0)?.[0]?.rect.left).toBe(5);
    store.getState().undo('t');
    expect(store.getState().tabs.get('t')?.byPage.get(0)?.[0]?.rect.left).toBe(0);
    store.getState().undo('t');
    expect(store.getState().tabs.get('t')?.byPage.get(0)).toEqual([]);
    expect(store.getState().tabs.get('t')).toMatchObject({ canUndo: false, canRedo: true, dirty: true });
    store.getState().redo('t');
    expect(store.getState().tabs.get('t')?.byPage.get(0)).toHaveLength(1);
    expect(log.commits).toHaveLength(2);
  });

  it('남의 주석을 바꾸거나 지우는 연산은 무시하고, 바뀐 쪽만 새 배열이 됩니다', () => {
    const { store } = createFakeAnnotStore(createMockBackend(), () => 1);
    store.getState().commit('t', [
      { type: 'create', annotation: square('own', 0) },
      { type: 'create', annotation: square('other', 1, true) },
    ]);
    const page1 = store.getState().tabs.get('t')?.byPage.get(1);
    store.getState().commit('t', [{ type: 'delete', id: 'other', page: 1 }]);
    store.getState().commit('t', [{ type: 'update', annotation: { ...square('other', 1, true), contents: 'x' } }]);
    expect(store.getState().tabs.get('t')?.byPage.get(1)?.[0]?.contents).toBe('');
    store.getState().commit('t', [{ type: 'delete', id: 'own', page: 0 }]);
    expect(store.getState().tabs.get('t')?.byPage.get(0)).toEqual([]);
    expect(store.getState().tabs.get('t')?.byPage.get(1)).toBe(page1);
  });

  it('여러 선택은 계약대로 읽기 전용을 빼고 한 쪽만 남기며, 지워진 주석은 선택에서 빠집니다', () => {
    const { store } = createFakeAnnotStore(createMockBackend(), () => 1);
    store.getState().commit('t', [
      { type: 'create', annotation: square('a', 0) },
      { type: 'create', annotation: square('b', 0) },
      { type: 'create', annotation: square('c', 1) },
      { type: 'create', annotation: square('theirs', 0, true) },
    ]);
    store.getState().selectMany('t', ['a', 'theirs', 'b']);
    expect(store.getState().tabs.get('t')).toMatchObject({ selectedIds: ['a', 'b'], selectedId: 'b' });
    store.getState().selectMany('t', ['a', 'c']);
    expect(store.getState().tabs.get('t')).toMatchObject({ selectedIds: ['c'], selectedId: 'c' });

    store.getState().selectMany('t', ['a', 'b']);
    store.getState().commit('t', [{ type: 'delete', id: 'b', page: 0 }]);
    expect(store.getState().tabs.get('t')).toMatchObject({ selectedIds: ['a'], selectedId: 'a' });
    store.getState().select('t', null);
    expect(store.getState().tabs.get('t')).toMatchObject({ selectedIds: [], selectedId: null });
  });

  it('손 도구는 실제 스토어와 같은 규칙입니다: 시작 도구이고, 바꾸면 선택·편집을 풀며, 고르면 선택 도구로 바뀝니다', () => {
    const { store } = createFakeAnnotStore(createMockBackend(), () => 1);
    expect(store.getState()).toMatchObject({ tool: 'hand', restTool: 'hand' });
    store.getState().commit('t', [
      { type: 'create', annotation: square('a', 0) },
      { type: 'create', annotation: square('b', 0) },
    ]);
    expect(store.getState().tool).toBe('hand');

    store.getState().select('t', null);
    expect(store.getState().tool).toBe('hand');
    store.getState().selectMany('t', ['a', 'b']);
    store.getState().setEditing('t', 'a');
    expect(store.getState().tool).toBe('select');

    store.getState().setTool('hand');
    expect(store.getState().tabs.get('t')).toMatchObject({ selectedIds: [], selectedId: null, editingId: null });
  });

  it('주석을 만든 뒤 쉬는 도구로 돌아가고, 쉬는 도구를 바꾸면 그 도구에 있던 경우만 따라 바뀝니다', () => {
    const { store } = createFakeAnnotStore(createMockBackend(), () => 1, 'select');
    expect(store.getState()).toMatchObject({ tool: 'select', restTool: 'select' });
    store.getState().setTool('square');
    store.getState().commit('t', [{ type: 'create', annotation: square('a', 0) }]);
    expect(store.getState().tool).toBe('select');

    store.getState().select('t', 'a');
    store.getState().setRestTool('hand');
    expect(store.getState()).toMatchObject({ tool: 'hand', restTool: 'hand' });
    expect(store.getState().tabs.get('t')?.selectedId).toBeNull();

    store.getState().setTool('ink');
    store.getState().setRestTool('select');
    expect(store.getState()).toMatchObject({ tool: 'ink', restTool: 'select' });
  });
});
