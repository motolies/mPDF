import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('../chrome/testing/viewer-double'));

import { IpcFailure, setBackend, type Backend, type UpdateInfo, type UpdateStatus } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { registerCloseGuard, resetCloseGuards } from './close-guard';
import { resetDocsStore, useDocsStore } from './docs';
import { resetUpdateStore, useUpdateStore } from './update';

const READY: UpdateStatus = { type: 'ready', version: '1.1.0', notes: '' };

/** 주어진 상태의 업데이트 정보입니다. */
function info(status: UpdateStatus): UpdateInfo {
  return { currentVersion: '1.0.0', status, autoCheck: true };
}

/** 일부만 바꾼 목 백엔드를 끼웁니다. */
function install(overrides: Partial<Backend>): void {
  setBackend({ ...createMockBackend(), ...overrides });
}

beforeEach(() => {
  resetDocsStore();
  resetUpdateStore();
  resetCloseGuards();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  resetDocsStore();
  resetCloseGuards();
  setBackend(null);
  vi.restoreAllMocks();
});

describe('수동 확인', () => {
  it.each<[UpdateStatus, { message: RegExp; tone?: 'info'; detail?: string }]>([
    [{ type: 'disabled' }, { message: /스스로 업데이트하지 않습니다/, tone: 'info' }],
    [{ type: 'idle' }, { message: /최신 버전입니다\(1\.0\.0\)/, tone: 'info' }],
    [READY, { message: /1\.1\.0 버전을 받아 두었습니다.*다시 시작하거나 종료하면/, tone: 'info' }],
    [{ type: 'blocked', version: '1.1.0' }, { message: /1\.1\.0 .*직접 설치/ }],
    [{ type: 'failed', message: '받지 못했습니다.', detail: '서버가 404 으로 답했습니다' }, { message: /받지 못했습니다/, detail: '서버가 404 으로 답했습니다' }],
  ])('결과 %o 를 알림 하나로 알립니다', async (status, want) => {
    install({ updateCheck: async () => info(status) });
    await useUpdateStore.getState().check();

    const { notices } = useDocsStore.getState();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message).toMatch(want.message);
    expect(notices[0]?.tone).toBe(want.tone);
    expect(notices[0]?.detail).toBe(want.detail);
    expect(useUpdateStore.getState()).toMatchObject({ info: info(status), checking: false });
  });

  it('도는 동안 확인 중임을 알리고, 다시 눌러도 겹쳐 확인하지 않습니다', async () => {
    let finish: (value: UpdateInfo) => void = () => {};
    const updateCheck = vi.fn(() => new Promise<UpdateInfo>((resolve) => (finish = resolve)));
    install({ updateCheck });

    const first = useUpdateStore.getState().check();
    await useUpdateStore.getState().check();
    expect(updateCheck).toHaveBeenCalledTimes(1);
    expect(useUpdateStore.getState().checking).toBe(true);
    expect(useDocsStore.getState().notices).toMatchObject([{ message: expect.stringMatching(/확인하는 중/), tone: 'info' }]);

    finish(info({ type: 'idle' }));
    await first;
    expect(useDocsStore.getState().notices).toMatchObject([{ message: expect.stringMatching(/최신/) }]);
  });

  it('명령 자체가 실패하면 원문과 함께 알리고 다시 확인할 수 있습니다', async () => {
    install({
      updateCheck: async () => {
        throw new IpcFailure('other', 'ipc 끊김');
      },
    });
    await useUpdateStore.getState().check();
    expect(useDocsStore.getState().notices).toMatchObject([{ message: '업데이트를 확인하지 못했습니다.', detail: 'ipc 끊김' }]);
    expect(useUpdateStore.getState().checking).toBe(false);
  });
});

describe('자동 확인 설정', () => {
  it('저장에 성공했을 때만 값을 바꿉니다', async () => {
    const updateAutoSet = vi.fn(async () => {});
    install({ updateAutoSet });
    useUpdateStore.getState().receive(info({ type: 'idle' }));
    await useUpdateStore.getState().setAutoCheck(false);
    expect(updateAutoSet).toHaveBeenCalledWith(false);
    expect(useUpdateStore.getState().info?.autoCheck).toBe(false);

    updateAutoSet.mockRejectedValueOnce(new IpcFailure('disk-full', '가득 참'));
    await expect(useUpdateStore.getState().setAutoCheck(true)).rejects.toThrow('가득 참');
    expect(useUpdateStore.getState().info?.autoCheck).toBe(false);
  });
});

