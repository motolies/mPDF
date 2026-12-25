// 좁은 창에서 도구 막대 항목을 우선순위대로 '더보기' 메뉴로 접는 계산입니다.
// - 접을 수 있는 항목은 `data-fold` 로 표시한 감싸개이고, 접히면 `hidden` 이 됩니다(상태를 지키려고 DOM 에는 남김).
// - 판정은 순수 함수(`planFolding`: 항목 너비 + 쓸 수 있는 폭 → 접을 항목)이고, DOM 측정은 `useToolbarFolding` 이 맡습니다.
// - 접힌 항목은 너비를 잴 수 없으므로 마지막으로 보였을 때의 너비를 기억해 씁니다. 그래서 펼칠지 판단할 때도
//   지금 보이는 모양과 무관하게 같은 답이 나와, 접었다 폈다를 되풀이하며 흔들리지 않습니다.
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';

import type { Tool } from '../annot/contract';
import { MARKUP_TOOLS, SHAPE_TOOLS } from './annot-meta';

/** 접을 수 있는 도구 막대 항목입니다. */
export type FoldId =
  | 'sidebar'
  | 'history'
  | 'bookmark'
  | 'fit-width'
  | 'fit-page'
  | 'crop'
  | 'layout'
  | 'tool-extract'
  | 'tool-markup'
  | 'tool-freeText'
  | 'tool-shapes'
  | 'tool-ink'
  | 'tool-note'
  | 'tool-eraser'
  | 'pin'
  | 'overview'
  | 'focus';

/**
 * 접는 순서입니다(앞의 것부터 접음). 자주 쓰지 않거나 다른 길(단축키·메뉴)이 있는 것부터 접고,
 * 주석 도구는 막대 뒤쪽부터 접습니다(꺼내기는 읽기 도구라 주석 도구 중 가장 늦게 접음).
 * 뒤로·앞으로는 단축키(⌘[·⌘])가 있어 가장 먼저 접고, 여백 잘라 보기도 단축키(⌘K)와 '보기 방식' 메뉴 항목이 있어 그다음에 접습니다.
 * 열기·쪽 이동·배율·손/선택·실행 취소·저장·검색·더보기는 접지 않습니다.
 */
export const FOLD_ORDER: readonly FoldId[] = [
  'history',
  'crop',
  'fit-page',
  'fit-width',
  'layout',
  'focus',
  'overview',
  'pin',
  'tool-eraser',
  'tool-note',
  'tool-ink',
  'tool-shapes',
  'tool-freeText',
  'tool-markup',
  'tool-extract',
  'bookmark',
  'sidebar',
];

/** 접기 계산의 입력입니다. */
export interface FoldingInput {
  /** 접는 순서입니다. */
  order: readonly FoldId[];
  /** 항목별 너비(사이 간격 포함)입니다. 없는 항목(그리지 않음)은 0 으로 봅니다. */
  widths: ReadonlyMap<FoldId, number>;
  /** 접을 수 있는 항목들이 쓸 수 있는 폭입니다(막대 폭 − 접지 않는 부분의 폭). */
  budget: number;
  /** 지금 폭과 무관하게 남길 항목입니다(예: 지금 고른 주석 도구). */
  keep?: ReadonlySet<FoldId>;
}

/** 반올림 오차로 1px 안쪽에서 접었다 폈다 하지 않게 두는 여유입니다. */
const TOLERANCE = 0.5;

/**
 * 접을 항목을 정합니다. 모두 보여도 폭이 남으면 빈 집합이고, 모자라면 순서대로 접어 남은 너비가 폭 안에 들 때까지 접습니다.
 * `keep` 항목은 건너뜁니다. 다 접어도 모자라면 접을 수 있는 것을 모두 접은 결과입니다.
 */
