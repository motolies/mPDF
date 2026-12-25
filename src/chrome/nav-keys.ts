// 쪽 넘김 키(←/→/↑/↓, PageUp/PageDown, Space/Shift+Space, Home/End)를 포커스 위치와 무관하게 받는 전역 단축키입니다.
// 활성 탭 뷰어의 `navigateByKey` 를 부르고, 뷰어가 처리했을 때만 기본 동작을 막습니다.
// 뷰어 요소 자신이 먼저 처리한 키(문서 영역에 포커스가 있을 때)는 기본 동작이 막혀 오므로 관리자가 건너뜁니다(이중 처리 없음).
// 목록·트리처럼 자기 onKeyDown 이 먼저 키를 쓰고 기본 동작을 막는 곳도 같은 이유로 이중 처리되지 않습니다.
//
// 원칙(스펙 5.3 화면 조작 원칙): 화살표·PageUp/PageDown·Home/End 는 쪽을 넘깁니다. 단추에 키보드 포커스가 있어도 그렇습니다.
// 받지 않는 경우(그 자리가 키를 스스로 씀):
//   - 글자 입력란·편집 가능 영역(관리자가 먼저 거름): 커서 이동
//   - 열린 대화상자 안(관리자가 먼저 거름)·popover 메뉴 안, 모달·메뉴·쪽 개요가 열려 있음: 항목 이동·쪽 고르기
//   - 주석 포커스 자리(`.annot-focus`): 주석 이동
//   - 키보드로 들어간 목록·트리에서 그 목록이 쓰는 키(↑/↓·Home/End 등, 트리는 ←/→ 도): 항목 이동·접기·펼치기.
//     그 목록이 쓰지 않는 키(목록의 ←/→ 등)는 받습니다.
//   - 키보드로 들어간 값 조절 조작부(슬라이더·라디오 단추·너비 조절 구분선): 값 조절
//   - 키보드로 들어간 단추 등의 Space: 그 단추 누르기
//   - 시작 화면이 떠 있음(문서를 열어 둔 채 띄운 경우 포함): 숨은 문서의 쪽을 넘기지 않고 시작 화면 스크롤
// 포인터로 눌러 포커스만 남은 조작부·목록·값 조절 조작부에서는 모두 받습니다.
import type { NavKey } from '../viewer/contract';
import { useDocsStore, useUiStore } from '../store';
import { getViewer } from '../viewer';
import { enteredByKeyboard } from './focus-document';
import { getShortcutManager, isEditableTarget, isModalOpen, type ShortcutManager } from './shortcuts';

/** 포커스가 있는 자리의 종류입니다. */
export type NavFocusPlace =
  /** 포커스 없음(body) */
  | 'none'
  /** 문서 영역(뷰어·문서 패널) */
  | 'document'
  /** 주석 포커스 자리(`.annot-focus`) */
  | 'annotation'
  /** 글자 입력란·편집 가능 영역·목록 상자(select) */
  | 'text'
  /** 열린 대화상자 안 */
  | 'dialog'
  /** popover 메뉴 안 */
  | 'menu'
  /** 목록·트리(`role="listbox"`·`role="tree"`: 사이드바의 썸네일·주석 목록·검색 결과·목차) */
  | 'list'
  /** 값을 조절하는 조작부(슬라이더·라디오 단추·너비 조절 구분선) */
  | 'value'
  /** 그 밖의 조작부(단추·탭·체크 상자 등, 문서 위에 뜬 꺼내기 막대의 단추 포함) */
  | 'control';

/** 전역 탐색 키를 받을지 판정하는 데 필요한 상황입니다. */
export interface NavKeyContext {
  place: NavFocusPlace;
  /** `place` 가 'list'·'value'·'control' 일 때 그 자리에 키보드로 들어왔는지 여부입니다. */
  keyboardEntered: boolean;
  /** `place` 가 'list' 일 때 그 목록이 스스로 쓰는 탐색 키입니다. 없으면 목록의 기본값(`LIST_KEYS`)입니다. */
  listKeys?: readonly NavKey[];
  /** 모달 대화상자가 떠 있는지 여부입니다. */
  modalOpen: boolean;
  /** popover 메뉴가 열려 있는지 여부입니다(툴팁 제외). */
  menuOpen: boolean;
  /** 쪽 개요가 열려 있는지 여부입니다. */
  overviewOpen: boolean;
}

/** 키 코드 → 뷰어 탐색 키입니다. 물리 키로 맞추므로 한글 입력 상태에서도 같습니다. */
const NAV_KEYS: Readonly<Record<string, NavKey>> = {
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Home: 'Home',
  End: 'End',
  Space: ' ',
};

