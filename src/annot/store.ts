// 오버레이가 주석 스토어(`AnnotStore` 계약)에 닿는 유일한 창구입니다.
// 스토어 구현(src/store/annots.ts)은 크롬 트랙 소유라, 앱 시작 때 `provideAnnotStore` 로 연결합니다.
// 하니스·테스트에서는 `src/annot/testing` 의 대역을 연결합니다.
import { useStore, type StoreApi } from 'zustand';

import type { AnnotStore, NewAnnotationId } from './contract';

let storeApi: StoreApi<AnnotStore> | null = null;
let idFactory: NewAnnotationId = defaultId;

/** 기본 id 발급기입니다(UUID). 스토어가 자기 발급기를 주면 그것을 씁니다. */
function defaultId(): string {
  return crypto.randomUUID();
}

/**
 * 오버레이가 쓸 주석 스토어를 연결합니다. Zustand `create()` 로 만든 훅도 `StoreApi` 이므로 그대로 넘기면 됩니다.
 * 오버레이를 그리기 전에 한 번 부릅니다(바꿔 끼우면 다음 렌더부터 새 스토어를 봅니다).
 */
export function provideAnnotStore(store: StoreApi<AnnotStore>, newId?: NewAnnotationId): void {
  storeApi = store;
  idFactory = newId ?? defaultId;
}

/** 스토어가 연결됐는지 확인합니다. 연결 전이면 오버레이는 아무것도 그리지 않습니다. */
export function hasAnnotStore(): boolean {
  return storeApi !== null;
}

/** 연결된 스토어입니다. 연결 전이면 오류입니다. */
export function annotStore(): StoreApi<AnnotStore> {
  if (!storeApi) throw new Error('주석 스토어가 연결되지 않았습니다. provideAnnotStore 를 먼저 부르세요.');
  return storeApi;
}

/** 스토어 상태 일부를 구독합니다. 선택한 값이 바뀔 때만 다시 그립니다. */
export function useAnnot<T>(selector: (state: AnnotStore) => T): T {
  return useStore(annotStore(), selector);
}

/** 새 주석 id 를 만듭니다. */
export function newAnnotationId(): string {
  return idFactory();
}
