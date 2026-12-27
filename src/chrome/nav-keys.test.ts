import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import type { NavKey } from '../viewer/contract';
import { closeSplit, setActivePane, toggleSplit } from '../viewer/panes';
import { setBackend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { createMemoryStorage, resetDocsStore, setPrefStorage, useDocsStore, useUiStore } from '../store';
import { noteFocus, noteInput, resetFocusOrigin } from './focus-document';
import {
  LIST_KEYS,
  TREE_KEYS,
  describeNavFocus,
  navKeyOf,
  registerNavigationKeys,
  shouldHandleNavKey,
  type NavKeyContext,
} from './nav-keys';
import { createShortcutManager, type ShortcutEvent, type ShortcutManager } from './shortcuts';
import { createRecordingHandle, installViewerHandle, resetViewerDouble, type RecordingHandle } from './testing/viewer-double';

/** 판정용 기본 상황입니다(포커스 없음, 가린 것 없음). */
const base: NavKeyContext = { place: 'none', keyboardEntered: false, modalOpen: false, menuOpen: false, overviewOpen: false };

/** 모든 탐색 키입니다. */
const ALL_KEYS: readonly NavKey[] = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '];

/** 썸네일 목록이 `data-nav-keys` 로 적은 키입니다. */
const THUMB_KEYS: readonly NavKey[] = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'];

/** 이 상황에서 전역 쪽 넘김이 받는 키만 골라 돌려줍니다. */
const accepted = (context: Partial<NavKeyContext>) => ALL_KEYS.filter((key) => shouldHandleNavKey({ ...base, ...context }, key));

/** 가짜 요소입니다. `inside` 에 든 선택자에 대해 `closest` 가 자기 자신을 돌려줍니다. */
function element(tagName: string, inside: readonly string[] = [], extra: Record<string, unknown> = {}): Element {
  const self = {
    tagName,
    isContentEditable: false,
    closest: (selector: string) => (selector.split(',').some((part) => inside.includes(part.trim())) ? self : null),
    matches: () => false,
    ...extra,
  };
  return self as unknown as Element;
}

/** 가짜 요소의 `matches` 입니다. 쉼표로 묶은 선택자 가운데 `selectors` 에 든 것이 있으면 맞습니다. */
const matching =
  (...selectors: string[]) =>
  (selector: string) =>
    selector.split(',').some((part) => selectors.includes(part.trim()));

describe('shouldHandleNavKey (전역 탐색 키를 받을지)', () => {
  it.each<[string, Partial<NavKeyContext>, NavKey, boolean]>([
    ['단추 + 화살표(키보드로 들어감)', { place: 'control', keyboardEntered: true }, 'ArrowRight', true],
    ['단추 + PageDown·Home(키보드로 들어감)', { place: 'control', keyboardEntered: true }, 'PageDown', true],
    ['단추 + Space(키보드로 들어감) → 단추 누르기', { place: 'control', keyboardEntered: true }, ' ', false],
    ['단추 + Space(포인터로 눌러 포커스만 남음)', { place: 'control', keyboardEntered: false }, ' ', true],
    ['목록 + ↓(키보드로 들어감) → 항목 이동', { place: 'list', keyboardEntered: true, listKeys: LIST_KEYS }, 'ArrowDown', false],
    ['목록 + ↑(키보드로 들어감) → 항목 이동', { place: 'list', keyboardEntered: true, listKeys: LIST_KEYS }, 'ArrowUp', false],
    ['목록 + →(키보드로 들어감)', { place: 'list', keyboardEntered: true, listKeys: LIST_KEYS }, 'ArrowRight', true],
    ['목록 + ←(키보드로 들어감)', { place: 'list', keyboardEntered: true, listKeys: LIST_KEYS }, 'ArrowLeft', true],
    ['목록 + ↓(포인터로 들어감)', { place: 'list', keyboardEntered: false, listKeys: LIST_KEYS }, 'ArrowDown', true],
    ['트리 + →(키보드로 들어감) → 펼치기', { place: 'list', keyboardEntered: true, listKeys: TREE_KEYS }, 'ArrowRight', false],
    ['트리 + ←(키보드로 들어감) → 접기', { place: 'list', keyboardEntered: true, listKeys: TREE_KEYS }, 'ArrowLeft', false],
    ['슬라이더 + 화살표(키보드로 들어감) → 값 조절', { place: 'value', keyboardEntered: true }, 'ArrowRight', false],
    ['슬라이더 + 화살표(포인터로 들어감)', { place: 'value', keyboardEntered: false }, 'ArrowRight', true],
    ['글자 입력란 + 화살표 → 커서 이동', { place: 'text' }, 'ArrowRight', false],
    ['대화상자 + 화살표', { place: 'dialog' }, 'ArrowDown', false],
    ['메뉴 + 화살표', { place: 'menu' }, 'ArrowDown', false],
    ['주석 포커스 자리 + 화살표 → 주석 이동', { place: 'annotation' }, 'ArrowLeft', false],
    ['쪽 개요가 열림', { place: 'document', overviewOpen: true }, 'ArrowRight', false],
  ])('%s: 받음=%s', (_name, context, key, expected) => {
    expect(shouldHandleNavKey({ ...base, ...context }, key)).toBe(expected);
  });

  it('포커스가 없거나 문서 영역에 있으면 모든 키를 받습니다', () => {
    expect(accepted({ place: 'none' })).toEqual(ALL_KEYS);
    expect(accepted({ place: 'document' })).toEqual(ALL_KEYS);
  });

  it('키보드로 들어간 단추에서는 Space 만 남기고, 포인터로 누른 단추에서는 모두 받습니다', () => {
    expect(accepted({ place: 'control', keyboardEntered: true })).toEqual(ALL_KEYS.filter((key) => key !== ' '));
    expect(accepted({ place: 'control', keyboardEntered: false })).toEqual(ALL_KEYS);
  });

  it('키보드로 들어간 목록·트리는 그 목록이 쓰는 키만 남기고 나머지를 받습니다', () => {
    expect(accepted({ place: 'list', keyboardEntered: true, listKeys: LIST_KEYS })).toEqual(['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', ' ']);
    expect(accepted({ place: 'list', keyboardEntered: true, listKeys: THUMB_KEYS })).toEqual(['ArrowLeft', 'ArrowRight', ' ']);
    expect(accepted({ place: 'list', keyboardEntered: true, listKeys: TREE_KEYS })).toEqual(['PageUp', 'PageDown']);
    // 목록이 쓰는 키를 모르면 목록의 기본값(↑/↓·Home/End)으로 봅니다.
    expect(accepted({ place: 'list', keyboardEntered: true })).toEqual(['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', ' ']);
    expect(accepted({ place: 'list', keyboardEntered: false, listKeys: TREE_KEYS })).toEqual(ALL_KEYS);
  });

  it('키보드로 들어간 값 조절 조작부는 모든 키를 쓰고, 포인터로 들어갔으면 모두 받습니다', () => {
    expect(accepted({ place: 'value', keyboardEntered: true })).toEqual([]);
    expect(accepted({ place: 'value', keyboardEntered: false })).toEqual(ALL_KEYS);
  });

  it('글자 입력란·주석 포커스 자리·대화상자·메뉴 안에서는 받지 않습니다', () => {
    for (const place of ['text', 'annotation', 'dialog', 'menu'] as const) {
      expect(accepted({ place, keyboardEntered: true })).toEqual([]);
      expect(accepted({ place, keyboardEntered: false })).toEqual([]);
    }
  });

  it('모달·메뉴·쪽 개요가 열려 있으면 문서나 포인터로 누른 단추에 포커스가 있어도 받지 않습니다', () => {
    for (const place of ['document', 'control'] as const) {
      expect(accepted({ place, modalOpen: true })).toEqual([]);
      expect(accepted({ place, menuOpen: true })).toEqual([]);
      expect(accepted({ place, overviewOpen: true })).toEqual([]);
    }
  });
});

describe('describeNavFocus (포커스 자리 알아내기)', () => {
  beforeEach(() => resetFocusOrigin());

  it('body·없음은 none, 뷰어·문서 패널 안은 document 입니다', () => {
    const body = element('BODY');
    expect(describeNavFocus(null).place).toBe('none');
    expect(describeNavFocus(body, { body, documentElement: element('HTML') } as never).place).toBe('none');
    expect(describeNavFocus(element('DIV', ['.mpdf-viewer'])).place).toBe('document');
    expect(describeNavFocus(element('SECTION', ['.doc-pane'])).place).toBe('document');
  });

  it('입력란·대화상자·메뉴·주석 포커스 자리를 가려냅니다(주석 자리는 뷰어 안이어도 annotation)', () => {
    expect(describeNavFocus(element('INPUT', [], { type: 'text' })).place).toBe('text');
    expect(describeNavFocus(element('DIV', [], { isContentEditable: true })).place).toBe('text');
    expect(describeNavFocus(element('BUTTON', ['dialog[open]'])).place).toBe('dialog');
    expect(describeNavFocus(element('BUTTON', ['[popover]'])).place).toBe('menu');
    expect(describeNavFocus(element('DIV', ['.annot-focus', '.mpdf-viewer'])).place).toBe('annotation');
  });

  it('조작부는 포커스가 들어올 때의 입력 종류로 키보드 진입을 판정합니다', () => {
    const clicked = element('BUTTON');
    const tabbed = element('BUTTON');
    noteInput('pointer');
    noteFocus(clicked);
    noteInput('keyboard');
    noteFocus(tabbed);
    expect(describeNavFocus(clicked)).toEqual({ place: 'control', keyboardEntered: false });
    expect(describeNavFocus(tabbed)).toEqual({ place: 'control', keyboardEntered: true });
  });

  it('입력 기록이 없는 조작부는 :focus-visible 로 판정합니다', () => {
    const visible = element('BUTTON', [], { matches: (selector: string) => selector === ':focus-visible' });
    expect(describeNavFocus(visible).keyboardEntered).toBe(true);
    expect(describeNavFocus(element('BUTTON')).keyboardEntered).toBe(false);
  });

  it('탭 줄·사이드바 전환 단추(tablist 안의 tab)는 일반 조작부입니다', () => {
    expect(describeNavFocus(element('BUTTON', ['[role="tablist"]'], { role: 'tab' })).place).toBe('control');
  });

  it('문서 위에 뜬 단추(꺼내기 막대)는 일반 조작부이고, 그 밖의 문서 안 요소는 문서입니다', () => {
    const extractButton = element('BUTTON', ['.mpdf-viewer', '[role="toolbar"]']);
    noteInput('keyboard');
    noteFocus(extractButton);
    expect(describeNavFocus(extractButton)).toEqual({ place: 'control', keyboardEntered: true });
    expect(describeNavFocus(element('DIV', ['.mpdf-viewer'], { role: 'link' })).place).toBe('document');
  });

  it('목차 트리 안은 트리 키(←/→ 포함), 목록(listbox) 안은 목록 키를 쓰는 목록입니다', () => {
    const treeItem = element('LI', ['[role="tree"]']);
    const listbox = element('DIV', ['[role="listbox"]']);
    noteInput('keyboard');
    noteFocus(treeItem);
    noteFocus(listbox);
    expect(describeNavFocus(treeItem)).toEqual({ place: 'list', keyboardEntered: true, listKeys: TREE_KEYS });
    expect(describeNavFocus(listbox)).toEqual({ place: 'list', keyboardEntered: true, listKeys: LIST_KEYS });
  });

  it('목록 요소에 data-nav-keys 로 적은 키가 있으면 그 키를 씁니다(썸네일의 PageUp/PageDown)', () => {
    const thumbs = element('DIV', ['[role="listbox"]'], {
      getAttribute: (name: string) => (name === 'data-nav-keys' ? 'ArrowUp ArrowDown PageUp PageDown Home End' : null),
    });
    expect(describeNavFocus(thumbs).listKeys).toEqual(THUMB_KEYS);
  });

  it('슬라이더·라디오 단추·role=slider·너비 조절 구분선은 값 조절 조작부입니다(대화상자 안이면 대화상자)', () => {
    const range = element('INPUT', [], { type: 'range', matches: matching('input[type="range"]') });
    noteInput('keyboard');
    noteFocus(range);
    expect(describeNavFocus(range)).toEqual({ place: 'value', keyboardEntered: true });
    expect(describeNavFocus(element('INPUT', [], { type: 'radio', matches: matching('input[type="radio"]') })).place).toBe('value');
    expect(describeNavFocus(element('DIV', [], { matches: matching('[role="slider"]') })).place).toBe('value');
    expect(describeNavFocus(element('DIV', [], { matches: matching('[role="separator"][aria-valuenow]') })).place).toBe('value');
    expect(
      describeNavFocus(element('INPUT', ['dialog[open]'], { type: 'radio', matches: matching('input[type="radio"]') })).place,
    ).toBe('dialog');
  });
});

describe('navKeyOf', () => {
  it('물리 키 코드로 탐색 키를 찾고, Space 는 공백 글자입니다', () => {
    expect(navKeyOf({ code: 'ArrowRight', key: 'ArrowRight' })).toBe('ArrowRight');
    expect(navKeyOf({ code: 'Space', key: ' ' })).toBe(' ');
    expect(navKeyOf({ code: '', key: ' ' })).toBe(' ');
    expect(navKeyOf({ code: 'KeyA', key: 'a' })).toBeNull();
  });
});

describe('registerNavigationKeys (전역 쪽 넘김 키)', () => {
  let manager: ShortcutManager;
  let handle: RecordingHandle;
  let tabId: string;
  let off: () => void;

  /** 가짜 키 이벤트입니다. `preventDefault` 를 부르면 `defaultPrevented` 가 참이 됩니다. */
  function key(code: string, init: Partial<ShortcutEvent> = {}): ShortcutEvent {
    const event: ShortcutEvent = {
      code,
      key: code === 'Space' ? ' ' : code,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 0,
      defaultPrevented: false,
      target: null,
      preventDefault: () => {
        (event as { defaultPrevented: boolean }).defaultPrevented = true;
      },
      ...init,
    };
    return event;
  }

  /** 뷰어가 받은 탐색 키 호출입니다. */
  const navCalls = () => handle.calls.filter((call) => call.method === 'navigateByKey').map((call) => call.args);

  beforeEach(async () => {
    setPrefStorage(createMemoryStorage());
    resetDocsStore();
    resetViewerDouble();
    resetFocusOrigin();
    setBackend(createMockBackend());
    manager = createShortcutManager({ isMac: true });
    off = registerNavigationKeys(manager);
    tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    handle = createRecordingHandle();
    installViewerHandle(tabId, handle);
  });

  afterEach(() => {
    off();
    useUiStore.setState({ overviewOpen: false });
    setBackend(null);
    setPrefStorage(null);
  });

  it('←/→/↑/↓·PageUp/PageDown·Home/End·Space·Shift+Space 를 활성 뷰어에 넘기고, 처리하면 기본 동작을 막습니다', () => {
    for (const code of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']) {
      const event = key(code);
      expect(manager.handleKeyDown(event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(manager.handleKeyDown(key('Space'))).toBe(true);
    expect(manager.handleKeyDown(key('Space', { shiftKey: true }))).toBe(true);
    expect(navCalls()).toEqual([
      ['ArrowLeft', false],
      ['ArrowRight', false],
      ['ArrowUp', false],
      ['ArrowDown', false],
      ['PageUp', false],
      ['PageDown', false],
      ['Home', false],
      ['End', false],
      [' ', false],
      [' ', true],
    ]);
  });

  it('나란히 보기에서 전역 쪽 넘김은 활성 화면만 처리하고 분할 종료 즉시 기본 화면으로 돌아갑니다', () => {
    const reference = createRecordingHandle();
    toggleSplit(tabId);
    installViewerHandle(tabId, reference, 'reference');
    expect(manager.handleKeyDown(key('ArrowRight'))).toBe(true);
    setActivePane(tabId, 'reference');
    expect(manager.handleKeyDown(key('PageDown'))).toBe(true);
    expect(manager.handleKeyDown(key('End'))).toBe(true);
    closeSplit(tabId);
    expect(manager.handleKeyDown(key('Home'))).toBe(true);
    expect(navCalls()).toEqual([['ArrowRight', false], ['Home', false]]);
    expect(reference.calls).toEqual([
      { method: 'navigateByKey', args: ['PageDown', false] },
      { method: 'navigateByKey', args: ['End', false] },
    ]);
  });

  it('키를 누르고 있으면 반복 입력도 넘깁니다', () => {
    expect(manager.handleKeyDown(key('ArrowDown', { repeat: true }))).toBe(true);
    expect(navCalls()).toEqual([['ArrowDown', false]]);
  });

  it('뷰어가 처리하지 않으면(false) 기본 동작을 막지 않습니다', () => {
    handle.navigateResult = false;
    const event = key('ArrowLeft');
    expect(manager.handleKeyDown(event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it('뷰어 요소가 먼저 처리한 키(기본 동작이 막힌 키)는 다시 넘기지 않습니다', () => {
    expect(manager.handleKeyDown(key('ArrowDown', { defaultPrevented: true }))).toBe(false);
    expect(navCalls()).toEqual([]);
  });

  it('보조키가 붙은 화살표(Cmd+→ 등)는 받지 않습니다', () => {
    expect(manager.handleKeyDown(key('ArrowRight', { metaKey: true }))).toBe(false);
    expect(manager.handleKeyDown(key('ArrowRight', { shiftKey: true }))).toBe(false);
    expect(navCalls()).toEqual([]);
  });

  it('입력란·주석 포커스 자리·쪽 개요가 열린 동안에는 받지 않습니다', () => {
    expect(manager.handleKeyDown(key('ArrowRight', { target: element('INPUT', [], { type: 'text' }) }))).toBe(false);
    expect(manager.handleKeyDown(key('ArrowRight', { target: element('DIV', ['.annot-focus']) }))).toBe(false);
    useUiStore.setState({ overviewOpen: true });
    expect(manager.handleKeyDown(key('ArrowRight'))).toBe(false);
    expect(navCalls()).toEqual([]);
  });

  it('단추에 포커스가 있어도 화살표는 받고, Space 는 키보드로 들어간 단추면 단추 누르기로 남겨 둡니다', () => {
    const clicked = element('BUTTON', ['[role="toolbar"]']);
    noteInput('pointer');
    noteFocus(clicked);
    const space = key('Space', { target: clicked });
    expect(manager.handleKeyDown(space)).toBe(true);
    // keydown 의 기본 동작을 막으면 Space 가 포커스된 단추를 다시 누르지 않습니다.
    expect(space.defaultPrevented).toBe(true);

    const tabbed = element('BUTTON', ['[role="tablist"]']);
    noteInput('keyboard');
    noteFocus(tabbed);
    const arrow = key('ArrowRight', { target: tabbed });
    expect(manager.handleKeyDown(arrow)).toBe(true);
    expect(arrow.defaultPrevented).toBe(true);
    const press = key('Space', { target: tabbed });
    expect(manager.handleKeyDown(press)).toBe(false);
    // 기본 동작을 막지 않아 브라우저가 단추를 누릅니다.
    expect(press.defaultPrevented).toBe(false);
    expect(navCalls()).toEqual([
      [' ', false],
      ['ArrowRight', false],
    ]);
  });

  it('Tab 으로 들어간 꺼내기 막대 단추에서 화살표는 쪽을 넘기고, Space 는 단추 누르기로 남겨 둡니다', () => {
    const copyButton = element('BUTTON', ['.mpdf-viewer', '[role="toolbar"]']);
    noteInput('keyboard');
    noteFocus(copyButton);
    const arrow = key('ArrowDown', { target: copyButton });
    expect(manager.handleKeyDown(arrow)).toBe(true);
    expect(arrow.defaultPrevented).toBe(true);
    const press = key('Space', { target: copyButton });
    expect(manager.handleKeyDown(press)).toBe(false);
    expect(press.defaultPrevented).toBe(false);
    expect(navCalls()).toEqual([['ArrowDown', false]]);
  });

  it('Tab 으로 들어간 목록에서는 ↑/↓ 를 목록에 남기고 ←/→ 는 받습니다. 슬라이더에서는 받지 않습니다', () => {
    const list = element('DIV', ['[role="listbox"]']);
    const slider = element('INPUT', [], { type: 'range', matches: matching('input[type="range"]') });
    noteInput('keyboard');
    noteFocus(list);
    noteFocus(slider);
    expect(manager.handleKeyDown(key('ArrowDown', { target: list }))).toBe(false);
    expect(manager.handleKeyDown(key('ArrowRight', { target: list }))).toBe(true);
    expect(manager.handleKeyDown(key('ArrowRight', { target: slider }))).toBe(false);
    expect(navCalls()).toEqual([['ArrowRight', false]]);
  });

  it('포커스가 body 로 떨어진 뒤(주석 선택이 풀려 포커스 자리가 사라짐 등)에도 받습니다', () => {
    const body = element('BODY');
    vi.stubGlobal('document', { body, documentElement: element('HTML'), activeElement: body, querySelector: () => null });
    try {
      const event = key('ArrowRight', { target: body });
      expect(manager.handleKeyDown(event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(manager.handleKeyDown(key('Space', { target: body }))).toBe(true);
      expect(navCalls()).toEqual([
        ['ArrowRight', false],
        [' ', false],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('열린 문서가 없으면 받지 않습니다', async () => {
    await useDocsStore.getState().closeTab(tabId);
    expect(manager.handleKeyDown(key('ArrowRight'))).toBe(false);
  });

  it('시작 화면이 문서를 덮고 있으면 숨은 문서에 넘기지 않고, 포커스가 밖에 있을 때만 시작 화면으로 옮깁니다', () => {
    const inside = {};
    const start = { contains: (node: unknown) => node === inside, focus: vi.fn() };
    vi.stubGlobal('document', { querySelector: (selector: string) => (selector === '.start' ? start : null) });
    try {
      useDocsStore.getState().showStart();
      for (const code of ['ArrowDown', 'PageDown', 'End']) {
        const event = key(code);
        expect(manager.handleKeyDown(event)).toBe(false);
        expect(event.defaultPrevented).toBe(false);
      }
      expect(start.focus).toHaveBeenCalledTimes(3);
      manager.handleKeyDown(key('PageDown', { target: inside as EventTarget }));
      expect(start.focus).toHaveBeenCalledTimes(3);
      expect(navCalls()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
