// 쪽 편집(순서 변경·삭제·회전·빈 쪽 끼우기)을 화면 안에서 모으는 모델입니다. React 와 무관한 순수 함수만 둡니다.
// - 항목의 식별자는 원래 문서의 쪽 번호(`source`)입니다. 순서를 바꿔도 선택·썸네일이 그대로 따라갑니다.
//   새로 끼운 빈 쪽은 원래 쪽이 없으므로 음수 식별자(-1, -2, …)를 씁니다.
// - 삭제는 항목을 빼지 않고 표시만 합니다(격자에 '삭제 예정'으로 남아 바로 되살릴 수 있게).
//   빈 쪽은 지우면 목록에서 빠집니다(넣은 것을 취소). 빈 쪽은 돌리지 않습니다.
// - 상태는 바꾸지 않고 새 값을 돌려줍니다. 바뀐 것이 없으면 같은 객체를 돌려줘 실행 취소 기록이 쌓이지 않게 합니다.
import type { BlankPage, PageEdit, PageEditEntry, PageSize } from '../ipc/types';
import type { PageMapping } from './contract';

/** 회전 각도입니다(시계 방향). */
export type Rotation = 0 | 90 | 180 | 270;

/** 편집 중인 쪽 하나입니다. */
export interface PageItem {
  /** 원래 문서의 쪽 번호(0부터)입니다. 항목의 식별자로도 씁니다. 빈 쪽은 음수 식별자입니다. */
  readonly source: number;
  /** 시계 방향으로 더 돌릴 각도입니다(빈 쪽은 늘 0). */
  readonly rotateBy: Rotation;
  /** 지울 예정이면 true 입니다(빈 쪽은 늘 false). */
  readonly deleted: boolean;
  /** 새로 끼울 빈 쪽이면 그 크기(pt)입니다. 원래 쪽에는 없습니다. */
  readonly blank?: PageSize;
}

/** 새로 끼울 빈 쪽 항목입니다. */
export type BlankItem = PageItem & { readonly blank: PageSize };

/** 편집 상태입니다. `items` 의 순서가 화면(결과 문서)의 순서입니다. */
export interface EditState {
  readonly items: readonly PageItem[];
}

/** 편집 내용 요약입니다(화면 안내 문구용). */
export interface EditSummary {
  /** 돌릴 쪽 수입니다(지울 쪽 제외). */
  rotated: number;
  /** 지울 쪽 수입니다. */
  deleted: number;
  /** 끼울 빈 쪽 수입니다. */
  inserted: number;
  /** 남는 원래 쪽 수입니다(빈 쪽 제외). 0 이면 적용할 수 없습니다. */
  remaining: number;
  /** 남는 쪽의 순서가 원래와 다르면 true 입니다. */
  reordered: boolean;
}

/** 쪽 크기를 모를 때 빈 쪽에 쓰는 크기(A4, pt)입니다. */
export const FALLBACK_BLANK_SIZE: PageSize = { width: 595, height: 842 };
/** 빈 쪽 한 변의 최대 길이(pt)입니다. PDF 의 쪽 크기 한도이며 코어도 이보다 크면 거절합니다. */
export const MAX_BLANK_SIDE = 14400;

/** 새로 끼울 빈 쪽 항목인지 확인합니다. */
export function isBlank(item: PageItem): item is BlankItem {
  return item.blank !== undefined;
}

/** 아무 편집도 없는 상태를 만듭니다. */
export function initialEdit(pageCount: number): EditState {
  return { items: Array.from({ length: Math.max(0, pageCount) }, (_, source) => ({ source, rotateBy: 0, deleted: false })) };
}

/** 각도를 0·90·180·270 중 하나로 맞춥니다. */
export function normalizeRotation(degrees: number): Rotation {
  const value = (((Math.round(degrees / 90) * 90) % 360) + 360) % 360;
  return value as Rotation;
}

/**
 * 편집 내용을 요약합니다. 빈 쪽은 `inserted` 로만 세고, 회전·순서 판정에는 넣지 않습니다
 * (빈 쪽을 끼워 번호만 밀린 쪽은 순서가 바뀐 것으로 보지 않음).
 */
export function summarizeEdit(state: EditState): EditSummary {
  let rotated = 0;
  let deleted = 0;
  let inserted = 0;
  let remaining = 0;
  let reordered = false;
  let previous = -1;
  for (const item of state.items) {
    if (isBlank(item)) {
      inserted += 1;
      continue;
    }
    if (item.deleted) {
      deleted += 1;
      continue;
    }
    remaining += 1;
    if (item.rotateBy !== 0) rotated += 1;
    if (item.source < previous) reordered = true;
    previous = item.source;
  }
  return { rotated, deleted, inserted, remaining, reordered };
}

/** 요약에 적용할 편집이 있는지 확인합니다. */
export function summaryHasEdits(summary: EditSummary): boolean {
  return summary.deleted > 0 || summary.rotated > 0 || summary.inserted > 0 || summary.reordered;
}

