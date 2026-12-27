// 탭과 화면별 뷰어 등록부입니다. 화면을 생략한 명령과 구독은 활성 화면을 따라갑니다.
import { useCallback, useSyncExternalStore } from 'react';

import type { ViewerHandle, ViewerState } from './contract';
import type { SplitStart, ViewerController, ViewerDebugStats } from './controller';
import { getActivePane, subscribePanes, type ViewerPane } from './panes';

const controllers: Record<ViewerPane, Map<string, ViewerController>> = {
  primary: new Map(),
  reference: new Map(),
};
const listeners = new Set<() => void>();
const registered = new Set<(tabId: string, viewer: ViewerHandle) => void>();

/** 등록부 구독자 모두에게 알립니다. 각 훅은 자기 탭의 상태가 바뀌었을 때만 다시 그립니다. */
function notify(): void {
  for (const listener of [...listeners]) listener();
}

subscribePanes(notify);

/** 등록부 변경을 구독합니다. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 새 화면에도 현재 검색 강조를 적용할 수 있게 등록 직후에 알립니다. */
export function onViewerRegistered(listener: (tabId: string, viewer: ViewerHandle) => void): () => void {
  registered.add(listener);
  return () => registered.delete(listener);
}

/** 화면별로 뷰어를 등록합니다. 교체되기 전 뷰어가 나중에 해제돼도 새 등록은 유지합니다. */
export function registerViewer(tabId: string, controller: ViewerController, pane: ViewerPane = 'primary'): () => void {
  const entries = controllers[pane];
  entries.set(tabId, controller);
  const unsubscribe = controller.subscribeState(notify);
  for (const listener of [...registered]) listener(tabId, controller.handle);
  notify();
  return () => {
    unsubscribe();
    if (entries.get(tabId) === controller) {
      entries.delete(tabId);
      notify();
    }
  };
}

/** 기본 화면이 분할 전의 너비일 때 읽던 위치를 복사합니다. */
export function getSplitStart(tabId: string): SplitStart | null {
  return controllers.primary.get(tabId)?.getSplitStart() ?? null;
}

/** 뷰어 핸들입니다. 그 화면이 없으면 null 입니다. */
export function getViewer(tabId: string, pane: ViewerPane = getActivePane(tabId)): ViewerHandle | null {
  return controllers[pane].get(tabId)?.handle ?? null;
}

/** 지금 뷰어 상태입니다(구독하지 않음, 명령 처리용). */
export function getViewerState(tabId: string, pane: ViewerPane = getActivePane(tabId)): ViewerState | null {
  return controllers[pane].get(tabId)?.getState() ?? null;
}

/** 뷰어 상태(현재 쪽·배율·모드)입니다. 값이 바뀌면 다시 그립니다. */
export function useViewerState(tabId: string, pane?: ViewerPane): ViewerState | null {
  const getSnapshot = useCallback(() => getViewerState(tabId, pane), [tabId, pane]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 개발 하니스·디버깅용 상태 요약입니다. */
export function viewerDebugStats(tabId: string, pane: ViewerPane = getActivePane(tabId)): ViewerDebugStats | null {
  return controllers[pane].get(tabId)?.debugStats() ?? null;
}
