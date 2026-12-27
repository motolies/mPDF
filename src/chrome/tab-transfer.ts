// 탭을 다른 창으로 옮기는 절차입니다. 문서 세션(`docId`)은 닫지 않고 화면 상태만 넘깁니다(묶음은 `src/store/tab-transfer.ts`).
// - 보내기: 준비(글 편집 끝내기, 쪽 편집 묻기, 저장·전송 기다리기) → 탭 잠그기('이동 중') → 셸에 맡기기 → 결과 기다리기.
//   받는 창이 확정하면 탭을 목록에서 빼고, 실패하면 잠금만 풉니다. 결과가 오기 전에는 탭을 버리지 않으므로 실패해도 잃지 않습니다.
// - 받기: 내용 받기 → 잠긴 탭 만들기 → 확정 → 잠금 풀기 → (합치기가 아니면) 창을 앞으로 가져오기. 어디서든 실패하면 만들던 탭을 치우고 셸에 알립니다.
//   확정 전의 편집은 실패하면 사라지므로, 받는 창의 탭도 확정할 때까지 잠급니다.
// - 탭을 모두 내주어 빈 창은 스스로 닫습니다. 사용자가 탭을 닫아 빈 창은 지금처럼 시작 화면을 보입니다.
import { keepOcrSource } from './ocr';
import { getBackend, toIpcError, type Backend, type DocId, type TransferTarget } from '../ipc';
import { confirmCloseOverview } from '../pages/actions';
import { hasPendingEdits, usePagesStore } from '../pages/pages-store';
import {
  exportTab,
  isTabMoving,
  isTabSettled,
  isWindowClosing,
  parseTabTransfer,
  settleTab,
  useAnnotStore,
  useBookmarkStore,
  useDocsStore,
  useSearchStore,
  useUiStore,
  type DocTab,
} from '../store';
import { endTextEditing, nextFrame } from './close-flow';
import { returnFocusToDocument } from './focus-document';

/** 쪽 편집을 적용한 뒤 뷰어의 자리가 맞을 때까지 기다리는 화면 갱신 수입니다(`pages/actions.ts` 가 두 번 뒤에 옮김). */
const VIEW_SETTLE_FRAMES = 3;

/** 보내기의 결과입니다. 'cancelled' 는 사용자가 취소했거나 지금 보낼 수 없어 그대로 둔 것입니다. */
export type MoveResult = 'moved' | 'cancelled' | 'failed';

/** 결과를 기다리는 보내기입니다. */
interface Departure {
  tabId: string;
  /** 셸이 준 토큰입니다. 맡긴 응답을 받기 전에는 null 입니다. */
  token: string | null;
  finish: (result: MoveResult) => void;
}

/** 문서 번호 → 결과를 기다리는 보내기입니다. */
const departures = new Map<DocId, Departure>();
/** 보낼 준비를 하는 중인 탭입니다. 거듭 눌러도 겹쳐 묻지 않게 합니다. */
const preparing = new Set<string>();
/** 맡긴 응답보다 먼저 온 실패입니다(토큰 → 까닭). */
const earlyFailures = new Map<string, string>();
/** 토큰 → 받기의 결과입니다. 시작할 때의 목록과 이벤트로 같은 토큰이 두 번 와도 한 번만 받고 같은 결과를 돌려줍니다. */
const arrivals = new Map<string, Promise<boolean>>();
/** 받기를 순서대로 잇는 사슬입니다(보낸 순서대로 탭이 놓이게). */
let arrivalChain: Promise<unknown> = Promise.resolve();
/** 끝나지 않은 받기의 수입니다. */
let arriving = 0;
/** 모든 창 합치기로 탭을 보내는 중인지입니다. */
let sendingAll = false;

/** 탭을 찾습니다. */
function findTab(tabId: string): DocTab | undefined {
  return useDocsStore.getState().tabs.find((tab) => tab.id === tabId);
}

/** 옮기지 못했음을 알립니다. 탭이 그대로 있다는 것까지 알려 다시 해 볼 수 있게 합니다. */
function noticeFailure(tabId: string, cause: unknown): void {
  const title = findTab(tabId)?.title ?? '문서';
  useDocsStore.getState().pushNotice(`탭을 옮기지 못했습니다: ${title}. 이 창에서 그대로 쓸 수 있습니다.`, cause, { tabId });
}