/** 적용할 편집이 있는지 확인합니다(지울 쪽의 회전은 결과에 남지 않으므로 세지 않음). */
export function isEdited(state: EditState): boolean {
  return summaryHasEdits(summarizeEdit(state));
}

/** 고른 쪽들을 `delta` 도만큼 더 돌립니다. 빈 쪽은 건너뜁니다. 돌릴 쪽이 없으면 그대로 돌려줍니다. */
export function rotateItems(state: EditState, sources: ReadonlySet<number>, delta: number): EditState {
  if (sources.size === 0 || normalizeRotation(delta) === 0) return state;
  let changed = false;
  const items = state.items.map((item) => {
    if (!sources.has(item.source) || isBlank(item)) return item;
    changed = true;
    return { ...item, rotateBy: normalizeRotation(item.rotateBy + delta) };
  });
  return changed ? { items } : state;
}

/**
 * 고른 쪽들의 삭제 표시를 뒤집습니다. 고른 원래 쪽이 모두 삭제 예정이면 되살리고, 하나라도 아니면 모두 삭제 예정으로 둡니다.
 * 고른 빈 쪽은 목록에서 뺍니다(넣은 것을 취소). 고른 쪽이 없으면 그대로 돌려줍니다.
 */
export function toggleDeleteItems(state: EditState, sources: ReadonlySet<number>): EditState {
  const targets = state.items.filter((item) => sources.has(item.source));
  if (targets.length === 0) return state;
  const pages = targets.filter((item) => !isBlank(item));
  const deleted = !pages.every((item) => item.deleted);
  const items: PageItem[] = [];
  for (const item of state.items) {
    if (!sources.has(item.source)) items.push(item);
    else if (!isBlank(item)) items.push(item.deleted !== deleted ? { ...item, deleted } : item);
  }
  return { items };
}

/** 다음에 끼울 빈 쪽의 식별자입니다. 지금 목록의 가장 작은 식별자보다 하나 작은 음수입니다. */
export function nextBlankId(state: EditState): number {
  let lowest = 0;
  for (const item of state.items) if (item.source < lowest) lowest = item.source;
  return lowest - 1;
}

/**
 * 항목이 결과 문서에서 보일 크기(pt)입니다. 원래 쪽은 회전 편집을 반영합니다.
 * 모르거나 쓸 수 없는 값(0 이하·유한하지 않음)이면 undefined 이고, 한 변이 한도를 넘으면 한도로 줄입니다.
 */
function resultSize(item: PageItem, sizeOf: (source: number) => PageSize | undefined): PageSize | undefined {
  const size = isBlank(item) ? item.blank : sizeOf(item.source);
  if (!size) return undefined;
  const usable = (side: number) => Number.isFinite(side) && side > 0;
  if (!usable(size.width) || !usable(size.height)) return undefined;
  const width = Math.min(MAX_BLANK_SIDE, size.width);
  const height = Math.min(MAX_BLANK_SIDE, size.height);
  return item.rotateBy % 180 === 0 ? { width, height } : { width: height, height: width };
}

/**
 * 빈 쪽 하나를 끼웁니다. `after` 쪽이 목록에 있으면 그 바로 뒤, 없으면(null 포함) 맨 끝입니다.
 * 크기는 이웃 쪽(바로 앞 칸, 없으면 바로 뒤 칸)의 결과 표시 크기이고(한 변 최대 14400pt), 그것도 모르면 A4 입니다.
 * `sizeOf(source)` 는 원래 쪽의 화면 표시 크기입니다. `id` 는 새 빈 쪽의 식별자(`nextBlankId`)입니다.
 */
export function insertBlank(
  state: EditState,
  after: number | null,
  sizeOf: (source: number) => PageSize | undefined,
  id: number = nextBlankId(state),
): EditState {
  const found = after === null ? -1 : state.items.findIndex((item) => item.source === after);
  const at = found < 0 ? state.items.length : found + 1;
  const before = state.items[at - 1];
  const next = state.items[at];
  const size = (before && resultSize(before, sizeOf)) ?? (next && resultSize(next, sizeOf)) ?? FALLBACK_BLANK_SIZE;
  const blank: BlankItem = { source: id, rotateBy: 0, deleted: false, blank: { width: size.width, height: size.height } };
  return { items: [...state.items.slice(0, at), blank, ...state.items.slice(at)] };
}

/**
 * 고른 쪽들을 지금 순서 그대로 묶어 `insertIndex` 자리(지금 목록의 칸 사이 번호, 0 = 맨 앞, 길이 = 맨 뒤)로 옮깁니다.
 * 떨어져 있던 쪽은 한데 모입니다. 순서가 바뀌지 않으면 같은 객체를 돌려줍니다.
 */
