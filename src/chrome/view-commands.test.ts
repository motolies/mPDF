import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 가짜 내용 상자 계산기의 실행 횟수입니다(여백 잘라 보기 단축키 시험용). */
const cropRuns = vi.hoisted(() => ({ count: 0 }));

vi.mock('../viewer', async () => ({
  ...(await import('./testing/viewer-double')),
  runCropDetection: () => {
    cropRuns.count += 1;
    return { cancel: () => {} };
  },
  expandCropInsets: () => [],
}));

import { setBackend, type Backend, type PageLink } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import {
  SETTINGS_PREF_KEY,
  createMemoryStorage,
  docViewOf,
  resetBookmarkStore,
  resetDocViewStore,
  resetDocsStore,
  setPrefStorage,
  useBookmarkStore,
  useDocsStore,
  useSettingsStore,
  useUiStore,
  type PrefStorage,
} from '../store';
import { resetCommands, runCommand } from './commands';
import { resetDialogs, settleDialog, useDialogStore } from './dialogs';
import { createShortcutManager, type ShortcutEvent } from './shortcuts';
import {
  createRecordingHandle,
  installViewerHandle,
  resetViewerDouble,
  setViewerStateForTest,
  type RecordingHandle,
} from './testing/viewer-double';
import {
  GO_TO_PAGE_SHORTCUT,
  PAGE_INPUT_ID,
  activateLink,
  applyLayoutMode,
  bindMagnifierHold,
  blockNativeContextMenu,
  currentLayoutMode,
  focusPageInput,
  keepsNativeContextMenu,
  registerLayoutCommands,
  registerSidebarOverlayKeys,
  registerViewShortcuts,
  resetViewSettings,
  setDefaultLayoutMode,
  toggleBookmarkAtCurrentPage,
} from './view-commands';

/** 가짜 키 이벤트입니다. */
function key(code: string, init: Partial<ShortcutEvent> = {}): ShortcutEvent {
  return {
    code,
    key: code,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    target: null,
    preventDefault: () => {},
    ...init,
  };
}

