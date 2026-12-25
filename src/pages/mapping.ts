// 쪽 편집을 적용한 뒤 쪽 번호를 옮기는 계산입니다(책갈피, 현재 쪽, 책 쪽 번호 맞춤).
// 대응(`PageMapping`)은 끼운 빈 쪽으로 밀리는 번호까지 반영한 값입니다(`edit-model.ts` 의 `pageMapping`).
import type { Bookmark } from '../ipc/types';
import type { PageMapping } from './contract';

/**
 * 옛 쪽 번호를 새 쪽 번호로 옮깁니다.
 * 그 쪽이 지워졌으면 원래 순서에서 뒤쪽으로 가장 가까운 남은 쪽, 뒤에 없으면 앞쪽으로 가장 가까운 남은 쪽으로 갑니다.
 * 남은 쪽이 하나도 없으면 0 입니다.
 */
export function mapPageAfterEdit(mapping: PageMapping, oldPage: number): number {
  const { newIndexOf } = mapping;
  const start = Math.max(0, Math.min(newIndexOf.length - 1, oldPage));
  for (let page = start; page < newIndexOf.length; page += 1) {
    const next = newIndexOf[page] ?? -1;
    if (next >= 0) return next;
  }
  for (let page = start - 1; page >= 0; page -= 1) {
    const next = newIndexOf[page] ?? -1;
    if (next >= 0) return next;
  }
  return 0;
}

/**
 * 책 쪽 번호 맞춤(책의 1쪽에 해당하는 PDF 쪽 번호)을 새 쪽 번호로 옮깁니다.
 * 그 쪽이 지워졌으면 원래 순서에서 뒤쪽으로 가장 가까운 남은 쪽으로 가고, 뒤에 남은 쪽이 없으면 null(맞춤 풀림)입니다.
 */
export function mapBookPageStart(mapping: PageMapping, oldStart: number | null): number | null {
  if (oldStart === null) return null;
  const { newIndexOf } = mapping;
  for (let page = Math.max(0, oldStart); page < newIndexOf.length; page += 1) {
    const next = newIndexOf[page] ?? -1;
    if (next >= 0) return next;
  }
  return null;
}

/**
 * 책갈피를 새 쪽 번호로 옮깁니다. 지워진 쪽의 책갈피는 버리고, 결과는 쪽 순서로 정렬합니다.
 * 이름·만든 시각은 그대로 둡니다.
 */
export function remapBookmarks(list: readonly Bookmark[], mapping: PageMapping): Bookmark[] {
  const moved: Bookmark[] = [];
  for (const bookmark of list) {
    const page = mapping.newIndexOf[bookmark.page] ?? -1;
    if (page >= 0) moved.push({ ...bookmark, page });
  }
  return moved.sort((a, b) => a.page - b.page);
}

/** 대응이 쪽 번호를 하나도 바꾸지 않는지 확인합니다(책갈피를 다시 쓸 필요가 없을 때). */
export function isIdentityMapping(mapping: PageMapping): boolean {
  return mapping.newIndexOf.every((next, page) => next === page);
}
