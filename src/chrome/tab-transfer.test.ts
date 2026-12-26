import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { IpcFailure, setBackend, type Backend, type IncomingTransfer, type TransferTarget } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { settlePagesDialog, usePagesDialogStore } from '../pages/dialogs';
import { rotateItems } from '../pages/edit-model';
import { resetPagesStore, usePagesStore } from '../pages/pages-store';
import {
  createMemoryStorage,
  exportTab,
  resetAnnotStore,
  resetCloseGuards,
  resetDocsStore,
  resetSearchStore,
  setPrefStorage,
  settleTab,
  useAnnotStore,
  useDocsStore,
  useSearchStore,
  useUiStore,
} from '../store';
import {
  adoptIncoming,
  connectTabTransfers,
  detachTab,
  mergeAllWindows,
  moveTabToWindow,
  resetTabTransfers,
  sendAllTabs,
} from './tab-transfer';
import { resetViewerDouble } from './testing/viewer-double';

/** 셸을 흉내 냅니다. 맡긴 탭을 기록하고, 받는 창의 결과를 시험이 직접 보냅니다. */
function fakeShell(overrides: Partial<Backend> = {}) {
  const begun: Array<{ token: string; docId: number; payload: string; target: TransferTarget }> = [];
  const incoming = new Map<string, IncomingTransfer>();
  const log: string[] = [];
  let adopted: (moved: { token: string; docId: number }) => void = () => {};
  let failed: (failure: { token: string; reason: string }) => void = () => {};
  let adopt: (token: string) => void = () => {};
  let sendTabs: (to: string) => void = () => {};
  const mock = createMockBackend();
  const backend: Backend = {
    ...mock,
    supportsWindows: () => true,
    closeDocument: async (docId) => {
      log.push(`close ${docId}`);
      await mock.closeDocument(docId);
    },
    bringToFront: async () => void log.push('focus'),
    destroyWindow: async () => void log.push('destroy'),
    transferTabBegin: async (docId, payload, target) => {
      const token = `t${begun.length + 1}`;
      begun.push({ token, docId, payload, target });
      return { token, label: 'doc-1' };
    },
    transferTabTake: async (token) => {
      const found = incoming.get(token);
      if (!found) throw new IpcFailure('other', '받을 탭이 없습니다');
      return found;
    },
    transferTabCommit: async (token) => void log.push(`commit ${token}`),
    transferTabFail: async (token, reason) => void log.push(`fail ${token} ${reason}`),
    onTabAdopted: async (handler) => {
      adopted = handler;
      return () => {};
    },
    onTabTransferFailed: async (handler) => {
      failed = handler;
      return () => {};
    },
    onAdoptTab: async (handler) => {
      adopt = handler;
      return () => {};
    },
    onSendTabs: async (handler) => {
      sendTabs = handler;
      return () => {};
    },
    ...overrides,
  };
  setBackend(backend);
  /** n 번째 맡긴 탭을 받는 창이 확정했다고 알립니다. */
  const accept = async (index: number) => {
    await vi.waitFor(() => expect(begun.length).toBeGreaterThan(index));
    adopted({ token: begun[index]!.token, docId: begun[index]!.docId });
  };
  return {
    begun,
    incoming,
    log,
    accept,
    fail: (token: string, reason: string) => failed({ token, reason }),
    adopt: (token: string) => adopt(token),
    sendTabs: (to: string) => sendTabs(to),
  };
}

const docs = () => useDocsStore.getState();
const titles = () => docs().tabs.map((tab) => tab.title);
const notices = () => docs().notices.map((notice) => notice.message);

/** 문서들을 열고 탭 id 를 돌려줍니다. */
async function open(...paths: string[]): Promise<string[]> {
  await docs().openPaths(paths);
  return docs().tabs.map((tab) => tab.id);
}

/** 탭에 적용하지 않은 쪽 편집(한 쪽 돌리기)을 남깁니다. */
function editPages(tabId: string): void {
  const pages = usePagesStore.getState();
  pages.ensureTab(tabId, 40);
  pages.edit(tabId, (state) => rotateItems(state, new Set([0]), 90));
}

/** 쪽 편집을 묻는 대화상자에 답합니다. */
async function answerPages(value: string): Promise<void> {
  await vi.waitFor(() => expect(usePagesDialogStore.getState().queue).toHaveLength(1));
  settlePagesDialog(usePagesDialogStore.getState().queue[0]!.id, value);
}

