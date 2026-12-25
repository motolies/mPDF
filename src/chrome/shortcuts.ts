// 앱 전역 단축키 관리자입니다.
// 단축키는 `'Mod+O'`, `'Mod+Shift+Z'`, `'V'`, `'Escape'` 처럼 적습니다. `Mod` 는 macOS 에서 Cmd, 그 밖에서는 Ctrl 입니다.
// 키는 `KeyboardEvent.code`(물리 키)로 맞춥니다. 한글 입력 상태에서도 V·H·T 같은 글자 단축키가 동작하게 하기 위해서입니다.
import { useEffect, useEffectEvent } from 'react';

/** 단축키 등록 옵션입니다. */
export interface ShortcutOptions {
  /** 입력란(텍스트 입력, 편집 가능 영역)에 포커스가 있어도 동작할지 여부입니다. 기본 false 입니다. */
  allowInInput?: boolean;
  /** 키를 누르고 있을 때 반복 입력에도 동작할지 여부입니다. 기본 false 입니다. */
  allowRepeat?: boolean;
  /** false 를 돌려주면 이 단축키를 건너뛰고 먼저 등록된 다른 단축키를 찾습니다. */
  when?: () => boolean;
  /**
   * true 면 `run` 이 false 를 돌려줄 때 처리하지 않은 것으로 봅니다: 기본 동작을 막지 않고 먼저 등록된 다른 단축키를 찾습니다.
   * 실행해 봐야 처리 여부를 아는 단축키(쪽 넘김 키 등)에 씁니다. 이때 기본 동작은 `run` 이 끝난 뒤에 막습니다.
   */
  declinable?: boolean;
  /** 도움말·툴팁에 쓸 설명입니다. */
  description?: string;
}

/** 등록할 단축키 하나입니다. */
export interface ShortcutDefinition extends ShortcutOptions {
  keys: string | readonly string[];
  /** 단축키 동작입니다. `declinable` 일 때만 반환값(false = 처리 안 함)을 봅니다. */
  run: (event: KeyboardEvent) => void | boolean;
}

/** 해석한 키 조합입니다. */
export interface ParsedCombo {
  codes: readonly string[];
  /** `code` 가 비어 있는 이벤트(가상 키보드 등)에서 비교할 `key` 값(소문자)입니다. */
  keys: readonly string[];
  mod: boolean;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
}

/** 일치 판정에 쓰는 키 이벤트의 필드입니다(테스트에서 가짜 이벤트를 쓰기 위해 좁힘). */
export type ShortcutEvent = Pick<
  KeyboardEvent,
  'code' | 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'repeat' | 'isComposing' | 'keyCode' | 'defaultPrevented' | 'target'
> & { preventDefault(): void };

/** 기호 키 이름을 물리 키 코드로 바꾸는 표입니다. */
const SYMBOL_CODES: Record<string, readonly string[]> = {
  '=': ['Equal'],
  '-': ['Minus', 'NumpadSubtract'],
  ',': ['Comma'],
  '.': ['Period'],
  '/': ['Slash'],
  ';': ['Semicolon'],
  "'": ['Quote'],
  '[': ['BracketLeft'],
  ']': ['BracketRight'],
  '\\': ['Backslash'],
  '`': ['Backquote'],
  Plus: ['NumpadAdd'],
  Enter: ['Enter', 'NumpadEnter'],
  Esc: ['Escape'],
  Del: ['Delete'],
};

/** 기호 키 코드를 키 글자로 바꾸는 표입니다(표시·aria-keyshortcuts 공용). */
const SYMBOL_KEYS: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Backquote: '`',
};

/** 화면 표시용 키 이름입니다. */
const KEY_LABELS: Record<string, string> = {
  ...SYMBOL_KEYS,
  Escape: 'Esc',
  Equal: '+',
  Minus: '-',
  NumpadAdd: '+',
  NumpadSubtract: '-',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Delete: 'Del',
};

/**
 * 단축키 문자열을 해석합니다.
 * 마지막 토막이 키이고 앞쪽은 보조키(Mod, Ctrl, Meta, Cmd, Shift, Alt, Option)입니다.
 */
export function parseCombo(combo: string): ParsedCombo {
  const parts = combo.split('+');
  const key = parts.pop();
  if (!key) throw new Error(`단축키 형식이 잘못되었습니다: "${combo}"`);

  const parsed = { mod: false, ctrl: false, meta: false, shift: false, alt: false };
  for (const part of parts) {
    switch (part.toLowerCase()) {
      case 'mod':
        parsed.mod = true;
        break;
      case 'ctrl':
      case 'control':
        parsed.ctrl = true;
        break;
      case 'meta':
      case 'cmd':
        parsed.meta = true;
        break;
      case 'shift':
        parsed.shift = true;
        break;
      case 'alt':
      case 'option':
        parsed.alt = true;
        break;
      default:
        throw new Error(`알 수 없는 보조키입니다: "${part}" (${combo})`);
    }
  }

  let codes: readonly string[];
  let keys: readonly string[];
  if (/^[a-z]$/i.test(key)) {
    codes = [`Key${key.toUpperCase()}`];
    keys = [key.toLowerCase()];
  } else if (/^[0-9]$/.test(key)) {
    codes = [`Digit${key}`, `Numpad${key}`];
    keys = [key];
  } else {
    codes = SYMBOL_CODES[key] ?? [key];
    keys = [key.length === 1 ? key : (codes[0] ?? key).toLowerCase()];
  }
  return { codes, keys, ...parsed };
}

