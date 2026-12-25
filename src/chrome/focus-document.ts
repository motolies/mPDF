// 키보드 포커스를 문서 영역으로 돌려주는 공용 진입점과, 포커스가 어떻게 들어왔는지(포인터·키보드) 기록하는 곳입니다.
// 쪽 넘김 키가 포커스 위치와 무관하게 동작하더라도, 포커스가 단추에 남으면 Enter 가 그 단추를 다시 누르므로
// 마우스로 한 조작 뒤에는 포커스를 문서로 돌려줍니다. 키보드(Tab)로 들어간 조작부에서는 돌려주지 않아
// 사이드바 목록의 항목 이동과 Space·Enter 로 단추 누르기를 그대로 둡니다.
// (도구 줄·탭 줄은 Tab 이 건너뛰고, 어디서든 화살표는 쪽을 넘깁니다: 스펙 5.3 화면 조작 원칙, `nav-keys.ts`)
//
// - `focusDocument(tabId)`: 바로(다음 화면 갱신 뒤) 문서로 보냅니다. 검색 닫기·쪽 번호 Enter·Esc 처럼 의도가 분명할 때 씁니다.
// - `returnFocusToDocument(tabId)`: 포커스가 '갈 곳 없는' 자리(body, 포인터로 눌러 남은 단추 등)에 있을 때만 보냅니다.
//   키보드로 들어간 조작부·글자 입력란·열린 대화상자·메뉴에 있으면 그대로 둡니다.
// - `trackFocusOrigin()`: 앱 시작 때 한 번 붙여, 포커스가 들어올 때의 마지막 입력 종류를 요소마다 기억합니다.
//   WKWebView 에서 `:focus-visible` 판정이 키를 누른 순간 바뀔 수 있어, 판정은 이 기록을 먼저 보고 없을 때만 `:focus-visible` 을 봅니다.
import { useDocsStore } from '../store';
import { getViewer } from '../viewer';
import { docPanelDomId } from './ids';
import { isEditableTarget } from './shortcuts';

/** 마지막 사용자 입력의 종류입니다. */
export type InputKind = 'pointer' | 'keyboard';

/** 혼자 눌렸을 때 입력 종류를 바꾸지 않는 보조키입니다(Cmd+클릭, 앱 전환 등). */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'OS', 'Hyper', 'Super']);

let lastInput: InputKind | null = null;
/** 요소 → 그 요소에 포커스가 들어올 때의 마지막 입력 종류입니다. */
let origins = new WeakMap<object, InputKind>();

/** 마지막 사용자 입력의 종류입니다. 아직 입력이 없었으면 null 입니다. */
export function lastInputKind(): InputKind | null {
  return lastInput;
}

/** 포커스 기록을 지웁니다(테스트용). */
export function resetFocusOrigin(): void {
  lastInput = null;
  origins = new WeakMap();
}

/** 입력 종류를 직접 기록합니다(테스트, 그리고 창 밖 입력을 흉내 낼 때). */
export function noteInput(kind: InputKind): void {
  lastInput = kind;
}

/** 요소에 포커스가 들어왔음을 기록합니다. 그 순간의 마지막 입력 종류를 남깁니다. */
export function noteFocus(element: object): void {
  if (lastInput) origins.set(element, lastInput);
}

/**
 * 창 전체에서 마지막 입력 종류와 포커스가 들어올 때의 입력 종류를 기록합니다. 해제 함수를 돌려줍니다.
 * 캡처 단계에서 들으므로 다른 처리기가 이벤트를 막아도 기록합니다.
 */
export function trackFocusOrigin(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  const onPointer = () => noteInput('pointer');
  const onKey = (event: Event) => {
    if (!MODIFIER_KEYS.has((event as KeyboardEvent).key)) noteInput('keyboard');
  };
  const onFocusIn = (event: Event) => {
    if (event.target) noteFocus(event.target);
  };
  target.addEventListener('pointerdown', onPointer, true);
  target.addEventListener('keydown', onKey, true);
  target.addEventListener('focusin', onFocusIn, true);
  return () => {
    target.removeEventListener('pointerdown', onPointer, true);
    target.removeEventListener('keydown', onKey, true);
    target.removeEventListener('focusin', onFocusIn, true);
  };
}

/** `matches` 를 안전하게 부릅니다(모르는 선택자·요소가 아닌 값이면 false). */
function safeMatches(element: Element, selector: string): boolean {
  try {
    return typeof element.matches === 'function' && element.matches(selector);
  } catch {
    return false;
  }
}

