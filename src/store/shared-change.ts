// 창 사이에 함께 쓰는 값(설정, 최근 파일, 도구별 마지막 모양)을 바꿨음을 다른 창에 알리는 곳입니다.
// 받는 쪽은 `src/chrome/shared-sync.ts` 이고, 저장소에서 다시 읽기만 할 뿐 다시 알리지 않습니다(되울림 없음).
import { getBackend, type SharedTopic } from '../ipc';

/**
 * 값을 저장한 뒤에 불러 다른 창에 알립니다. 기다리지 않으며, 실패해도 이 창의 값은 이미 저장됐으므로 경고만 남깁니다.
 */
export function announceSharedChange(topic: SharedTopic): void {
  getBackend()
    .notifyWindows(topic)
    .catch((error: unknown) => console.warn(`다른 창에 변경을 알리지 못했습니다: ${topic}`, error));
}
