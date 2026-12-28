import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { getBackend, setBackend, type Backend } from '../ipc';
import { createMockBackend, mockCallsOf } from '../ipc/mock';
import { createMemoryStorage, resetDocsStore, resetUpdateStore, setPrefStorage, useDocsStore, useSearchStore, useUiStore } from '../store';
import {
  FOCUS_SHORTCUT,
  FULLSCREEN_SYNC_DELAY_MS,
  NEW_WINDOW_SHORTCUT,
  OVERVIEW_SHORTCUT,
  SETTINGS_SHORTCUT,
  bindReadingFullscreenSync,
  readingFullscreenShortcut,
  registerAppActionCommands,
  registerAppActionShortcuts,
  registerStartScreenKeys,
  setReadingFullscreen,
  syncReadingFullscreen,
  toggleFocusMode,
  toggleOverview,
  toggleStart,
} from './app-actions';
import { registerCommand, resetCommands, runCommand } from './commands';
import { createShortcutManager, parseCombo, type ShortcutEvent } from './shortcuts';
import { resetViewerDouble } from './testing/viewer-double';
import { newWindowEntry } from './window-entries';

/** 단축키 문자열에 맞는 가짜 키 이벤트(macOS)입니다. */
function press(combo: string): ShortcutEvent {
  const parsed = parseCombo(combo);
  return {
    code: parsed.codes[0] ?? '',
    key: parsed.keys[0] ?? '',
    metaKey: parsed.mod || parsed.meta,
    ctrlKey: parsed.ctrl,
    shiftKey: parsed.shift,
    altKey: parsed.alt,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    target: null,
    preventDefault: () => {},
  };
}

const offs: Array<() => void> = [];

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  resetCommands();
  resetDocsStore();
  resetUpdateStore();
  resetViewerDouble();
  setBackend(createMockBackend());
  useUiStore.setState({ overviewOpen: false, focusMode: false, settingsOpen: false, readingFullscreen: false });
});

