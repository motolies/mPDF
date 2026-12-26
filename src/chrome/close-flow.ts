// 닫기 전 확인 흐름(M2)입니다. 탭 닫기와 창 닫기가 같은 가드를 거칩니다.
// - 저장하지 않은 변경(주석·책갈피·책 쪽 번호 맞춤)이 있는 탭(`DocTab.dirty`)이 있으면 "저장 / 저장 안 함 / 취소"를 묻고, 저장을 고르면 차례로 저장합니다(하나라도 실패하면 닫지 않음).
//   설정의 '닫기 전에 묻기'(annotation.confirmOnClose)를 끄면 묻지 않고 저장합니다.
// - 가드가 오류를 낸 뒤 다시 닫으려 하면 "다시 시도 / 저장하지 않고 닫기 / 취소" 탈출구를 묻습니다.
import {
  errorMessage,
  registerCloseGuard,
  setCloseGuardFallback,
  useAnnotStore,
  useDocsStore,
  useSettingsStore,
  type CloseGuard,
  type DocTab,
} from '../store';
import { askGuardFallback, askUnsavedChanges, type UnsavedChoice } from './dialogs';

/** 화면 갱신이 오지 않을 때(다른 창에 가려진 창은 갱신이 멈춤) 기다리기를 그만두는 시간입니다. */
const FRAME_FALLBACK_MS = 100;

/** 다음 화면 갱신까지 기다립니다(텍스트 편집을 끝낸 오버레이가 초안을 commit 할 시간). */
export function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      setTimeout(resolve, 0);
      return;
    }
    const timer = setTimeout(resolve, FRAME_FALLBACK_MS);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** 탭들의 텍스트 편집을 끝냅니다. 편집 중이던 탭이 있었으면 true 입니다. */
export function endTextEditing(tabIds: readonly string[]): boolean {
  const store = useAnnotStore.getState();
  let ended = false;
  for (const tabId of tabIds) {
    if (store.tabs.get(tabId)?.editingId) {
      store.setEditing(tabId, null);
      ended = true;
    }
  }
  return ended;
}

export interface UnsavedGuardOptions {
  /** 사용자에게 묻습니다. 기본은 앱 대화상자입니다. */
  ask?: (tabs: readonly DocTab[]) => Promise<UnsavedChoice>;
  /** 묻기 직전에 불립니다(창 닫기의 시간 상한을 멈추는 신호 등). */
  onAsking?: () => void;
}

/** 저장하지 않은 변경 확인 가드를 만듭니다. */
export function createUnsavedChangesGuard(options: UnsavedGuardOptions = {}): CloseGuard {
  const ask = options.ask ?? ((tabs) => askUnsavedChanges(tabs.map((tab) => tab.title)));
  return async (tabs) => {
    // 텍스트를 편집 중이면 먼저 끝내 초안이 commit 되게 한 뒤 dirty 를 셉니다.
    if (endTextEditing(tabs.map((tab) => tab.id))) await nextFrame();
    // 받은 탭은 편집을 끝내기 전의 값이므로 문서 스토어에서 다시 읽습니다.
    const dirtyIds = new Set(useDocsStore.getState().tabs.filter((tab) => tab.dirty).map((tab) => tab.id));
    const dirty = tabs.filter((tab) => dirtyIds.has(tab.id));
    if (dirty.length === 0) return true;

    // 설정에서 '닫기 전에 묻기'를 끄면 묻지 않고 저장합니다.
    const confirm = useSettingsStore.getState().settings.annotation.confirmOnClose;
    let choice: UnsavedChoice = 'save';
    if (confirm) {
      options.onAsking?.();
      choice = await ask(dirty);
    }
    if (choice === 'cancel') return false;
    if (choice === 'discard') return true;
    for (const tab of dirty) {
      // 저장에 실패하면 알림이 이미 떴으므로 닫지 않고 남깁니다.
      if (!(await useAnnotStore.getState().save(tab.id))) return false;
    }
    return true;
  };
}

/** 앱의 닫기 확인(가드와 탈출구)을 등록하고, 해제 함수를 돌려줍니다. */
export function registerAnnotCloseHandling(options: UnsavedGuardOptions = {}): () => void {
  const offGuard = registerCloseGuard(createUnsavedChangesGuard(options));
  const offFallback = setCloseGuardFallback((_tabs, error) => askGuardFallback(errorMessage(error)));
  return () => {
    offGuard();
    offFallback();
  };
}
