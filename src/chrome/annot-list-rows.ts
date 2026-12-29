// 주석 목록 패널의 줄 계산입니다(쪽 머리줄 + 주석 줄, 종류·색·내용 필터, 위에 붙는 머리줄).
import type { AnnotKind, Annotation } from '../ipc';
import type { AnnotationFilter } from '../store/annots';
import { ALL_KINDS, COLOR_PRESETS } from '../store/annot-styles';
import { KIND_LABELS } from './annot-meta';
import { scrollToRow } from './virtual-list';

/** 목록의 한 줄입니다. */
export type AnnotationRow = { type: 'header'; page: number; count: number } | { type: 'item'; annotation: Annotation };

/** 거르지 않는 필터입니다. */
export const NO_FILTER: AnnotationFilter = { kinds: new Set(), colors: new Set(), query: '' };

/** 색 비교용 값입니다(대소문자·앞뒤 공백 무시). */
export function colorKey(color: string): string {
  return color.trim().toLowerCase();
}

/** 필터가 걸러 내는 것이 있는지 확인합니다. */
export function isFiltering(filter: AnnotationFilter): boolean {
  return filter.kinds.size > 0 || filter.colors.size > 0 || filter.query.trim() !== '';
}

/** 입력 중인 원문은 유지하고 검색할 때만 줄바꿈·공백과 대소문자를 맞춥니다. */
function searchText(text: string): string {
  return text.normalize().trim().replace(/\s+/g, ' ').toLowerCase();
}

/** 목록에 보이는 짧은 발췌 대신 메모와 텍스트 상자의 모든 줄을 검사합니다. */
function matches(annotation: Annotation, filter: AnnotationFilter, query: string): boolean {
  if (filter.kinds.size > 0 && !filter.kinds.has(annotation.kind)) return false;
  if (filter.colors.size > 0 && !filter.colors.has(colorKey(annotation.style.color))) return false;
  return !query || searchText(annotation.contents).includes(query) || searchText(annotation.textLines.join(' ')).includes(query);
}

/**
 * 쪽 표를 쪽 순서의 줄 목록으로 펼칩니다. 주석이 없는(필터로 모두 빠진) 쪽은 뺍니다. 같은 쪽 안에서는 그리는 순서입니다.
 * 머리줄의 개수는 필터를 지난 주석 수입니다.
 */
export function buildAnnotationRows(
  byPage: ReadonlyMap<number, readonly Annotation[]> | undefined,
  filter: AnnotationFilter = NO_FILTER,
  pages: readonly number[] = [...(byPage?.keys() ?? [])].sort((a, b) => a - b),
): AnnotationRow[] {
  if (!byPage) return [];
  const filtering = isFiltering(filter);
  const query = searchText(filter.query);
  const rows: AnnotationRow[] = [];
  for (const page of pages) {
    const all = byPage.get(page) ?? [];
    const list = filtering ? all.filter((annotation) => matches(annotation, filter, query)) : all;
    if (list.length === 0) continue;
    rows.push({ type: 'header', page, count: list.length });
    for (const annotation of list) rows.push({ type: 'item', annotation });
  }
  return rows;
}

/** 목록에 실제로 있는 종류와 색입니다(필터 칩으로 보여 줌). */
export interface AnnotationFacets {
  /** 있는 종류입니다(`ALL_KINDS` 순서). */
  kinds: AnnotKind[];
  /** 쓰인 색입니다(`colorKey` 값). 미리 정한 색 순서가 먼저이고, 나머지는 처음 나온 순서입니다. */
  colors: string[];
  /** 주석이 있는 쪽을 원본 순서로 모아 검색할 때마다 모든 쪽을 정렬하지 않습니다. */
  pages: number[];
  total: number;
}

/** 쪽 표에서 실제로 있는 종류와 쓰인 색을 모읍니다. */
export function annotationFacets(byPage: ReadonlyMap<number, readonly Annotation[]> | undefined): AnnotationFacets {
  const pages: number[] = [];
  let total = 0;
  const kinds = new Set<AnnotKind>();
  const colors = new Set<string>();
  if (byPage) {
    for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
      const list = byPage.get(page);
      if (!list?.length) continue;
      pages.push(page);
      total += list.length;
      for (const annotation of list) {
        kinds.add(annotation.kind);
        colors.add(colorKey(annotation.style.color));
      }
    }
  }
  const presets = COLOR_PRESETS.map((preset) => colorKey(preset.value)).filter((color) => colors.has(color));
  const others = [...colors].filter((color) => !presets.includes(color));
  return { pages, total, kinds: ALL_KINDS.filter((kind) => kinds.has(kind)), colors: [...presets, ...others] };
}

/**
 * 고른 필터에서 목록에 더는 없는 종류·색을 뺍니다(그 칩이 사라져 풀 수 없게 되는 일을 막음).
 * 선택지가 하나뿐인 묶음은 칩을 보이지 않으므로(거를 것이 없음) 그 묶음의 조건도 풉니다.
 * 바뀐 것이 없으면 받은 객체를 그대로 돌려줍니다.
 */