/** 보내지 않은 까닭을 안내로 알립니다. */
function noticeInfo(message: string): void {
  useDocsStore.getState().pushNotice(message, undefined, { tone: 'info', key: 'tab-transfer' });
}

/** 쪽 편집 적용이 끝날 때까지 기다립니다. */
function whenPagesIdle(tabId: string): Promise<void> {
  const busy = () => usePagesStore.getState().tabs.get(tabId)?.busy === true;
  if (!busy()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = usePagesStore.subscribe(() => {
      if (busy()) return;
      off();
      resolve();
    });
  });
}

/** 이 창을 앞으로 가져옵니다. 실패해도 이동에는 지장이 없으므로 경고만 남깁니다. */
async function bringToFront(): Promise<void> {
  try {
    await getBackend().bringToFront();
  } catch (error) {
    console.warn('창을 앞으로 가져오지 못했습니다', error);
  }
}

/** 책갈피 이름을 고치는 중이면 끝냅니다. 입력란은 포커스를 잃을 때 쓴 이름을 확정합니다. */
async function endBookmarkRename(tabId: string): Promise<void> {
  const renaming = () => useBookmarkStore.getState().renaming?.tabId === tabId;
  if (!renaming()) return;
  if (typeof document !== 'undefined') (document.activeElement as HTMLElement | null)?.blur();
  await nextFrame();
  if (renaming()) useBookmarkStore.getState().finishRename(null);
}

/**
 * 탭의 상태를 꺼내도 되게 준비합니다. 'ready' 로 풀린 바로 그 틱에 꺼내야 합니다(그 뒤에는 또 바뀔 수 있음).
 * 기다리는 사이 새로 바뀐 것이 있으면 처음부터 다시 합니다.
 */