export function planFolding({ order, widths, budget, keep }: FoldingInput): Set<FoldId> {
  let total = 0;
  for (const id of order) total += widths.get(id) ?? 0;
  const folded = new Set<FoldId>();
  for (const id of order) {
    if (total <= budget + TOLERANCE) break;
    if (keep?.has(id)) continue;
    const width = widths.get(id) ?? 0;
    if (width <= 0) continue;
    folded.add(id);
    total -= width;
  }
  return folded;
}

/** 지금 고른 주석 도구가 들어 있는 항목입니다. 접혀 있어도 그 단추는 보이게 남깁니다. 손·선택은 접지 않으므로 없습니다. */
export function foldIdForTool(tool: Tool): FoldId | null {
  if (MARKUP_TOOLS.includes(tool)) return 'tool-markup';
  if (SHAPE_TOOLS.includes(tool)) return 'tool-shapes';
  switch (tool) {
    case 'freeText':
      return 'tool-freeText';
    case 'ink':
      return 'tool-ink';
    case 'note':
      return 'tool-note';
    case 'eraser':
      return 'tool-eraser';
    case 'extract':
      return 'tool-extract';
    default:
      return null;
  }
}

/** 도구 막대를 잰 값입니다. */
export interface ToolbarMetrics {
  /** 막대 안쪽 폭(여백 포함)입니다. */
  available: number;
  /** 접지 않는 부분이 차지하는 폭입니다(여백·간격·늘어나는 빈칸의 최소 폭 포함). */
  fixed: number;
  /** 접을 수 있는 항목의 너비입니다(접힌 항목은 마지막으로 보였을 때의 값). */
  widths: ReadonlyMap<FoldId, number>;
}

/** 늘어나는 빈칸(`.toolbar__spacer`)의 최소 폭입니다. CSS 의 min-width 와 같아야 합니다. */
export const SPACER_MIN_WIDTH = 8;

/** 계산에서 뺄 막대 직속 요소입니다: 늘어나는 빈칸과, 줄어들 수 있는 상태 글자. */
const FLEXIBLE_SELECTOR = '.toolbar__spacer, .toolbar__status';

/** 화면에 그려진 요소인지 확인합니다(display:none·hidden 제외). */
function isRendered(element: Element): boolean {
  return element.getClientRects().length > 0;
}

