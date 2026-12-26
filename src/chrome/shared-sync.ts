// 다른 창이 보낸 신호를 이 창의 스토어에 잇는 곳입니다.
// - 함께 쓰는 값(설정, 최근 파일, 도구별 마지막 모양)이 바뀌면 저장소에서 다시 읽습니다. 다시 읽기는 다른 창에 알리지 않으므로
//   되울림이 없습니다(알리는 쪽은 `src/store/shared-change.ts`).
// - 이 창에 열린 파일을 다른 곳에서 다시 열려 하면 그 탭을 보입니다.
import { getBackend, type Backend, type SharedTopic } from '../ipc';
import { ANNOT_STYLES_PREF_KEY, SETTINGS_PREF_KEY, useAnnotStore, useDocsStore, useSettingsStore } from '../store';

/** 값 묶음별로 다시 읽는 방법입니다. */
const RELOADERS: Readonly<Record<SharedTopic, () => void>> = {
  settings: () => useSettingsStore.getState().reloadShared(),
  recents: () => void useDocsStore.getState().loadRecent(),
  'annot-styles': () => useAnnotStore.getState().reloadStyles(),
};

/**
 * 다른 창의 신호를 구독하고, 해제 함수를 돌려줍니다. 구독하지 못해도 이 창만 쓰는 데는 지장이 없으므로 경고만 남깁니다.
 * localStorage 에 있는 값은 `storage` 이벤트로도 다시 읽습니다. 웹뷰 프로세스가 나뉘어 있으면 알림이 localStorage 의 새 값보다
 * 먼저 올 수 있어서이며, 값이 같으면 다시 읽어도 달라지는 것이 없습니다.
 */
export function connectOtherWindows(
  backend: Pick<Backend, 'onSharedChanged' | 'onActivateDoc'> = getBackend(),
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window,
): () => void {
  let disposed = false;
  const offs: Array<() => void> = [];
  /** 구독이 끝나기 전에 정리됐으면(StrictMode 등) 바로 끊습니다. */
  const hold = (subscribing: Promise<() => void>) =>
    void subscribing.then(
      (off) => {
        if (disposed) off();
        else offs.push(off);
      },
      (error: unknown) => console.warn('다른 창의 신호를 받을 수 없습니다', error),
    );

  hold(backend.onSharedChanged((topic) => RELOADERS[topic]()));
  hold(backend.onActivateDoc((docId) => useDocsStore.getState().activateDoc(docId)));

  const onStorage = ({ key }: StorageEvent) => {
    if (key === null || key === SETTINGS_PREF_KEY) RELOADERS.settings();
    if (key === null || key === ANNOT_STYLES_PREF_KEY) RELOADERS['annot-styles']();
  };
  target.addEventListener('storage', onStorage);
  offs.push(() => target.removeEventListener('storage', onStorage));

  return () => {
    disposed = true;
    offs.forEach((off) => off());
  };
}