afterEach(() => {
  while (offs.length) offs.pop()?.();
  setBackend(null);
  setPrefStorage(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('쪽 개요', () => {
  it('열린 문서가 없으면 열지 않고, 열 때는 검색 막대를 닫습니다', async () => {
    toggleOverview();
    expect(useUiStore.getState().overviewOpen).toBe(false);

    await useDocsStore.getState().openPath('/a.pdf');
    useSearchStore.getState().openSearch();
    toggleOverview();
    expect(useUiStore.getState().overviewOpen).toBe(true);
    expect(useSearchStore.getState().open).toBe(false);

    toggleOverview();
    expect(useUiStore.getState().overviewOpen).toBe(false);
  });
});

describe('시작 화면 켜고 끄기', () => {
  it('문서가 보이면 검색 막대·쪽 개요를 닫고 시작 화면을 켜고, 다시 부르면 돌아옵니다', async () => {
    const tabId = await useDocsStore.getState().openPath('/a.pdf');
    useSearchStore.getState().openSearch();
    useUiStore.getState().setOverviewOpen(true);

    toggleStart();
    expect(useDocsStore.getState()).toMatchObject({ activeTabId: null, resumeTabId: tabId });
    expect(useSearchStore.getState().open).toBe(false);
    expect(useUiStore.getState().overviewOpen).toBe(false);

    toggleStart();
    expect(useDocsStore.getState().activeTabId).toBe(tabId);
  });

  it('열린 문서가 없으면 열기 대화상자를 띄웁니다', async () => {
    const pick = vi.spyOn(getBackend(), 'pickPdfFiles').mockResolvedValue([]);
    toggleStart();
    await vi.waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
  });

  it('Esc로 시작 화면을 닫고 다시 눌러도 집중 모드를 유지합니다', async () => {
    const manager = createShortcutManager({ isMac: true });
    offs.push(registerAppActionShortcuts(manager), registerStartScreenKeys(manager));
    expect(manager.handleKeyDown(press('Escape'))).toBe(false);

    const tabId = await useDocsStore.getState().openPath('/a.pdf');
    toggleFocusMode();
    toggleStart();
    expect(manager.handleKeyDown(press('Escape'))).toBe(true);
    expect(useDocsStore.getState().activeTabId).toBe(tabId);
    expect(useUiStore.getState().focusMode).toBe(true);

    expect(manager.handleKeyDown(press('Escape'))).toBe(false);
    expect(useUiStore.getState().focusMode).toBe(true);
  });

  it('메뉴나 대화상자가 열려 있으면 Esc 를 받지 않습니다(포커스가 그 밖에 있어도)', async () => {
    const manager = createShortcutManager({ isMac: true });
    offs.push(registerStartScreenKeys(manager));
    await useDocsStore.getState().openPath('/a.pdf');
    toggleStart();
    try {
      for (const opened of [':popover-open', 'dialog:modal']) {
        vi.stubGlobal('document', { querySelector: (selector: string) => (selector.includes(opened) ? {} : null) });
        expect(manager.handleKeyDown(press('Escape'))).toBe(false);
      }
    } finally {
      vi.unstubAllGlobals();
    }
    expect(useDocsStore.getState().activeTabId).toBeNull();
  });
});

describe('앱 메뉴 명령', () => {
  it('settings·focus-mode·overview 명령을 받습니다', async () => {
    offs.push(registerAppActionCommands());
    await useDocsStore.getState().openPath('/a.pdf');

    expect(runCommand('settings', 'menu')).toBe(true);
    expect(useUiStore.getState().settingsOpen).toBe(true);
    expect(runCommand('focus-mode', 'menu')).toBe(true);
    expect(useUiStore.getState().focusMode).toBe(true);
    expect(runCommand('overview', 'menu')).toBe(true);
    expect(useUiStore.getState().overviewOpen).toBe(true);
    expect(runCommand('print', 'menu')).toBe(true);
  });

  it('check-update 명령은 지금 확인하고 결과를 알립니다', async () => {
    offs.push(registerAppActionCommands());
    const checked = vi.spyOn(getBackend(), 'updateCheck');

    expect(runCommand('check-update', 'menu')).toBe(true);
    await vi.waitFor(() =>
      expect(useDocsStore.getState().notices.map((notice) => notice.message)).toEqual(['이 빌드는 스스로 업데이트하지 않습니다.']),
    );
    expect(checked).toHaveBeenCalledTimes(1);
  });
});

describe('새 창', () => {
  const opened = () => mockCallsOf(getBackend())?.newWindows;

  it('더보기 메뉴와 Ctrl+N(메뉴가 없는 환경)이 new-window 명령으로 새 창을 엽니다', () => {
    const manager = createShortcutManager({ isMac: false });
    offs.push(registerAppActionCommands(), registerAppActionShortcuts(manager, false));
    const entry = newWindowEntry();
    expect(entry).toMatchObject({ label: '새 창', shortcut: NEW_WINDOW_SHORTCUT });
    entry.onSelect();
    expect(opened()).toBe(1);

    resetCommands();
    offs.push(registerAppActionCommands());
    expect(manager.handleKeyDown({ ...press(NEW_WINDOW_SHORTCUT), metaKey: false, ctrlKey: true })).toBe(true);
    expect(opened()).toBe(2);
  });

  it('macOS 에서는 Cmd+N 을 가져가지 않고 메뉴에 맡깁니다(창이 둘 열리지 않게)', () => {
    const manager = createShortcutManager({ isMac: true });
    offs.push(registerAppActionCommands(), registerAppActionShortcuts(manager, true));
    expect(manager.handleKeyDown(press(NEW_WINDOW_SHORTCUT))).toBe(false);
    expect(opened()).toBe(0);
  });

  it('열지 못하면 알림을 남깁니다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(getBackend(), 'newWindow').mockRejectedValue(new Error('창 생성 실패'));
    offs.push(registerAppActionCommands());
    runCommand('new-window', 'ui');
    await vi.waitFor(() => expect(useDocsStore.getState().notices).toMatchObject([{ message: '새 창을 열지 못했습니다.' }]));
  });
});

describe('앱 동작 단축키', () => {
  it('Cmd+, 는 설정을 열고, 집중 모드는 전용 단축키로 전환하며 Esc로는 끄지 않습니다', () => {
    const manager = createShortcutManager({ isMac: true });
    offs.push(registerAppActionCommands(), registerAppActionShortcuts(manager));

    expect(manager.handleKeyDown(press(SETTINGS_SHORTCUT))).toBe(true);
    expect(useUiStore.getState().settingsOpen).toBe(true);

    expect(manager.handleKeyDown(press('Escape'))).toBe(false);

    manager.handleKeyDown(press(FOCUS_SHORTCUT));
    expect(useUiStore.getState().focusMode).toBe(true);
    expect(manager.handleKeyDown(press('Escape'))).toBe(false);
    expect(useUiStore.getState().focusMode).toBe(true);

    manager.handleKeyDown(press(FOCUS_SHORTCUT));
    expect(useUiStore.getState().focusMode).toBe(false);
  });

  it('인쇄 단축키는 늘 가져가되(웹뷰 기본 화면 인쇄 막기) 열린 문서가 있을 때만 인쇄 명령을 보냅니다', async () => {
    const manager = createShortcutManager({ isMac: true });
    const printed: string[] = [];
    offs.push(registerAppActionShortcuts(manager), registerCommand('print', () => void printed.push('print')));

    expect(manager.handleKeyDown(press('Mod+P'))).toBe(true);
    expect(printed).toEqual([]);

    await useDocsStore.getState().openPath('/a.pdf');
    expect(manager.handleKeyDown(press('Mod+P'))).toBe(true);
    expect(printed).toEqual(['print']);
  });

  it('쪽 개요 단축키(Cmd+Shift+O)는 overview 명령을 보내고, 문서가 없고 개요도 닫혀 있으면 가져가지 않습니다', async () => {
    const manager = createShortcutManager({ isMac: true });
    const sources: string[] = [];
    offs.push(registerAppActionShortcuts(manager), registerCommand('overview', () => void sources.push('overview')));

    expect(manager.handleKeyDown(press(OVERVIEW_SHORTCUT))).toBe(false);
    await useDocsStore.getState().openPath('/a.pdf');
    expect(manager.handleKeyDown(press(OVERVIEW_SHORTCUT))).toBe(true);
    expect(sources).toEqual(['overview']);
  });
});

describe('전체 화면으로 읽기', () => {
  /** 창 전체 화면 상태를 기록하는 백엔드입니다. `osFullscreen` 으로 OS 쪽 상태를 바꿀 수 있습니다. */
  function fullscreenBackend() {
    const env = { osFullscreen: false, requests: [] as boolean[] };
    const backend: Backend = {
      ...createMockBackend(),
      setFullscreen: async (on) => {
        env.requests.push(on);
        env.osFullscreen = on;
      },
      isFullscreen: async () => env.osFullscreen,
    };
    setBackend(backend);
    return env;
  }

  it.each([false, true])('메뉴로 전체 화면을 켜고 꺼도 집중 모드 상태(%s)를 유지합니다', async (focusMode) => {
    useUiStore.getState().setFocusMode(focusMode);
    const env = fullscreenBackend();
    offs.push(registerAppActionCommands());

    expect(runCommand('reading-fullscreen', 'menu')).toBe(true);
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: true, focusMode });
    await vi.waitFor(() => expect(env.requests).toEqual([true]));

    expect(runCommand('reading-fullscreen', 'menu')).toBe(true);
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: false, focusMode });
    await vi.waitFor(() => expect(env.requests).toEqual([true, false]));
  });

  it('Esc로는 전체 화면과 집중 모드를 끄지 않고 전체 화면 단축키로 창만 되돌립니다', async () => {
    const env = fullscreenBackend();
    const manager = createShortcutManager({ isMac: true });
    offs.push(registerAppActionCommands(), registerAppActionShortcuts(manager));

    expect(manager.handleKeyDown(press('Ctrl+Meta+F'))).toBe(true);
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: true, focusMode: false });
    const escape = press('Escape');
    const preventDefault = vi.spyOn(escape, 'preventDefault');
    expect(manager.handleKeyDown(escape)).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: true, focusMode: false });

    manager.handleKeyDown(press(FOCUS_SHORTCUT));
    expect(manager.handleKeyDown(press('Escape'))).toBe(true);
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: true, focusMode: true });
    expect(env.requests).toEqual([true]);

    expect(manager.handleKeyDown(press('Ctrl+Meta+F'))).toBe(true);
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: false, focusMode: true });
    await vi.waitFor(() => expect(env.requests).toEqual([true, false]));

    // 집중 모드 단축키(Cmd+Shift+F)는 창을 전체 화면으로 바꾸지 않습니다.
    manager.handleKeyDown(press(FOCUS_SHORTCUT));
    expect(useUiStore.getState()).toMatchObject({ focusMode: false, readingFullscreen: false });
    expect(readingFullscreenShortcut(true)).toBe('Ctrl+Meta+F');
    expect(readingFullscreenShortcut(false)).toBe('F11');
  });

  it('OS 쪽에서 전체 화면이 풀리면(녹색 단추 등) 집중 모드는 유지하고, 들어가는 도중의 늦은 상태는 무시합니다', async () => {
    const env = fullscreenBackend();
    useUiStore.getState().setFocusMode(true);
    await setReadingFullscreen(true);

    // 들어가는 중이라 아직 아님으로 답해도(한 번도 전체 화면임을 보지 못함) 풀지 않습니다.
    env.osFullscreen = false;
    await syncReadingFullscreen();
    expect(useUiStore.getState().readingFullscreen).toBe(true);

    env.osFullscreen = true;
    await syncReadingFullscreen();
    env.osFullscreen = false;
    await syncReadingFullscreen();
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: false, focusMode: true });
  });

  it('창 크기 변경이 멈추면 상태를 다시 보고, 전체 화면으로 읽는 중이 아니면 묻지 않습니다', async () => {
    vi.useFakeTimers();
    fullscreenBackend();
    const asked = vi.spyOn(getBackend(), 'isFullscreen');
    const listeners = new Map<string, () => void>();
    const target = {
      addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
      removeEventListener: (type: string) => void listeners.delete(type),
    } as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>;
    const off = bindReadingFullscreenSync(target);

    listeners.get('resize')?.();
    await vi.advanceTimersByTimeAsync(FULLSCREEN_SYNC_DELAY_MS);
    expect(asked).not.toHaveBeenCalled();

    await setReadingFullscreen(true);
    listeners.get('resize')?.();
    listeners.get('resize')?.();
    await vi.advanceTimersByTimeAsync(FULLSCREEN_SYNC_DELAY_MS);
    expect(asked).toHaveBeenCalledTimes(1);
    off();
    expect(listeners.size).toBe(0);
  });

  it('전체 화면 진입에 실패하면 알림을 남기고 집중 모드를 유지합니다', async () => {
    useUiStore.getState().setFocusMode(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setBackend({
      ...createMockBackend(),
      setFullscreen: async () => {
        throw new Error('not allowed');
      },
    });
    await setReadingFullscreen(true);
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: false, focusMode: true });
    expect(useDocsStore.getState().notices.map((notice) => notice.message)).toContain('전체 화면으로 바꾸지 못했습니다.');
  });
});
