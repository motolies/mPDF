import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { setBackend, type Backend, type MenuCommand, type UpdateInfo } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { registerCloseGuard, resetCloseGuards, resetDocsStore, resetUpdateStore, useDocsStore, useUpdateStore } from '../store';
import { bindDocumentTitle, connectUpdates, registerAppCommands, registerWindowCloseHandler, subscribeMenuCommands } from './bootstrap';
import { resetCommands, runCommand } from './commands';
import { createRecordingHandle, installViewerHandle, resetViewerDouble } from './testing/viewer-double';

beforeEach(() => {
  resetDocsStore();
  resetUpdateStore();
  resetCommands();
  resetCloseGuards();
  resetViewerDouble();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  setBackend(null);
  vi.restoreAllMocks();
});

describe('registerWindowCloseHandler', () => {
  it('창 닫기 처리기를 등록하고, 불리면 보기 위치를 저장한 뒤 true 를 돌려줍니다', async () => {
    let handler: (() => Promise<boolean>) | null = null;
    let openPaths: (() => string[]) | undefined;
    const saved: string[] = [];
    const mock = createMockBackend();
    const backend: Backend = {
      ...mock,
      saveView: async (path, view) => {
        saved.push(path);
        await mock.saveView(path, view);
      },
      onCloseRequested: async (next, paths) => {
        handler = next;
        openPaths = paths;
        return () => {};
      },
    };
    setBackend(backend);
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    installViewerHandle(tabId, createRecordingHandle({ page: 4, pageOffset: 0.3, zoomMode: 'fit-width', zoom: 1 }));

    await registerWindowCloseHandler(backend);
    expect(handler).not.toBeNull();

    expect(await handler!()).toBe(true);
    expect(saved).toEqual(['/a.pdf']);
    // 닫기 준비를 마친 뒤에도 셸에 알릴 탭 경로를 읽을 수 있습니다.
    expect(openPaths?.()).toEqual(['/a.pdf']);

    registerCloseGuard(async () => false);
    expect(await handler!()).toBe(false);
  });

  it('등록에 실패하면 알림으로 알립니다', async () => {
    const backend: Backend = {
      ...createMockBackend(),
      onCloseRequested: async () => {
        throw new Error('not supported');
      },
    };

    await registerWindowCloseHandler(backend);

    expect(useDocsStore.getState().notices[0]?.detail).toBe('not supported');
  });
});

describe('앱 메뉴 명령(close-tab)', () => {
  /** 메뉴 명령 처리기를 잡아 두는 백엔드를 끼우고, 기본 명령을 등록합니다. */
  async function setup() {
    let emit: ((command: MenuCommand) => void) | null = null;
    const mock = createMockBackend();
    const closed: number[] = [];
    const backend: Backend = {
      ...mock,
      closeDocument: async (docId) => {
        closed.push(docId);
        await mock.closeDocument(docId);
      },
      onMenuCommand: async (handler) => {
        emit = handler;
        return () => {};
      },
    };
    setBackend(backend);
    registerAppCommands();
    await subscribeMenuCommands(backend);
    if (!emit) throw new Error('메뉴 명령 처리기가 등록되지 않았습니다');
    return { emit: emit as (command: MenuCommand) => void, closed };
  }

  it('close-tab 이 오면 활성 탭을 닫습니다', async () => {
    const { emit } = await setup();
    const docs = useDocsStore.getState();
    const a = (await docs.openPath('/a.pdf')) ?? '';
    const b = (await docs.openPath('/b.pdf')) ?? '';
    docs.activateTab(a);

    emit('close-tab');

    await vi.waitFor(() => expect(useDocsStore.getState().tabs.map((tab) => tab.id)).toEqual([b]));
    expect(useDocsStore.getState().activeTabId).toBe(b);
  });

  it('시작 화면이 문서를 덮고 있으면 탭을 닫지 않고 읽던 문서로 돌아갑니다', async () => {
    const { emit, closed } = await setup();
    const a = await useDocsStore.getState().openPath('/a.pdf');
    useDocsStore.getState().showStart();

    emit('close-tab');

    expect(useDocsStore.getState().activeTabId).toBe(a);
    expect(closed).toEqual([]);
  });

  it('열린 탭이 없으면 아무것도 하지 않습니다', async () => {
    const { emit, closed } = await setup();

    expect(() => emit('close-tab')).not.toThrow();
    await Promise.resolve();

    expect(useDocsStore.getState().tabs).toEqual([]);
    expect(closed).toEqual([]);
    expect(useDocsStore.getState().notices).toEqual([]);
  });

  it('한 번의 Cmd+W 가 메뉴와 화면 단축키로 모두 와도 탭은 하나만 닫힙니다', async () => {
    const { emit } = await setup();
    const docs = useDocsStore.getState();
    await docs.openPath('/a.pdf');
    await docs.openPath('/b.pdf');
    await docs.openPath('/c.pdf');

    emit('close-tab');
    // 같은 키 입력의 웹뷰 keydown 이 곧바로 단축키 경로로 들어온 상황입니다.
    expect(runCommand('close-tab', 'shortcut')).toBe(false);

    await vi.waitFor(() => expect(useDocsStore.getState().tabs).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useDocsStore.getState().tabs).toHaveLength(2);
  });

  it('메뉴로 닫을 때도 닫기 전 확인 가드를 거칩니다', async () => {
    const { emit, closed } = await setup();
    await useDocsStore.getState().openPath('/a.pdf');
    const guard = vi.fn(async () => false);
    registerCloseGuard(guard);

    emit('close-tab');

    await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(1));
    expect(useDocsStore.getState().tabs).toHaveLength(1);
    expect(closed).toEqual([]);
  });

  it('메뉴 구독에 실패하면 알림으로 알립니다', async () => {
    const backend: Backend = {
      ...createMockBackend(),
      onMenuCommand: async () => {
        throw new Error('menu unavailable');
      },
    };

    await subscribeMenuCommands(backend);

    expect(useDocsStore.getState().notices[0]?.detail).toBe('menu unavailable');
  });
});

