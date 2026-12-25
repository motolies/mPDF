// 닫기 전 확인 훅입니다. 탭 닫기(`closeTab`)와 창 닫기(`prepareWindowClose`)가 같은 가드를 거칩니다.
// M2 는 저장하지 않은 변경이 있는 탭을 닫기 전에 사용자에게 묻는 가드를 등록합니다.
import type { DocTab } from './contract';

/**
 * 닫으려는 탭 목록을 받아 닫아도 되면 true, 멈춰야 하면 false 를 돌려주는 확인 함수입니다.
 * 탭 닫기에서는 그 탭 하나, 창 닫기에서는 열린 모든 탭(없으면 빈 배열)을 받습니다.
 */
export type CloseGuard = (tabs: readonly DocTab[]) => Promise<boolean>;

const guards: CloseGuard[] = [];

/**
 * 가드를 등록합니다. 반환값을 호출하면 해제합니다. 등록한 순서대로 묻습니다.
 * @example
 *   const off = registerCloseGuard(async (tabs) => {
 *     const dirty = tabs.filter((tab) => tab.dirty);
 *     return dirty.length === 0 || (await askDiscardOrSave(dirty));
 *   });
 */
export function registerCloseGuard(guard: CloseGuard): () => void {
  guards.push(guard);
  return () => {
    const index = guards.indexOf(guard);
    if (index >= 0) guards.splice(index, 1);
  };
}

/** 등록된 가드가 있는지 확인합니다. 없으면 기다리지 않고 바로 닫습니다. */
export function hasCloseGuards(): boolean {
  return guards.length > 0;
}

/**
 * 가드를 차례로 묻습니다. 하나라도 false 면 거기서 멈추고 false 입니다.
 * 가드가 던진 오류는 그대로 전달합니다(호출하는 쪽이 알림으로 바꾸고 닫기를 멈춤).
 */
export async function runCloseGuards(tabs: readonly DocTab[]): Promise<boolean> {
  for (const guard of [...guards]) {
    if (!(await guard(tabs))) return false;
  }
  return true;
}

/**
 * 가드가 오류를 낸 뒤 다시 닫으려 할 때 묻는 탈출구입니다.
 * 'retry' 는 가드를 다시 묻고, 'discard' 는 가드를 건너뛰고 저장하지 않고 닫으며, 'cancel' 은 닫지 않습니다.
 */
export type CloseGuardFallback = (
  tabs: readonly DocTab[],
  error: unknown,
) => Promise<'retry' | 'discard' | 'cancel'>;

let fallback: CloseGuardFallback | null = null;

/** 탈출구를 등록합니다(화면이 대화상자로 구현). 반환값을 호출하면 해제합니다. */
export function setCloseGuardFallback(next: CloseGuardFallback): () => void {
  fallback = next;
  return () => {
    if (fallback === next) fallback = null;
  };
}

/** 등록된 탈출구입니다. 없으면 null 입니다. */
export function getCloseGuardFallback(): CloseGuardFallback | null {
  return fallback;
}

/** 등록된 가드와 탈출구를 모두 지웁니다(테스트용). */
export function resetCloseGuards(): void {
  guards.length = 0;
  fallback = null;
}
