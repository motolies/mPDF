import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import {
  bindDialogFocusReturn,
  bindToolbarFocusReturn,
  enteredByKeyboard,
  focusDocument,
  focusDocumentAfterPointer,
  focusIsIdle,
  listMayHandleKey,
  noteFocus,
  noteInput,
  resetFocusOrigin,
  returnFocusToDocument,
  trackFocusOrigin,
} from './focus-document';
import { docPanelDomId } from './ids';
import { createRecordingHandle, installViewerHandle, resetViewerDouble, type RecordingHandle } from './testing/viewer-double';
import { createMemoryStorage, resetDocsStore, setPrefStorage, useDocsStore } from '../store';
import { setBackend } from '../ipc';
import { createMockBackend } from '../ipc/mock';

/** 가짜 요소의 선택 사항입니다. */
interface FakeOptions {
  /** `closest` 가 자기 자신(또는 `ancestors` 의 값)을 돌려줄 선택자입니다. */
  inside?: readonly string[];
  attrs?: Record<string, string>;
  id?: string;
  extra?: Record<string, unknown>;
}

/** 가짜 요소입니다. */
function element(tagName: string, options: FakeOptions = {}): Element & { id: string } {
  const inside = options.inside ?? [];
  const attrs = options.attrs ?? {};
  const self: Record<string, unknown> = {
    tagName,
    id: options.id ?? '',
    isContentEditable: false,
    closest: (selector: string) => (selector.split(',').some((part) => inside.includes(part.trim())) ? self : null),
    matches: () => false,
    hasAttribute: (name: string) => name in attrs,
    getAttribute: (name: string) => attrs[name] ?? null,
    ...options.extra,
  };
  return self as unknown as Element & { id: string };
}

/** 리스너를 모아 두는 가짜 이벤트 대상입니다. */
function fakeTarget() {
  const listeners = new Map<string, Array<(event: Event) => void>>();
  return {
    listeners,
    addEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((item) => item !== listener),
      );
    },
    dispatch: (type: string, event: Record<string, unknown>) => {
      for (const listener of listeners.get(type) ?? []) listener(event as unknown as Event);
    },
  };
}

let tabId: string;
let handle: RecordingHandle;
let active: Element | null;
const body = element('BODY');
const panel = { inert: false, hidden: false, querySelector: () => null, focus: vi.fn() };

/** 뷰어 핸들이 받은 `focus` 호출 수입니다. */
const focusCount = () => handle.calls.filter((call) => call.method === 'focus').length;

