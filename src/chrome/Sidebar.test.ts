import { describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { isValidElement, type ReactElement } from 'react';

import { SidebarTabs, type SidebarPanelDef } from './Sidebar';

/** 시험용 패널 정의입니다. */
const panels: SidebarPanelDef[] = [
  { id: 'thumbnails', label: '썸네일', icon: null, render: () => null },
  { id: 'outline', label: '목차', icon: null, render: () => null },
  { id: 'bookmarks', label: '책갈피', icon: null, render: () => null },
];

/** 단추 요소의 props 입니다. */
type ButtonProps = { tabIndex?: number; onKeyDown?: unknown; onClick?: () => void; 'aria-selected'?: boolean };

/**
 * 전환 단추 줄을 그려 탭 목록과 단추들의 props 를 돌려줍니다.
 * `SidebarTabs` 는 훅이 없는 함수 부품이라 바로 불러 React 요소 트리를 봅니다(DOM 없이).
 */
function renderTabs(onSelect: (id: string) => void) {
  const list = SidebarTabs({ panels, activeId: 'outline', onSelect }) as ReactElement<{ onKeyDown?: unknown; children: unknown }>;
  const buttons = (list.props.children as unknown[]).filter(isValidElement) as Array<ReactElement<ButtonProps>>;
  return { list, buttons };
}

describe('사이드바 패널 전환 단추', () => {
  it('단추마다 Tab 에 멈추고(고른 패널만이 아니라 모두 tabindex=0), 고른 패널 하나만 선택으로 표시합니다', () => {
    const { buttons } = renderTabs(() => {});
    expect(buttons).toHaveLength(3);
    expect(buttons.map((button) => button.props.tabIndex)).toEqual([0, 0, 0]);
    expect(buttons.map((button) => button.props['aria-selected'])).toEqual([false, true, false]);
  });

  it('화살표로 단추 사이를 옮기지 않고(키 처리 없음), 눌러서 패널을 바꿉니다', () => {
    const onSelect = vi.fn();
    const { list, buttons } = renderTabs(onSelect);
    expect(list.props.onKeyDown).toBeUndefined();
    expect(buttons.every((button) => button.props.onKeyDown === undefined)).toBe(true);
    buttons[2]?.props.onClick?.();
    expect(onSelect).toHaveBeenCalledWith('bookmarks');
  });
});
