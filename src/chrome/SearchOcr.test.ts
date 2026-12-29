import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));
vi.mock('../scan/bridge', () => ({ openScan: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
}));

import { setBackend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { openScan } from '../scan/bridge';
import { createMemoryStorage, resetDocsStore, setPrefStorage, useDocsStore } from '../store';
import { resetDialogs, settleDialog, useDialogStore } from './dialogs';
import { needsOcr, openQuickOcr } from './SearchOcr';

describe('검색에서 글자 인식 안내', () => {
  it('현재 문서에서 글자층이 없는 것으로 판정된 검색 완료 상태에만 표시합니다', () => {
    const empty = { tabId: 'a', query: '검색', status: 'done' as const, hits: [], noTextLayer: true };
    expect(needsOcr(empty, 'a')).toBe(true);
    expect(needsOcr(empty, 'b')).toBe(false);
    expect(needsOcr({ ...empty, noTextLayer: false }, 'a')).toBe(false);
    expect(needsOcr({ ...empty, status: 'error' }, 'a')).toBe(false);
    expect(needsOcr({ ...empty, status: 'searching' }, 'a')).toBe(false);
    expect(needsOcr({ ...empty, query: ' ' }, 'a')).toBe(false);
  });
});

describe('빠른 글자 인식', () => {
  beforeEach(async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    setPrefStorage(createMemoryStorage());
    resetDocsStore();
    setBackend(createMockBackend());
    const id = await useDocsStore.getState().openPath('/mock/문서.pdf');
    useDocsStore.getState().setTabDirty(id!, true);
  });

  afterEach(() => {
    resetDialogs();
    setBackend(null);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('변경을 저장하지 않고 진행한다는 확인을 받아야 빠른 인식 창을 엽니다', async () => {
    const cancel = openQuickOcr();
    settleDialog(useDialogStore.getState().queue[0]!.id, 'cancel');
    await cancel;
    expect(openScan).not.toHaveBeenCalled();
    const proceed = openQuickOcr();
    settleDialog(useDialogStore.getState().queue[0]!.id, 'confirm');
    await proceed;
    expect(openScan).toHaveBeenCalledWith(true);
    expect(useDocsStore.getState().tabs[0]?.dirty).toBe(true);
  });

  it('확인 도중 다른 문서로 바뀌면 새 문서를 넘기지 않습니다', async () => {
    const proceed = openQuickOcr();
    await useDocsStore.getState().openPath('/mock/새문서.pdf');
    settleDialog(useDialogStore.getState().queue[0]!.id, 'confirm');
    await proceed;
    expect(openScan).not.toHaveBeenCalled();
  });
});
