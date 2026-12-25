// IPC 계층의 진입점입니다. 화면 코드는 `getBackend()` 로 얻은 객체를 통해서만 백엔드를 부릅니다.
import type { Backend } from './backend';
import { createMockBackend } from './mock';
import { createTauriBackend } from './tauri';

export type { Backend } from './backend';
export * from './errors';
export * from './types';

let current: Backend | null = null;

/** Tauri 웹뷰 안에서 실행 중인지 확인합니다. */
function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * 현재 실행 환경에 맞는 백엔드를 돌려줍니다.
 * Tauri 안에서는 실제 백엔드, 브라우저·테스트에서는 목 백엔드입니다.
 */
export function getBackend(): Backend {
  current ??= isTauri() ? createTauriBackend() : createMockBackend();
  return current;
}

/** 테스트에서 백엔드를 바꿔 끼웁니다. `null` 을 넘기면 다음 호출 때 다시 고릅니다. */
export function setBackend(backend: Backend | null): void {
  current = backend;
}