/** `closest` 를 안전하게 부릅니다. */
function safeClosest(element: Element, selector: string): Element | null {
  return typeof element.closest === 'function' ? element.closest(selector) : null;
}

/**
 * 요소에 키보드로 들어왔는지 확인합니다.
 * 포커스가 들어올 때의 입력 기록이 있으면 그것으로, 없으면 `:focus-visible` 로 판정합니다.
 */
export function enteredByKeyboard(element: Element): boolean {
  const origin = origins.get(element);
  if (origin) return origin === 'keyboard';
  return safeMatches(element, ':focus-visible');
}

/** 활성 탭 id 입니다. */
function activeTabId(): string | null {
  return useDocsStore.getState().activeTabId;
}

/**
 * 지금 문서 영역에 포커스를 줍니다. 쪽 개요가 덮고 있거나(inert) 숨은 탭이면 아무 일도 하지 않습니다.
 * 뷰어 핸들이 있으면 `focus()`(마우스 조작 뒤 테두리 숨김을 뷰어가 처리)로, 없으면 패널 안의 탭 정지 요소로 보냅니다.
 * 보냈으면 true 입니다.
 */
function focusDocumentNow(tabId: string): boolean {
  if (typeof document === 'undefined') return false;
  const panel = document.getElementById(docPanelDomId(tabId));
  if (!panel || panel.inert || panel.hidden) return false;
  const viewer = getViewer(tabId);
  if (viewer) {
    viewer.focus();
    return true;
  }
  // 뷰어의 스크롤 영역처럼 키보드로 조작할 수 있는 요소가 있으면 그곳으로, 없으면 패널로 보냅니다.
  const focusable = panel.querySelector<HTMLElement>('[tabindex="0"]');
  (focusable ?? panel).focus({ preventScroll: true });
  return true;
}

/** 다음 화면 갱신 뒤에 실행합니다(포커스를 가진 요소가 사라지는 조작 직후에 부를 수 있게). */
function afterFrame(run: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else setTimeout(run, 0);
}

/**
 * 탭의 문서 영역(뷰어)에 포커스를 줍니다. 스크롤 위치는 바꾸지 않습니다.
 * 다음 화면 갱신 뒤에 실행하므로, 포커스를 가진 요소가 사라지는 조작(메뉴 닫기, 탭 전환) 직후에 불러도 됩니다.
 * 탭이 없거나 문서 영역이 가려져 있으면(쪽 개요가 열림) 아무 일도 하지 않습니다.
 */
export function focusDocument(tabId: string | null | undefined): void {
  if (!tabId) return;
  afterFrame(() => void focusDocumentNow(tabId));
}

/** `returnFocusToDocument` 의 선택 사항입니다. */
export interface ReturnFocusOptions {
  /** 포커스가 이 선택자 안에 있으면 키보드로 들어왔어도 돌려줍니다(예: 대화상자가 닫히며 도구 줄 단추로 돌아온 포커스). */
  within?: string;
  /** true 면 키보드로 들어간 조작부에 있어도 돌려줍니다(문서를 연 직후). 글자 입력란·대화상자·메뉴는 그래도 두고 갑니다. */
  evenFromKeyboard?: boolean;
}

/** 포커스 판정에 쓰는 문서의 필드입니다(테스트에서 가짜 문서를 쓰기 위해 좁힘). */
export type FocusDocumentLike = Pick<Document, 'activeElement' | 'body' | 'documentElement'>;

/**
 * 지금 포커스 자리가 문서로 옮겨도 되는 '갈 곳 없는' 자리인지 확인합니다.
 *   - 없음(body) → 옮김
 *   - 글자 입력란, 열린 대화상자·메뉴 안 → 두고 감(사용자가 다른 일을 하는 중)
 *   - 이미 그 탭의 문서 영역 안 → 옮길 필요 없음(주석 포커스 자리 등을 지키기 위해)
 *   - `within` 안 → 옮김
 *   - 키보드로 들어간 조작부 → 두고 감(`evenFromKeyboard` 면 옮김), 포인터로 눌러 남은 조작부 → 옮김
 */