/** 목록(`role="listbox"`)이 기본으로 쓰는 키입니다: ↑/↓·Home/End 로 항목 이동(주석 목록·검색 결과). */
export const LIST_KEYS: readonly NavKey[] = ['ArrowUp', 'ArrowDown', 'Home', 'End'];

/** 트리(`role="tree"`)가 기본으로 쓰는 키입니다: 목록 키 + ←/→ 접기·펼치기, Space 로 항목 열기(목차). */
export const TREE_KEYS: readonly NavKey[] = [...LIST_KEYS, 'ArrowLeft', 'ArrowRight', ' '];

/**
 * 목록이 기본값과 다른 키를 쓰면 목록 요소에 적는 속성입니다. 값은 키 코드를 빈칸으로 구분해 모두 적습니다.
 * 예: 썸네일 목록 `data-nav-keys="ArrowUp ArrowDown PageUp PageDown Home End"`.
 */
const LIST_KEYS_ATTRIBUTE = 'data-nav-keys';

/** 값을 조절하는 조작부 선택자입니다. 포커스가 있는 요소 자신에 맞춰 봅니다. */
const VALUE_CONTROL_SELECTOR = 'input[type="range"], input[type="radio"], [role="slider"], [role="separator"][aria-valuenow]';

/**
 * 전역 탐색 키를 받을지 판정합니다(순수 함수).
 * 포커스가 없거나 문서 영역에 있으면 받습니다. 조작부·목록·값 조절 조작부는 키보드로 들어갔을 때만 자기가 쓰는 키를 가져갑니다:
 * 단추 등은 Space, 목록은 그 목록이 쓰는 키(`listKeys`), 값 조절 조작부는 모든 키.
 */
export function shouldHandleNavKey(context: NavKeyContext, key: NavKey): boolean {
  if (context.modalOpen || context.menuOpen || context.overviewOpen) return false;
  switch (context.place) {
    case 'none':
    case 'document':
      return true;
    case 'control':
      // 키보드로 들어간 단추의 Space 는 그 단추를 누릅니다.
      return !(context.keyboardEntered && key === ' ');
    case 'list':
      return !context.keyboardEntered || !(context.listKeys ?? LIST_KEYS).includes(key);
    case 'value':
      return !context.keyboardEntered;
    case 'annotation':
    case 'text':
    case 'dialog':
    case 'menu':
      return false;
  }
}

/** `closest` 를 안전하게 부릅니다. */
function closestOf(element: Partial<Element>, selector: string): Element | null {
  return typeof element.closest === 'function' ? element.closest(selector) : null;
}

/** `matches` 를 안전하게 부릅니다(모르는 선택자·요소가 아닌 값이면 false). */
function matchesOf(element: Partial<Element>, selector: string): boolean {
  try {
    return typeof element.matches === 'function' && element.matches(selector);
  } catch {
    return false;
  }
}

/** 목록 요소가 스스로 쓰는 탐색 키입니다. `LIST_KEYS_ATTRIBUTE` 로 적었으면 그것, 아니면 `fallback` 입니다. */
function listKeysOf(list: Partial<Element>, fallback: readonly NavKey[]): readonly NavKey[] {
  const declared = typeof list.getAttribute === 'function' ? list.getAttribute(LIST_KEYS_ATTRIBUTE) : null;
  if (declared === null) return fallback;
  const keys: NavKey[] = [];
  for (const code of declared.split(/\s+/)) {
    const key = NAV_KEYS[code];
    if (key) keys.push(key);
  }
  return keys;
}

/** 포커스 판정에 쓰는 문서의 필드입니다(테스트에서 가짜 문서를 쓰기 위해 좁힘). */
export type NavDocumentLike = Pick<Document, 'body' | 'documentElement'>;

/**
 * 키 이벤트 대상(포커스가 있는 요소)이 어떤 자리인지 알아냅니다.
 * 'control'·'list'·'value' 면 키보드로 들어왔는지도, 'list' 면 그 목록이 쓰는 키도 함께 돌려줍니다.
 */
