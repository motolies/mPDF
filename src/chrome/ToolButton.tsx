// 아이콘만 있는 작은 버튼입니다. 접근 가능한 이름·툴팁·단축키 표시를 한곳에서 맞춥니다.
import type { ReactNode } from 'react';

import { KEEP_FOCUS_ATTRIBUTE } from './focus-document';
import { ariaKeyShortcuts } from './shortcuts';
import { tooltipText } from './tooltip';

export interface ToolButtonProps {
  /**
   * 접근 가능한 이름이자 툴팁입니다. 켜짐 여부는 `pressed` 로 알리므로 보통은 상태에 따라 바꾸지 않습니다
   * (예외: 여백 잘라 보기처럼 '재는 중'·'잘라 낼 여백 없음' 같은 상태를 덧붙이는 단추).
   */
  label: string;
  /** 단축키(예: 'Mod+O')입니다. 툴팁과 aria-keyshortcuts 에 표시합니다. */
  shortcut?: string;
  /** 켜고 끄는 버튼이면 현재 상태입니다. 한 번 실행하는 버튼이면 주지 않습니다. */
  pressed?: boolean;
  /** 사용할 수 없을 때 true 입니다. 포커스는 받되 누르면 아무 일도 하지 않습니다. */
  disabled?: boolean;
  /** 툴팁에 덧붙일 설명입니다. */
  hint?: string;
  /**
   * 툴팁 글자를 이름과 다르게 할 때 줍니다. 목록의 항목마다 반복되는 단추는 이름에 항목 이름이 들어가 길어지므로
   * (예: 시작 화면의 별), 툴팁에는 짧은 동작 문구만 보입니다. 없으면 `label` 입니다.
   */
  tooltip?: string;
  /**
   * 누른 뒤 포커스를 스스로 옮기는 단추면 true 입니다(예: 책갈피를 달면 이름 입력란으로 감).
   * 도구 막대가 포인터 클릭 뒤 포커스를 문서로 돌려주지 않게 `data-keep-focus` 를 붙입니다.
   */
  keepFocus?: boolean;
  /**
   * 일을 하는 중이면 true 입니다(예: 여백 잘라 보기가 표본 쪽을 재는 동안). `data-busy` 를 붙여
   * 단추 귀퉁이에 작은 점을 깜박이게 합니다(동작 줄이기 설정이면 점만). 글로 알리는 것은 `label` 이 맡습니다.
   */
  busy?: boolean;
  onClick: () => void;
  children: ReactNode;
  className?: string;
}

/** 도구 막대·검색 막대에서 쓰는 아이콘 버튼입니다. 툴팁은 앱 툴팁(`data-tooltip`)으로 뜹니다. */
export function ToolButton({ label, shortcut, pressed, disabled, hint, tooltip, keepFocus, busy, onClick, children, className }: ToolButtonProps) {
  return (
    <button
      type="button"
      className={className ? `tool-button ${className}` : 'tool-button'}
      aria-label={label}
      data-tooltip={tooltipText(tooltip ?? label, shortcut, hint)}
      aria-pressed={pressed}
      aria-disabled={disabled || undefined}
      data-busy={busy || undefined}
      aria-keyshortcuts={shortcut ? ariaKeyShortcuts(shortcut) : undefined}
      {...(keepFocus ? { [KEEP_FOCUS_ATTRIBUTE]: '' } : {})}
      onClick={disabled ? undefined : onClick}
    >
      {children}
    </button>
  );
}