export function focusIsIdle(doc: FocusDocumentLike, tabId: string, options: ReturnFocusOptions = {}): boolean {
  const active = doc.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return true;
  if (isEditableTarget(active)) return false;
  if (safeClosest(active, 'dialog[open]') || safeClosest(active, '[popover]')) return false;
  const pane = safeClosest(active, '.doc-pane');
  if (pane?.id === docPanelDomId(tabId)) return false;
  // 숨은 다른 탭의 문서 영역에 남은 포커스는 갈 곳이 없는 것과 같습니다.
  if (pane) return true;
  if (options.within && safeClosest(active, options.within)) return true;
  return options.evenFromKeyboard === true || !enteredByKeyboard(active);
}

/**
 * 포커스가 '갈 곳 없는' 자리에 있으면 문서 영역으로 돌려줍니다(`focusIsIdle`). 판정은 다음 화면 갱신 뒤에 합니다.
 * 탭을 주지 않으면 활성 탭입니다.
 */
export function returnFocusToDocument(tabId: string | null = activeTabId(), options: ReturnFocusOptions = {}): void {
  if (!tabId) return;
  afterFrame(() => {
    if (typeof document !== 'undefined' && focusIsIdle(document, tabId, options)) focusDocumentNow(tabId);
  });
}

/**
 * 시작 화면이 뜰 때 포커스를 그 안으로 옮깁니다(화살표·PageDown 이 시작 화면을 스크롤하게).
 * 숨은 문서에 남은 포커스는 글자 입력란이어도 옮기고, 그 밖에는 문서로 돌려줄 때와 같은 기준(`focusIsIdle`)으로 판정합니다.
 */
export function focusStartScreen(root: HTMLElement): void {
  const active = document.activeElement;
  const inHiddenPane = active !== null && safeClosest(active, '.doc-pane') !== null;
  if (inHiddenPane || focusIsIdle(document, '')) root.focus({ preventScroll: true });
}

/** 클릭 이벤트의 필드입니다(포인터·키보드 구분에 씀). */
type ClickLike = Pick<MouseEvent, 'detail'>;

/** 클릭이 포인터로 한 것인지 확인합니다. 키보드(Enter/Space)로 누른 단추의 click 은 detail 이 0 입니다. */
export function isPointerClick(event: ClickLike): boolean {
  return event.detail > 0;
}

/**
 * 사이드바 목록 항목을 포인터로 눌러 이동한 뒤 문서로 포커스를 돌려줍니다. 키보드로 누른 경우는 목록에 남깁니다.
 * 썸네일·목차·책갈피·검색 결과·주석 목록이 함께 씁니다.
 */
export function focusDocumentAfterPointer(event: ClickLike, tabId: string | null | undefined): void {
  if (isPointerClick(event)) focusDocument(tabId);
}

/** 목록·트리가 항목 이동에 쓰는 화살표류 키입니다. */
const LIST_MOVE_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

/**
 * 사이드바 목록·트리의 onKeyDown 이 이 키를 처리해도 되는지 확인합니다(썸네일·목차·주석 목록·검색 결과가 함께 씀).
 * 화살표·Home/End·PageUp/PageDown 은 그 자리에 키보드로 들어왔을 때만 처리합니다. 목록의 빈 곳이나 스크롤 막대를 눌러
 * 포커스만 남은 경우는 false 라, 목록이 기본 동작을 막지 않아 전역 쪽 넘김 키가 받습니다(스펙 5.3 화면 조작 원칙).
 * Enter·Space 처럼 화살표류가 아닌 키는 늘 true 입니다.
 */
export function listMayHandleKey(event: { key: string; target: EventTarget | null }): boolean {
  if (!LIST_MOVE_KEYS.has(event.key)) return true;
  return event.target !== null && enteredByKeyboard(event.target as Element);
}

/** popover 메뉴를 여는 단추인지 확인합니다. */
function isMenuTrigger(element: Element): boolean {
  return (
    element.hasAttribute('popovertarget') ||
    element.getAttribute('aria-haspopup') === 'menu' ||
    element.getAttribute('aria-haspopup') === 'true'
  );
}

/** 도구 줄에서 포인터로 누를 수 있는 조작부 선택자입니다. */
const CONTROL_SELECTOR = 'button, [role="button"], a[href], input, select, textarea, [data-toolbar-item]';

/**
 * 누른 뒤 포커스를 스스로 옮기는 조작부(이름 입력란·대화상자를 여는 단추·메뉴 항목)에 붙이는 속성입니다.
 * 이 속성이 있으면 도구 줄 위임이 포커스를 문서로 돌려주지 않습니다. 메뉴 항목에 붙이면 그 메뉴가 닫힐 때도 돌려주지 않습니다.
 */
