// 도구 줄(`role="toolbar"` 행)의 포커스 규칙입니다(스펙 5.3 화면 조작 원칙).
// - 도구 줄은 키보드로 들어가지 않습니다. 모든 조작부를 tabindex=-1 로 두어 Tab 이 건너뜁니다.
//   단추는 마우스와 단축키로 쓰고, 쪽 번호 칸은 `⌘G` 로 엽니다(tabindex=-1 이어도 스크립트 포커스는 받음).
//   대상 웹뷰(WKWebView)는 tabindex 를 명시하지 않은 단추를 눌러도 포커스를 주지 않으므로, -1 을 명시해 눌렀을 때의 포커스도 엔진마다 같게 합니다.
// - 화살표로 단추 사이를 옮기지 않습니다. 화살표·PageUp/PageDown·Home/End 는 전역 쪽 넘김 키가 받습니다(`nav-keys.ts`).
// - 포인터로 누른 단추·쪽 번호 Enter·포인터로 연 메뉴가 닫힌 뒤에는 포커스를 문서로 돌려줍니다(`bindToolbarFocusReturn`).
import { useEffect, type RefObject } from 'react';

import { bindToolbarFocusReturn } from './focus-document';

/** 도구 줄에서 Tab 이 건너뛰게 할 조작부입니다(비활성 단추도 포함해, 다시 켜져도 탭 정지가 생기지 않게). */
const TOOLBAR_ITEM_SELECTOR = 'button, input, [data-toolbar-item]';

/**
 * 도구 줄 안의 조작부를 모두 tabindex=-1 로 맞춥니다.
 * 드롭다운 메뉴(popover) 안의 항목은 그 메뉴가 포커스를 따로 다루므로 건드리지 않습니다.
 */
export function skipToolbarItems(root: Pick<ParentNode, 'querySelectorAll'>): void {
  for (const item of root.querySelectorAll<HTMLElement>(TOOLBAR_ITEM_SELECTOR)) {
    if (item.closest('[popover]')) continue;
    if (item.tabIndex !== -1) item.tabIndex = -1;
  }
}

/**
 * 도구 줄 행에 포커스 규칙을 붙이고 해제 함수를 돌려줍니다.
 * 처음에 조작부를 tabindex=-1 로 맞추고, 항목이 늘거나 바뀌면(주석 도구 슬롯, 엔진 배지 등) MutationObserver 로 다시 맞춥니다.
 * 포인터 조작 뒤 문서로 포커스를 돌려주는 위임(`bindToolbarFocusReturn`)도 함께 붙입니다.
 */
export function bindToolbarFocus(root: HTMLElement): () => void {
  skipToolbarItems(root);
  const observer = new MutationObserver(() => skipToolbarItems(root));
  observer.observe(root, { childList: true, subtree: true });
  const unbindFocusReturn = bindToolbarFocusReturn(root);
  return () => {
    unbindFocusReturn();
    observer.disconnect();
  };
}

/** 도구 줄 행(`ref`)이 마운트된 동안 포커스 규칙(`bindToolbarFocus`)을 붙이는 훅입니다. */
export function useToolbarFocus(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    return bindToolbarFocus(root);
  }, [ref]);
}
