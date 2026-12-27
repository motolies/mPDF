import type { Page } from './model';

/** 필터와 정렬이 반영된 화면 순서에서 양 끝을 포함해 선택합니다. */
export function rangeIds(ids: string[], anchor: string | null, end: string) {
  const a = anchor === null ? -1 : ids.indexOf(anchor);
  const b = ids.indexOf(end);
  return a < 0 || b < 0 ? [end] : ids.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** 이동 전 쪽 사이의 경계를 기준으로, 체크한 쪽을 책 순서대로 한 번에 옮깁니다. */
export function movePages(pages: Page[], source: string, checked: string[], gap: number) {
  if (gap < 0 || gap > pages.length || !pages.some((p) => p.id === source)) return pages;
  const ids = new Set(checked.includes(source) ? checked : [source]);
  const moving = pages.filter((p) => ids.has(p.id));
  const rest = pages.filter((p) => !ids.has(p.id));
  const at = pages.slice(0, gap).filter((p) => !ids.has(p.id)).length;
  const next = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
  return next.every((p, i) => p === pages[i]) ? pages : next;
}

/** 선택에 스캔한 원본이 섞여 있어도 직접 추가한 빈 쪽만 제거합니다. */
export function removeBlanks(pages: Page[], ids: string[], current: number) {
  const selected = new Set(ids);
  const remaining = pages.filter((q) => q.source.path || !selected.has(q.id));
  const before = pages.slice(0, current).filter((q) => !q.source.path && selected.has(q.id)).length;
  return { pages: remaining, index: Math.max(0, Math.min(current - before, remaining.length - 1)) };
}