const textInput = { tagName: 'INPUT', type: 'text', isContentEditable: false } as unknown as EventTarget;
const textArea = { tagName: 'TEXTAREA', isContentEditable: false } as unknown as EventTarget;
const editable = { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget;
const canvas = { tagName: 'CANVAS', isContentEditable: false } as unknown as EventTarget;
const button = { tagName: 'BUTTON', isContentEditable: false } as unknown as EventTarget;

let storage: PrefStorage;

beforeEach(() => {
  storage = createMemoryStorage();
  setPrefStorage(storage);
  useUiStore.getState().reloadPrefs();
  resetCommands();
  resetDocsStore();
  resetBookmarkStore();
  resetDocViewStore();
  resetViewerDouble();
  resetDialogs();
  cropRuns.count = 0;
  useUiStore.setState({
    overviewOpen: false,
    focusMode: false,
    magnifierHeld: false,
    magnifierPinned: false,
    narrowWindow: false,
    overlaySidebarOpen: false,
  });
  setBackend(createMockBackend());
});

afterEach(() => {
  setBackend(null);
  setPrefStorage(null);
  vi.restoreAllMocks();
});

/** 탭의 뷰어에 보낸 배율 방식들입니다. */
function zoomCalls(handle: RecordingHandle): unknown[] {
  return handle.calls.filter((call) => call.method === 'setZoomMode').map((call) => call.args[0]);
}

/** 문서 두 개를 열고 각각 기록하는 핸들을 붙입니다. 두 번째 탭이 활성입니다. */
async function openTwo(): Promise<{ a: string; b: string; handles: [RecordingHandle, RecordingHandle] }> {
  const a = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
  const b = (await useDocsStore.getState().openPath('/b.pdf')) ?? '';
  const handles: [RecordingHandle, RecordingHandle] = [createRecordingHandle(), createRecordingHandle()];
  installViewerHandle(a, handles[0]);
  installViewerHandle(b, handles[1]);
  return { a, b, handles };
}

/** 뷰어가 보고하는 현재 쪽을 정합니다(쪽 번호 칸과 같은 값). */
function reportPage(tabId: string, page: number): void {
  setViewerStateForTest(tabId, { page, pageCount: 40, zoom: 1, zoomMode: 'fit-width', layoutMode: 'continuous' });
}

describe('우클릭 메뉴 차단', () => {
  it('글 입력란에서만 기본 메뉴를 남깁니다', () => {
    expect(keepsNativeContextMenu(textInput)).toBe(true);
    expect(keepsNativeContextMenu(textArea)).toBe(true);
    expect(keepsNativeContextMenu(editable)).toBe(true);
    expect(keepsNativeContextMenu(canvas)).toBe(false);
    expect(keepsNativeContextMenu(button)).toBe(false);
    expect(keepsNativeContextMenu(null)).toBe(false);
  });

  it('창의 contextmenu 를 막되 입력란은 막지 않고, 해제하면 리스너를 지웁니다', () => {
    const listeners = new Map<string, (event: Event) => void>();
    const target = {
      addEventListener: (type: string, listener: (event: Event) => void) => void listeners.set(type, listener),
      removeEventListener: (type: string) => void listeners.delete(type),
    } as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>;
    const off = blockNativeContextMenu(target);
    const fire = (eventTarget: EventTarget) => {
      const preventDefault = vi.fn();
      listeners.get('contextmenu')?.({ target: eventTarget, preventDefault } as unknown as Event);
      return preventDefault;
    };

    expect(fire(canvas)).toHaveBeenCalled();
    expect(fire(textArea)).not.toHaveBeenCalled();
    off();
    expect(listeners.has('contextmenu')).toBe(false);
  });
});

describe('보기 방식 전환', () => {
  it('활성 탭만 바꿔 그 책에 기억하고, 그 탭의 배율을 한 쪽·두 쪽이면 쪽 맞춤·연속이면 폭 맞춤으로 바꿉니다', async () => {
    const { a, b, handles } = await openTwo();

    applyLayoutMode('single');
    expect(currentLayoutMode()).toBe('single');
    expect(docViewOf(b).layoutMode).toBe('single');
    expect(docViewOf(a).layoutMode).toBe('continuous');
    expect(zoomCalls(handles[1])).toEqual(['fit-page']);
    expect(zoomCalls(handles[0])).toEqual([]);
    // 설정의 기본값은 그대로입니다.
    expect(useSettingsStore.getState().settings.view.layoutMode).toBe('continuous');

    applyLayoutMode('spread');
    applyLayoutMode('continuous');
    expect(zoomCalls(handles[1])).toEqual(['fit-page', 'fit-page', 'fit-width']);
  });

  it('열린 문서가 없으면 아무것도 하지 않습니다', () => {
    applyLayoutMode('spread');
    expect(useSettingsStore.getState().settings.view.layoutMode).toBe('continuous');
    expect(currentLayoutMode()).toBe('continuous');
  });

  it('설정 화면의 기본값을 바꾸면 따로 바꾼 적 없는 탭만 따라가고 배율 규칙도 그 탭에만 적용합니다', async () => {
    const { a, b, handles } = await openTwo();
    applyLayoutMode('single');
    handles[1].calls.length = 0;

    setDefaultLayoutMode('spread');
    expect(JSON.parse(storage.getItem(SETTINGS_PREF_KEY) ?? '{}').view.layoutMode).toBe('spread');
    expect(docViewOf(a).layoutMode).toBe('spread');
    expect(docViewOf(b).layoutMode).toBe('single');
    expect(zoomCalls(handles[0])).toEqual(['fit-page']);
    expect(zoomCalls(handles[1])).toEqual([]);

    // 같은 값이면 배율을 다시 맞추지 않고, 되돌리기는 기본값으로 바꾸며 따라가는 탭에 배율 규칙을 적용합니다.
    setDefaultLayoutMode('spread');
    expect(zoomCalls(handles[0])).toEqual(['fit-page']);
    resetViewSettings();
    expect(docViewOf(a).layoutMode).toBe('continuous');
    expect(zoomCalls(handles[0])).toEqual(['fit-page', 'fit-width']);
  });

  it('메뉴 명령 layout-* 를 받아 활성 탭을 바꿉니다', async () => {
    const { b } = await openTwo();
    const off = registerLayoutCommands();
    try {
      expect(runCommand('layout-spread', 'menu')).toBe(true);
      expect(docViewOf(b).layoutMode).toBe('spread');
      expect(runCommand('layout-single', 'menu')).toBe(true);
      expect(currentLayoutMode()).toBe('single');
    } finally {
      off();
    }
  });
});

describe('읽기 편의 단축키', () => {
  /** 단축키를 등록한 관리자와 활성 탭(뷰어 핸들 포함)을 준비합니다. */
  async function setup() {
    const manager = createShortcutManager({ isMac: true });
    registerViewShortcuts(manager);
    // Cmd+K 는 메뉴와 같은 명령(crop-margins)을 부르므로 명령 표에도 등록합니다(beforeEach 의 resetCommands 가 지움).
    registerLayoutCommands();
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const handle = createRecordingHandle({ page: 0, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 });
    installViewerHandle(tabId, handle);
    return { manager, tabId, handle };
  }

  it('Cmd+9 는 쪽 맞춤, Cmd+R·Cmd+L 은 보기 회전, Cmd+K 는 여백 잘라 보기, Opt+Cmd+S 는 사이드바입니다', async () => {
    const { manager, tabId, handle } = await setup();
    useSettingsStore.getState().update('appearance', { sidebarOpen: true });

    manager.handleKeyDown(key('Digit9', { metaKey: true }));
    expect(zoomCalls(handle)).toEqual(['fit-page']);

    manager.handleKeyDown(key('KeyR', { metaKey: true }));
    expect(docViewOf(tabId).viewRotation).toBe(90);
    manager.handleKeyDown(key('KeyL', { metaKey: true }));
    manager.handleKeyDown(key('KeyL', { metaKey: true }));
    expect(docViewOf(tabId).viewRotation).toBe(270);

    manager.handleKeyDown(key('KeyK', { metaKey: true }));
    expect(docViewOf(tabId).cropMargins).toBe(true);
    expect(cropRuns.count).toBe(1);
    manager.handleKeyDown(key('KeyK', { metaKey: true }));
    expect(docViewOf(tabId).cropMargins).toBe(false);

    manager.handleKeyDown(key('KeyS', { metaKey: true, altKey: true }));
    expect(useSettingsStore.getState().settings.appearance.sidebarOpen).toBe(false);
  });

  it('Cmd+[ / Cmd+] 는 이동 기록에서 뒤로·앞으로 갑니다', async () => {
    const { manager, handle } = await setup();
    const { jumpTo } = await import('../store');
    jumpTo(useDocsStore.getState().activeTabId ?? '', 20);

    manager.handleKeyDown(key('BracketLeft', { metaKey: true }));
    expect(handle.calls.filter((call) => call.method === 'restoreView')).toHaveLength(1);
    manager.handleKeyDown(key('BracketRight', { metaKey: true }));
    expect(handle.calls.filter((call) => call.method === 'restoreView')).toHaveLength(2);
  });

  it('열린 문서가 없거나 쪽 개요가 덮고 있으면 아무 일도 하지 않지만, 브라우저 기본 동작(새로 고침 등)은 막습니다', async () => {
    const manager = createShortcutManager({ isMac: true });
    registerViewShortcuts(manager);
    registerLayoutCommands();
    expect(manager.handleKeyDown(key('KeyR', { metaKey: true }))).toBe(true);
    // 열린 문서가 없을 때 Cmd+K 는 키만 가져가고, 명령은 처리기까지 가지만 아무 일도 하지 않습니다.
    expect(manager.handleKeyDown(key('KeyK', { metaKey: true }))).toBe(true);
    expect(cropRuns.count).toBe(0);

    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const handle = createRecordingHandle();
    installViewerHandle(tabId, handle);
    useUiStore.setState({ overviewOpen: true });
    for (const code of ['KeyR', 'KeyL', 'KeyK', 'Digit9', 'BracketLeft']) {
      expect(manager.handleKeyDown(key(code, { metaKey: true }))).toBe(true);
    }
    expect(docViewOf(tabId)).toMatchObject({ viewRotation: 0, cropMargins: false });
    // 쪽 개요가 덮고 있으면 메뉴로 온 여백 잘라 보기도 하지 않습니다(바로 앞 키 입력과 묶이지 않게 명령 표를 새로 만듦).
    resetCommands();
    registerLayoutCommands();
    expect(runCommand('crop-margins', 'menu')).toBe(true);
    expect(docViewOf(tabId).cropMargins).toBe(false);
    expect(cropRuns.count).toBe(0);
    expect(zoomCalls(handle)).toEqual([]);
    expect(manager.handleKeyDown(key('KeyZ'))).toBe(false);
  });

  it('여백 잘라 보기는 메뉴 명령과 Cmd+K 가 같은 명령이라, macOS 메뉴가 키를 먼저 가져가 두 길로 와도 한 번만 뒤집습니다', async () => {
    let clock = 0;
    resetCommands(() => clock);
    const { manager, tabId } = await setup();

    // 같은 키 입력: 메뉴 명령이 먼저, 화면 단축키가 곧바로 뒤따라옵니다.
    expect(runCommand('crop-margins', 'menu')).toBe(true);
    clock += 5;
    expect(manager.handleKeyDown(key('KeyK', { metaKey: true }))).toBe(true);
    expect(docViewOf(tabId).cropMargins).toBe(true);
    expect(cropRuns.count).toBe(1);

    // 다음 입력(시간 창 밖)은 다시 뒤집습니다. 단축키가 먼저 와도 같습니다.
    clock += 1000;
    manager.handleKeyDown(key('KeyK', { metaKey: true }));
    clock += 5;
    expect(runCommand('crop-margins', 'menu')).toBe(false);
    expect(docViewOf(tabId).cropMargins).toBe(false);

    // 메뉴로만 연달아 오면(메뉴를 두 번 고름) 두 번 다 실행합니다.
    clock += 1000;
    runCommand('crop-margins', 'menu');
    clock += 5;
    runCommand('crop-margins', 'menu');
    expect(docViewOf(tabId).cropMargins).toBe(false);
    expect(cropRuns.count).toBe(2);
  });

  it('Cmd+G 만 쪽 번호 칸 단축키입니다(예전 Opt+Cmd+G 는 쓰지 않음)', async () => {
    const { manager } = await setup();
    const input = { disabled: false, focus: vi.fn(), select: vi.fn() };
    vi.stubGlobal('document', { getElementById: (id: string) => (id === PAGE_INPUT_ID ? input : null) });
    try {
      expect(GO_TO_PAGE_SHORTCUT).toBe('Mod+G');
      expect(manager.handleKeyDown(key('KeyG', { metaKey: true, altKey: true }))).toBe(false);
      expect(input.focus).not.toHaveBeenCalled();
      expect(manager.handleKeyDown(key('KeyG', { metaKey: true }))).toBe(true);
      expect(input.focus).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('쪽으로 이동은 쪽 번호 칸에 포커스를 주고 글자를 모두 고르며, 칸이 없거나 쓸 수 없으면 false 입니다', () => {
    const input = { disabled: false, focus: vi.fn(), select: vi.fn() };
    const doc = { getElementById: (id: string) => (id === PAGE_INPUT_ID ? input : null) } as unknown as Document;
    expect(focusPageInput(doc)).toBe(true);
    expect(input.focus).toHaveBeenCalled();
    expect(input.select).toHaveBeenCalled();
    input.disabled = true;
    expect(focusPageInput(doc)).toBe(false);
    expect(focusPageInput({ getElementById: () => null } as unknown as Document)).toBe(false);
  });

  it('Z 는 누르는 동안만 돋보기를 켜고(자동 반복·입력란 제외), 떼거나 창을 떠나면 끕니다', async () => {
    const { manager } = await setup();
    const listeners = new Map<string, (event: Event) => void>();
    const target = {
      addEventListener: (type: string, listener: (event: Event) => void) => void listeners.set(type, listener),
      removeEventListener: (type: string) => void listeners.delete(type),
    } as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>;
    const off = bindMagnifierHold(target);

    manager.handleKeyDown(key('KeyZ'));
    expect(useUiStore.getState().magnifierHeld).toBe(true);
    listeners.get('keyup')?.({ code: 'KeyZ', key: 'z' } as unknown as Event);
    expect(useUiStore.getState().magnifierHeld).toBe(false);

    // 자동 반복은 다시 켜지 않습니다(키는 가져감). 입력란에서는 받지 않습니다.
    expect(manager.handleKeyDown(key('KeyZ', { repeat: true }))).toBe(true);
    expect(useUiStore.getState().magnifierHeld).toBe(false);
    expect(manager.handleKeyDown(key('KeyZ', { target: textInput }))).toBe(false);

    manager.handleKeyDown(key('KeyZ'));
    listeners.get('blur')?.({} as Event);
    expect(useUiStore.getState().magnifierHeld).toBe(false);
    off();
    expect(listeners.size).toBe(0);
  });

  it('메뉴로 켜 둔 돋보기는 Esc 로 끄고, 켜 두지 않았으면 Esc 를 가져가지 않습니다', () => {
    const manager = createShortcutManager({ isMac: true });
    registerViewShortcuts(manager);
    expect(manager.handleKeyDown(key('Escape'))).toBe(false);
    useUiStore.getState().setMagnifierPinned(true);
    expect(manager.handleKeyDown(key('Escape'))).toBe(true);
    expect(useUiStore.getState().magnifierPinned).toBe(false);
  });

  it('겹쳐 띄운 사이드바만 Esc 로 닫고, 붙인 사이드바에는 Esc 를 쓰지 않습니다', async () => {
    const manager = createShortcutManager({ isMac: true });
    registerSidebarOverlayKeys(manager);
    await useDocsStore.getState().openPath('/a.pdf');
    useSettingsStore.getState().update('appearance', { sidebarOpen: true, sidebarMode: 'docked' });
    expect(manager.handleKeyDown(key('Escape'))).toBe(false);

    useSettingsStore.getState().update('appearance', { sidebarMode: 'overlay' });
    useUiStore.getState().toggleSidebar(true);
    expect(useUiStore.getState().overlaySidebarOpen).toBe(true);
    // 집중 모드에서는 사이드바가 숨어 있으므로 Esc 를 다른 동작(집중 모드 나가기)에 넘깁니다.
    useUiStore.setState({ focusMode: true });
    expect(manager.handleKeyDown(key('Escape'))).toBe(false);
    useUiStore.setState({ focusMode: false });
    expect(manager.handleKeyDown(key('Escape'))).toBe(true);
    expect(useUiStore.getState().overlaySidebarOpen).toBe(false);
    // 붙인 사이드바의 기억은 바꾸지 않습니다.
    expect(useSettingsStore.getState().settings.appearance.sidebarOpen).toBe(true);
  });
});

describe('문서 안 링크', () => {
  it('쪽 링크는 도착 위치가 보이게 그 쪽으로 뜁니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const handle = createRecordingHandle();
    installViewerHandle(tabId, handle);
    const link: PageLink = { rect: { left: 0, bottom: 0, right: 10, top: 10 }, target: { type: 'page', page: 12, point: { x: 30, y: 700 } } };

    activateLink(tabId, link);
    activateLink(tabId, { ...link, target: { type: 'page', page: 3, point: null } });

    const jumps = handle.calls.filter((call) => call.method === 'goToPage').map((call) => call.args);
    expect(jumps).toEqual([
      [12, { left: 30, right: 30, top: 700, bottom: 700 }],
      [3, undefined],
    ]);
  });

  it('바깥 주소는 주소 전체를 보여 주고 확인을 받은 뒤에만 열며, 열지 못하면 알림을 남깁니다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const opened: string[] = [];
    let fail = false;
    const backend: Backend = {
      ...createMockBackend(),
      openExternal: async (url) => {
        if (fail) throw new Error('열 수 없음');
        opened.push(url);
      },
    };
    setBackend(backend);
    const uri = 'https://example.com/very/long/path?query=1';
    const link: PageLink = { rect: { left: 0, bottom: 0, right: 10, top: 10 }, target: { type: 'uri', uri } };

    activateLink('tab-x', link);
    const first = useDialogStore.getState().queue[0];
    expect(first).toMatchObject({ kind: 'confirm', message: uri, confirmLabel: '열기' });
    settleDialog(first?.id ?? -1, 'cancel');
    await vi.waitFor(() => expect(useDialogStore.getState().queue).toEqual([]));
    expect(opened).toEqual([]);

    activateLink('tab-x', link);
    settleDialog(useDialogStore.getState().queue[0]?.id ?? -1, 'confirm');
    await vi.waitFor(() => expect(opened).toEqual([uri]));

    fail = true;
    activateLink('tab-x', link);
    settleDialog(useDialogStore.getState().queue[0]?.id ?? -1, 'confirm');
    await vi.waitFor(() => expect(useDocsStore.getState().notices.map((notice) => notice.message)).toContain('주소를 열지 못했습니다.'));
  });
});

describe('보기 단축키', () => {
  it('Cmd+1/2/3 은 연속·한 쪽·두 쪽으로 바꾸고(입력란에서도), Cmd+D 는 지금 쪽 책갈피를 켜고 끕니다', async () => {
    const manager = createShortcutManager({ isMac: true });
    registerViewShortcuts(manager);
    const offCommands = registerLayoutCommands();
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(true));
    installViewerHandle(tabId, createRecordingHandle());
    reportPage(tabId, 4);

    manager.handleKeyDown(key('Digit2', { metaKey: true }));
    expect(currentLayoutMode()).toBe('single');
    manager.handleKeyDown(key('Digit3', { metaKey: true, target: textInput }));
    expect(currentLayoutMode()).toBe('spread');
    manager.handleKeyDown(key('Digit1', { metaKey: true }));
    expect(currentLayoutMode()).toBe('continuous');
    // 예전 단축키(Cmd+Shift+P)는 더 쓰지 않습니다(Cmd+P 인쇄와 헷갈리지 않게).
    expect(manager.handleKeyDown(key('KeyP', { metaKey: true, shiftKey: true }))).toBe(false);
    offCommands();

    manager.handleKeyDown(key('KeyD', { metaKey: true }));
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.list.map((b) => b.page)).toEqual([4]));
    manager.handleKeyDown(key('KeyD', { metaKey: true }));
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.list).toEqual([]));
  });

  it('Cmd+D 로 새로 달면 사이드바를 책갈피 패널로 열고 이름 입력을 시작하며, 끌 때는 바로 끕니다', async () => {
    const manager = createShortcutManager({ isMac: true });
    registerViewShortcuts(manager);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(true));
    installViewerHandle(tabId, createRecordingHandle());
    reportPage(tabId, 2);
    useSettingsStore.getState().update('appearance', { sidebarOpen: false, sidebarPanel: 'thumbnails' });

    manager.handleKeyDown(key('KeyD', { metaKey: true }));
    expect(useSettingsStore.getState().settings.appearance).toMatchObject({ sidebarOpen: true, sidebarPanel: 'bookmarks' });
    await vi.waitFor(() => expect(useBookmarkStore.getState().renaming).toEqual({ tabId, page: 2, origin: 'new' }));

    // 이름 입력 중 다시 끄면 책갈피와 입력이 함께 사라지고 사이드바는 그대로 둡니다.
    useSettingsStore.getState().update('appearance', { sidebarPanel: 'outline' });
    manager.handleKeyDown(key('KeyD', { metaKey: true }));
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.list).toEqual([]));
    expect(useBookmarkStore.getState().renaming).toBeNull();
    expect(useSettingsStore.getState().settings.appearance.sidebarPanel).toBe('outline');
  });

  it('집중 모드에서 Cmd+D 는 사이드바를 열지 않고 이름 없이 달기만 합니다', async () => {
    const manager = createShortcutManager({ isMac: true });
    registerViewShortcuts(manager);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(true));
    installViewerHandle(tabId, createRecordingHandle());
    reportPage(tabId, 1);
    useSettingsStore.getState().update('appearance', { sidebarOpen: false });
    useUiStore.getState().setFocusMode(true);
    try {
      manager.handleKeyDown(key('KeyD', { metaKey: true }));
      await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.list.map((b) => b.page)).toEqual([1]));
      expect(useBookmarkStore.getState().renaming).toBeNull();
      expect(useSettingsStore.getState().settings.appearance.sidebarOpen).toBe(false);
    } finally {
      useUiStore.getState().setFocusMode(false);
    }
  });

  it('Cmd+D 는 저장용 보기 상태(펼침의 왼쪽)가 아니라 보고된 현재 쪽에 달고, 뷰어 상태가 없으면 달지 않습니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.loaded).toBe(true));
    installViewerHandle(tabId, createRecordingHandle({ page: 5, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 }));
    const toggle = vi.spyOn(useBookmarkStore.getState(), 'toggle');
    toggleBookmarkAtCurrentPage();
    expect(toggle).not.toHaveBeenCalled();
    reportPage(tabId, 6);
    toggleBookmarkAtCurrentPage();
    await vi.waitFor(() => expect(useBookmarkStore.getState().tabs.get(tabId)?.list.map((b) => b.page)).toEqual([6]));
  });

  it('열린 문서가 없으면 Cmd+D 는 처리하지 않습니다', () => {
    const manager = createShortcutManager({ isMac: true });
    registerViewShortcuts(manager);
    expect(manager.handleKeyDown(key('KeyD', { metaKey: true }))).toBe(false);
  });
});

