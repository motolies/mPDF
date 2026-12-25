// 도구의 동작 갈래와 도구 전환 규칙입니다.
// 오버레이·주석 스토어(src/store/annots.ts)·테스트 대역이 같은 판정을 쓰도록 한곳에 둡니다.
import type { HighlightMode, RestTool, Tool } from './contract';

/**
 * 도구의 동작 갈래입니다.
 * - 'hand': 주석을 고르지도 옮기지도 편집하지도 않습니다(오버레이는 포인터를 받지 않고 뷰어가 끌어서 화면을 옮김).
 * - 'select': 주석을 고르고 옮기고 크기를 바꿉니다.
 * - 'draw': 주석을 만들거나 지웁니다(지우개 포함).
 * - 'extract': 주석을 건드리지 않고 끌어서 고른 글자·영역을 클립보드로 꺼냅니다(오버레이가 포인터를 받음).
 */
export type ToolMode = 'hand' | 'select' | 'draw' | 'extract';

/** 도구의 동작 갈래를 정합니다. */
export function toolMode(tool: Tool): ToolMode {
  if (tool === 'hand' || tool === 'select' || tool === 'extract') return tool;
  return 'draw';
}

/**
 * 주석을 고르지도 바꾸지도 않는 도구(손·꺼내기)인지 확인합니다.
 * 이 도구로 바꾸면 선택·편집 대상을 풀고, 이 도구에서 주석을 고르려 하면 선택 도구로 바꿉니다.
 * 그래서 이 도구를 쓰는 동안에는 방향키·Enter·더블클릭·Delete 가 주석에 닿지 않습니다.
 */
export function isReadOnlyTool(tool: Tool): boolean {
  return tool === 'hand' || tool === 'extract';
}

/** 주석을 새로 만드는 도구인지 확인합니다. 손·선택·지우개·꺼내기는 만들지 않습니다. */
export function createsAnnotations(tool: Tool): boolean {
  return toolMode(tool) === 'draw' && tool !== 'eraser';
}

/**
 * 주석을 하나 만든 뒤의 도구입니다. 도구 유지 모드가 아니고 지금 도구가 주석을 만드는 도구였으면 쉬는 도구로 돌아갑니다.
 * 손·선택·지우개는 그대로 둡니다(지우개는 유지 모드와 무관하게 계속 유지).
 */
export function toolAfterCreate(tool: Tool, sticky: boolean, restTool: RestTool): Tool {
  return !sticky && createsAnnotations(tool) ? restTool : tool;
}

/** 꺼내기 도구로 한 번 복사한 뒤의 도구입니다. 주석을 만든 뒤와 같은 규칙으로, 도구 유지 모드가 아니면 쉬는 도구로 돌아갑니다. */
export function toolAfterExtract(sticky: boolean, restTool: RestTool): Tool {
  return sticky ? 'extract' : restTool;
}

/**
 * 주석을 고르거나 편집 대상으로 정할 때의 도구입니다. 손·꺼내기 도구면 선택 도구로 바꾸고, 아니면 그대로 둡니다.
 * 주석 목록 등에서 고르는 것은 편집 의사로 보므로 주석을 건드리지 않는 도구에 머물지 않습니다.
 */
export function toolForSelecting(tool: Tool): Tool {
  return isReadOnlyTool(tool) ? 'select' : tool;
}

/** 쉬는 도구를 바꿀 때의 지금 도구입니다. 지금 도구가 예전 쉬는 도구였으면 새 쉬는 도구로 바꿉니다. */
export function toolAfterRestChange(tool: Tool, previousRest: RestTool, nextRest: RestTool): Tool {
  return tool === previousRest ? nextRest : tool;
}

/**
 * 오버레이의 도구별 기본 커서입니다. undefined 면 지정하지 않습니다.
 * 손 도구는 오버레이가 포인터를 받지 않으므로 지정하지 않아 뷰어의 grab 커서가 보이게 합니다.
 * 글자를 따라 긋는 형광펜·꺼내기는 글자가 있는 쪽에서 글자 커서, 글자가 없는 쪽(스캔)에서 영역을 끄는 십자 커서입니다.
 * 자유롭게 긋는 형광펜은 글자와 무관하므로 펜과 같은 십자 커서입니다.
 */
export function toolCursor(tool: Tool, hasText: boolean, highlightMode: HighlightMode): string | undefined {
  switch (tool) {
    case 'hand':
    case 'select':
      return undefined;
    case 'highlight':
      return hasText && highlightMode === 'text' ? 'text' : 'crosshair';
    case 'extract':
      return hasText ? 'text' : 'crosshair';
    case 'underline':
    case 'strikeout':
      return hasText ? 'text' : 'not-allowed';
    case 'eraser':
      // 지우개는 크기가 보이는 원 커서(annot-eraser-cursor)를 따로 그립니다.
      return 'none';
    default:
      return 'crosshair';
  }
}
