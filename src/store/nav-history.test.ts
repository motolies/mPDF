import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import {
  createRecordingHandle,
  installViewerHandle,
  resetViewerDouble,
  type RecordingHandle,
} from '../chrome/testing/viewer-double';
import { setBackend, type SavedView } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { closeSplit, setActivePane, toggleSplit } from '../viewer/panes';
import { resetDocsStore, useDocsStore } from './docs';
import {
  NAV_HISTORY_LIMIT,
  clearNavHistory,
  goBack,
  goForward,
  jumpTo,
  navHistoryOf,
  resetNavHistory,
} from './nav-history';
import { createMemoryStorage, setPrefStorage } from './prefs';

/** 쪽만 다른 보기 상태입니다. */
function view(page: number, pageOffset = 0): SavedView {
  return { page, pageOffset, zoomMode: 'fit-width', zoom: 1 };
}

/**
 * 이동을 따라 `getSavedView` 값이 바뀌는 기록용 핸들입니다(실제 뷰어처럼 이동한 쪽을 보고함).
 */
function followingHandle(start: SavedView = view(0)): RecordingHandle {
  const handle = createRecordingHandle(start);
  const record = handle.goToPage;
  handle.goToPage = (page, rect) => {
    record(page, rect);
    handle.view = view(page);
  };
  const restore = handle.restoreView;
  handle.restoreView = (target) => {
    restore(target);
    handle.view = target;
  };
  return handle;
}

/** 핸들의 특정 메서드 호출 인자입니다. */
function argsOf(handle: RecordingHandle, method: keyof RecordingHandle): unknown[][] {
  return handle.calls.filter((call) => call.method === method).map((call) => call.args);
}

const TAB = 'tab-x';

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  resetDocsStore();
  resetViewerDouble();
  resetNavHistory();
});

afterEach(() => {
  setBackend(null);
  setPrefStorage(null);
});

describe('jumpTo', () => {
  it('이동 전 위치를 뒤로 가기에 쌓고 그 쪽으로 이동합니다', () => {
    const handle = followingHandle(view(3, 0.4));
    installViewerHandle(TAB, handle);
    const rect = { left: 1, bottom: 2, right: 3, top: 4 };

    jumpTo(TAB, 40, rect);

    expect(argsOf(handle, 'goToPage')).toEqual([[40, rect]]);
    expect(navHistoryOf(TAB)).toEqual({ canBack: true, canForward: false });
    expect(goBack(TAB)).toBe(true);
    expect(argsOf(handle, 'restoreView')).toEqual([[view(3, 0.4)]]);
  });

  it('지금 쪽에서 2쪽 이내의 이동과 record: false 는 기록하지 않습니다', () => {
    const handle = followingHandle(view(10));
    installViewerHandle(TAB, handle);

    jumpTo(TAB, 12);
    jumpTo(TAB, 10);
    jumpTo(TAB, 8);
    jumpTo(TAB, 30, undefined, { record: false });

    expect(argsOf(handle, 'goToPage').map((args) => args[0])).toEqual([12, 10, 8, 30]);
    expect(navHistoryOf(TAB).canBack).toBe(false);
    // 3쪽 떨어지면 기록합니다.
    jumpTo(TAB, 33);
    expect(navHistoryOf(TAB).canBack).toBe(true);
  });

  it('뷰어가 없으면 아무 일도 하지 않습니다', () => {
    jumpTo(TAB, 40);
    expect(navHistoryOf(TAB)).toEqual({ canBack: false, canForward: false });
    expect(goBack(TAB)).toBe(false);
  });

  it('새로 뛰면 앞으로 가기 더미를 비웁니다', () => {
    const handle = followingHandle(view(0));
    installViewerHandle(TAB, handle);
    jumpTo(TAB, 20);
    jumpTo(TAB, 50);
    expect(goBack(TAB)).toBe(true);
    expect(navHistoryOf(TAB)).toEqual({ canBack: true, canForward: true });

    jumpTo(TAB, 90);
    expect(navHistoryOf(TAB)).toEqual({ canBack: true, canForward: false });
    expect(goForward(TAB)).toBe(false);
  });
});