/** 다른 창이 보낸 묶음을 만듭니다(이 창에서 열었다가 스토어만 비움). */
async function packFromOtherWindow(path: string, activate = true): Promise<IncomingTransfer> {
  const [tabId = ''] = await open(path);
  await settleTab(tabId);
  const transfer = exportTab(tabId, activate)!;
  resetDocsStore();
  return { docId: transfer.doc.docId, payload: JSON.stringify(transfer), index: null };
}

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  resetDocsStore();
  resetAnnotStore();
  resetSearchStore();
  resetPagesStore();
  resetCloseGuards();
  resetTabTransfers();
  resetViewerDouble();
  usePagesDialogStore.setState({ queue: [] });
  useUiStore.setState({ overviewOpen: false });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  resetDocsStore();
  setBackend(null);
  setPrefStorage(null);
  vi.restoreAllMocks();
});

describe('보내기', () => {
  it('맡긴 동안 탭을 잠그고, 받는 창이 확정하면 세션을 닫지 않고 탭만 뺍니다', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    const [, b = ''] = await open('/a.pdf', '/b.pdf');
    useSearchStore.getState().openSearch();
    await useSearchStore.getState().start(b);
    useUiStore.setState({ overviewOpen: true });

    const moving = detachTab(b);
    await vi.waitFor(() => expect(shell.begun).toHaveLength(1));
    expect(shell.begun[0]).toMatchObject({ target: { kind: 'new' } });
    expect(JSON.parse(shell.begun[0]!.payload)).toMatchObject({ version: 1, title: 'b.pdf', activate: true });
    expect(docs().movingTabs).toEqual(new Set([b]));
    expect(useSearchStore.getState().open).toBe(false);
    expect(useUiStore.getState().overviewOpen).toBe(false);

    await shell.accept(0);
    expect(await moving).toBe('moved');
    expect(titles()).toEqual(['a.pdf']);
    expect(docs().movingTabs.size).toBe(0);
    expect(shell.log).toEqual([]);
  });

  it.each(['timeout', '받는 창이 닫혔습니다'])('실패하면(%s) 탭을 그대로 두고 잠금을 풀며 알립니다', async (reason) => {
    const shell = fakeShell();
    await connectTabTransfers();
    const [, b = ''] = await open('/a.pdf', '/b.pdf');
    const moving = moveTabToWindow(b, 'doc-1');
    await vi.waitFor(() => expect(shell.begun[0]?.target).toEqual({ kind: 'window', label: 'doc-1' }));
    await Promise.resolve();
    shell.fail('t1', reason);
    expect(await moving).toBe('failed');
    expect(titles()).toEqual(['a.pdf', 'b.pdf']);
    expect(docs().movingTabs.size).toBe(0);
    expect(docs().notices).toMatchObject([{ message: expect.stringMatching(/탭을 옮기지 못했습니다: b\.pdf/), detail: reason }]);
    expect(shell.log).toEqual([]);
  });

  it('셸이 받지 않거나 실패가 응답보다 먼저 와도 탭을 그대로 둡니다', async () => {
    let shell = fakeShell({ transferTabBegin: () => Promise.reject(new IpcFailure('other', '이미 이동 중')) });
    await connectTabTransfers();
    const [a = ''] = await open('/a.pdf', '/b.pdf');
    expect(await detachTab(a)).toBe('failed');
    expect(docs().movingTabs.size).toBe(0);

    resetTabTransfers();
    shell = fakeShell({
      transferTabBegin: async () => {
        shell.fail('early', 'timeout');
        return { token: 'early', label: 'doc-1' };
      },
    });
    await connectTabTransfers();
    expect(await detachTab(a)).toBe('failed');
    expect(docs().movingTabs.size).toBe(0);
    expect(titles()).toEqual(['a.pdf', 'b.pdf']);
  });

  it('확정이 응답보다 먼저 와도 옮긴 것으로 끝납니다', async () => {
    let adopted: (moved: { token: string; docId: number }) => void = () => {};
    fakeShell({
      onTabAdopted: async (handler) => {
        adopted = handler;
        return () => {};
      },
      transferTabBegin: async (docId) => {
        adopted({ token: 't1', docId });
        return { token: 't1', label: 'main' };
      },
    });
    await connectTabTransfers();
    const [a = ''] = await open('/a.pdf', '/b.pdf');
    expect(await detachTab(a)).toBe('moved');
    expect(titles()).toEqual(['b.pdf']);
  });

  it('탭이 하나뿐이면 분리하지 않고, 거듭 눌러도 한 번만 맡깁니다', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    const [a = ''] = await open('/a.pdf');
    expect(await detachTab(a)).toBe('cancelled');
    await open('/b.pdf');
    void detachTab(a);
    expect(await detachTab(a)).toBe('cancelled');
    await vi.waitFor(() => expect(shell.begun).toHaveLength(1));
    expect(await detachTab(a)).toBe('cancelled');
    expect(shell.begun).toHaveLength(1);
  });

  it('저장하는 중이면 끝난 뒤에 넘기고, 편집하던 글은 먼저 끝냅니다', async () => {
    let finishSave: () => void = () => {};
    const shell = fakeShell({
      save: () => new Promise((resolve) => (finishSave = () => resolve({ fileSize: 9, mode: 'incremental', appliedOps: 0 }))),
    });
    await connectTabTransfers();
    const [a = ''] = await open('/a.pdf', '/b.pdf');
    useAnnotStore.getState().ensurePage(a, 0);
    await vi.waitFor(() => expect(useAnnotStore.getState().tabs.get(a)?.byPage.has(0)).toBe(true));
    useAnnotStore.getState().commit(a, [{ type: 'delete', id: 'mock-square', page: 0 }]);
    useAnnotStore.getState().setEditing(a, 'draft');
    void useAnnotStore.getState().save(a, { explicit: true });
    await vi.waitFor(() => expect(useAnnotStore.getState().tabs.get(a)?.saving).toBe(true));
    void detachTab(a);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shell.begun).toHaveLength(0);
    expect(useAnnotStore.getState().tabs.get(a)?.editingId).toBeNull();
    finishSave();
    await vi.waitFor(() => expect(shell.begun).toHaveLength(1));
    expect(JSON.parse(shell.begun[0]!.payload).doc.fileSize).toBe(9);
  });

  it('적용하지 않은 쪽 편집은 묻고, 취소하면 옮기지 않으며 편집도 남습니다', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    const [a = ''] = await open('/a.pdf', '/b.pdf');
    editPages(a);
    const cancelled = detachTab(a);
    await answerPages('cancel');
    expect(await cancelled).toBe('cancelled');
    expect(shell.begun).toHaveLength(0);
    expect(usePagesStore.getState().tabs.get(a)?.past).toHaveLength(1);

    void detachTab(a);
    await answerPages('discard');
    await vi.waitFor(() => expect(shell.begun).toHaveLength(1));
  });

  it('복구를 아직 답하지 않은 탭은 옮기지 않습니다', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    const [a = ''] = await open('/a.pdf', '/b.pdf');
    useAnnotStore.setState({ recovery: [{ tabId: a, title: 'a.pdf', count: 1 }] });
    expect(await detachTab(a)).toBe('cancelled');
    expect(shell.begun).toHaveLength(0);
    expect(notices()).toEqual([expect.stringMatching(/되살릴지 먼저/)]);
  });
});

