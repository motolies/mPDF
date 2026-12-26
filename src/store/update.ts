// 인앱 업데이트 상태의 스토어입니다. 확인·받기·검증·적용은 Rust(`src-tauri/src/updater.rs`)가 하고, 화면은 상태를 보여 주고
// 지금 확인하기, 자동 확인 설정, 저장 확인을 거친 다시 시작을 맡습니다.
import { create } from 'zustand';

import { getBackend, toIpcError, type UpdateInfo } from '../ipc';
import { useDocsStore, type NoticeContext } from './docs';

/** 수동 확인의 알림을 묶는 이름입니다. '확인하는 중' 안내를 결과가 바꿔 끼웁니다. */
const CHECK_NOTICE_KEY = 'update-check';

export interface UpdateState {
  /** 마지막으로 받은 업데이트 정보입니다. 아직 받지 못했으면 null 입니다. */
  info: UpdateInfo | null;
  /** 사용자가 시킨 확인이 도는 중인지입니다(자동 확인은 드러내지 않음). */
  checking: boolean;

  /** 지금 상태를 읽습니다(네트워크를 쓰지 않음). 실패해도 업데이트 표시만 없을 뿐이라 알리지 않습니다. */
  load(): Promise<void>;
  /** Rust 가 알려 온 새 상태를 받습니다. */
  receive(info: UpdateInfo): void;
  /** 지금 확인하고 새 버전이면 받아 준비해 둔 뒤, 결과를 알림으로 알립니다. 이미 확인하는 중이면 다시 시작하지 않습니다. */
  check(): Promise<void>;
  /** 자동 확인 설정을 저장합니다. 실패하면 값을 그대로 두고 오류를 던집니다(설정 화면이 문구로 바꿈). */
  setAutoCheck(enabled: boolean): Promise<void>;
  /**
   * 준비해 둔 새 버전을 적용하고 앱을 다시 시작합니다. 다른 창을 모두 닫은 뒤 이 창도 창 닫기와 같은 준비
   * (저장 확인 → 읽던 위치 저장 → 세션 닫기)를 통과해야만 다시 시작하고, 어느 창에서든 사용자가 취소하면 다시 시작하지 않습니다
   * (이미 닫힌 창은 닫힌 채). 모든 창에 열려 있던 파일은 다시 시작한 뒤 한 창에 다시 열립니다.
   */
  restart(): Promise<void>;
}

/** 다시 시작을 준비하는 중인지입니다. 단추를 거듭 눌러도 저장 확인을 겹쳐 묻지 않게 합니다. */
let restarting = false;

/** 확인 중이라는 안내를 띄웁니다. 받기까지 몇 분 걸릴 수 있어, 눌렀다는 것을 바로 알립니다. */
function noticeChecking(): void {
  useDocsStore.getState().pushNotice('업데이트를 확인하는 중입니다. 새 버전이 있으면 받아 둡니다.', undefined, {
    key: CHECK_NOTICE_KEY,
    tone: 'info',
  });
}

/** 수동 확인의 결과를 알립니다. 할 일이 남는 결과(직접 설치·실패)는 닫기 전까지 남는 알림입니다. */
function noticeResult({ status, currentVersion }: UpdateInfo): void {
  const push = useDocsStore.getState().pushNotice;
  const info: NoticeContext = { key: CHECK_NOTICE_KEY, tone: 'info' };
  switch (status.type) {
    case 'disabled':
      push('이 빌드는 스스로 업데이트하지 않습니다.', undefined, info);
      break;
    case 'idle':
      push(`최신 버전입니다(${currentVersion}).`, undefined, info);
      break;
    case 'checking':
    case 'downloading':
      noticeChecking();
      break;
    case 'ready':
      push(`${status.version} 버전을 받아 두었습니다. 앱을 다시 시작하거나 종료하면 적용됩니다.`, undefined, info);
      break;
    case 'blocked':
      push(`${status.version} 버전이 있지만 앱이 있는 폴더에 쓸 수 없습니다. 새 버전을 직접 설치해 주세요.`, undefined, {
        key: CHECK_NOTICE_KEY,
      });
      break;
    case 'failed':
      push(status.message, { code: 'other', message: status.detail }, { key: CHECK_NOTICE_KEY });
      break;
  }
}

export const useUpdateStore = create<UpdateState>()((set, get) => ({
  info: null,
  checking: false,

  load: async () => {
    try {
      set({ info: await getBackend().updateStatus() });
    } catch (error) {
      console.warn('업데이트 상태를 읽지 못했습니다', error);
    }
  },

  receive: (info) => set({ info }),

  check: async () => {
    if (get().info?.status.type !== 'disabled') noticeChecking();
    if (get().checking) return;
    set({ checking: true });
    try {
      const info = await getBackend().updateCheck();
      set({ info });
      noticeResult(info);
    } catch (error) {
      useDocsStore.getState().pushNotice('업데이트를 확인하지 못했습니다.', error, { key: CHECK_NOTICE_KEY });
    } finally {
      set({ checking: false });
    }
  },

  setAutoCheck: async (enabled) => {
    await getBackend().updateAutoSet(enabled);
    set((state) => (state.info ? { info: { ...state.info, autoCheck: enabled } } : state));
  },

  restart: async () => {
    // 닫기 준비는 문서 세션까지 닫으므로, 다시 시작할 수 있을 때만 시작합니다.
    if (restarting || get().info?.status.type !== 'ready') return;
    restarting = true;
    try {
      const others = await getBackend().closeOtherWindows();
      // 다른 창을 닫는 동안 이 창의 탭이 바뀌었을 수 있어 그 뒤에 읽습니다.
      const docs = useDocsStore.getState();
      const paths = docs.tabs.map((tab) => tab.doc.path);
      if (!(await docs.prepareWindowClose())) return;
      // 이 창의 파일을 뒤에 두어, 다시 연 뒤 보고 있던 창의 탭이 활성 탭이 되게 합니다.
      await getBackend().updateRestart([...others, ...paths]);
    } catch (error) {
      // 다른 창에서 사용자가 취소한 것이라 알리지 않습니다.
      if (toIpcError(error).code === 'close-declined') return;
      // 적용에 실패했으면 셸이 상태를 `failed` 로 바꾸고 거기에 할 일을 적습니다. 문서 세션은 이미 닫혔습니다.
      await get().load();
      const status = get().info?.status;
      const message =
        status?.type === 'failed' ? status.message : '앱을 다시 시작하지 못했습니다. 앱을 종료한 뒤 다시 열어 주세요.';
      useDocsStore.getState().pushNotice(message, error);
    } finally {
      restarting = false;
    }
  },
}));

/** 스토어를 처음으로 되돌립니다(테스트용). */
export function resetUpdateStore(): void {
  restarting = false;
  useUpdateStore.setState(useUpdateStore.getInitialState(), true);
}