describe('다시 시작', () => {
  /** 문서 둘을 연 상태와, 부른 순서를 기록하는 백엔드입니다. */
  async function setup(
    updateRestart: Backend['updateRestart'] = async () => {},
    after: UpdateInfo = info(READY),
    closeOtherWindows: Backend['closeOtherWindows'] = async () => [],
  ) {
    const calls: string[] = [];
    const mock = createMockBackend();
    install({
      closeOtherWindows,
      openDocument: mock.openDocument,
      pageSizes: mock.pageSizes,
      // 재시작에 실패한 뒤 읽는 상태입니다.
      updateStatus: async () => after,
      closeDocument: async (docId) => {
        calls.push('close');
        await mock.closeDocument(docId);
      },
      updateRestart: async (paths) => {
        calls.push(`restart ${paths.join(' ')}`);
        await updateRestart(paths);
      },
    });
    await useDocsStore.getState().openPaths(['/a.pdf', '/b.pdf']);
    useUpdateStore.getState().receive(info(READY));
    return calls;
  }

  it('저장 확인과 세션 닫기를 마친 뒤 열려 있던 경로를 넘겨 다시 시작합니다', async () => {
    const calls = await setup();
    registerCloseGuard(async () => {
      calls.push('guard');
      return true;
    });
    await useUpdateStore.getState().restart();
    expect(calls).toEqual(['guard', 'close', 'close', 'restart /a.pdf /b.pdf']);
  });

  it('다른 창을 먼저 모두 닫고, 모은 경로 뒤에 이 창의 경로를 붙여 다시 시작합니다', async () => {
    const order: string[] = [];
    const calls = await setup(undefined, undefined, async () => {
      order.push('others');
      return ['/c.pdf'];
    });
    registerCloseGuard(async () => {
      order.push('guard');
      return true;
    });
    await useUpdateStore.getState().restart();
    expect(order).toEqual(['others', 'guard']);
    expect(calls.at(-1)).toBe('restart /c.pdf /a.pdf /b.pdf');
  });

  it('다른 창에서 취소하면 이 창은 그대로 두고 조용히 끝내며, 다시 누를 수 있습니다', async () => {
    const closeOthers = vi.fn(async (): Promise<string[]> => {
      throw new IpcFailure('close-declined', '창이 닫기를 거절했습니다');
    });
    const calls = await setup(undefined, undefined, closeOthers);
    const guard = vi.fn(async () => true);
    registerCloseGuard(guard);
    await useUpdateStore.getState().restart();
    await useUpdateStore.getState().restart();
    expect(closeOthers).toHaveBeenCalledTimes(2);
    expect(guard).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(useDocsStore.getState().notices).toEqual([]);
    expect(useDocsStore.getState().tabs).toHaveLength(2);
  });

  it('저장 확인에서 취소하면 아무 일도 하지 않고, 다시 누를 수 있습니다', async () => {
    const calls = await setup();
    const guard = vi.fn(async () => false);
    registerCloseGuard(guard);
    await useUpdateStore.getState().restart();
    await useUpdateStore.getState().restart();
    expect(guard).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([]);
    expect(useDocsStore.getState().tabs).toHaveLength(2);
    expect(useDocsStore.getState().notices).toEqual([]);
  });

  it('확인을 묻는 동안 거듭 눌러도 한 번만 묻습니다', async () => {
    const calls = await setup();
    let answer: (ok: boolean) => void = () => {};
    const guard = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    registerCloseGuard(guard);
    const first = useUpdateStore.getState().restart();
    await useUpdateStore.getState().restart();
    expect(guard).toHaveBeenCalledTimes(1);
    answer(true);
    await first;
    expect(calls.filter((call) => call.startsWith('restart'))).toHaveLength(1);
  });

  it('받아 둔 새 버전이 없으면 저장 확인도 묻지 않습니다', async () => {
    const calls = await setup();
    const guard = vi.fn(async () => true);
    registerCloseGuard(guard);
    useUpdateStore.getState().receive(info({ type: 'blocked', version: '1.1.0' }));
    await useUpdateStore.getState().restart();
    expect(guard).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('적용에 실패하면 셸이 적은 안내를 원문과 함께 알리고, 다시 시작할 수 없는 상태가 됩니다', async () => {
    const failed: UpdateStatus = { type: 'failed', message: '1.1.0 버전을 적용하지 못했습니다.', detail: '코드 서명이 맞지 않습니다' };
    const calls = await setup(async () => {
      throw new IpcFailure('other', failed.detail);
    }, info(failed));
    await useUpdateStore.getState().restart();
    expect(useDocsStore.getState().notices).toMatchObject([{ message: failed.message, detail: failed.detail }]);
    expect(useUpdateStore.getState().info?.status).toEqual(failed);

    await useUpdateStore.getState().restart();
    expect(calls.filter((call) => call.startsWith('restart'))).toHaveLength(1);
  });

  it('재시작 명령이 실패하면 할 일을 알립니다', async () => {
    await setup(async () => {
      throw new IpcFailure('other', '적용할 업데이트가 없습니다');
    });
    await useUpdateStore.getState().restart();
    expect(useDocsStore.getState().notices).toMatchObject([
      { message: expect.stringMatching(/다시 시작하지 못했습니다.*종료한 뒤 다시 열어/), detail: '적용할 업데이트가 없습니다' },
    ]);
  });
});