describe('bindDocumentTitle', () => {
  it('창 제목을 활성 문서의 이름·저장 안 됨 표시에 맞추고, 같은 값은 다시 보내지 않으며, 문서가 없으면 기본 제목으로 되돌립니다', async () => {
    setBackend(createMockBackend());
    const titles: Array<[string | null, boolean]> = [];
    const off = bindDocumentTitle({
      setDocumentTitle: async (name, dirty) => void titles.push([name, dirty]),
    });
    try {
      const docs = useDocsStore.getState();
      const a = (await docs.openPath('/books/가.pdf')) ?? '';
      await docs.openPath('/books/나.pdf');
      useDocsStore.getState().setTabDirty(a, true);
      useDocsStore.getState().activateTab(a);
      useDocsStore.getState().setTabDirty(a, false);
      await useDocsStore.getState().closeTab(a);
      const rest = useDocsStore.getState().activeTabId ?? '';
      await useDocsStore.getState().closeTab(rest);

      expect(titles).toEqual([
        [null, false],
        ['가.pdf', false],
        ['나.pdf', false],
        ['가.pdf', true],
        ['가.pdf', false],
        ['나.pdf', false],
        [null, false],
      ]);
    } finally {
      off();
    }
  });

  it('바꾸지 못해도 화면 동작은 그대로입니다(경고만 남김)', async () => {
    setBackend(createMockBackend());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const off = bindDocumentTitle({
      setDocumentTitle: async () => {
        throw new Error('no window');
      },
    });
    await useDocsStore.getState().openPath('/a.pdf');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(useDocsStore.getState().notices).toEqual([]);
    off();
  });
});

describe('connectUpdates', () => {
  const info = (type: 'idle' | 'disabled'): UpdateInfo => ({ currentVersion: '1.0.0', status: { type }, autoCheck: true });
  const ready: UpdateInfo = { currentVersion: '1.0.0', status: { type: 'ready', version: '1.1.0', notes: '' }, autoCheck: true };

  it('구독한 뒤 지금 상태를 읽고, 알려 온 변화를 반영하며, 해제하면 구독을 끊습니다', async () => {
    const order: string[] = [];
    let emit: ((next: UpdateInfo) => void) | null = null;
    const off = vi.fn();
    setBackend({
      ...createMockBackend(),
      updateStatus: async () => {
        order.push('status');
        return info('idle');
      },
      onUpdateChanged: async (handler) => {
        order.push('subscribe');
        emit = handler;
        return off;
      },
    });

    const disconnect = connectUpdates();
    await vi.waitFor(() => expect(useUpdateStore.getState().info).toEqual(info('idle')));
    expect(order).toEqual(['subscribe', 'status']);
    emit!(ready);
    expect(useUpdateStore.getState().info).toEqual(ready);
    disconnect();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('구독이나 읽기에 실패해도 알림 없이 경고만 남깁니다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setBackend({
      ...createMockBackend(),
      updateStatus: async () => {
        throw new Error('no status');
      },
      onUpdateChanged: async () => {
        throw new Error('no events');
      },
    });
    connectUpdates();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect(useDocsStore.getState().notices).toEqual([]);
  });

  it('구독이 끝나기 전에 해제하면 바로 끊고 상태를 읽지 않습니다', async () => {
    const off = vi.fn();
    const status = vi.fn(async () => info('idle'));
    setBackend({ ...createMockBackend(), updateStatus: status, onUpdateChanged: async () => off });
    connectUpdates()();
    await vi.waitFor(() => expect(off).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(status).not.toHaveBeenCalled();
  });
});
