// 쪽 개요의 여러 쪽 선택 계산입니다. 쪽은 원래 쪽 번호(`source`)로 가리켜 순서를 바꿔도 선택이 유지됩니다.
// - 클릭: 그 쪽만 고름. Shift+클릭: 기준 쪽부터 범위. Cmd/Ctrl+클릭: 하나씩 더하거나 뺌.
// - 방향키: 포커스를 옮기고 선택도 따라감. Shift+방향키는 범위를 넓히고, Cmd/Ctrl+방향키는 포커스만 옮깁니다.

/** 선택 상태입니다. */
export interface Selection {
  /** 고른 쪽(source)들입니다. */
  readonly selected: ReadonlySet<number>;
  /** 범위 선택의 기준 쪽입니다. */
  readonly anchor: number | null;
  /** 키보드 포커스가 있는 쪽입니다. */
  readonly focus: number | null;
}

/** 보조키 상태입니다. */
export interface SelectModifiers {
  shift?: boolean;
  /** macOS 의 Cmd, 그 밖의 Ctrl 입니다. */
  mod?: boolean;
}

/** 빈 선택입니다. `focus` 를 주면 그 쪽에 포커스를 둡니다. */
export function emptySelection(focus: number | null = null): Selection {
  return { selected: new Set(), anchor: focus, focus };
}

/** `order`(화면 순서의 source 목록)에서 두 쪽 사이(양 끝 포함)의 source 들입니다. */
function rangeBetween(order: readonly number[], from: number, to: number): number[] {
  const a = order.indexOf(from);
  const b = order.indexOf(to);
  if (a < 0 || b < 0) return b >= 0 ? [to] : [];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** 쪽을 눌렀을 때의 새 선택입니다. */
export function clickSelect(selection: Selection, order: readonly number[], source: number, modifiers: SelectModifiers = {}): Selection {
  if (modifiers.shift) {
    const anchor = selection.anchor ?? selection.focus ?? source;
    const range = rangeBetween(order, anchor, source);
    const selected = modifiers.mod ? new Set([...selection.selected, ...range]) : new Set(range);
    return { selected, anchor, focus: source };
  }
  if (modifiers.mod) {
    const selected = new Set(selection.selected);
    if (selected.has(source)) selected.delete(source);
    else selected.add(source);
    return { selected, anchor: source, focus: source };
  }
  return { selected: new Set([source]), anchor: source, focus: source };
}

/** 포커스한 쪽 하나의 선택을 뒤집습니다(Space). */
export function toggleFocused(selection: Selection): Selection {
  if (selection.focus === null) return selection;
  const selected = new Set(selection.selected);
  if (selected.has(selection.focus)) selected.delete(selection.focus);
  else selected.add(selection.focus);
  return { ...selection, selected, anchor: selection.focus };
}

/** 모든 쪽을 고릅니다. 포커스는 그대로 둡니다. */
export function selectAll(selection: Selection, order: readonly number[]): Selection {
  return { ...selection, selected: new Set(order), anchor: selection.anchor ?? order[0] ?? null };
}

/** 선택을 풉니다. 포커스는 그대로 둡니다. */
export function clearSelection(selection: Selection): Selection {
  return selection.selected.size === 0 ? selection : { ...selection, selected: new Set() };
}

/**
 * 포커스를 화면 순서로 `delta` 칸 옮깁니다(목록 끝에서 멈춤). `to` 를 주면 그 칸(0부터)으로 옮깁니다.
 * 보조키가 없으면 선택이 포커스를 따라가고, Shift 는 기준 쪽부터 범위를 고르며, Cmd/Ctrl 은 포커스만 옮깁니다.
 */
export function moveFocus(
  selection: Selection,
  order: readonly number[],
  delta: number,
  modifiers: SelectModifiers = {},
  to?: number,
): Selection {
  if (order.length === 0) return selection;
  const current = selection.focus === null ? -1 : order.indexOf(selection.focus);
  const base = current < 0 ? 0 : current;
  const index = Math.max(0, Math.min(order.length - 1, to ?? (current < 0 ? 0 : base + delta)));
  const focus = order[index] ?? null;
  if (focus === null) return selection;
  if (modifiers.mod && !modifiers.shift) return { ...selection, focus };
  if (modifiers.shift) {
    const anchor = selection.anchor ?? selection.focus ?? focus;
    return { selected: new Set(rangeBetween(order, anchor, focus)), anchor, focus };
  }
  return { selected: new Set([focus]), anchor: focus, focus };
}

/** 선택한 쪽 번호(source)를 오름차순으로 돌려줍니다. */
export function sortedSelection(selection: Selection): number[] {
  return [...selection.selected].sort((a, b) => a - b);
}

/**
 * 새 쪽을 넣을 기준 쪽입니다(그 뒤에 넣음). 마지막으로 고른 쪽(포커스가 고른 쪽이면 그 쪽), 아니면 고른 쪽 중 화면 순서로 맨 뒤 쪽입니다.
 * 고른 쪽이 없으면 null 입니다(맨 끝에 넣음).
 */
export function lastChosen(selection: Selection, order: readonly number[]): number | null {
  if (selection.selected.size === 0) return null;
  if (selection.focus !== null && selection.selected.has(selection.focus)) return selection.focus;
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const source = order[index];
    if (source !== undefined && selection.selected.has(source)) return source;
  }
  return null;
}

/**
 * 목록에서 빠진 쪽(빈 쪽을 빼거나, 넣은 것을 실행 취소함)을 선택·기준·포커스에서 뺍니다. 빠진 것이 없으면 같은 객체입니다.
 * 포커스가 빠졌으면 이전 순서(`previousOrder`)에서 그 앞쪽으로 가장 가까운 남은 쪽, 없으면 뒤쪽으로 옮깁니다.
 */
export function pruneSelection(selection: Selection, order: readonly number[], previousOrder: readonly number[]): Selection {
  const present = new Set(order);
  const missing = (page: number | null) => page !== null && !present.has(page);
  const selectedGone = [...selection.selected].some((page) => !present.has(page));
  if (!selectedGone && !missing(selection.anchor) && !missing(selection.focus)) return selection;
  let focus = selection.focus;
  if (missing(focus)) {
    const at = previousOrder.indexOf(focus ?? Number.NaN);
    const before = previousOrder.slice(0, Math.max(0, at)).reverse();
    const after = at < 0 ? previousOrder : previousOrder.slice(at + 1);
    focus = [...before, ...after].find((page) => present.has(page)) ?? order[0] ?? null;
  }
  return {
    selected: selectedGone ? new Set([...selection.selected].filter((page) => present.has(page))) : selection.selected,
    anchor: missing(selection.anchor) ? null : selection.anchor,
    focus,
  };
}

/** 쪽 수가 바뀐 문서에 맞춰, 없는 쪽을 선택·포커스에서 뺍니다. */
export function clampSelection(selection: Selection, pageCount: number): Selection {
  const inRange = (page: number | null) => (page !== null && page >= 0 && page < pageCount ? page : null);
  const selected = new Set([...selection.selected].filter((page) => page >= 0 && page < pageCount));
  return { selected, anchor: inRange(selection.anchor), focus: inRange(selection.focus) ?? (pageCount > 0 ? 0 : null) };
}