/** 이벤트가 키 조합과 일치하는지 확인합니다. 지정하지 않은 보조키가 눌려 있으면 일치하지 않습니다. */
export function matchCombo(event: ShortcutEvent, combo: ParsedCombo, isMac: boolean): boolean {
  const keyMatches = event.code
    ? combo.codes.includes(event.code)
    : combo.keys.includes(event.key.toLowerCase());
  if (!keyMatches) return false;
  const needMeta = combo.meta || (isMac && combo.mod);
  const needCtrl = combo.ctrl || (!isMac && combo.mod);
  return (
    event.metaKey === needMeta && event.ctrlKey === needCtrl && event.shiftKey === combo.shift && event.altKey === combo.alt
  );
}

/** 글자를 입력받는 input 종류입니다. 체크박스·버튼 등은 단축키를 막지 않습니다. */
const TEXT_INPUT_TYPES = new Set([
  'text',
  'search',
  'email',
  'number',
  'password',
  'tel',
  'url',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
]);

/** 이벤트 대상이 글자를 입력받는 요소인지 확인합니다. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object' || !('tagName' in target)) return false;
  const element = target as HTMLElement;
  if (element.isContentEditable) return true;
  const tag = String(element.tagName).toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return TEXT_INPUT_TYPES.has(((element as HTMLInputElement).type || 'text').toLowerCase());
  return false;
}

/** 이벤트 대상이 열린 대화상자(`<dialog open>`) 안에 있는지 확인합니다. 대화상자가 떠 있는 동안 앱 단축키를 막는 데 씁니다. */
export function isInsideOpenDialog(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object' || !('closest' in target)) return false;
  return typeof (target as Element).closest === 'function' && (target as Element).closest('dialog[open]') !== null;
}

/**
 * 이벤트 대상이 열린 popover 메뉴 안에 있는지 확인합니다. 메뉴가 열린 동안의 키(Esc 로 닫기, 글자 키)는 메뉴의 것이라
 * 앱 단축키가 가로채지 않습니다. 가로채면 Esc 가 메뉴를 닫지 못한 채 주석 도구만 풉니다(기본 동작을 막기 때문).
 * 앱 툴팁(`popover="manual"`)은 포커스를 받지 않으므로 해당하지 않습니다.
 */
export function isInsideOpenMenu(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object' || !('closest' in target)) return false;
  if (typeof (target as Element).closest !== 'function') return false;
  try {
    return (target as Element).closest('[popover]:popover-open') !== null;
  } catch {
    // `:popover-open` 을 모르는 엔진이면 메뉴가 없는 것으로 봅니다.
    return false;
  }
}

/** 모달 대화상자가 떠 있는지 확인합니다(메뉴 명령을 막는 데 씀). */
export function isModalOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector('dialog:modal') !== null;
}

/** 지금 포커스가 글자 입력란에 있는지 확인합니다. */
export function isEditingText(): boolean {
  return typeof document !== 'undefined' && isEditableTarget(document.activeElement);
}

/** 현재 실행 중인 OS 가 macOS(또는 iOS)인지 확인합니다. */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.platform || nav.userAgent;
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** 단축키를 화면에 표시할 글자로 바꿉니다. 예: macOS `⌘O`, Windows `Ctrl+O`. */
export function formatCombo(combo: string, isMac: boolean = isMacPlatform()): string {
  const parsed = parseCombo(combo);
  const code = parsed.codes[0] ?? '';
  const key =
    KEY_LABELS[code] ?? (code.startsWith('Key') ? code.slice(3) : code.startsWith('Digit') ? code.slice(5) : code);
  if (isMac) {
    return `${parsed.ctrl ? '⌃' : ''}${parsed.alt ? '⌥' : ''}${parsed.shift ? '⇧' : ''}${parsed.mod || parsed.meta ? '⌘' : ''}${key}`;
  }
  const mods = [
    parsed.mod || parsed.ctrl ? 'Ctrl' : '',
    parsed.meta ? 'Win' : '',
    parsed.alt ? 'Alt' : '',
    parsed.shift ? 'Shift' : '',
  ].filter(Boolean);
  return [...mods, key].join('+');
}

