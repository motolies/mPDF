// 도구 무리(형광펜·밑줄·취소선, 도형)를 단추 하나와 종류 선택 메뉴로 묶는 분할 단추입니다.
// - 왼쪽 단추: 지금(또는 마지막에) 고른 종류의 도구를 켭니다.
// - 오른쪽 작은 단추: 종류를 고르는 메뉴(menuitemradio)를 엽니다. 메뉴 동작은 `SplitMenuButton` 이 맡습니다.
import { useState } from 'react';

import type { Tool } from '../annot/contract';
import { TOOL_META } from './annot-meta';
import { SplitMenuButton, type MenuEntry } from './MenuButton';
import { ToolButton } from './ToolButton';

export interface ToolMenuButtonProps {
  /** 무리 이름입니다(예: '형광펜 종류'). */
  groupLabel: string;
  tools: readonly Tool[];
  current: Tool;
  disabled?: boolean;
  onSelect: (tool: Tool) => void;
}

/** 도구 무리의 분할 단추입니다. */
export function ToolMenuButton({ groupLabel, tools, current, disabled, onSelect }: ToolMenuButtonProps) {
  const active = tools.includes(current);
  // 무리 밖의 도구가 켜져 있으면 마지막으로 고른 종류를 대표로 보여 줍니다.
  const [last, setLast] = useState<Tool>(tools[0] ?? 'select');
  const shown = active ? current : last;
  const meta = TOOL_META[shown];

  const entries: MenuEntry[] = tools.map((tool) => {
    const item = TOOL_META[tool];
    return {
      kind: 'item',
      id: tool,
      label: item.label,
      icon: item.icon,
      ...(item.shortcut ? { shortcut: item.shortcut } : {}),
      checked: tool === shown,
      onSelect: () => {
        setLast(tool);
        onSelect(tool);
      },
    };
  });

  return (
    <SplitMenuButton
      main={
        <ToolButton
          label={meta.label}
          {...(meta.shortcut ? { shortcut: meta.shortcut } : {})}
          pressed={active}
          disabled={disabled}
          onClick={() => onSelect(shown)}
        >
          {meta.icon}
        </ToolButton>
      }
      triggerLabel={`${groupLabel} 선택`}
      menuLabel={groupLabel}
      entries={entries}
      active={active}
      {...(disabled ? { disabled } : {})}
    />
  );
}