export const KEEP_FOCUS_ATTRIBUTE = 'data-keep-focus';

/**
 * 도구 줄(`role="toolbar"`) 행에서 포커스 복귀를 위임 처리합니다. 해제 함수를 돌려줍니다.
 *   - 포인터로 누른 단추(글자 입력란·메뉴 트리거·메뉴 항목·`data-keep-focus` 제외): 누른 뒤 포커스를 문서로(키보드로 누른 단추는 그대로)
 *   - 행 안 form 의 submit(쪽 번호 Enter): 문서로
 *   - 행 안 popover 메뉴가 닫힐 때: 포인터로 열었던 메뉴면 문서로(항목 선택·Esc·바깥 클릭 모두), 키보드로 열었으면 트리거에 둠.
 *     `data-keep-focus` 항목을 골라 닫혔으면 돌려주지 않습니다.
 * 복귀는 모두 `returnFocusToDocument` 의 판정을 거치므로, 그 사이 포커스가 글자 입력란·대화상자·메뉴로 갔으면 빼앗지 않습니다.
 * 도구 줄 단추 자체는 고치지 않고 행에서 이벤트를 받아 처리하므로, 슬롯에 들어온 단추에도 같이 적용됩니다.
 */
export function bindToolbarFocusReturn(root: HTMLElement): () => void {
  const openedByPointer = new WeakMap<EventTarget, boolean>();
  /** `data-keep-focus` 항목을 골라 닫히는 메뉴입니다. 닫힐 때 포커스를 돌려주지 않습니다. */
  const keepOnClose = new WeakSet<object>();

  const onClick = (event: MouseEvent) => {
    const target = event.target as Element | null;
    if (!isPointerClick(event) || !target || typeof target.closest !== 'function') return;
    const control = target.closest(CONTROL_SELECTOR);
    if (!control || !root.contains(control)) return;
    const menu = control.closest('[popover]');
    if (control.hasAttribute(KEEP_FOCUS_ATTRIBUTE)) {
      if (menu) keepOnClose.add(menu);
      return;
    }
    // 메뉴 항목은 메뉴가 닫힐 때(toggle) 처리합니다.
    if (menu || isEditableTarget(control) || isMenuTrigger(control)) return;
    returnFocusToDocument();
  };

  const onSubmit = (event: Event) => {
    if (event.target && root.contains(event.target as Node)) focusDocument(activeTabId());
  };

  // popover 의 toggle 은 거품이 일지 않으므로 캡처 단계에서 받습니다.
  const onToggle = (event: Event) => {
    const popover = event.target;
    if (!popover) return;
    const state = (event as Event & { newState?: string }).newState;
    if (state === 'open') {
      openedByPointer.set(popover, lastInput === 'pointer');
      keepOnClose.delete(popover);
    } else if (state === 'closed') {
      const pointer = openedByPointer.get(popover) === true;
      const keep = keepOnClose.has(popover);
      openedByPointer.delete(popover);
      keepOnClose.delete(popover);
      if (pointer && !keep) returnFocusToDocument(activeTabId(), { within: '[role="toolbar"]' });
    }
  };

  root.addEventListener('click', onClick);
  root.addEventListener('submit', onSubmit);
  root.addEventListener('toggle', onToggle, true);
  return () => {
    root.removeEventListener('click', onClick);
    root.removeEventListener('submit', onSubmit);
    root.removeEventListener('toggle', onToggle, true);
  };
}

/**
 * 대화상자(`<dialog>`)가 닫힌 뒤 브라우저가 포커스를 도구 줄 단추나 body 로 돌려놓으면 문서로 옮깁니다. 해제 함수를 돌려줍니다.
 * `close` 는 거품이 일지 않으므로 문서에서 캡처 단계로 받습니다. 다른 대화상자가 아직 열려 있으면 그대로 둡니다.
 */
export function bindDialogFocusReturn(target: Pick<Document, 'addEventListener' | 'removeEventListener'> = document): () => void {
  const onClose = (event: Event) => {
    const element = event.target as Partial<Element> | null;
    if (!element || String(element.tagName).toUpperCase() !== 'DIALOG') return;
    returnFocusToDocument(activeTabId(), { within: '[role="toolbar"]' });
  };
  target.addEventListener('close', onClose, true);
  return () => target.removeEventListener('close', onClose, true);
}
