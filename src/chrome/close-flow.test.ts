import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { setBackend, type Annotation, type Backend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import {
  DEFAULT_STYLES,
  createMemoryStorage,
  registerCloseGuard,
  resetAnnotStore,
  resetCloseGuards,
  resetDocsStore,
  setPrefStorage,
  useAnnotStore,
  useDocsStore,
  useSettingsStore,
  type DocTab,
} from '../store';
import { registerAnnotCloseHandling } from './close-flow';
import { resetDialogs, settleDialog, useDialogStore, type UnsavedChoice } from './dialogs';
import { resetViewerDouble } from './testing/viewer-double';

/** 시험용 주석입니다. */
function annot(id: string, page = 0): Annotation {
  return {
    id,
    page,
    kind: 'square',
    rect: { left: 10, bottom: 10, right: 60, top: 60 },
    quads: [],
    points: [],
    style: { ...DEFAULT_STYLES.square },
    contents: '',
    textLines: [],
    modified: '',
    foreign: false,
  };
}

async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

/** 저장 호출을 기록하는 목 백엔드를 끼웁니다. `failSave` 에 든 문서는 저장이 실패합니다. */
function setup(failSave: Set<number> = new Set()) {
  const mock = createMockBackend();
  const saved: number[] = [];
  const backend: Backend = {
    ...mock,
    save: async (docId) => {
      if (failSave.has(docId)) throw new Error('디스크가 가득 찼습니다');
      saved.push(docId);
      return mock.save(docId);
    },
  };
  setBackend(backend);
  return { saved };
}

/** 문서를 열고 주석 하나를 만들어 dirty 로 만듭니다. */
async function openDirty(path: string): Promise<string> {
  const tabId = (await useDocsStore.getState().openPath(path)) ?? '';
  const store = useAnnotStore.getState();
  store.ensurePage(tabId, 0);
  await flush();
  store.commit(tabId, [{ type: 'create', annotation: annot(`${path}-a`) }]);
  return tabId;
}

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  useSettingsStore.getState().reload();
  resetDocsStore();
  resetCloseGuards();
  resetAnnotStore();
  resetViewerDouble();
  resetDialogs();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  setBackend(null);
  setPrefStorage(null);
});

