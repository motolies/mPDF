// popover 메뉴의 공통 동작입니다(분할 도구 단추·메뉴 단추가 함께 씀).
// 대상 웹뷰(Safari 18)에 앵커 위치·focusgroup 이 없으므로 위치는 스크립트로, ↑/↓·Home/End 는 직접 처리합니다.
import { nextIndexForKey } from './roving';

/** 메뉴 항목 선택자입니다. */
const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

/** 메뉴와 트리거 사이의 간격이자, 메뉴를 화면 가장자리에서 띄우는 여백입니다. */
const MENU_GAP = 4;

/** 메뉴의 왼쪽 위 자리를 계산합니다. 트리거 아래에 두고, 아래가 모자라면 위로, 좌우는 화면 안으로 자릅니다. */
export function menuPosition(
  trigger: { top: number; bottom: number; left: number },
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
): { top: number; left: number } {
  const below = trigger.bottom + MENU_GAP;
  const fits = below + menu.height <= viewport.height;
  return {
    top: fits ? below : Math.max(MENU_GAP, trigger.top - MENU_GAP - menu.height),
    left: Math.max(MENU_GAP, Math.min(trigger.left - MENU_GAP, viewport.width - menu.width - MENU_GAP)),
  };
}

/** 그려져 있는 메뉴의 크기를 재서 자리를 잡습니다. */
export function placeMenu(menu: HTMLElement, trigger: HTMLElement): void {
  const { top, left } = menuPosition(trigger.getBoundingClientRect(), menu.getBoundingClientRect(), {
    width: window.innerWidth,
    height: window.innerHeight,
  });
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
}

/**
 * 아직 열리지 않은 메뉴의 자리를 잡습니다(beforetoggle 에서 부름).
 * 닫힌 popover 는 display:none 이라 크기가 없으므로, 보이지 않게 잠깐 배치해 잽니다. 같은 태스크 안에서 되돌려 화면에는 그려지지 않습니다.
 */
export function placeMenuBeforeOpen(menu: HTMLElement, trigger: HTMLElement): void {
  menu.style.visibility = 'hidden';
  menu.style.display = 'block';
  placeMenu(menu, trigger);
  menu.style.display = '';
  menu.style.visibility = '';
}

/** 고른 항목(없으면 쓸 수 있는 첫 항목)에 포커스를 줍니다. */
export function focusMenuItem(menu: HTMLElement): void {
  const items = [...menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)];
  const checked = items.find((item) => item.getAttribute('aria-checked') === 'true' && item.getAttribute('aria-disabled') !== 'true');
  (checked ?? items.find((item) => item.getAttribute('aria-disabled') !== 'true') ?? items[0])?.focus();
}

/** 메뉴 안의 ↑/↓·Home/End 이동입니다. 처리했으면 true 입니다. */
export function moveMenuFocus(menu: HTMLElement, event: { key: string; target: EventTarget | null; preventDefault(): void }): boolean {
  const items = [...menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)];
  const index = items.indexOf(event.target as HTMLElement);
  const next = index < 0 ? null : nextIndexForKey(event.key, index, items.length, 'vertical');
  if (next === null) return false;
  event.preventDefault();
  items[next]?.focus();
  return true;
}
