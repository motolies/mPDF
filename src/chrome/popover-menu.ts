// popover 메뉴의 공통 동작입니다(분할 도구 단추·메뉴 단추가 함께 씀).
// 대상 웹뷰(Safari 18)에 앵커 위치·focusgroup 이 없으므로 위치는 스크립트로, ↑/↓·Home/End 는 직접 처리합니다.
import { nextIndexForKey } from './roving';

/** 메뉴 항목 선택자입니다. */
const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

/**
 * 메뉴를 트리거 아래에 놓습니다. 아래가 모자라면 위로, 좌우는 화면 안으로 자릅니다.
 * 이어서 고른 항목(없으면 첫 항목)에 포커스를 줍니다.
 */
export function openMenuAt(menu: HTMLElement, trigger: HTMLElement): void {
  const t = trigger.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const below = t.bottom + 4 + m.height <= window.innerHeight;
  menu.style.top = `${below ? t.bottom + 4 : Math.max(4, t.top - 4 - m.height)}px`;
  menu.style.left = `${Math.max(4, Math.min(t.left - 4, window.innerWidth - m.width - 4))}px`;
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
