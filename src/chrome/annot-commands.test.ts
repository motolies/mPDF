import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { setBackend, type Annotation } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import {
  DEFAULT_STYLES,
  createMemoryStorage,
  resetAnnotStore,
  resetCloseGuards,
  resetDocsStore,
  setPrefStorage,
  useAnnotStore,
  useDocsStore,
  useUiStore,
} from '../store';
import { closeSplit, setActivePane, toggleSplit } from '../viewer/panes';
import { escapeAnnotationStep, registerAnnotCommands, registerAnnotShortcuts } from './annot-commands';
import { resetCommands, runCommand } from './commands';
import { createShortcutManager, type ShortcutEvent, type ShortcutManager } from './shortcuts';
import { resetViewerDouble } from './testing/viewer-double';

/** 시험용 주석입니다. */
function annot(id: string, page = 0): Annotation {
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
    modified: '',
    foreign: false,
  };
}

const textArea = { tagName: 'TEXTAREA', isContentEditable: false } as unknown as EventTarget;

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

async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

let manager: ShortcutManager;
let tabId: string;
let offs: Array<() => void> = [];

beforeEach(async () => {
  setPrefStorage(createMemoryStorage());
  resetDocsStore();
  resetCloseGuards();
  resetAnnotStore();
  resetViewerDouble();
  resetCommands();
  setBackend(createMockBackend());
  manager = createShortcutManager({ isMac: true });
  offs = [registerAnnotShortcuts(manager), registerAnnotCommands()];
  tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
  useAnnotStore.getState().ensurePage(tabId, 0);
  await flush();
  useAnnotStore.getState().commit(tabId, [{ type: 'create', annotation: annot('mine') }]);
});

afterEach(() => {
  offs.forEach((off) => off());
  closeSplit(tabId);
  vi.unstubAllGlobals();
  setBackend(null);
  setPrefStorage(null);
});

/** 탭 상태입니다. */
const tab = () => useAnnotStore.getState().tabs.get(tabId);

describe('도구 단축키', () => {
  it('G/V/H/T/R/O/L/A/P/N 으로 도구를 고르고, 입력란에서는 발동하지 않습니다', () => {
    const expected: Array<[string, string]> = [
      ['KeyG', 'hand'],
      ['KeyH', 'highlight'],
      ['KeyT', 'freeText'],
      ['KeyR', 'square'],
      ['KeyO', 'circle'],
      ['KeyL', 'line'],
      ['KeyA', 'arrow'],
      ['KeyP', 'ink'],
      ['KeyN', 'note'],
      ['KeyV', 'select'],
    ];
    for (const [code, tool] of expected) {
      manager.handleKeyDown(key(code));
      expect(useAnnotStore.getState().tool).toBe(tool);
    }
    expect(manager.handleKeyDown(key('KeyR', { target: textArea }))).toBe(false);
    expect(useAnnotStore.getState().tool).toBe('select');
  });
});

describe('Esc 단계', () => {
  it('텍스트 편집 종료 → 선택 해제 → 쉬는 도구(기본 손) 순으로 한 단계씩 풀고, 풀 것이 없으면 처리하지 않습니다', () => {
    const store = useAnnotStore.getState();
    store.setTool('square');
    store.select(tabId, 'mine');
    store.setEditing(tabId, 'mine');

    manager.handleKeyDown(key('Escape'));
    expect(tab()).toMatchObject({ editingId: null, selectedId: 'mine' });
    manager.handleKeyDown(key('Escape'));
    expect(tab()?.selectedId).toBeNull();
    expect(useAnnotStore.getState().tool).toBe('square');
    manager.handleKeyDown(key('Escape'));
    expect(useAnnotStore.getState().tool).toBe('hand');
    expect(manager.handleKeyDown(key('Escape'))).toBe(false);
    expect(escapeAnnotationStep()).toBe(false);
  });

  it('쉬는 도구가 선택이면 마지막 단계에서 선택 도구로 돌아가고, 선택 도구에서는 더 풀 것이 없습니다', () => {
    const store = useAnnotStore.getState();
    store.setRestTool('select');
    store.setTool('ink');
    expect(manager.handleKeyDown(key('Escape'))).toBe(true);
    expect(useAnnotStore.getState().tool).toBe('select');
    expect(manager.handleKeyDown(key('Escape'))).toBe(false);
  });
});

