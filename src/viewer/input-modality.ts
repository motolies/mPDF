// 직전 입력이 Tab 키 이동이었는지 창 전체(캡처 단계)에서 기억합니다(DOM 이벤트만 씀).
//
// 문서 영역은 창 대부분을 차지하므로 포커스 테두리를 Tab(Shift+Tab)으로 들어왔을 때만 그립니다.
// 브라우저의 :focus-visible 은 직전 입력이 키보드였으면(예: Esc 로 검색 닫기) 코드가 준 포커스에도 테두리를 그리므로
// 그 판정 대신 이 값을 씁니다. Tab 키 이동은 keydown 의 기본 동작으로 일어나므로, 그 사이에 오는 focus 이벤트에서
// `isTabNavigation()` 이 true 입니다. 키를 떼거나 다른 키·포인터 입력이 오면 false 로 돌아갑니다.

let tabNavigation = false;
let holders = 0;
let detach: (() => void) | null = null;

/** Tab 키 이동인지 판정합니다. 보조키가 붙은 Tab(Ctrl+Tab 탭 전환 등)은 이동으로 보지 않습니다. */
function onKeyDown(event: Event): void {
  const key = event as KeyboardEvent;
  tabNavigation = key.key === 'Tab' && !key.ctrlKey && !key.metaKey && !key.altKey;
}

/** Tab 키를 떼면 이동이 끝난 것으로 봅니다(그 뒤 코드가 주는 포커스에는 테두리를 그리지 않음). */
function onKeyUp(event: Event): void {
  if ((event as KeyboardEvent).key === 'Tab') tabNavigation = false;
}

/** 포인터 입력은 키보드 이동이 아닙니다. */
function onPointerDown(): void {
  tabNavigation = false;
}

/**
 * 창(`target`, 보통 `window`)의 입력을 듣기 시작하고 해제 함수를 돌려줍니다.
 * 뷰어가 여럿 붙어도 리스너는 한 벌만 붙이고, 마지막 사용자가 해제하면 뗍니다.
 */
export function retainInputModality(target: EventTarget): () => void {
  if (holders === 0) {
    const options = { capture: true, passive: true } as const;
    target.addEventListener('keydown', onKeyDown, options);
    target.addEventListener('keyup', onKeyUp, options);
    target.addEventListener('pointerdown', onPointerDown, options);
    detach = () => {
      target.removeEventListener('keydown', onKeyDown, options);
      target.removeEventListener('keyup', onKeyUp, options);
      target.removeEventListener('pointerdown', onPointerDown, options);
    };
  }
  holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders > 0) return;
    detach?.();
    detach = null;
    tabNavigation = false;
  };
}

/** 직전 입력이 Tab(Shift+Tab) 키 이동이면 true 입니다. */
export function isTabNavigation(): boolean {
  return tabNavigation;
}