beforeEach(async () => {
  setPrefStorage(createMemoryStorage());
  resetDocsStore();
  resetViewerDouble();
  resetFocusOrigin();
  setBackend(createMockBackend());
  tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
  handle = createRecordingHandle();
  installViewerHandle(tabId, handle);
  active = null;
  panel.inert = false;
  panel.hidden = false;
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => {
    run();
    return 0;
  });
  vi.stubGlobal('document', {
    get activeElement() {
      return active;
    },
    body,
    documentElement: element('HTML'),
    getElementById: (id: string) => (id === docPanelDomId(tabId) ? panel : null),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setBackend(null);
  setPrefStorage(null);
});

describe('포커스가 들어온 입력 종류 기록', () => {
  it('포인터로 누른 뒤 들어온 포커스는 포인터, 키를 누른 뒤 들어온 포커스는 키보드로 기억합니다', () => {
    const win = fakeTarget();
    const off = trackFocusOrigin(win);
    const clicked = element('BUTTON');
    const tabbed = element('BUTTON');

    win.dispatch('pointerdown', {});
    win.dispatch('focusin', { target: clicked });
    win.dispatch('keydown', { key: 'Tab' });
    win.dispatch('focusin', { target: tabbed });

    expect(enteredByKeyboard(clicked)).toBe(false);
    expect(enteredByKeyboard(tabbed)).toBe(true);

    // 보조키만 누른 것은 입력 종류를 바꾸지 않습니다(Cmd+클릭, 앱 전환).
    win.dispatch('pointerdown', {});
    win.dispatch('keydown', { key: 'Meta' });
    win.dispatch('focusin', { target: tabbed });
    expect(enteredByKeyboard(tabbed)).toBe(false);

    off();
    expect([...win.listeners.values()].every((list) => list.length === 0)).toBe(true);
  });
});

describe('focusDocument', () => {
  it('다음 화면 갱신 뒤 활성 탭 뷰어에 포커스를 주고, 가려진 패널(쪽 개요)·숨은 탭이면 주지 않습니다', () => {
    focusDocument(tabId);
    expect(focusCount()).toBe(1);
    panel.inert = true;
    focusDocument(tabId);
    panel.inert = false;
    panel.hidden = true;
    focusDocument(tabId);
    focusDocument(null);
    expect(focusCount()).toBe(1);
  });

  it('뷰어 핸들이 없으면 패널로 보냅니다', () => {
    resetViewerDouble();
    panel.focus.mockClear();
    focusDocument(tabId);
    expect(panel.focus).toHaveBeenCalledWith({ preventScroll: true });
  });
});

describe('focusIsIdle (돌려줘도 되는 자리인지)', () => {
  /** 지금 포커스 자리로 판정합니다. */
  const idle = (target: Element | null, options = {}) =>
    focusIsIdle({ activeElement: target, body, documentElement: element('HTML') } as never, tabId, options);

  it('body·포인터로 누른 단추는 돌려주고, 키보드로 들어간 단추는 두고 갑니다', () => {
    const clicked = element('BUTTON');
    const tabbed = element('BUTTON');
    noteInput('pointer');
    noteFocus(clicked);
    noteInput('keyboard');
    noteFocus(tabbed);
    expect(idle(null)).toBe(true);
    expect(idle(body)).toBe(true);
    expect(idle(clicked)).toBe(true);
    expect(idle(tabbed)).toBe(false);
    expect(idle(tabbed, { evenFromKeyboard: true })).toBe(true);
  });

  it('글자 입력란·대화상자·메뉴 안이면 두고 가고, within 안이면 키보드로 들어왔어도 돌려줍니다', () => {
    const toolbarButton = element('BUTTON', { inside: ['[role="toolbar"]'] });
    noteInput('keyboard');
    noteFocus(toolbarButton);
    expect(idle(element('INPUT', { extra: { type: 'text' } }), { evenFromKeyboard: true })).toBe(false);
    expect(idle(element('BUTTON', { inside: ['dialog[open]'] }), { evenFromKeyboard: true })).toBe(false);
    expect(idle(element('BUTTON', { inside: ['[popover]'] }), { evenFromKeyboard: true })).toBe(false);
    expect(idle(toolbarButton)).toBe(false);
    expect(idle(toolbarButton, { within: '[role="toolbar"]' })).toBe(true);
  });

  it('이미 그 탭의 문서 안(주석 포커스 자리 등)이면 옮기지 않고, 숨은 다른 탭의 문서에 남은 포커스는 옮깁니다', () => {
    const inPane = element('DIV', { inside: ['.doc-pane'], id: docPanelDomId(tabId) });
    const inOtherPane = element('DIV', { inside: ['.doc-pane'], id: docPanelDomId('other') });
    expect(idle(inPane, { evenFromKeyboard: true })).toBe(false);
    expect(idle(inOtherPane)).toBe(true);
  });

  it('returnFocusToDocument 는 갈 곳 없는 자리에서만 문서로 보냅니다', () => {
    const tabbed = element('BUTTON');
    noteInput('keyboard');
    noteFocus(tabbed);
    active = tabbed;
    returnFocusToDocument(tabId);
    expect(focusCount()).toBe(0);
    active = body;
    returnFocusToDocument(tabId);
    expect(focusCount()).toBe(1);
  });
});

describe('사이드바 항목 클릭 뒤', () => {
  it('포인터로 누르면 문서로 돌려주고, 키보드로 누르면(detail 0) 목록에 둡니다', () => {
    focusDocumentAfterPointer({ detail: 0 }, tabId);
    expect(focusCount()).toBe(0);
    focusDocumentAfterPointer({ detail: 1 }, tabId);
    expect(focusCount()).toBe(1);
  });
});

describe('사이드바 목록·트리의 키 처리 여부 (listMayHandleKey)', () => {
  const MOVE_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'];

  it('Tab 으로 들어간 목록·트리 항목에서는 화살표류를 목록이 처리합니다', () => {
    const listbox = element('DIV', { inside: ['[role="listbox"]'] });
    const treeItem = element('LI', { inside: ['[role="tree"]'] });
    noteInput('keyboard');
    noteFocus(listbox);
    noteFocus(treeItem);
    for (const key of MOVE_KEYS) {
      expect(listMayHandleKey({ key, target: listbox })).toBe(true);
      expect(listMayHandleKey({ key, target: treeItem })).toBe(true);
    }
  });

  it('빈 곳·스크롤 막대를 눌러 포커스만 남은 목록에서는 화살표류를 처리하지 않아 전역 쪽 넘김 키가 받습니다', () => {
    const clicked = element('DIV', { inside: ['[role="listbox"]'] });
    noteInput('pointer');
    noteFocus(clicked);
    for (const key of MOVE_KEYS) expect(listMayHandleKey({ key, target: clicked })).toBe(false);
    // 대상이 없는 이벤트도 처리하지 않습니다.
    expect(listMayHandleKey({ key: 'ArrowDown', target: null })).toBe(false);
  });

  it('Enter·Space 처럼 화살표류가 아닌 키는 들어온 방식과 무관하게 목록이 처리합니다', () => {
    const clicked = element('LI', { inside: ['[role="tree"]'] });
    noteInput('pointer');
    noteFocus(clicked);
    for (const key of ['Enter', ' ', 'Delete', 'F2']) expect(listMayHandleKey({ key, target: clicked })).toBe(true);
  });

  it('입력 기록이 없으면 :focus-visible 로 들어온 방식을 판정합니다', () => {
    const visible = element('DIV', { extra: { matches: (selector: string) => selector === ':focus-visible' } });
    expect(listMayHandleKey({ key: 'ArrowDown', target: visible })).toBe(true);
    expect(listMayHandleKey({ key: 'ArrowDown', target: element('DIV') })).toBe(false);
  });
});

describe('도구 줄 포커스 복귀 위임', () => {
  /** 도구 줄 행과 그 안의 단추들입니다. */
  function setup() {
    const row = fakeTarget();
    const members = new Set<unknown>();
    const root = { ...row, contains: (node: unknown) => members.has(node) } as unknown as HTMLElement;
    const off = bindToolbarFocusReturn(root);
    /** 행 안에 둘 요소를 만듭니다. */
    const make = (tagName: string, options: FakeOptions = {}) => {
      const item = element(tagName, {
        ...options,
        inside: [...(options.inside ?? []), 'button', 'input', '[role="toolbar"]'],
      });
      members.add(item);
      return item;
    };
    return { row, off, make };
  }

  it('포인터로 누른 단추는 누른 뒤 포커스를 문서로 돌려주고, 키보드로 누른 단추(detail 0)는 그대로 둡니다', () => {
    const { row, off, make } = setup();
    const zoom = make('BUTTON');
    noteInput('pointer');
    noteFocus(zoom);
    active = zoom;
    row.dispatch('click', { detail: 1, target: zoom });
    expect(focusCount()).toBe(1);

    const tabbed = make('BUTTON');
    noteInput('keyboard');
    noteFocus(tabbed);
    active = tabbed;
    row.dispatch('click', { detail: 0, target: tabbed });
    expect(focusCount()).toBe(1);
    off();
  });

  it('글자 입력란·메뉴 트리거·메뉴 항목 클릭은 건너뛰고, 단추가 포커스를 다른 곳(검색 입력란)으로 보냈으면 두고 갑니다', () => {
    const { row, off, make } = setup();
    noteInput('pointer');
    row.dispatch('click', { detail: 1, target: make('INPUT', { extra: { type: 'text' } }) });
    row.dispatch('click', { detail: 1, target: make('BUTTON', { attrs: { popovertarget: 'menu', 'aria-haspopup': 'menu' } }) });
    row.dispatch('click', { detail: 1, target: make('BUTTON', { inside: ['[popover]'] }) });
    expect(focusCount()).toBe(0);

    const search = make('BUTTON');
    active = element('INPUT', { extra: { type: 'text' } });
    row.dispatch('click', { detail: 1, target: search });
    expect(focusCount()).toBe(0);
    off();
  });

  it('행 안 form 의 submit(쪽 번호 Enter)은 문서로 돌려줍니다', () => {
    const { row, off, make } = setup();
    const form = make('FORM');
    active = make('INPUT', { extra: { type: 'text' } });
    row.dispatch('submit', { target: form });
    expect(focusCount()).toBe(1);
    off();
  });

  it('포인터로 연 메뉴가 닫히면(항목 선택·Esc·바깥 클릭) 트리거로 돌아온 포커스를 문서로 옮기고, 키보드로 연 메뉴는 트리거에 둡니다', () => {
    const { row, off, make } = setup();
    const trigger = make('BUTTON', { attrs: { popovertarget: 'menu' } });
    const menu = make('DIV');

    noteInput('pointer');
    row.dispatch('toggle', { target: menu, newState: 'open' });
    // Esc 로 닫아 브라우저가 트리거로 포커스를 돌려준 경우입니다.
    noteInput('keyboard');
    noteFocus(trigger);
    active = trigger;
    row.dispatch('toggle', { target: menu, newState: 'closed' });
    expect(focusCount()).toBe(1);

    row.dispatch('toggle', { target: menu, newState: 'open' });
    row.dispatch('toggle', { target: menu, newState: 'closed' });
    expect(focusCount()).toBe(1);
    off();
  });

  it('data-keep-focus 단추는 돌려주지 않고, 그 속성의 메뉴 항목을 골라 닫힌 메뉴도 돌려주지 않습니다', () => {
    const { row, off, make } = setup();
    noteInput('pointer');
    const bookmark = make('BUTTON', { attrs: { 'data-keep-focus': '' } });
    active = bookmark;
    row.dispatch('click', { detail: 1, target: bookmark });
    expect(focusCount()).toBe(0);

    // 메뉴 항목의 closest('[popover]') 는 메뉴 요소를 돌려줍니다.
    const menu = make('DIV');
    const item = make('BUTTON', { attrs: { 'data-keep-focus': '' } });
    const closest = item.closest.bind(item);
    (item as unknown as { closest: (s: string) => unknown }).closest = (selector: string) =>
      selector === '[popover]' ? menu : closest(selector);
    row.dispatch('toggle', { target: menu, newState: 'open' });
    row.dispatch('click', { detail: 1, target: item });
    active = body;
    row.dispatch('toggle', { target: menu, newState: 'closed' });
    expect(focusCount()).toBe(0);

    // 다음에 다시 열었다 그냥 닫으면 평소처럼 돌려줍니다.
    row.dispatch('toggle', { target: menu, newState: 'open' });
    row.dispatch('toggle', { target: menu, newState: 'closed' });
    expect(focusCount()).toBe(1);
    off();
  });

  it('해제하면 리스너를 모두 뗍니다', () => {
    const { row, off } = setup();
    off();
    expect([...row.listeners.values()].every((list) => list.length === 0)).toBe(true);
  });
});

describe('대화상자가 닫힌 뒤', () => {
  it('포커스가 도구 줄 단추나 body 로 돌아오면 문서로 옮기고, 다른 대화상자 안이면 둡니다', () => {
    const doc = fakeTarget();
    const off = bindDialogFocusReturn(doc as unknown as Document);
    const more = element('BUTTON', { inside: ['[role="toolbar"]'] });
    noteInput('keyboard');
    noteFocus(more);

    active = more;
    doc.dispatch('close', { target: element('DIALOG') });
    expect(focusCount()).toBe(1);

    active = element('BUTTON', { inside: ['dialog[open]'] });
    doc.dispatch('close', { target: element('DIALOG') });
    // 대화상자가 아닌 요소의 close 는 무시합니다.
    active = body;
    doc.dispatch('close', { target: element('DIV') });
    expect(focusCount()).toBe(1);
    off();
  });
});