export function describeNavFocus(
  target: EventTarget | null,
  doc: NavDocumentLike | null = typeof document === 'undefined' ? null : document,
): Pick<NavKeyContext, 'place' | 'keyboardEntered' | 'listKeys'> {
  const element = target as Partial<Element> | null;
  if (!element || typeof element !== 'object' || !('tagName' in element)) return { place: 'none', keyboardEntered: false };
  if (doc && (element === doc.body || element === doc.documentElement)) return { place: 'none', keyboardEntered: false };
  if (isEditableTarget(target)) return { place: 'text', keyboardEntered: false };
  if (closestOf(element, 'dialog[open]')) return { place: 'dialog', keyboardEntered: false };
  if (closestOf(element, '[popover]')) return { place: 'menu', keyboardEntered: false };
  if (closestOf(element, '.annot-focus')) return { place: 'annotation', keyboardEntered: false };
  if (closestOf(element, '.mpdf-viewer, .doc-pane')) {
    // 문서 위에 뜬 단추(꺼내기 막대)는 일반 조작부입니다. 화살표는 문서와 같이 받고, 키보드로 들어갔으면 Space 는 단추 누르기로 둡니다.
    if (String(element.tagName).toUpperCase() !== 'BUTTON') return { place: 'document', keyboardEntered: false };
    return { place: 'control', keyboardEntered: enteredByKeyboard(element as Element) };
  }
  const keyboardEntered = enteredByKeyboard(element as Element);
  if (matchesOf(element, VALUE_CONTROL_SELECTOR)) return { place: 'value', keyboardEntered };
  const tree = closestOf(element, '[role="tree"]');
  if (tree) return { place: 'list', keyboardEntered, listKeys: listKeysOf(tree, TREE_KEYS) };
  const list = closestOf(element, '[role="listbox"]');
  if (list) return { place: 'list', keyboardEntered, listKeys: listKeysOf(list, LIST_KEYS) };
  return { place: 'control', keyboardEntered };
}

/** popover 메뉴가 열려 있는지 확인합니다. 앱 툴팁(`popover="manual"`)은 포커스를 받지 않으므로 셈하지 않습니다. */
export function isMenuOpen(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    return document.querySelector('[popover]:not([popover="manual"]):popover-open') !== null;
  } catch {
    // `:popover-open` 을 모르는 엔진이면 메뉴가 없는 것으로 봅니다.
    return false;
  }
}

/** 이벤트의 탐색 키입니다. `code` 가 비어 있으면 `key` 로 찾습니다. 탐색 키가 아니면 null 입니다. */
export function navKeyOf(event: Pick<KeyboardEvent, 'code' | 'key'>): NavKey | null {
  if (event.code) return NAV_KEYS[event.code] ?? null;
  if (event.key === ' ') return ' ';
  return NAV_KEYS[event.key] ?? null;
}

/** 지금 상황에서 이 키 이벤트(탐색 키 `key`)를 전역 탐색 키로 받을지 확인합니다. */
function navKeyAllowed(event: KeyboardEvent, key: NavKey): boolean {
  return shouldHandleNavKey(
    {
      ...describeNavFocus(event.target),
      modalOpen: isModalOpen(),
      menuOpen: isMenuOpen(),
      overviewOpen: useUiStore.getState().overviewOpen,
    },
    key,
  );
}

/**
 * 포커스가 시작 화면 밖(도구 막대 단추, body 등)에 있으면 시작 화면으로 옮깁니다.
 * 스크롤 자체는 브라우저의 기본 동작에 맡깁니다(기본 동작은 포커스가 있는 스크롤 영역에 적용됨).
 */
function aimKeyAtStartScreen(target: EventTarget | null): void {
  if (typeof document === 'undefined') return;
  const start = document.querySelector<HTMLElement>('.start');
  if (start && !start.contains(target as Node | null)) start.focus({ preventScroll: true });
}

/**
 * 전역 탐색 키를 등록하고, 해제 함수를 돌려줍니다.
 * 받지 않는 상황이거나 뷰어가 처리하지 않았으면(false) 기본 동작을 막지 않습니다.
 * 활성 탭이 없으면(시작 화면) 기본 동작이 시작 화면을 스크롤하게 하고 false 를 돌려줍니다.
 */
export function registerNavigationKeys(manager: ShortcutManager = getShortcutManager()): () => void {
  return manager.register({
    keys: ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Space', 'Shift+Space'],
    declinable: true,
    allowRepeat: true,
    description: '쪽 넘김',
    run: (event) => {
      const key = navKeyOf(event);
      const tabId = useDocsStore.getState().activeTabId;
      if (!key || !navKeyAllowed(event, key)) return false;
      if (!tabId) {
        aimKeyAtStartScreen(event.target);
        return false;
      }
      return getViewer(tabId)?.navigateByKey(key, event.shiftKey) ?? false;
    },
  });
}
