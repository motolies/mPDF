// 이동 기록(뒤로·앞으로)입니다. 목차·책갈피·검색 결과·링크처럼 멀리 뛰는 이동은 모두 `jumpTo` 로 합니다.
// - `jumpTo` 는 이동 전 위치(`ViewerHandle.getSavedView`)를 뒤로 가기 더미에 쌓고, 앞으로 가기 더미를 비웁니다.
// - 지금 쪽에서 2쪽 이내로의 이동은 기록하지 않습니다(이웃 쪽 넘김과 같은 이동이라 되돌릴 자리로 남길 필요가 없음).
// - `goBack`/`goForward` 는 지금 위치를 반대쪽 더미에 쌓고 `ViewerHandle.restoreView` 로 되돌립니다.
// - 더미는 탭의 화면마다 최대 50개이며, 넘치면 가장 오래된 것부터 버립니다.
// - 쪽 편집 뒤(`onTabRefreshed`, 쪽 번호가 가리키는 내용이 바뀜)와 탭을 닫을 때 그 탭의 기록을 비웁니다.
import { useMemo } from 'react';
import { create } from 'zustand';

import type { PdfRect, SavedView } from '../ipc';
import { getViewer } from '../viewer';
import type { ViewerHandle } from '../viewer/contract';
import { getActivePane, isSplit, subscribePanes, useActivePane, type ViewerPane } from '../viewer/panes';
import { onTabAdopting, onTabRefreshed, useDocsStore } from './docs';

/** 뒤로·앞으로 갈 수 있는지 여부입니다. */
export interface NavHistoryState {
  canBack: boolean;
  canForward: boolean;
}

/** 탭의 화면마다 쌓는 더미의 최대 길이입니다. */
export const NAV_HISTORY_LIMIT = 50;
/** 이 쪽 수 이내의 이동은 기록하지 않습니다. */
export const NAV_NEIGHBOR_PAGES = 2;

/** 한 화면의 이동 기록입니다. 배열 끝이 가장 최근입니다. */
interface TabHistory {
  back: readonly SavedView[];
  forward: readonly SavedView[];
}

interface NavHistoryStore {
  /** 탭 id → 화면별 이동 기록입니다. 기록이 없는 탭은 키가 없습니다. */
  tabs: ReadonlyMap<string, Partial<Record<ViewerPane, TabHistory>>>;
}

const useNavHistoryStore = create<NavHistoryStore>()(() => ({ tabs: new Map() }));

/** 더미 끝에 하나를 쌓고 상한을 넘으면 오래된 것부터 버립니다. */
function pushLimited(stack: readonly SavedView[], view: SavedView): SavedView[] {
  const next = [...stack, view];
  return next.length > NAV_HISTORY_LIMIT ? next.slice(next.length - NAV_HISTORY_LIMIT) : next;
}

/** 한 화면의 기록을 바꿉니다. 두 더미가 모두 비면 키를 지웁니다. */
function setTabHistory(tabId: string, history: TabHistory, pane = getActivePane(tabId)): void {
  useNavHistoryStore.setState((state) => {
    const tabs = new Map(state.tabs);
    const next = { ...tabs.get(tabId) };
    if (history.back.length === 0 && history.forward.length === 0) delete next[pane];
    else next[pane] = history;
    if (next.primary || next.reference) tabs.set(tabId, next);
    else tabs.delete(tabId);
    return { tabs };
  });
}

/** 한 화면의 기록을 읽습니다. 없으면 빈 기록입니다. */
function historyOf(tabId: string, pane = getActivePane(tabId)): TabHistory {
  return useNavHistoryStore.getState().tabs.get(tabId)?.[pane] ?? { back: [], forward: [] };
}

/** 뷰어의 지금 보기 상태를 읽습니다. 읽지 못하면 null 입니다(그때는 기록하지 않고 이동만 함). */
function currentView(viewer: ViewerHandle): SavedView | null {
  try {
    return viewer.getSavedView();
  } catch (error) {
    console.warn('지금 위치를 읽지 못해 이동 기록에 남기지 않습니다', error);
    return null;
  }
}

/**
 * 쪽으로 뜁니다. 지금 위치를 이동 기록에 쌓은 뒤 이동합니다. `rect` 를 주면 그 영역이 보이게 맞춥니다.
 * `record` 가 false 면 기록하지 않습니다(쪽 편집 뒤 자리 맞춤처럼 사용자가 뛴 것이 아닌 이동).
 * 지금 쪽에서 2쪽 이내로의 이동도 기록하지 않습니다. 뷰어가 없으면 아무 일도 하지 않습니다.
 */
export function jumpTo(tabId: string, page: number, rect?: PdfRect, options?: { record?: boolean }): void {
  const viewer = getViewer(tabId);
  if (!viewer) return;
  if (options?.record !== false) {
    const from = currentView(viewer);
    if (from && Math.abs(from.page - page) > NAV_NEIGHBOR_PAGES) {
      // 새로 뛰면 앞으로 갈 길은 사라집니다(브라우저의 방문 기록과 같음).
      setTabHistory(tabId, { back: pushLimited(historyOf(tabId).back, from), forward: [] });
    }
  }
  viewer.goToPage(page, rect);
}

