// 쪽 오버레이의 꺼내기 선택을 화면 이벤트에 잇는 훅입니다. 판단은 모두 컨트롤러(extract.ts)가 합니다.
// 선택이 있는 동안만 Esc·바깥 클릭·복사(⌘C)·탭 전환을 듣습니다.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';

import { getBackend } from '../ipc';
import { useDocsStore } from '../store/docs';
import {
  applyToolAfterExtract,
  createExtractController,
  type ExtractController,
  type ExtractEnv,
  type ExtractPlace,
  type ExtractState,
} from './extract';
import { annotStore } from './store';

/** 앱에서 쓰는 꺼낸 결과의 갈 곳입니다. 알림은 다른 기능과 같은 알림 목록으로 보냅니다. */
const APP_ENV: ExtractEnv = {
  backend: () => getBackend(),
  // 원인 없이 알리는 것(복사 완료, 글자를 찾지 못함)은 오류가 아니라 안내이므로 잠깐 떴다 사라지게 합니다.
  notify: (message, cause) =>
    useDocsStore.getState().pushNotice(message, cause, cause === undefined ? { tone: 'info' } : undefined),
  afterCopied: () => applyToolAfterExtract(annotStore().getState()),
};

/**
 * 쪽 오버레이 하나의 꺼내기 컨트롤러와 상태입니다.
 * - `active`(꺼내기 도구)가 아니게 되거나 오버레이가 사라지면 선택을 지웁니다.
 * - 선택이 있으면 Esc(전역 단축키보다 먼저 받아 막음), 오버레이 밖 포인터, 탭 전환에서 지우고,
 *   글자 선택이면 copy 이벤트(⌘C·Ctrl+C)로 그 글자를 넣습니다.
 */
export function useExtract(
  rootRef: RefObject<HTMLElement | null>,
  active: boolean,
  place: ExtractPlace,
): { controller: ExtractController; state: ExtractState } {
  const placeRef = useRef(place);
  useLayoutEffect(() => {
    placeRef.current = place;
  });
  const [controller] = useState(() => createExtractController(APP_ENV, () => placeRef.current));
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);

  useEffect(() => {
    if (!active) controller.clear();
  }, [active, controller]);
  useEffect(() => () => controller.clear(), [controller]);

  const selected = state.selection !== null;
  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || !controller.escape()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    // 이 쪽 오버레이(막대 포함) 밖을 누르면 지웁니다. 안쪽은 오버레이가 새 끌기로 처리합니다.
    const onPointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      controller.clear();
    };
    // WebKit 은 DOM 에 선택한 글자가 없으면 편집 메뉴의 '복사하기'(⌘C)를 끄므로, beforecopy 를 막아 켭니다.
    const onBeforeCopy = (event: Event) => controller.beforeCopy(event, document.activeElement);
    const onCopy = (event: ClipboardEvent) => controller.copyEvent(event, document.activeElement);
    const offTabs = useDocsStore.subscribe((next, previous) => {
      if (next.activeTabId !== previous.activeTabId) controller.clear();
    });
    window.addEventListener('keydown', onKeyDown, { capture: true });
    document.addEventListener('pointerdown', onPointerDown, { capture: true });
    document.addEventListener('beforecopy', onBeforeCopy);
    document.addEventListener('copy', onCopy);
    return () => {
      offTabs();
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      document.removeEventListener('pointerdown', onPointerDown, { capture: true });
      document.removeEventListener('beforecopy', onBeforeCopy);
      document.removeEventListener('copy', onCopy);
    };
  }, [selected, controller, rootRef]);

  return { controller, state };
}