describe('이전·다음 쪽', () => {
  it('뷰어가 없거나 첫 쪽·마지막 쪽이면 해당 방향을 쓸 수 없습니다', async () => {
    const { pageStepAvailability } = await import('./view-commands');
    const state = (page: number, pageCount = 3) => ({
      page,
      pageCount,
      zoom: 1,
      zoomMode: 'fit-width' as const,
      layoutMode: 'continuous' as const,
    });
    expect(pageStepAvailability(null)).toEqual({ prev: false, next: false });
    expect(pageStepAvailability(state(0, 0))).toEqual({ prev: false, next: false });
    expect(pageStepAvailability(state(0))).toEqual({ prev: false, next: true });
    expect(pageStepAvailability(state(1))).toEqual({ prev: true, next: true });
    expect(pageStepAvailability(state(2))).toEqual({ prev: true, next: false });
    expect(pageStepAvailability(state(0, 1))).toEqual({ prev: false, next: false });
  });

  it('활성 탭의 뷰어에 prevPage·nextPage 를 부르고, 탭이 없으면 아무것도 하지 않습니다', async () => {
    const { stepPage } = await import('./view-commands');
    expect(() => stepPage(1)).not.toThrow();
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const handle = createRecordingHandle();
    installViewerHandle(tabId, handle);

    stepPage(1);
    stepPage(-1);
    stepPage(1);

    expect(handle.calls.map((call) => call.method)).toEqual(['nextPage', 'prevPage', 'nextPage']);
  });
});