async function prepareDeparture(tabId: string): Promise<'ready' | 'cancelled' | 'failed'> {
  if (keepOcrSource(tabId)) return 'cancelled';
  for (;;) {
    if (!findTab(tabId) || isWindowClosing()) return 'cancelled';
    if (useAnnotStore.getState().recovery.some((prompt) => prompt.tabId === tabId)) {
      noticeInfo('저장하지 않은 지난 변경을 되살릴지 먼저 정해 주세요.');
      return 'cancelled';
    }
    await whenPagesIdle(tabId);
    if (hasPendingEdits(tabId)) {
      if ((await confirmCloseOverview(tabId)) !== 'close') return 'cancelled';
      // 적용했으면 뷰어가 새 쪽 배치의 자리로 옮길 때까지 기다립니다(그 자리를 넘겨야 하므로).
      for (let frame = 0; frame < VIEW_SETTLE_FRAMES; frame += 1) await nextFrame();
    }
    if (endTextEditing([tabId])) await nextFrame();
    await endBookmarkRename(tabId);
    if (!(await settleTab(tabId))) {
      // 기다리는 사이 탭이 닫혔으면 실패가 아닙니다.
      return findTab(tabId) ? 'failed' : 'cancelled';
    }
    const idle = !hasPendingEdits(tabId) && usePagesStore.getState().tabs.get(tabId)?.busy !== true;
    if (idle && isTabSettled(tabId) && findTab(tabId) && !isWindowClosing()) return 'ready';
    // 다시 하기 전에 다른 일이 돌 틈을 줍니다.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 옮길 탭 위에 떠 있던 검색과 쪽 개요를 닫습니다. */
function closeTabOverlays(tabId: string): void {
  if (useSearchStore.getState().tabId === tabId) useSearchStore.getState().closeSearch();
  if (useDocsStore.getState().activeTabId === tabId) useUiStore.getState().setOverviewOpen(false);
}

/** 탭을 잠그고 셸에 맡긴 뒤, 받는 창이 확정하거나 실패할 때까지 기다립니다. 준비를 마친 틱에 부릅니다. */
async function depart(tabId: string, target: TransferTarget, activate: boolean): Promise<MoveResult> {
  closeTabOverlays(tabId);
  const transfer = exportTab(tabId, activate);
  if (!transfer) {
    noticeFailure(tabId, new Error('탭의 상태를 읽지 못했습니다'));
    return 'failed';
  }
  const { docId } = transfer.doc;
  const payload = JSON.stringify(transfer);
  useDocsStore.getState().setTabMoving(tabId, true);

  let finish: (result: MoveResult) => void = () => {};
  const result = new Promise<MoveResult>((resolve) => (finish = resolve));
  const departure: Departure = { tabId, token: null, finish };
  departures.set(docId, departure);
  try {
    const { token } = await getBackend().transferTabBegin(docId, payload, target);
    departure.token = token;
    const reason = earlyFailures.get(token);
    if (reason !== undefined) failDeparture(token, reason);
  } catch (error) {
    if (departures.get(docId) === departure) {
      departures.delete(docId);
      useDocsStore.getState().setTabMoving(tabId, false);
      noticeFailure(tabId, error);
      finish('failed');
    }
  }
  return result;
}

/** 탭을 다른 곳으로 옮깁니다. 묻거나 기다릴 것을 모두 마친 뒤 맡기고, 결과가 정해지면 풀립니다. */
async function moveTab(tabId: string, target: TransferTarget, activate = true): Promise<MoveResult> {
  if (!findTab(tabId) || preparing.has(tabId) || isTabMoving(tabId)) return 'cancelled';
  preparing.add(tabId);
  try {
    const ready = await prepareDeparture(tabId);
    if (ready === 'failed') noticeInfo('주석 변경을 아직 보관하지 못해 탭을 옮기지 않았습니다. 잠시 뒤 다시 해 주세요.');
    if (ready !== 'ready') return ready;
    return await depart(tabId, target, activate);
  } catch (error) {
    noticeFailure(tabId, error);
    return 'failed';
  } finally {
    preparing.delete(tabId);
  }
}

/**
 * 탭을 새 창으로 분리합니다. 창에 탭이 하나뿐이면 옮길 까닭이 없으므로 하지 않습니다.
 * `position` 은 새 창 왼쪽 위의 화면 논리 좌표입니다. 없으면 셸이 이 창에서 비껴 놓습니다.
 */
export async function detachTab(tabId: string, position?: { x: number; y: number }): Promise<MoveResult> {
  if (useDocsStore.getState().tabs.length < 2) {
    noticeInfo('이 창에 탭이 하나뿐이라 분리하지 않았습니다.');
    return 'cancelled';
  }
  return moveTab(tabId, { kind: 'new', ...position });
}

/** 탭을 이미 떠 있는 다른 창으로 옮깁니다. */
export function moveTabToWindow(tabId: string, label: string): Promise<MoveResult> {
  return moveTab(tabId, { kind: 'window', label });
}

/** 다른 모든 창의 탭을 이 창으로 모읍니다. 탭은 다른 창들이 `sendAllTabs` 로 보내 옵니다. */
export async function mergeAllWindows(): Promise<void> {
  try {
    if ((await getBackend().mergeAllWindows()) === 0) noticeInfo('합칠 다른 창이 없습니다.');
  } catch (error) {
    useDocsStore.getState().pushNotice('창을 합치지 못했습니다.', error);
  }
}

/**
 * 이 창의 탭을 차례로 `to` 창에 보냅니다(다른 창이 '모든 창 합치기'를 부름). 사용자가 취소한 탭은 남기고 계속하며,
 * 옮기기에 실패하면 받을 창에 문제가 있는 것이므로 거기서 멈춥니다.
 */
export async function sendAllTabs(to: string): Promise<void> {
  if (sendingAll) return;
  sendingAll = true;
  try {
    if (useDocsStore.getState().tabs.length === 0) return await closeIfEmptied();
    for (const { id } of useDocsStore.getState().tabs) {
      if (hasPendingEdits(id)) {
        // 뒤에 있는 창에서 물으면 보이지 않으므로 앞으로 가져옵니다. 못 가져와도 묻기는 합니다.
        await bringToFront();
      }
      if ((await moveTab(id, { kind: 'window', label: to }, false)) === 'failed') return;
    }
  } finally {
    sendingAll = false;
  }
}

/** 탭도 여는 중이거나 받는 중인 문서도 없으면 이 창을 닫습니다. 확인할 것이 없으므로 묻지 않습니다. */
async function closeIfEmptied(): Promise<void> {
  const { tabs, opening } = useDocsStore.getState();
  if (tabs.length > 0 || opening.length > 0 || arriving > 0) return;
  try {
    await getBackend().destroyWindow();
  } catch (error) {
    console.warn('빈 창을 닫지 못했습니다', error);
  }
}

/** 받는 창이 확정했습니다. 탭을 목록에서 빼고, 빈 창이 됐으면 닫습니다. */
function completeDeparture(docId: DocId): void {
  const departure = departures.get(docId);
  if (!departure) return;
  departures.delete(docId);
  useDocsStore.getState().releaseTab(departure.tabId);
  departure.finish('moved');
  void closeIfEmptied();
}

/** 이동이 실패했습니다. 잠금을 풀어 탭을 그대로 쓰게 합니다. 맡긴 응답보다 먼저 왔으면 적어 두었다가 응답 때 처리합니다. */
function failDeparture(token: string, reason: string): void {
  earlyFailures.delete(token);
  for (const [docId, departure] of departures) {
    if (departure.token !== token) continue;
    departures.delete(docId);
    useDocsStore.getState().setTabMoving(departure.tabId, false);
    // 잠긴 문서는 포커스를 받지 못하므로 풀린 뒤에 돌려줍니다.
    returnFocusToDocument();
    noticeFailure(departure.tabId, { code: 'other', message: reason });
    departure.finish('failed');
    return;
  }
  if ([...departures.values()].some((departure) => departure.token === null)) earlyFailures.set(token, reason);
}

/** 토큰의 탭을 받습니다. 받았으면 true 입니다. */
async function receive(token: string): Promise<boolean> {
  const backend = getBackend();
  const docs = useDocsStore.getState();
  let tabId: string | null = null;
  try {
    const incoming = await backend.transferTabTake(token);
    const transfer = parseTabTransfer(incoming.payload);
    if (transfer.doc.docId !== incoming.docId) throw new Error('넘겨받은 탭의 문서 번호가 맞지 않습니다');
    tabId = docs.adoptTab(transfer, incoming.index);
    await backend.transferTabCommit(token);
    docs.setTabMoving(tabId, false);
    returnFocusToDocument();
    // 합치기는 받는 창에서 시킨 일이라 이미 앞에 있습니다. 다시 가져오면 쪽 편집을 묻는 다른 창을 가립니다.
    if (transfer.activate) void bringToFront();
    return true;
  } catch (error) {
    console.error('탭을 받지 못했습니다', error);
    if (tabId) docs.releaseTab(tabId);
    // 이미 시간이 지나 치워진 이동이면 이 알림도 거부됩니다. 보낸 창은 셸이 알린 실패로 풀립니다.
    await backend.transferTabFail(token, toIpcError(error).message).catch(() => {});
    return false;
  }
}

/** 토큰의 탭을 앞의 받기가 끝난 뒤 받습니다. 이미 받기 시작한 토큰이면 그 결과를 함께 기다립니다. */
export function adoptIncoming(token: string): Promise<boolean> {
  const known = arrivals.get(token);
  if (known) return known;
  arriving += 1;
  const received = arrivalChain.then(() => receive(token)).finally(() => {
    arriving -= 1;
  });
  arrivals.set(token, received);
  arrivalChain = received;
  return received;
}

/**
 * 탭 이동의 이벤트를 구독한 뒤, 이 창이 받을 차례인 탭을 받습니다(사이에 온 것을 놓치지 않는 순서). 앱 수명 동안 한 번 부릅니다.
 * 탭을 받으려고 만든 창인데 하나도 받지 못했으면 빈 창만 남으므로 닫습니다(탭은 보낸 창에 그대로 있음).
 */
export async function connectTabTransfers(backend: Backend = getBackend()): Promise<void> {
  if (!backend.supportsWindows()) return;
  try {
    await Promise.all([
      backend.onAdoptTab((token) => void adoptIncoming(token)),
      backend.onTabAdopted(({ docId }) => completeDeparture(docId)),
      backend.onTabTransferFailed(({ token, reason }) => failDeparture(token, reason)),
      backend.onSendTabs((to) => void sendAllTabs(to)),
    ]);
    const tokens = await backend.pendingAdoptions();
    const results = await Promise.all(tokens.map(adoptIncoming));
    if (tokens.length > 0 && !results.includes(true)) await closeIfEmptied();
  } catch (error) {
    useDocsStore.getState().pushNotice('다른 창에서 온 탭을 받을 수 없습니다.', error);
  }
}

/** 진행 중인 이동의 기록을 지웁니다(테스트용). */
export function resetTabTransfers(): void {
  departures.clear();
  preparing.clear();
  earlyFailures.clear();
  arrivals.clear();
  arrivalChain = Promise.resolve();
  arriving = 0;
  sendingAll = false;
}
