import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { setBackend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { createMemoryStorage, resetDocsStore, setPrefStorage, useDocsStore } from '../store';
import { resetFocusOrigin } from './focus-document';
import { docPanelDomId } from './ids';
import { createRecordingHandle, installViewerHandle, resetViewerDouble, type RecordingHandle } from './testing/viewer-double';
import { handlePageInputKey, resolvePageInput } from './Toolbar';

describe('쪽 번호 칸의 입력', () => {
  it('쪽 번호를 0부터 세는 번호로 바꾸고, 숫자가 범위를 벗어나면 처음·끝 쪽으로 맞춥니다', () => {
    expect(resolvePageInput('3', null, 10)).toBe(2);
    expect(resolvePageInput(' 10 ', null, 10)).toBe(9);
    expect(resolvePageInput('999', null, 10)).toBe(9);
    expect(resolvePageInput('0', null, 10)).toBe(0);
  });

  it('알 수 없는 글자면 이동하지 않고(null), 쪽이 없으면 맞추지 않습니다', () => {
    expect(resolvePageInput('', null, 10)).toBeNull();
    expect(resolvePageInput('#', null, 10)).toBeNull();
    expect(resolvePageInput('5', null, 0)).toBeNull();
  });
});

describe('쪽 번호 칸의 키', () => {
  let tabId: string;
  let handle: RecordingHandle;
  const panel = { inert: false, hidden: false, querySelector: () => null, focus: vi.fn() };

  /** 뷰어 핸들이 받은 `focus` 호출 수입니다. */
  const focusCount = () => handle.calls.filter((call) => call.method === 'focus').length;

  /** 가짜 키 이벤트입니다. */
  const keyEvent = (key: string) => ({ key, preventDefault: vi.fn() });

  beforeEach(async () => {
    setPrefStorage(createMemoryStorage());
    resetDocsStore();
    resetViewerDouble();
    resetFocusOrigin();
    setBackend(createMockBackend());
    tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    handle = createRecordingHandle();
    installViewerHandle(tabId, handle);
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => {
      run();
      return 0;
    });
    vi.stubGlobal('document', { getElementById: (id: string) => (id === docPanelDomId(tabId) ? panel : null) });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setBackend(null);
    setPrefStorage(null);
  });

  it('Esc 는 전역 Esc 로 넘기지 않고, 입력을 되돌린 뒤 포커스를 문서로 돌려줍니다', () => {
    const revert = vi.fn();
    const event = keyEvent('Escape');
    handlePageInputKey(event, tabId, revert);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(revert).toHaveBeenCalledTimes(1);
    expect(focusCount()).toBe(1);
  });

  it('화살표·Home·End 는 칸 안의 커서 이동에 맡깁니다(막지 않고, 포커스도 옮기지 않음)', () => {
    const revert = vi.fn();
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']) {
      const event = keyEvent(key);
      handlePageInputKey(event, tabId, revert);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(revert).not.toHaveBeenCalled();
    expect(focusCount()).toBe(0);
  });
});
