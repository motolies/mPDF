// 탭 id → 뷰어 컨트롤러 등록부입니다. 크롬 트랙은 `useViewerState`·`getViewerState`·`getViewer` 로만 뷰어를 봅니다.
import { useCallback, useSyncExternalStore } from 'react';

import type { ViewerHandle, ViewerState } from './contract';
import type { ViewerController, ViewerDebugStats } from './controller';

const controllers = new Map<string, ViewerController>();
const listeners = new Set<() => void>();

/** 등록부 구독자 모두에게 알립니다. 각 훅은 자기 탭의 상태가 바뀌었을 때만 다시 그립니다. */
function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** 등록부 변경을 구독합니다(`useSyncExternalStore` 용, 모듈 수준이라 다시 구독하지 않음). */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 뷰어를 등록하고, 해제 함수를 돌려줍니다. 같은 탭에 나중에 등록한 뷰어가 이깁니다. */
export function registerViewer(tabId: string, controller: ViewerController): () => void {
  controllers.set(tabId, controller);
  const unsubscribe = controller.subscribeState(notify);
  notify();
  return () => {
    unsubscribe();
    if (controllers.get(tabId) === controller) {
      controllers.delete(tabId);
      notify();
    }
  };
}

/** 탭의 뷰어 핸들입니다. 그 탭의 뷰어가 화면에 없으면 null 입니다. */
export function getViewer(tabId: string): ViewerHandle | null {
  return controllers.get(tabId)?.handle ?? null;
}

/** 탭의 지금 뷰어 상태입니다(구독하지 않음, 명령 처리용). 그 탭의 뷰어가 화면에 없으면 null 입니다. */
export function getViewerState(tabId: string): ViewerState | null {
  return controllers.get(tabId)?.getState() ?? null;
}

/** 탭의 뷰어 상태(현재 쪽·배율·모드)입니다. 값이 바뀌면 다시 그립니다. 뷰어가 없으면 null 입니다. */
export function useViewerState(tabId: string): ViewerState | null {
  const getSnapshot = useCallback(() => controllers.get(tabId)?.getState() ?? null, [tabId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 개발 하니스·디버깅용 상태 요약입니다. 공개 진입점(`index.ts`)으로는 내보내지 않습니다. */
export function viewerDebugStats(tabId: string): ViewerDebugStats | null {
  return controllers.get(tabId)?.debugStats() ?? null;
}