export function moveItems(state: EditState, sources: ReadonlySet<number>, insertIndex: number): EditState {
  if (sources.size === 0) return state;
  const target = Math.max(0, Math.min(state.items.length, Math.round(insertIndex)));
  const moving: PageItem[] = [];
  const rest: PageItem[] = [];
  let before = 0;
  state.items.forEach((item, index) => {
    if (sources.has(item.source)) moving.push(item);
    else {
      rest.push(item);
      if (index < target) before += 1;
    }
  });
  if (moving.length === 0) return state;
  const items = [...rest.slice(0, before), ...moving, ...rest.slice(before)];
  return sameOrder(state.items, items) ? state : { items };
}

/**
 * 고른 쪽들을 한 묶음으로 `delta` 칸 앞(음수)·뒤(양수)로 옮깁니다(키보드 이동).
 * 묶음의 첫 칸(앞으로 갈 때)이나 마지막 칸(뒤로 갈 때)을 기준으로 옮기고, 목록 끝을 넘지 않습니다.
 */
export function moveItemsBy(state: EditState, sources: ReadonlySet<number>, delta: number): EditState {
  if (sources.size === 0 || delta === 0) return state;
  const positions: number[] = [];
  state.items.forEach((item, index) => {
    if (sources.has(item.source)) positions.push(index);
  });
  const first = positions[0];
  const last = positions[positions.length - 1];
  if (first === undefined || last === undefined) return state;
  const insertIndex = delta < 0 ? Math.max(0, first + delta) : Math.min(state.items.length, last + 1 + delta);
  return moveItems(state, sources, insertIndex);
}

/** 두 목록의 항목이 같은 순서로 같은 객체인지 확인합니다. */
function sameOrder(a: readonly PageItem[], b: readonly PageItem[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * 백엔드에 넘길 편집 내용입니다. 지울 쪽은 빠지고, 남은 원래 쪽의 순서와 회전이 `pages` 에 들어갑니다.
 * 빈 쪽은 결과 문서에서의 쪽 번호(오름차순)와 크기로 `blanks` 에 들어가고, 없으면 `blanks` 를 생략합니다.
 */
export function toPageEdit(state: EditState): PageEdit {
  const pages: PageEditEntry[] = [];
  const blanks: BlankPage[] = [];
  let index = 0;
  for (const item of state.items) {
    if (item.deleted) continue;
    if (isBlank(item)) blanks.push({ index, width: item.blank.width, height: item.blank.height });
    else pages.push({ source: item.source, rotateBy: item.rotateBy });
    index += 1;
  }
  return blanks.length > 0 ? { pages, blanks } : { pages };
}

/**
 * 편집을 적용한 뒤의 쪽 대응을 계산합니다. `newIndexOf[옛 쪽]` 이 새 쪽 번호이고, 지운 쪽은 -1 입니다.
 * 끼운 빈 쪽도 결과의 한 쪽이므로 그 뒤 쪽들의 번호를 밉니다.
 * `pageCount` 는 원래 문서의 쪽 수입니다(편집 상태에 없는 쪽도 -1 로 채움). 주지 않으면 편집 상태의 원래 쪽 수입니다.
 */
export function pageMapping(
  state: EditState,
  pageCount: number = state.items.filter((item) => !isBlank(item)).length,
): PageMapping {
  const newIndexOf = new Array<number>(Math.max(0, pageCount)).fill(-1);
  let next = 0;
  for (const item of state.items) {
    if (item.deleted) continue;
    if (!isBlank(item) && item.source >= 0 && item.source < newIndexOf.length) newIndexOf[item.source] = next;
    next += 1;
  }
  return { newIndexOf };
}

/**
 * 칸마다, 순서가 바뀐 쪽이나 빈 쪽이면 결과 문서에서의 쪽 번호(0부터), 아니면 -1 을 돌려줍니다(지울 쪽도 -1).
 * 앞쪽을 지우거나 빈 쪽을 끼워 번호만 밀린 쪽은 바뀐 것으로 보지 않습니다. 남은 원래 쪽들 사이에서의 순위가 원래와 다를 때만 표시합니다.
 */
export function movedPositions(state: EditState): Int32Array {
  const kept = state.items.filter((item) => !item.deleted && !isBlank(item));
  const rankInOriginal = new Map([...kept].sort((a, b) => a.source - b.source).map((item, rank) => [item.source, rank]));
  const positions = new Int32Array(state.items.length).fill(-1);
  let next = 0;
  let rank = 0;
  state.items.forEach((item, index) => {
    if (item.deleted) return;
    if (isBlank(item)) positions[index] = next;
    else {
      if (rankInOriginal.get(item.source) !== rank) positions[index] = next;
      rank += 1;
    }
    next += 1;
  });
  return positions;
}

/** 지금 화면 순서에서 쪽(source)의 칸 번호를 찾습니다. 없으면 -1 입니다. */
export function indexOfSource(state: EditState, source: number): number {
  return state.items.findIndex((item) => item.source === source);
}
