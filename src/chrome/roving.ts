// 방향키로 항목 사이를 옮기는 계산입니다. 열린 메뉴(`popover-menu.ts`)와 설정 창의 탭(`SettingsDialog.tsx`)이 씁니다.
// 대상 웹뷰(WKWebView)에 `focusgroup` 이 없으므로 직접 계산합니다.
// 도구 줄·탭 줄·사이드바 전환 단추에는 쓰지 않습니다. 그곳의 화살표는 쪽을 넘깁니다(스펙 5.3 화면 조작 원칙, `nav-keys.ts`).

export type Orientation = 'horizontal' | 'vertical';

/**
 * 키에 따라 이동할 다음 항목 번호를 돌려줍니다. 해당 없는 키면 null 입니다.
 * 가로 목록은 ←/→, 세로 목록은 ↑/↓ 로 움직이고 양 끝에서 반대쪽으로 돌아갑니다. Home/End 는 처음/끝입니다.
 */
export function nextIndexForKey(key: string, index: number, count: number, orientation: Orientation): number | null {
  if (count === 0) return null;
  const forward = orientation === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
  const backward = orientation === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
  switch (key) {
    case forward:
      return (index + 1) % count;
    case backward:
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}