describe('삭제와 실행 취소', () => {
  it('Delete/Backspace 는 선택한 주석을 지우고, 텍스트 편집 중이거나 입력란에서는 발동하지 않습니다', () => {
    const store = useAnnotStore.getState();
    store.select(tabId, 'mine');
    store.setEditing(tabId, 'mine');
    expect(manager.handleKeyDown(key('Delete'))).toBe(false);
    store.setEditing(tabId, null);
    expect(manager.handleKeyDown(key('Backspace', { target: textArea }))).toBe(false);
    expect(tab()?.byPage.get(0)?.some((a) => a.id === 'mine')).toBe(true);

    expect(manager.handleKeyDown(key('Delete'))).toBe(true);
    expect(tab()?.byPage.get(0)?.some((a) => a.id === 'mine')).toBe(false);
  });

  it('손 도구에서는 Delete/Backspace 를 받지 않습니다(주석을 건드리지 않는 읽기 도구)', () => {
    useAnnotStore.getState().select(tabId, 'mine');
    // 스토어는 손 도구로 바꿀 때 선택을 풀므로, 선택이 남은 채 손 도구가 된 상황을 직접 만듭니다.
    useAnnotStore.setState({ tool: 'hand' });
    expect(tab()?.selectedId).toBe('mine');
    expect(manager.handleKeyDown(key('Delete'))).toBe(false);
    expect(manager.handleKeyDown(key('Backspace'))).toBe(false);
    expect(tab()?.byPage.get(0)?.some((a) => a.id === 'mine')).toBe(true);
  });

  it('Cmd+Z/Cmd+Shift+Z 는 주석을 되돌리고 다시 하며, 입력란에서는 발동하지 않아 입력란 기본 실행 취소가 동작합니다', () => {
    expect(manager.handleKeyDown(key('KeyZ', { metaKey: true, target: textArea }))).toBe(false);
    expect(tab()?.canUndo).toBe(true);

    manager.handleKeyDown(key('KeyZ', { metaKey: true }));
    expect(tab()).toMatchObject({ canUndo: false, canRedo: true });
    manager.handleKeyDown(key('KeyZ', { metaKey: true, shiftKey: true }));
    expect(tab()).toMatchObject({ canUndo: true, canRedo: false });
  });

  it('메뉴로 undo 가 와도 포커스가 입력란이면 주석 대신 입력란의 기본 실행 취소를 실행합니다', () => {
    const execCommand: Mock<(command: string) => boolean> = vi.fn(() => true);
    vi.stubGlobal('document', {
      activeElement: { tagName: 'TEXTAREA', isContentEditable: false },
      body: {},
      execCommand,
      querySelector: () => null,
    });

    runCommand('undo', 'menu');

    expect(execCommand).toHaveBeenCalledWith('undo');
    expect(tab()?.canUndo).toBe(true);
  });

  it('모달 대화상자가 떠 있으면 메뉴 명령을 무시합니다', () => {
    vi.stubGlobal('document', { activeElement: null, body: {}, execCommand: vi.fn(), querySelector: () => ({}) });
    runCommand('undo', 'menu');
    expect(tab()?.canUndo).toBe(true);
  });
});