/**
 * 한 더미에서 꺼내 되돌리고, 지금 위치는 반대쪽 더미에 쌓습니다. 갔으면 true 입니다.
 * 지금 위치를 읽지 못해도 되돌리기는 합니다(반대쪽 더미에만 남지 않음).
 */
function travel(tabId: string, direction: 'back' | 'forward'): boolean {
  const viewer = getViewer(tabId);
  const history = historyOf(tabId);
  const from = direction === 'back' ? history.back : history.forward;
  const target = from[from.length - 1];
  if (!viewer || !target) return false;
  const here = currentView(viewer);
  const to = direction === 'back' ? history.forward : history.back;
  const rest = from.slice(0, -1);
  const opposite = here ? pushLimited(to, here) : [...to];
  setTabHistory(tabId, direction === 'back' ? { back: rest, forward: opposite } : { back: opposite, forward: rest });
  viewer.restoreView(target);
  return true;
}

/** 이동 기록에서 한 단계 뒤로 갑니다. 갔으면 true 입니다. */
export function goBack(tabId: string): boolean {
  return travel(tabId, 'back');
}

/** 이동 기록에서 한 단계 앞으로 갑니다. 갔으면 true 입니다. */
export function goForward(tabId: string): boolean {
  return travel(tabId, 'forward');
}

/** 다른 창에 넘기는 탭의 이동 기록입니다(JSON 으로 왕복). */
export interface NavTabSnapshot {
  back: SavedView[];
  forward: SavedView[];
}

/** 다른 창에서 복원할 기본 화면의 이동 기록만 꺼냅니다. */
export function exportNavTab(tabId: string): NavTabSnapshot {
  const { back, forward } = historyOf(tabId, 'primary');
  return { back: [...back], forward: [...forward] };
}

/** 넘겨받은 이동 기록을 새 탭의 것으로 둡니다. 이 스토어는 탭이 생길 때 읽는 것이 없어 바로 넣습니다. */
export function importNavTab(tabId: string, snapshot: NavTabSnapshot): void {
  setTabHistory(tabId, snapshot, 'primary');
}

/** 탭의 이동 기록을 비웁니다. */
export function clearNavHistory(tabId: string): void {
  const tabs = new Map(useNavHistoryStore.getState().tabs);
  if (tabs.delete(tabId)) useNavHistoryStore.setState({ tabs });
}

/** 탭의 뒤로·앞으로 가능 여부를 구독합니다(도구 줄 단추의 활성 상태). 두 값 중 하나가 바뀔 때만 다시 그립니다. */
export function useNavHistory(tabId: string | null | undefined): NavHistoryState {
  const pane = useActivePane(tabId ?? null);
  const canBack = useNavHistoryStore((state) => (tabId ? (state.tabs.get(tabId)?.[pane]?.back.length ?? 0) > 0 : false));
  const canForward = useNavHistoryStore((state) => (tabId ? (state.tabs.get(tabId)?.[pane]?.forward.length ?? 0) > 0 : false));
  return useMemo(() => ({ canBack, canForward }), [canBack, canForward]);
}

/** 탭의 뒤로·앞으로 가능 여부를 지금 값으로 읽습니다(훅 밖에서 씀). */
export function navHistoryOf(tabId: string | null | undefined): NavHistoryState {
  const history = tabId ? historyOf(tabId) : undefined;
  return { canBack: (history?.back.length ?? 0) > 0, canForward: (history?.forward.length ?? 0) > 0 };
}

/** 기록을 모두 지웁니다(테스트용). */
export function resetNavHistory(): void {
  useNavHistoryStore.setState({ tabs: new Map() });
}

// 쪽 편집으로 쪽 번호가 가리키는 내용이 바뀌면 그 탭의 기록을 비웁니다.
onTabRefreshed((tabId) => clearNavHistory(tabId));
onTabAdopting((tabId, _docId, stores) => importNavTab(tabId, stores.navHistory));

// 참고 화면을 다시 열면 기본 화면의 현재 위치에서 새로 시작합니다.
subscribePanes(() => {
  for (const [tabId, histories] of useNavHistoryStore.getState().tabs) {
    if (histories.reference && !isSplit(tabId)) setTabHistory(tabId, { back: [], forward: [] }, 'reference');
  }
});

// 닫힌 탭의 기록을 지웁니다.
useDocsStore.subscribe((state, previous) => {
  if (state.tabs === previous.tabs) return;
  const open = new Set(state.tabs.map((tab) => tab.id));
  const closed = [...useNavHistoryStore.getState().tabs.keys()].filter((tabId) => !open.has(tabId));
  if (closed.length === 0) return;
  useNavHistoryStore.setState((current) => {
    const tabs = new Map(current.tabs);
    for (const tabId of closed) tabs.delete(tabId);
    return { tabs };
  });
});
