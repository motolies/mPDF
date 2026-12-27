// 한 탭 안의 화면 상태입니다. 나란히 보는 탭만 기록하고 창 간 이동이나 문서 설정에는 저장하지 않습니다.
import { useSyncExternalStore } from 'react';

export type ViewerPane = 'primary' | 'reference';

const splitTabs = new Map<string, ViewerPane>();
const listeners = new Set<() => void>();

/** 분할 여부나 활성 화면이 바뀌면 알립니다. */
export function subscribePanes(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 구독자가 다른 구독자를 해제하더라도 같은 변경을 한 번만 알립니다. */
function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** 단일 화면은 항상 기본 화면입니다. */
export function getActivePane(tabId: string): ViewerPane {
  return splitTabs.get(tabId) ?? 'primary';
}

/** 활성 화면을 구독합니다. */
export function useActivePane(tabId: string | null): ViewerPane {
  const read = () => (tabId === null ? 'primary' : getActivePane(tabId));
  return useSyncExternalStore(subscribePanes, read, read);
}

/** 나란히 보기 중인지 확인합니다. */
export function isSplit(tabId: string): boolean {
  return splitTabs.has(tabId);
}

/** 나란히 보기 여부를 구독합니다. */
export function useSplit(tabId: string | null): boolean {
  const read = () => tabId !== null && isSplit(tabId);
  return useSyncExternalStore(subscribePanes, read, read);
}

/** 닫는 중인 참고 화면에서 늦게 온 입력은 무시합니다. */
export function setActivePane(tabId: string, pane: ViewerPane): void {
  if (!isSplit(tabId) || getActivePane(tabId) === pane) return;
  splitTabs.set(tabId, pane);
  notify();
}

/** 참고 화면을 닫고 기본 화면만 남깁니다. */
export function closeSplit(tabId: string): void {
  if (splitTabs.delete(tabId)) notify();
}

/** 나란히 보기를 켜면 기존 기본 화면에서 계속 읽습니다. */
export function toggleSplit(tabId: string): void {
  if (isSplit(tabId)) return closeSplit(tabId);
  splitTabs.set(tabId, 'primary');
  notify();
}