describe('저장 단축키', () => {
  it('Cmd+S 는 텍스트 편집 중에도 편집을 끝내고 저장합니다', async () => {
    useAnnotStore.getState().setEditing(tabId, 'mine');
    expect(manager.handleKeyDown(key('KeyS', { metaKey: true, target: textArea }))).toBe(true);
    await vi.waitFor(() => expect(tab()?.dirty).toBe(false));
    expect(tab()?.editingId).toBeNull();
  });

  it('단축키·메뉴·단추의 저장은 모두 사용자가 직접 누른 저장(explicit)으로 부릅니다', async () => {
    const original = useAnnotStore.getState().save;
    const save = vi.fn(async () => true);
    useAnnotStore.setState({ save });
    try {
      // 같은 명령이 다른 경로로 잇따라 오면 하나로 묶으므로, 경로마다 명령 표를 새로 만듭니다.
      const presses = [
        () => manager.handleKeyDown(key('KeyS', { metaKey: true })),
        () => runCommand('save', 'menu'),
        () => runCommand('save', 'ui'),
      ];
      for (const press of presses) {
        resetCommands();
        offs.push(registerAnnotCommands());
        press();
        await flush();
      }
    } finally {
      useAnnotStore.setState({ save: original });
    }
    expect(save.mock.calls).toEqual(Array.from({ length: 3 }, () => [tabId, { explicit: true }]));
  });
});

describe('쪽 개요가 열린 동안', () => {
  afterEach(() => useUiStore.setState({ overviewOpen: false }));

  it('도구 글자(지우개 E 포함)·Esc·Delete 단축키를 받지 않고, 닫히면 다시 받습니다', () => {
    useAnnotStore.getState().select(tabId, 'mine');
    useUiStore.setState({ overviewOpen: true });

    expect(manager.handleKeyDown(key('KeyE'))).toBe(false);
    expect(manager.handleKeyDown(key('KeyH'))).toBe(false);
    expect(manager.handleKeyDown(key('Escape'))).toBe(false);
    expect(manager.handleKeyDown(key('Delete'))).toBe(false);
    expect(useAnnotStore.getState().tool).toBe('select');
    expect(tab()?.selectedId).toBe('mine');

    useUiStore.setState({ overviewOpen: false });
    expect(manager.handleKeyDown(key('KeyE'))).toBe(true);
    expect(useAnnotStore.getState().tool).toBe('eraser');
  });
});

describe('참고 화면은 읽기 전용', () => {
  it('기본 화면의 편집과 선택을 풀고 도구·삭제·실행 취소를 차단합니다', () => {
    const store = useAnnotStore.getState();
    store.select(tabId, 'mine');
    store.setEditing(tabId, 'mine');
    toggleSplit(tabId);
    expect(tab()?.editingId).toBe('mine');
    setActivePane(tabId, 'reference');
    expect(tab()).toMatchObject({ editingId: null, selectedId: null, selectedIds: [] });

    // 왼쪽에서 늦게 끝난 입력이 뒤늦게 선택이나 편집기를 다시 열지 않아야 합니다.
    store.select(tabId, 'mine');
    store.selectMany(tabId, ['mine']);
    store.setEditing(tabId, 'mine');
    expect(tab()).toMatchObject({ editingId: null, selectedId: null, selectedIds: [] });
    for (const code of ['KeyP', 'KeyN', 'KeyE', 'Delete', 'Backspace', 'Escape']) {
      expect(manager.handleKeyDown(key(code))).toBe(false);
    }
    expect(manager.handleKeyDown(key('KeyZ', { metaKey: true }))).toBe(false);
    runCommand('undo', 'menu');
    expect(tab()?.canUndo).toBe(true);
    expect(tab()?.byPage.get(0)?.some((a) => a.id === 'mine')).toBe(true);

    setActivePane(tabId, 'primary');
    store.select(tabId, 'mine');
    expect(manager.handleKeyDown(key('Delete'))).toBe(true);
    expect(tab()?.byPage.get(0)?.some((a) => a.id === 'mine')).toBe(false);
    runCommand('undo', 'menu');
    setActivePane(tabId, 'reference');
    runCommand('redo', 'menu');
    expect(tab()?.canRedo).toBe(true);
    expect(tab()?.byPage.get(0)?.some((a) => a.id === 'mine')).toBe(true);
  });
});