describe('빈 창 닫기', () => {
  it('마지막 탭을 내주면 창을 닫고, 사용자가 닫아 빈 창은 그대로 둡니다', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    const [a = '', b = ''] = await open('/a.pdf', '/b.pdf');
    await docs().closeTab(a);
    const moving = moveTabToWindow(b, 'doc-1');
    await shell.accept(0);
    expect(await moving).toBe('moved');
    await vi.waitFor(() => expect(shell.log).toContain('destroy'));

    shell.log.length = 0;
    const [c = ''] = await open('/c.pdf');
    await docs().closeTab(c);
    expect(shell.log).not.toContain('destroy');
  });
});

describe('받기', () => {
  it('탭을 만들어 확정한 뒤에 잠금을 풀고, 같은 토큰은 한 번만 받습니다', async () => {
    let commit: () => void = () => {};
    const shell = fakeShell({ transferTabCommit: () => new Promise((resolve) => (commit = resolve)) });
    await connectTabTransfers();
    shell.incoming.set('t1', await packFromOtherWindow('/a.pdf'));

    shell.adopt('t1');
    shell.adopt('t1');
    await vi.waitFor(() => expect(docs().tabs).toHaveLength(1));
    expect(docs().movingTabs.size).toBe(1);
    commit();
    await vi.waitFor(() => expect(docs().movingTabs.size).toBe(0));
    expect(titles()).toEqual(['a.pdf']);
    expect(docs().activeTabId).toBe(docs().tabs[0]?.id);
  });

  it('이벤트로 받는 중인 토큰이 시작 목록에도 있으면 결과를 함께 기다리고, 앞으로 가져오지 못해도 받습니다', async () => {
    let shell = fakeShell();
    shell = fakeShell({
      pendingAdoptions: async () => {
        shell.adopt('t1');
        return ['t1'];
      },
      bringToFront: () => Promise.reject(new IpcFailure('other', '창 없음')),
    });
    shell.incoming.set('t1', await packFromOtherWindow('/a.pdf'));
    await connectTabTransfers();
    expect(titles()).toEqual(['a.pdf']);
    expect(shell.log).toEqual(['commit t1']);
  });

  it('합치기로 받은 탭이면 창을 앞으로 가져오지 않습니다(묻고 있는 다른 창을 가리지 않게)', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    shell.incoming.set('t1', await packFromOtherWindow('/a.pdf', false));
    expect(await adoptIncoming('t1')).toBe(true);
    expect(shell.log).toEqual(['commit t1']);
  });

  it('확정하지 못하면 만들던 탭을 세션은 닫지 않고 치우고, 셸에 실패를 알립니다', async () => {
    const shell = fakeShell({ transferTabCommit: () => Promise.reject(new IpcFailure('other', '시간이 지났습니다')) });
    await connectTabTransfers();
    shell.incoming.set('t1', await packFromOtherWindow('/a.pdf'));
    expect(await adoptIncoming('t1')).toBe(false);
    expect(docs().tabs).toEqual([]);
    expect(shell.log).toEqual(['fail t1 시간이 지났습니다']);
  });

  it('모르는 모양이면 탭을 만들지 않고 실패를 알리며, 다음 탭은 받습니다', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    const good = await packFromOtherWindow('/a.pdf');
    shell.incoming.set('bad', { docId: 1, payload: '{"version":2}', index: null });
    shell.incoming.set('good', good);
    expect(await Promise.all([adoptIncoming('bad'), adoptIncoming('good')])).toEqual([false, true]);
    expect(shell.log).toEqual([expect.stringMatching(/^fail bad /), 'commit good', 'focus']);
    expect(titles()).toEqual(['a.pdf']);
  });

  it('새 창은 뜨면서 받을 탭을 받고, 하나도 받지 못하면 스스로 닫습니다', async () => {
    const shell = fakeShell({ pendingAdoptions: async () => ['t1'] });
    shell.incoming.set('t1', await packFromOtherWindow('/a.pdf'));
    await connectTabTransfers();
    expect(titles()).toEqual(['a.pdf']);
    expect(shell.log).toEqual(['commit t1', 'focus']);

    resetDocsStore();
    resetTabTransfers();
    const broken = fakeShell({ pendingAdoptions: async () => ['없음'] });
    await connectTabTransfers();
    expect(broken.log).toEqual([expect.stringMatching(/^fail 없음/), 'destroy']);
  });

  it('창을 하나만 띄우는 환경에서는 연결하지 않습니다', async () => {
    const pending = vi.fn(async () => []);
    fakeShell({ supportsWindows: () => false, pendingAdoptions: pending });
    await connectTabTransfers();
    expect(pending).not.toHaveBeenCalled();
  });
});