/** 단축키를 `aria-keyshortcuts` 속성 값으로 바꿉니다. 예: macOS `Meta+O`, Windows `Control+O`. */
export function ariaKeyShortcuts(combo: string, isMac: boolean = isMacPlatform()): string {
  const parsed = parseCombo(combo);
  const code = parsed.codes[0] ?? '';
  const symbols: Record<string, string> = { ...SYMBOL_KEYS, Equal: '=', Minus: '-', NumpadAdd: '+', NumpadSubtract: '-' };
  const key = code.startsWith('Key') ? code.slice(3) : code.startsWith('Digit') ? code.slice(5) : (symbols[code] ?? code);
  return [
    parsed.ctrl || (!isMac && parsed.mod) ? 'Control' : '',
    parsed.meta || (isMac && parsed.mod) ? 'Meta' : '',
    parsed.alt ? 'Alt' : '',
    parsed.shift ? 'Shift' : '',
    key,
  ]
    .filter(Boolean)
    .join('+');
}

/** 단축키 관리자입니다. */
export interface ShortcutManager {
  /** 단축키를 등록하고, 해제 함수를 돌려줍니다. 나중에 등록한 것이 먼저 검사됩니다. */
  register(definition: ShortcutDefinition): () => void;
  /** 키 이벤트를 처리합니다. 단축키가 처리했으면 true 입니다. */
  handleKeyDown(event: ShortcutEvent): boolean;
  /** 등록된 단축키 목록입니다(도움말용). */
  list(): ShortcutDefinition[];
}

/** 단축키 관리자를 만듭니다. 전역 관리자 외에 테스트에서 따로 만들어 씁니다. */
export function createShortcutManager(options: { isMac: boolean }): ShortcutManager {
  const entries: Array<{ definition: ShortcutDefinition; combos: ParsedCombo[] }> = [];

  return {
    register(definition) {
      const keys = typeof definition.keys === 'string' ? [definition.keys] : definition.keys;
      const entry = { definition, combos: keys.map(parseCombo) };
      entries.push(entry);
      return () => {
        const index = entries.indexOf(entry);
        if (index >= 0) entries.splice(index, 1);
      };
    },

    handleKeyDown(event) {
      // 다른 처리기가 이미 쓴 키, IME 조합 중인 키, 대화상자·열린 메뉴 안의 키는 건드리지 않습니다.
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
      if (isInsideOpenDialog(event.target) || isInsideOpenMenu(event.target)) return false;
      const editable = isEditableTarget(event.target);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (!entry) continue;
        const { definition, combos } = entry;
        if (editable && !definition.allowInInput) continue;
        if (!combos.some((combo) => matchCombo(event, combo, options.isMac))) continue;
        if (definition.when && !definition.when()) continue;
        // 반복 입력을 허용하지 않는 단축키는 브라우저 기본 동작만 막고 실행하지 않습니다.
        if (event.repeat && !definition.allowRepeat) {
          event.preventDefault();
          return true;
        }
        if (definition.declinable) {
          // 처리 여부를 실행해 봐야 아는 단축키입니다. 처리하지 않았으면 기본 동작을 그대로 두고 다음 단축키를 찾습니다.
          if (definition.run(event as KeyboardEvent) === false) continue;
          event.preventDefault();
          return true;
        }
        event.preventDefault();
        definition.run(event as KeyboardEvent);
        return true;
      }
      return false;
    },

    list: () => entries.map((entry) => entry.definition),
  };
}

let globalManager: ShortcutManager | null = null;

/** 창 전체의 keydown 을 듣는 전역 관리자를 돌려줍니다. 처음 부를 때 만들고 리스너를 붙입니다. */
export function getShortcutManager(): ShortcutManager {
  if (!globalManager) {
    const manager = createShortcutManager({ isMac: isMacPlatform() });
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', (event) => {
        manager.handleKeyDown(event);
      });
    }
    globalManager = manager;
  }
  return globalManager;
}

/**
 * 전역 단축키를 등록합니다. 반환값을 호출하면 해제합니다.
 * @example
 *   const off = registerShortcut({ keys: 'V', run: () => selectTool('select') });
 */
export function registerShortcut(definition: ShortcutDefinition): () => void {
  return getShortcutManager().register(definition);
}

/**
 * 컴포넌트가 마운트된 동안 전역 단축키를 등록하는 훅입니다.
 * `run`·`when` 은 항상 최신 값을 쓰므로 매번 새 함수를 넘겨도 다시 등록하지 않습니다.
 */
export function useShortcut(
  keys: string | readonly string[],
  run: (event: KeyboardEvent) => void,
  options: ShortcutOptions = {},
): void {
  const onRun = useEffectEvent(run);
  const isEnabled = useEffectEvent(() => options.when?.() ?? true);
  const keyId = typeof keys === 'string' ? keys : keys.join('|');
  const { allowInInput = false, allowRepeat = false, description } = options;

  useEffect(
    () =>
      registerShortcut({
        keys: keyId.split('|'),
        run: (event) => onRun(event),
        when: () => isEnabled(),
        allowInInput,
        allowRepeat,
        ...(description === undefined ? {} : { description }),
      }),
    [keyId, allowInInput, allowRepeat, description],
  );
}