/** px 값을 숫자로 읽습니다. */
function px(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 도구 막대를 잽니다. `remembered` 에 보이는 항목의 너비를 새로 적고, 접힌 항목은 적힌 값을 그대로 씁니다.
 * 접지 않는 부분의 폭 = (막대 직속 요소 너비·바깥 여백·사이 간격·안쪽 여백의 합) − (보이는 접기 항목 너비의 합).
 */
export function measureToolbar(row: HTMLElement, remembered: Map<FoldId, number>): ToolbarMetrics {
  const style = getComputedStyle(row);
  const gap = px(style.columnGap);
  let required = px(style.paddingLeft) + px(style.paddingRight);
  const children = [...row.children].filter(isRendered);
  children.forEach((child, index) => {
    if (index > 0) required += gap;
    if (child.matches('.toolbar__spacer')) {
      required += SPACER_MIN_WIDTH;
      return;
    }
    if (child.matches(FLEXIBLE_SELECTOR)) return;
    const childStyle = getComputedStyle(child);
    required += child.getBoundingClientRect().width + px(childStyle.marginLeft) + px(childStyle.marginRight);
  });

  let visible = 0;
  for (const element of row.querySelectorAll<HTMLElement>('[data-fold]')) {
    const id = element.dataset.fold as FoldId;
    if (!isRendered(element)) continue;
    // 항목 하나는 자기 너비와 묶음 안의 사이 간격 하나를 차지합니다.
    const parent = element.parentElement;
    const parentGap = parent ? px(getComputedStyle(parent).columnGap) : 0;
    const width = element.getBoundingClientRect().width + parentGap;
    remembered.set(id, width);
    visible += width;
  }

  return { available: row.clientWidth, fixed: required - visible, widths: new Map(remembered) };
}

/** 두 측정값이 같은지 봅니다(반올림 오차는 같은 것으로). */
function sameMetrics(a: ToolbarMetrics | null, b: ToolbarMetrics): boolean {
  if (!a) return false;
  if (Math.abs(a.available - b.available) > TOLERANCE || Math.abs(a.fixed - b.fixed) > TOLERANCE) return false;
  if (a.widths.size !== b.widths.size) return false;
  for (const [id, width] of b.widths) {
    if (Math.abs((a.widths.get(id) ?? -1) - width) > TOLERANCE) return false;
  }
  return true;
}

const NOTHING_FOLDED: ReadonlySet<FoldId> = new Set();

/**
 * 도구 막대의 접힌 항목을 돌려줍니다. 그릴 때마다(그리기 직후, 칠하기 전) 다시 재고, 막대나 직속 묶음의 크기가 바뀌면
 * (창 크기, 배율 글자, 주석 도구 슬롯의 변화) ResizeObserver 가 다시 잽니다. 바뀐 값은 칠하기 전에 반영해 깜빡이지 않습니다.
 * 처음 그릴 때는 모두 보인 채로 잰 뒤 접습니다(같은 프레임 안).
 */
export function useToolbarFolding(rowRef: RefObject<HTMLElement | null>, keep: ReadonlySet<FoldId>): ReadonlySet<FoldId> {
  const [metrics, setMetrics] = useState<ToolbarMetrics | null>(null);
  const remembered = useRef(new Map<FoldId, number>());

  /** 재서 바뀌었으면 상태에 넣습니다. 참조(ref)만 쓰므로 한 번 만든 함수를 계속 씁니다. */
  const measure = useCallback(() => {
    const row = rowRef.current;
    if (!row) return;
    const next = measureToolbar(row, remembered.current);
    setMetrics((previous) => (sameMetrics(previous, next) ? previous : next));
  }, [rowRef]);

  // 그릴 때마다 잽니다. 레이아웃 효과 안의 상태 변경은 칠하기 전에 다시 그려집니다.
  useLayoutEffect(() => {
    measure();
  });

  // 막대와 직속 요소의 크기 변화를 지켜봅니다. 직속 요소가 바뀌면(슬롯·배지) 다시 붙입니다.
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return;
    // 칠하기 전에 접기를 반영합니다(다음 프레임으로 미루면 한 프레임 동안 넘친 모습이 보임).
    // 관찰을 시작할 때 오는 첫 알림도 같은 값을 다시 잴 뿐이라 상태는 바뀌지 않습니다.
    const observer = new ResizeObserver(() => flushSync(measure));
    const observeAll = () => {
      observer.disconnect();
      observer.observe(row);
      for (const child of row.children) observer.observe(child);
    };
    observeAll();
    const mutations = new MutationObserver(observeAll);
    mutations.observe(row, { childList: true });
    return () => {
      mutations.disconnect();
      observer.disconnect();
    };
  }, [rowRef, measure]);

  // 같은 측정값·남길 항목이면 같은 집합을 돌려줘, 맥락을 받는 슬롯이 괜히 다시 그려지지 않게 합니다.
  return useMemo(
    () =>
      metrics ? planFolding({ order: FOLD_ORDER, widths: metrics.widths, budget: metrics.available - metrics.fixed, keep }) : NOTHING_FOLDED,
    [metrics, keep],
  );
}

/** 접힌 항목을 도구 막대 안의 다른 구성 요소(주석 도구 슬롯)에 알려 주는 맥락입니다. */
export const ToolbarFoldContext = createContext<ReadonlySet<FoldId>>(NOTHING_FOLDED);

/** 이 항목이 접혀 있는지 돌려줍니다. */
export function useFolded(id: FoldId): boolean {
  return useContext(ToolbarFoldContext).has(id);
}