describe('goBack / goForward', () => {
  it('화면마다 이동 기록을 쌓고 분할을 닫으면 참고 화면 기록만 지웁니다', () => {
    const primary = followingHandle(view(3, 0.5));
    const reference = followingHandle(view(15, 0.2));
    installViewerHandle(TAB, primary);
    installViewerHandle(TAB, reference, 'reference');
    toggleSplit(TAB);
    try {
      jumpTo(TAB, 40);
      setActivePane(TAB, 'reference');
      expect(goBack(TAB)).toBe(false);
      jumpTo(TAB, 60);
      expect(goBack(TAB)).toBe(true);
      expect(reference.view).toEqual(view(15, 0.2));
      expect(primary.view).toEqual(view(40));
      setActivePane(TAB, 'primary');
      expect(goForward(TAB)).toBe(false);
      expect(goBack(TAB)).toBe(true);
      expect(primary.view).toEqual(view(3, 0.5));
      setActivePane(TAB, 'reference');
      expect(goForward(TAB)).toBe(true);
      expect(reference.view).toEqual(view(60));
      closeSplit(TAB);
      expect(goForward(TAB)).toBe(true);
      expect(primary.view).toEqual(view(40));
      toggleSplit(TAB);
      setActivePane(TAB, 'reference');
      expect(navHistoryOf(TAB)).toEqual({ canBack: false, canForward: false });
    } finally {
      closeSplit(TAB);
    }
  });

  it('지금 위치를 반대쪽 더미에 쌓으며 차례로 되돌리고, 갈 곳이 없으면 false 입니다', () => {
    const handle = followingHandle(view(0));
    installViewerHandle(TAB, handle);
    jumpTo(TAB, 20);
    jumpTo(TAB, 50);

    expect(goBack(TAB)).toBe(true);
    expect(handle.view.page).toBe(20);
    expect(goBack(TAB)).toBe(true);
    expect(handle.view.page).toBe(0);
    expect(goBack(TAB)).toBe(false);
    expect(navHistoryOf(TAB)).toEqual({ canBack: false, canForward: true });

    expect(goForward(TAB)).toBe(true);
    expect(handle.view.page).toBe(20);
    expect(goForward(TAB)).toBe(true);
    expect(handle.view.page).toBe(50);
    expect(goForward(TAB)).toBe(false);
    expect(argsOf(handle, 'restoreView').map((args) => (args[0] as SavedView).page)).toEqual([20, 0, 20, 50]);
  });

  it('뒤로 가기 더미는 탭마다 최대 50개이고 오래된 것부터 버립니다', () => {
    const handle = followingHandle(view(0));
    installViewerHandle(TAB, handle);
    for (let index = 1; index <= NAV_HISTORY_LIMIT + 5; index += 1) jumpTo(TAB, index * 10);

    let steps = 0;
    while (goBack(TAB)) steps += 1;
    expect(steps).toBe(NAV_HISTORY_LIMIT);
    // 가장 오래 남은 자리는 처음 다섯 이동이 버려진 뒤의 위치입니다(0·10·20·30·40쪽이 빠짐).
    expect(handle.view.page).toBe(50);
  });

  it('탭마다 따로 기록합니다', () => {
    const a = followingHandle(view(0));
    const b = followingHandle(view(0));
    installViewerHandle('a', a);
    installViewerHandle('b', b);
    jumpTo('a', 30);
    expect(navHistoryOf('a').canBack).toBe(true);
    expect(navHistoryOf('b').canBack).toBe(false);
  });
});

describe('기록 비우기', () => {
  it('clearNavHistory 는 그 탭의 두 더미를 모두 비웁니다', () => {
    const handle = followingHandle(view(0));
    installViewerHandle(TAB, handle);
    jumpTo(TAB, 20);
    jumpTo(TAB, 50);
    goBack(TAB);
    clearNavHistory(TAB);
    expect(navHistoryOf(TAB)).toEqual({ canBack: false, canForward: false });
  });

  it('쪽 편집 뒤 갱신과 탭 닫기 때 그 탭의 기록을 비웁니다', async () => {
    setBackend(createMockBackend());
    const first = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const second = (await useDocsStore.getState().openPath('/b.pdf')) ?? '';
    installViewerHandle(first, followingHandle(view(0)));
    installViewerHandle(second, followingHandle(view(0)));
    jumpTo(first, 20);
    jumpTo(second, 20);

    const tab = useDocsStore.getState().tabs.find((item) => item.id === first);
    if (!tab) throw new Error('탭이 없습니다');
    expect(await useDocsStore.getState().refreshTab(first, tab.doc)).toBe(true);
    expect(navHistoryOf(first).canBack).toBe(false);
    expect(navHistoryOf(second).canBack).toBe(true);

    expect(await useDocsStore.getState().closeTab(second)).toBe(true);
    expect(navHistoryOf(second).canBack).toBe(false);
  });
});