describe('모든 창 합치기', () => {
  it('요청을 받은 창은 탭을 차례로 보내고, 비면 닫습니다', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    await open('/a.pdf', '/b.pdf');
    shell.sendTabs('main');
    await shell.accept(0);
    await shell.accept(1);
    await vi.waitFor(() => expect(shell.log).toEqual(['destroy']));
    expect(shell.begun.map(({ payload, target }) => [JSON.parse(payload).title, JSON.parse(payload).activate, target])).toEqual([
      ['a.pdf', false, { kind: 'window', label: 'main' }],
      ['b.pdf', false, { kind: 'window', label: 'main' }],
    ]);
  });

  it('사용자가 취소한 탭은 남기고 나머지를 보내며, 묻기 전에 창을 앞으로 가져옵니다', async () => {
    const shell = fakeShell();
    await connectTabTransfers();
    const [a = ''] = await open('/a.pdf', '/b.pdf');
    editPages(a);
    const sending = sendAllTabs('main');
    await answerPages('cancel');
    await shell.accept(0);
    await sending;
    expect(titles()).toEqual(['a.pdf']);
    expect(shell.log).toEqual(['focus']);
  });

  it('옮기기에 실패하면 거기서 멈추고 남은 탭을 지킵니다', async () => {
    const begin = vi.fn(() => Promise.reject(new IpcFailure('other', '받을 창이 없습니다')));
    const shell = fakeShell({ transferTabBegin: begin });
    await connectTabTransfers();
    await open('/a.pdf', '/b.pdf');
    await sendAllTabs('main');
    expect(begin).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(['a.pdf', 'b.pdf']);
    expect(shell.log).toEqual([]);
  });

  it('합칠 창이 없으면 안내합니다', async () => {
    fakeShell();
    await mergeAllWindows();
    expect(docs().notices).toMatchObject([{ message: '합칠 다른 창이 없습니다.', tone: 'info' }]);
  });
});