describe('저장하지 않은 변경 확인(탭 닫기)', () => {
  it('저장을 고르면 저장한 뒤 닫고, 저장 안 함은 저장 없이 닫고, 취소는 닫지 않습니다', async () => {
    const { saved } = setup();
    const answers: UnsavedChoice[] = ['cancel', 'save', 'discard'];
    const ask = vi.fn(async (_tabs: readonly DocTab[]): Promise<UnsavedChoice> => answers.shift() ?? 'cancel');
    registerAnnotCloseHandling({ ask });
    const a = await openDirty('/a.pdf');
    const b = await openDirty('/b.pdf');

    expect(await useDocsStore.getState().closeTab(a)).toBe(false);
    expect(useDocsStore.getState().tabs.map((tab) => tab.id)).toEqual([a, b]);

    expect(await useDocsStore.getState().closeTab(a)).toBe(true);
    expect(saved).toHaveLength(1);

    expect(await useDocsStore.getState().closeTab(b)).toBe(true);
    expect(saved).toHaveLength(1);
    expect(useDocsStore.getState().tabs).toEqual([]);
    expect(ask.mock.calls.map(([tabs]) => tabs.map((tab) => tab.title))).toEqual([
      ['a.pdf'],
      ['a.pdf'],
      ['b.pdf'],
    ]);
  });

  it('dirty 가 아니면 묻지 않고 닫습니다', async () => {
    setup();
    const ask = vi.fn(async (): Promise<UnsavedChoice> => 'cancel');
    registerAnnotCloseHandling({ ask });
    const tabId = (await useDocsStore.getState().openPath('/clean.pdf')) ?? '';

    expect(await useDocsStore.getState().closeTab(tabId)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('책갈피만 바뀐 탭(주석은 그대로)도 묻고, 저장은 앱이 부르는 저장으로 합니다', async () => {
    setup();
    const ask = vi.fn(async (): Promise<UnsavedChoice> => 'save');
    registerAnnotCloseHandling({ ask });
    const tabId = (await useDocsStore.getState().openPath('/책갈피.pdf')) ?? '';
    useDocsStore.setState((state) => ({ tabs: state.tabs.map((tab) => ({ ...tab, dirty: true })) }));
    const original = useAnnotStore.getState().save;
    const save = vi.fn(async () => true);
    useAnnotStore.setState({ save });
    try {
      expect(await useDocsStore.getState().closeTab(tabId)).toBe(true);
    } finally {
      useAnnotStore.setState({ save: original });
    }
    expect(ask).toHaveBeenCalledTimes(1);
    // `explicit` 을 넘기지 않습니다.
    expect(save.mock.calls).toEqual([[tabId]]);
  });

  it('텍스트를 편집 중이면 먼저 편집을 끝낸 뒤 묻고, 묻기 직전에 onAsking 을 부릅니다', async () => {
    setup();
    const order: string[] = [];
    registerAnnotCloseHandling({
      ask: async () => {
        order.push('ask');
        return 'discard';
      },
      onAsking: () => order.push('asking'),
    });
    const tabId = await openDirty('/a.pdf');
    useAnnotStore.getState().setEditing(tabId, '/a.pdf-a');

    await useDocsStore.getState().closeTab(tabId);

    expect(order).toEqual(['asking', 'ask']);
  });
});

describe('설정: 닫기 전에 묻지 않기', () => {
  it('끄면 묻지 않고 저장한 뒤 닫고, 저장에 실패하면 닫지 않습니다', async () => {
    const { saved } = setup(new Set([2]));
    useSettingsStore.getState().update('annotation', { confirmOnClose: false });
    const ask = vi.fn(async (): Promise<UnsavedChoice> => 'cancel');
    const onAsking = vi.fn();
    registerAnnotCloseHandling({ ask, onAsking });
    const a = await openDirty('/a.pdf');
    const b = await openDirty('/b.pdf');

    expect(await useDocsStore.getState().closeTab(a)).toBe(true);
    expect(saved).toEqual([1]);
    // 두 번째 문서(docId 2)는 저장이 실패해 열린 채로 남습니다.
    expect(await useDocsStore.getState().closeTab(b)).toBe(false);
    expect(useDocsStore.getState().tabs.map((tab) => tab.id)).toEqual([b]);
    expect(ask).not.toHaveBeenCalled();
    expect(onAsking).not.toHaveBeenCalled();
  });
});

describe('저장하지 않은 변경 확인(창 닫기, 여러 탭)', () => {
  it('dirty 탭을 한 번에 묻고, 저장을 고르면 모두 저장한 뒤 닫습니다', async () => {
    const { saved } = setup();
    const ask = vi.fn(async (_tabs: readonly DocTab[]): Promise<UnsavedChoice> => 'save');
    registerAnnotCloseHandling({ ask });
    await openDirty('/a.pdf');
    await useDocsStore.getState().openPath('/clean.pdf');
    await openDirty('/c.pdf');

    expect(await useDocsStore.getState().prepareWindowClose()).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0].map((tab) => tab.title)).toEqual(['a.pdf', 'c.pdf']);
    expect(saved).toHaveLength(2);
  });

  it('저장 안 함으로 창을 닫으면 문서 세션을 닫아 미저장 연산의 저널을 지웁니다(다음에 복구를 묻지 않음)', async () => {
    setup();
    const closed: number[] = [];
    const mock = createMockBackend();
    setBackend({
      ...mock,
      closeDocument: async (docId) => {
        closed.push(docId);
      },
    });
    registerAnnotCloseHandling({ ask: async () => 'discard' });
    await openDirty('/a.pdf');
    await openDirty('/b.pdf');

    expect(await useDocsStore.getState().prepareWindowClose()).toBe(true);
    expect(closed.sort()).toEqual([1, 2]);
  });

  it('창 닫기를 취소하면 문서 세션을 닫지 않습니다', async () => {
    const closed: number[] = [];
    setBackend({
      ...createMockBackend(),
      closeDocument: async (docId) => {
        closed.push(docId);
      },
    });
    registerAnnotCloseHandling({ ask: async () => 'cancel' });
    await openDirty('/a.pdf');

    expect(await useDocsStore.getState().prepareWindowClose()).toBe(false);
    expect(closed).toEqual([]);
  });

  it('저장이 하나라도 실패하면 창을 닫지 않고 dirty 를 남깁니다', async () => {
    setup(new Set([2]));
    registerAnnotCloseHandling({ ask: async () => 'save' });
    await openDirty('/a.pdf');
    const second = await openDirty('/b.pdf');

    expect(await useDocsStore.getState().prepareWindowClose()).toBe(false);
    expect(useAnnotStore.getState().tabs.get(second)?.dirty).toBe(true);
    expect(useDocsStore.getState().notices.some((notice) => notice.message.includes('저장하지 못했습니다'))).toBe(true);
  });
});

describe('가드 오류 뒤 탈출구', () => {
  it('가드가 오류를 내면 닫지 않고, 다시 닫으면 탈출구를 물어 저장하지 않고 닫을 수 있습니다', async () => {
    setup();
    // 가드는 등록 순서대로 묻습니다. 오류를 내는 가드를 먼저 둡니다.
    registerCloseGuard(async () => {
      throw new Error('가드 버그');
    });
    registerAnnotCloseHandling({ ask: async () => 'cancel' });
    const tabId = await openDirty('/a.pdf');

    expect(await useDocsStore.getState().closeTab(tabId)).toBe(false);
    expect(useDocsStore.getState().notices.at(-1)?.message).toContain('다시 닫으면 저장하지 않고 닫을 수 있습니다');

    const second = useDocsStore.getState().closeTab(tabId);
    await vi.waitFor(() => expect(useDialogStore.getState().queue).toHaveLength(1));
    const request = useDialogStore.getState().queue[0];
    expect(request).toMatchObject({ kind: 'guard-failed', detail: '가드 버그' });
    settleDialog(request?.id ?? 0, 'discard');

    expect(await second).toBe(true);
    expect(useDocsStore.getState().tabs).toEqual([]);
  });

  it('탈출구에서 취소하면 닫지 않고, 다시 시도하면 가드를 다시 묻습니다', async () => {
    setup();
    let broken = true;
    const guard = vi.fn(async () => {
      if (broken) throw new Error('일시 오류');
      return true;
    });
    registerAnnotCloseHandling({ ask: async () => 'discard' });
    registerCloseGuard(guard);
    const tabId = await openDirty('/a.pdf');
    await useDocsStore.getState().closeTab(tabId);

    const cancelled = useDocsStore.getState().closeTab(tabId);
    await vi.waitFor(() => expect(useDialogStore.getState().queue).toHaveLength(1));
    settleDialog(useDialogStore.getState().queue[0]?.id ?? 0, 'cancel');
    expect(await cancelled).toBe(false);

    broken = false;
    const retried = useDocsStore.getState().closeTab(tabId);
    await vi.waitFor(() => expect(useDialogStore.getState().queue).toHaveLength(1));
    settleDialog(useDialogStore.getState().queue[0]?.id ?? 0, 'retry');
    expect(await retried).toBe(true);
    expect(guard).toHaveBeenCalledTimes(2);
  });

  it('탈출구를 띄울 수단이 없으면 두 번째 닫기는 그냥 닫습니다(창을 영영 못 닫는 일 방지)', async () => {
    setup();
    registerCloseGuard(async () => {
      throw new Error('가드 버그');
    });
    const tabId = await openDirty('/a.pdf');

    expect(await useDocsStore.getState().closeTab(tabId)).toBe(false);
    expect(await useDocsStore.getState().closeTab(tabId)).toBe(true);
  });
});