export function effectiveFilter(filter: AnnotationFilter, facets: AnnotationFacets): AnnotationFilter {
  const kinds = facets.kinds.length > 1 ? [...filter.kinds].filter((kind) => facets.kinds.includes(kind)) : [];
  const colors = facets.colors.length > 1 ? [...filter.colors].filter((color) => facets.colors.includes(color)) : [];
  if (kinds.length === filter.kinds.size && colors.length === filter.colors.size) return filter;
  return { ...filter, kinds: new Set(kinds), colors: new Set(colors) };
}

/** 집합에서 값 하나를 켜거나 끈 새 집합을 만듭니다. */
export function toggleInSet<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

/** 색의 화면 이름입니다. 미리 정한 색이면 그 이름(예: '노랑'), 아니면 색 값입니다. */
export function colorName(color: string): string {
  return COLOR_PRESETS.find((preset) => colorKey(preset.value) === colorKey(color))?.label ?? color;
}

/** 위에 붙는 머리줄입니다. `offset` 은 다음 묶음 머리줄에 밀려 올라간 거리(0 이하, CSS 픽셀)입니다. */
export interface StickyHeader {
  page: number;
  count: number;
  offset: number;
}

/**
 * 스크롤 위치에서 지금 묶음의 머리줄을 구합니다(목록 맨 위에 따로 그림).
 * 맨 위 줄이 속한 묶음의 머리줄이며, 다음 묶음의 머리줄이 다가오면 그만큼 위로 밀어 올립니다. 줄이 없으면 null 입니다.
 */
export function stickyHeaderAt(
  rows: readonly AnnotationRow[],
  offsets: Float64Array,
  scrollTop: number,
  headerHeight: number,
): StickyHeader | null {
  if (rows.length === 0) return null;
  const top = Math.max(0, scrollTop);
  // 맨 위에 걸친 줄을 이분 탐색으로 찾습니다.
  let low = 0;
  let high = rows.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((offsets[mid] ?? 0) <= top) low = mid;
    else high = mid - 1;
  }
  let headerIndex = low;
  while (headerIndex > 0 && rows[headerIndex]?.type !== 'header') headerIndex -= 1;
  const header = rows[headerIndex];
  if (header?.type !== 'header') return null;

  let next = low + 1;
  while (next < rows.length && rows[next]?.type !== 'header') next += 1;
  const nextTop = next < rows.length ? (offsets[next] ?? Infinity) : Infinity;
  const offset = Math.min(0, nextTop - top - headerHeight);
  return { page: header.page, count: header.count, offset };
}

/**
 * 줄이 위에 붙은 머리줄에 가리지 않고 다 보이도록 하는 스크롤 위치입니다. 이미 보이면 null 입니다.
 * 머리줄 아래부터 화면 끝까지를 보이는 영역으로 보고 `scrollToRow` 로 계산합니다.
 */
export function scrollToRowBelowHeader(
  offsets: Float64Array,
  index: number,
  scrollTop: number,
  viewportHeight: number,
  headerHeight: number,
): number | null {
  const target = scrollToRow(offsets, index, scrollTop + headerHeight, viewportHeight - headerHeight);
  return target === null ? null : Math.max(0, target - headerHeight);
}

/** 주석 내용을 한 줄 발췌로 줄입니다. 내용이 없으면 종류 이름입니다. */
export function annotationExcerpt(annotation: Annotation, max = 60): string {
  const text = (annotation.contents || annotation.textLines.join(' ')).replace(/\s+/g, ' ').trim();
  if (!text) return KIND_LABELS[annotation.kind];
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const modifiedFormat = new Intl.DateTimeFormat('ko', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const modifiedDay = new Intl.DateTimeFormat('ko', { month: 'numeric', day: 'numeric' });
const modifiedFull = new Intl.DateTimeFormat('ko', { dateStyle: 'long', timeStyle: 'medium' });

/** 목록에서 줄어든 수정 날짜와 시각을 툴팁에서 모두 보여 줍니다. */
export function annotationModifiedHint(annotation: Annotation): string | undefined {
  const time = Date.parse(annotation.modified);
  return Number.isFinite(time) ? `${modifiedFull.format(time)} 수정` : undefined;
}

/**
 * 폭이 좁아도 읽기 전용 여부가 보이도록 종류·수정 시각보다 먼저 씁니다.
 * 첫 줄이 이미 종류 이름이면(내용 없음) 종류를 되풀이하지 않습니다.
 */
export function annotationMeta(annotation: Annotation): string {
  const parts: string[] = [];
  if (annotation.foreign) parts.push('읽기 전용');
  const hasText = annotationExcerpt(annotation) !== KIND_LABELS[annotation.kind];
  if (hasText) parts.push(KIND_LABELS[annotation.kind]);
  const time = Date.parse(annotation.modified);
  if (Number.isFinite(time)) parts.push(annotation.foreign ? modifiedDay.format(time) : `${modifiedFormat.format(time)} 수정`);
  return parts.join(' · ');
}
