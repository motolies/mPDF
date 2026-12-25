import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { resetViewerDouble } from '../chrome/testing/viewer-double';
import { setBackend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { createMemoryStorage, resetAnnotStore, resetDocsStore, setPrefStorage, useAnnotStore, useDocsStore } from './index';

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  resetDocsStore();
  resetAnnotStore();
  resetViewerDouble();
  setBackend(createMockBackend());
});

afterEach(() => {
  setBackend(null);
  setPrefStorage(null);
});

describe('refreshTab → 주석 스토어 다시 읽기 연결', () => {
  it('쪽 편집 뒤 갱신하면 그 탭의 주석 선택·쪽별 주석을 버리고 다시 읽습니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    useAnnotStore.getState().ensurePage(tabId, 0);
    await vi.waitFor(() => expect(useAnnotStore.getState().tabs.get(tabId)?.byPage.has(0)).toBe(true));
    const first = useAnnotStore.getState().tabs.get(tabId)?.byPage.get(0)?.[0];
    if (!first) throw new Error('목 문서 1쪽에 주석이 있어야 합니다');
    useAnnotStore.getState().select(tabId, first.id);
    expect(useAnnotStore.getState().tabs.get(tabId)?.selectedId).toBe(first.id);

    const tab = useDocsStore.getState().tabs[0];
    if (!tab) throw new Error('탭이 없습니다');
    expect(await useDocsStore.getState().refreshTab(tabId, tab.doc)).toBe(true);

    const state = useAnnotStore.getState().tabs.get(tabId);
    expect(state?.selectedId).toBeNull();
    expect(state?.selectedIds).toEqual([]);
  });
});
