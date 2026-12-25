import { describe, expect, it, vi, type Mock } from 'vitest';

import {
  ariaKeyShortcuts,
  createShortcutManager,
  formatCombo,
  isEditableTarget,
  matchCombo,
  parseCombo,
  type ShortcutEvent,
} from './shortcuts';

/** 가짜 키 이벤트를 만듭니다. 기본은 보조키 없이 눌린 상태입니다. */
function keyEvent(code: string, init: Partial<ShortcutEvent> = {}): ShortcutEvent & { preventDefault: Mock<() => void> } {
  return {
    code,
    key: code.startsWith('Key') ? code.slice(3).toLowerCase() : code,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    target: null,
    ...init,
    preventDefault: vi.fn<() => void>(),
  };
}

const textInput = { tagName: 'INPUT', type: 'text', isContentEditable: false } as unknown as EventTarget;
const checkbox = { tagName: 'INPUT', type: 'checkbox', isContentEditable: false } as unknown as EventTarget;
const textarea = { tagName: 'TEXTAREA', isContentEditable: false } as unknown as EventTarget;
const editableDiv = { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget;
const button = { tagName: 'BUTTON', isContentEditable: false } as unknown as EventTarget;

describe('parseCombo', () => {
  it('보조키와 키를 물리 키 코드로 해석합니다', () => {
    expect(parseCombo('Mod+Shift+Z')).toMatchObject({ codes: ['KeyZ'], mod: true, shift: true, ctrl: false, alt: false });
    expect(parseCombo('V')).toMatchObject({ codes: ['KeyV'], mod: false });
    expect(parseCombo('Mod+0').codes).toEqual(['Digit0', 'Numpad0']);
    expect(parseCombo('Mod+=').codes).toEqual(['Equal']);
    expect(parseCombo('Mod+-').codes).toEqual(['Minus', 'NumpadSubtract']);
    expect(parseCombo('Escape').codes).toEqual(['Escape']);
    expect(parseCombo('Ctrl+Tab')).toMatchObject({ codes: ['Tab'], ctrl: true, mod: false });
  });

  it('모르는 보조키나 빈 키는 오류로 알립니다', () => {
    expect(() => parseCombo('Hyper+K')).toThrow('알 수 없는 보조키');
    expect(() => parseCombo('Mod+')).toThrow('형식이 잘못');
  });
});

describe('matchCombo (OS별 보조키)', () => {
  const modO = parseCombo('Mod+O');

  it('macOS 에서 Mod 는 Cmd 이고 Ctrl 로는 동작하지 않습니다', () => {
    expect(matchCombo(keyEvent('KeyO', { metaKey: true }), modO, true)).toBe(true);
    expect(matchCombo(keyEvent('KeyO', { ctrlKey: true }), modO, true)).toBe(false);
  });

  it('Windows 에서 Mod 는 Ctrl 이고 Win 키로는 동작하지 않습니다', () => {
    expect(matchCombo(keyEvent('KeyO', { ctrlKey: true }), modO, false)).toBe(true);
    expect(matchCombo(keyEvent('KeyO', { metaKey: true }), modO, false)).toBe(false);
  });

  it('지정하지 않은 보조키가 함께 눌리면 일치하지 않습니다', () => {
    expect(matchCombo(keyEvent('KeyO', { metaKey: true, shiftKey: true }), modO, true)).toBe(false);
    expect(matchCombo(keyEvent('KeyV', { altKey: true }), parseCombo('V'), true)).toBe(false);
  });

  it('한글 입력 상태(key 가 자모)에서도 물리 키로 맞춥니다', () => {
    expect(matchCombo(keyEvent('KeyV', { key: 'ㅍ' }), parseCombo('V'), true)).toBe(true);
  });

  it('code 가 비어 있으면 key 로 맞춥니다', () => {
    expect(matchCombo(keyEvent('', { key: 'v' }), parseCombo('V'), false)).toBe(true);
  });
});

describe('isEditableTarget', () => {
  it('글자를 입력받는 요소만 입력란으로 봅니다', () => {
    expect(isEditableTarget(textInput)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(editableDiv)).toBe(true);
    expect(isEditableTarget(checkbox)).toBe(false);
    expect(isEditableTarget(button)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe('createShortcutManager', () => {
  it('입력란에 포커스가 있으면 글자 단축키를 억제하고, allowInInput 단축키는 실행합니다', () => {
    const manager = createShortcutManager({ isMac: true });
    const tool = vi.fn();
    const open = vi.fn();
    manager.register({ keys: 'V', run: tool });
    manager.register({ keys: 'Mod+O', run: open, allowInInput: true });

    const inInput = keyEvent('KeyV', { target: textInput });
    expect(manager.handleKeyDown(inInput)).toBe(false);
    expect(tool).not.toHaveBeenCalled();
    expect(inInput.preventDefault).not.toHaveBeenCalled();

    expect(manager.handleKeyDown(keyEvent('KeyV', { target: checkbox }))).toBe(true);
    expect(manager.handleKeyDown(keyEvent('KeyO', { metaKey: true, target: textInput }))).toBe(true);
    expect(tool).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('같은 등록이라도 OS 에 따라 Cmd/Ctrl 를 고릅니다', () => {
    const mac = createShortcutManager({ isMac: true });
    const win = createShortcutManager({ isMac: false });
    const onMac = vi.fn();
    const onWin = vi.fn();
    mac.register({ keys: 'Mod+F', run: onMac });
    win.register({ keys: 'Mod+F', run: onWin });

    mac.handleKeyDown(keyEvent('KeyF', { ctrlKey: true }));
    win.handleKeyDown(keyEvent('KeyF', { metaKey: true }));
    expect(onMac).not.toHaveBeenCalled();
    expect(onWin).not.toHaveBeenCalled();

    mac.handleKeyDown(keyEvent('KeyF', { metaKey: true }));
    win.handleKeyDown(keyEvent('KeyF', { ctrlKey: true }));
    expect(onMac).toHaveBeenCalledTimes(1);
    expect(onWin).toHaveBeenCalledTimes(1);
  });

  it('처리한 키는 기본 동작을 막고, IME 조합 중이거나 이미 처리된 키는 건드리지 않습니다', () => {
    const manager = createShortcutManager({ isMac: true });
    const run = vi.fn();
    manager.register({ keys: 'H', run });

    const handled = keyEvent('KeyH');
    manager.handleKeyDown(handled);
    expect(handled.preventDefault).toHaveBeenCalled();

    manager.handleKeyDown(keyEvent('KeyH', { isComposing: true }));
    manager.handleKeyDown(keyEvent('KeyH', { keyCode: 229 }));
    manager.handleKeyDown(keyEvent('KeyH', { defaultPrevented: true }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('열린 대화상자·메뉴 안의 키는 가로채지 않아 Esc 가 그 대화상자·메뉴를 닫습니다', () => {
    const manager = createShortcutManager({ isMac: true });
    const run = vi.fn();
    manager.register({ keys: ['Escape', 'H'], run });
    /** `selector` 에만 걸리는(그 안에 있는) 가짜 요소입니다. */
    const inside = (selector: string) =>
      ({ tagName: 'BUTTON', isContentEditable: false, closest: (query: string) => (query === selector ? {} : null) }) as unknown as EventTarget;

    for (const target of [inside('dialog[open]'), inside('[popover]:popover-open')]) {
      const escape = keyEvent('Escape', { target });
      expect(manager.handleKeyDown(escape)).toBe(false);
      expect(escape.preventDefault).not.toHaveBeenCalled();
      expect(manager.handleKeyDown(keyEvent('KeyH', { target }))).toBe(false);
    }
    expect(run).not.toHaveBeenCalled();

    // 메뉴 밖(문서)에서는 그대로 동작합니다.
    expect(manager.handleKeyDown(keyEvent('Escape', { target: inside('.mpdf-viewer') }))).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('반복 입력은 allowRepeat 일 때만 실행하고, 아니면 기본 동작만 막습니다', () => {
    const manager = createShortcutManager({ isMac: false });
    const close = vi.fn();
    const zoom = vi.fn();
    manager.register({ keys: 'Mod+W', run: close });
    manager.register({ keys: 'Mod+=', run: zoom, allowRepeat: true });

    const repeatedClose = keyEvent('KeyW', { ctrlKey: true, repeat: true });
    expect(manager.handleKeyDown(repeatedClose)).toBe(true);
    expect(repeatedClose.preventDefault).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    manager.handleKeyDown(keyEvent('Equal', { ctrlKey: true, repeat: true }));
    expect(zoom).toHaveBeenCalledTimes(1);
  });

  it('나중에 등록한 단축키가 먼저 검사되고, when 이 false 면 앞의 등록으로 넘어갑니다', () => {
    const manager = createShortcutManager({ isMac: true });
    const closeSearch = vi.fn();
    const clearTool = vi.fn();
    let searchOpen = true;
    manager.register({ keys: 'Escape', run: clearTool });
    manager.register({ keys: 'Escape', run: closeSearch, when: () => searchOpen });

    manager.handleKeyDown(keyEvent('Escape'));
    searchOpen = false;
    manager.handleKeyDown(keyEvent('Escape'));

    expect(closeSearch).toHaveBeenCalledTimes(1);
    expect(clearTool).toHaveBeenCalledTimes(1);
  });

  it('declinable 단축키가 false 를 돌려주면 기본 동작을 막지 않고 앞의 등록으로 넘어갑니다', () => {
    const manager = createShortcutManager({ isMac: true });
    const fallback = vi.fn();
    let handled = false;
    manager.register({ keys: 'ArrowRight', run: fallback });
    manager.register({ keys: 'ArrowRight', declinable: true, run: () => handled });

    const declined = keyEvent('ArrowRight');
    expect(manager.handleKeyDown(declined)).toBe(true);
    expect(fallback).toHaveBeenCalledTimes(1);

    // 앞의 등록이 없으면 처리하지 않은 것으로 돌려주고 기본 동작(스크롤 등)을 그대로 둡니다.
    const alone = createShortcutManager({ isMac: true });
    alone.register({ keys: 'ArrowRight', declinable: true, run: () => handled });
    const untouched = keyEvent('ArrowRight');
    expect(alone.handleKeyDown(untouched)).toBe(false);
    expect(untouched.preventDefault).not.toHaveBeenCalled();

    handled = true;
    const taken = keyEvent('ArrowRight');
    expect(alone.handleKeyDown(taken)).toBe(true);
    expect(taken.preventDefault).toHaveBeenCalled();
  });

  it('해제 함수를 부르면 더는 동작하지 않습니다', () => {
    const manager = createShortcutManager({ isMac: true });
    const run = vi.fn();
    const off = manager.register({ keys: ['T', 'Shift+T'], run, description: '텍스트 상자' });
    expect(manager.list().map((item) => item.description)).toEqual(['텍스트 상자']);
    off();
    manager.handleKeyDown(keyEvent('KeyT'));
    expect(run).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
  });
});

describe('단축키 표시', () => {
  it('OS 관례에 맞게 표시합니다', () => {
    expect(formatCombo('Mod+O', true)).toBe('⌘O');
    expect(formatCombo('Mod+Shift+Z', true)).toBe('⇧⌘Z');
    expect(formatCombo('Mod+O', false)).toBe('Ctrl+O');
    expect(formatCombo('Mod+Shift+Z', false)).toBe('Ctrl+Shift+Z');
    expect(formatCombo('Mod+=', false)).toBe('Ctrl++');
    expect(formatCombo('Escape', true)).toBe('Esc');
  });

  it('aria-keyshortcuts 값을 만듭니다', () => {
    expect(ariaKeyShortcuts('Mod+O', true)).toBe('Meta+O');
    expect(ariaKeyShortcuts('Mod+O', false)).toBe('Control+O');
    expect(ariaKeyShortcuts('Mod+=', true)).toBe('Meta+=');
    expect(ariaKeyShortcuts('Escape', true)).toBe('Escape');
  });
});

describe('기호 키 표시', () => {
  it('쉼표·대괄호 같은 기호 키는 키 이름(Comma) 대신 글자로 보입니다', () => {
    expect(formatCombo('Mod+,', true)).toBe('⌘,');
    expect(formatCombo('Mod+,', false)).toBe('Ctrl+,');
    expect(formatCombo('Mod+Shift+]', true)).toBe('⇧⌘]');
    expect(ariaKeyShortcuts('Mod+,', true)).toBe('Meta+,');
  });
});
