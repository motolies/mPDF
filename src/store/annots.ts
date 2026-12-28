// 주석 스토어입니다(`src/annot/contract.ts` 의 `AnnotStore` 구현).
// - 편집 중인 주석의 원본은 이 스토어입니다. `listAnnotations` 로 읽은 "파일에 저장된 상태" 위에 미저장 연산을 겹쳐 보여 줍니다.
// - commit 한 연산은 화면에 바로 반영하고, 실행 취소 기록을 남기고, 순서대로 코어에 보냅니다(`applyAnnotationOps`).
// - 저장은 보내지 못한 연산이 없을 때 `save`/`saveAs` 로 합니다. dirty 는 "저장 시점의 실행 취소 위치"와 비교해 계산합니다.
// - 파일에 쓸 때는 문서 상태 묶음(책갈피·책 쪽 번호·읽던 자리, `doc-state.ts`)도 언제나 함께 씁니다. 이 스토어의 dirty 는
//   주석만 보고, 탭의 미저장 표시는 문서 스토어가 두 쪽을 합칩니다.
// - 도구: 시작 도구와 주석을 만든 뒤 돌아갈 도구는 쉬는 도구(`restTool`, 기본 'hand')입니다. 손·꺼내기 도구에는 선택·편집이 없습니다.
import { create } from 'zustand';

import type { AnnotStore, AnnotTabState, RestTool, Tool } from '../annot/contract';
import { isReadOnlyTool, toolAfterCreate, toolAfterRestChange, toolForSelecting } from '../annot/tool-mode';
import { getBackend, type AnnotKind, type AnnotOp, type AnnotStyle, type Annotation } from '../ipc';
import { getActivePane } from '../viewer/panes';
import { applyOpsToPages, findAnnotation, overlayPage, prepareCommit } from './annot-ops';
import {
  kindsForTool,
  loadHighlightMode,
  loadStyles,
  loadSticky,
  saveHighlightMode,
  saveStyles,
  saveSticky,
  sanitizeStyle,
} from './annot-styles';
import type { DocTab } from './contract';
import {
  commitDocStateWrite,
  docStateNeedsWrite,
  hasPendingDocState,
  isLatestDocStateWrite,
  prepareDocStateWrite,
  restoreDocState,
  type DocStateWrite,
} from './doc-state';
import { errorMessage, isTabMoving, onTabAdopting, useDocsStore } from './docs';
import { DEFAULT_SETTINGS } from './settings-contract';
import { announceSharedChange } from './shared-change';

/** 주석 목록 패널이 한 번에 읽는 쪽 수입니다. */
export const ANNOT_LIST_CHUNK_PAGES = 50;
/** 설정을 알려 주기 전의 쉬는 도구입니다(설정 `annotation.defaultTool` 의 기본값과 같음). */
export const DEFAULT_REST_TOOL: RestTool = DEFAULT_SETTINGS.annotation.defaultTool;
/** 전송이 실패했을 때 자동으로 다시 보내는 간격(ms)입니다. 이 횟수만큼 시도한 뒤에는 다음 commit·저장 때 다시 보냅니다. */
export const SEND_RETRY_DELAYS_MS: readonly number[] = [1000, 3000, 9000];

/** 실행 취소 한 단계입니다. */
interface HistoryEntry {
  id: string;
  forward: AnnotOp[];
  inverse: AnnotOp[];
}

/** 화면 상태에 드러나지 않는 탭별 내부 자료입니다. */
interface TabData {
  docId: number;
  /** 읽어 둔 쪽의 "파일에 저장된" 주석입니다. */
  saved: Map<number, Annotation[]>;
  /** 읽는 중인 쪽입니다. */
  loading: Set<number>;
  /** 파일에 아직 쓰이지 않은 연산입니다(코어에 보냈든 아직이든). 순서대로입니다. */
  pending: AnnotOp[];
  /** 코어가 아직 받지 않은 연산 묶음입니다. 맨 앞부터 순서대로 보냅니다. */
  sendQueue: AnnotOp[][];
  sending: boolean;
  sendFailures: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** 전송 대기열이 비었는지 기다리는 쪽입니다(결과: 다 보냈으면 true). */
  drainWaiters: Array<(drained: boolean) => void>;
  undo: HistoryEntry[];
  redo: HistoryEntry[];
  /** 현재 실행 취소 위치(맨 위 단계 id, 없으면 'base')입니다. */
  position: string;
  /** 마지막 저장 시점의 위치입니다. null 이면 어떤 위치와도 같지 않습니다(되살린 연산이 있을 때). */
  savedPosition: string | null;
  /** 저장이 성공할 때마다 늘어납니다. 저장 전에 시작한 읽기 결과를 버리는 데 씁니다. */
  saveGen: number;
  /** 탭을 다시 읽을 때(`reloadTab`)마다 늘어납니다. 그 전에 시작한 읽기 결과가 새 상태를 덮지 않게 합니다. */
  loadGen: number;
  savePromise: Promise<boolean> | null;
  /** 미리보기(슬라이더 끄는 중) 전의 원래 모습입니다. commit 의 되돌림 계산에 씁니다. */
  previews: Map<string, Annotation>;
  /** 목록 패널용 전체 읽기를 시작했는지 여부입니다. */
  listingStarted: boolean;
  /** 복구 질문의 답을 처리하는 중이면 그 약속입니다(되살린 연산이 미저장 목록에 들어올 때까지). */
  recovering: Promise<void> | null;
}

/**
 * 다른 창에 넘기는 탭의 주석 상태입니다(JSON 으로 왕복). 화면에 보일 주석은 `saved` 위에 `pending` 을 겹쳐 다시 만듭니다.
 * 목록 패널의 검색 조건도 함께 넘깁니다. 고른 주석과 편집 대상은 도구가 창마다 다르므로 넘기지 않습니다.
 */
export interface AnnotTabSnapshot {
  saved: Array<[page: number, annotations: Annotation[]]>;
  pending: AnnotOp[];
  undo: HistoryEntry[];
  redo: HistoryEntry[];
  position: string;
  savedPosition: string | null;
  /** 목록 패널용 전체 읽기를 마쳤는지 여부입니다. 읽는 중이었으면 받은 창이 처음부터 다시 읽습니다. */
  listed: boolean;
  /** 목록 패널의 검색 조건입니다. Set 은 JSON 으로 왕복하지 못해 배열로 담고, 조건이 없으면 넣지 않습니다. */
  filter?: { kinds: AnnotKind[]; colors: string[]; query: string };
}

/** 목록 패널용 전체 읽기 진행 상태입니다. */
export interface AnnotListing {
  status: 'loading' | 'done' | 'error';
  scannedPages: number;
  totalPages: number;
  error?: string;
}

/** 복구를 물어야 하는 탭입니다. */
export interface RecoveryPrompt {
  tabId: string;
  title: string;
  count: number;
}

/** 목록 필터입니다. 비어 있는 묶음은 거르지 않습니다(종류끼리·색끼리는 '또는', 묶음 사이는 '그리고'). */
export interface AnnotationFilter {
  kinds: ReadonlySet<AnnotKind>;
  /** 소문자로 맞춘 색(`colorKey`)입니다. */
  colors: ReadonlySet<string>;
  query: string;
}

/** 스토어 전체 상태입니다. 계약(`AnnotStore`)에 화면 크롬이 쓰는 몇 가지를 더했습니다. */
export interface AnnotState extends AnnotStore {
  /** 도구별 마지막 모양을 저장소에서 다시 읽습니다(다른 창의 변경 반영). 다른 창에 다시 알리지 않습니다. */
  reloadStyles(): void;
  /** 탭 id → 목록 패널용 전체 읽기 진행 상태입니다. */
  listings: ReadonlyMap<string, AnnotListing>;
  /** 패널을 닫아도 유지하고 탭을 닫으면 버리는 주석 발췌 조건입니다. */
  listFilters: ReadonlyMap<string, AnnotationFilter>;
  /** 편집 선택을 풀고 목록에서 찾아간 위치만 표시합니다. */
  locateAnnotation(tabId: string, annotation: Annotation): void;
  setListFilter(tabId: string, filter: AnnotationFilter): void;
  /** 복구를 물어야 하는 탭들입니다(먼저 연 것부터). */
  recovery: readonly RecoveryPrompt[];

  /**
   * 미리보기로 주석 모습만 바꿉니다(슬라이더를 끄는 중). 코어에 보내지 않고 실행 취소 기록도 남기지 않습니다.
   * 이어서 같은 주석을 commit 하면 미리보기 전 모습으로 되돌리는 한 단계가 됩니다.
   */
  previewAnnotation(tabId: string, annotation: Annotation): void;
  /** 미리보기를 취소하고 원래 모습으로 되돌립니다. */
  cancelPreview(tabId: string): void;
  /**
   * 선택한 주석을 모두 한 번에 지웁니다(실행 취소 한 단계). 읽기 전용 주석은 빼고 지우며,
   * 텍스트를 편집 중이면 아무것도 하지 않습니다.
   */
  deleteSelected(tabId: string): void;
  /**
   * 선택한 우리 주석(읽기 전용 제외) 모두의 모양을 바꿉니다. `patch` 에 든 항목만 바꾸고 나머지는 주석마다 그대로 둡니다.
   * `preview` 가 true 면 미리보기만 하고(슬라이더를 끄는 중), false 면 모두를 한 번에 commit 합니다(실행 취소 한 단계).
   * 종류의 기본 모양(`setStyle`)은 바꾸지 않습니다.
   */
  restyleSelection(tabId: string, patch: Partial<AnnotStyle>, preview?: boolean): void;
  /** 목록 패널용으로 모든 쪽의 주석을 묶음 단위로 이어 읽습니다. 이미 시작했으면 아무것도 하지 않습니다. */
  loadAllAnnotations(tabId: string): Promise<void>;
  /**
   * 탭의 주석 상태를 버리고 파일에서 다시 읽게 합니다(쪽 편집으로 쪽 번호가 가리키는 내용이 바뀐 뒤).
   * 저장본·쪽별 주석·선택·편집 대상·실행 취소 기록·읽는 중 표시를 버리고, 그 전에 시작한 읽기 결과는 쓰지 않습니다.
   * 보이는 쪽은 오버레이가 다시 읽고, 목록 패널용 전체 읽기를 했었다면 여기서 다시 시작합니다.
   * 탭의 `doc`·`pageSizes` 를 새 값으로 바꾼 뒤에 부릅니다(다시 읽을 쪽 수를 거기서 읽음).
   * 저장하지 않은 연산이 남아 있으면(쪽 편집은 이때 거절되므로 정상이면 없음) 경고만 남기고 아무것도 버리지 않습니다.
   */
  reloadTab(tabId: string): void;
  /**
   * 저장·복구가 끝나고 보낼 연산을 코어가 모두 받을 때까지 기다립니다(탭을 다른 창에 넘기기 전).
   * 코어가 받지 못했으면 false 입니다. 끝난 뒤에도 또 바뀌었을 수 있으므로 `isAnnotTabSettled` 로 확인합니다.
   */
  settleTab(tabId: string): Promise<boolean>;
  /** 복구 질문에 답합니다. true 면 되살리고, false 면 버립니다. */
  resolveRecovery(tabId: string, restore: boolean): Promise<void>;
  /** 탭의 선택한 주석입니다. 여러 개를 골랐으면 마지막에 고른 것입니다. 없으면 null 입니다. */
  selectedAnnotation(tabId: string): Annotation | null;
  /**
   * 탭의 선택한 주석 전부입니다(`selectedIds` 순서, 아직 읽지 않은 쪽의 것은 빠짐). 없으면 빈 배열입니다.
   * 탭 상태가 그대로면 같은 배열을 돌려주므로 구독 선택자에서 바로 써도 됩니다.
   */
  selectedAnnotations(tabId: string): readonly Annotation[];
}

/** 탭별 내부 자료입니다. 탭이 닫히면 지웁니다. */
const tabData = new Map<string, TabData>();

/** 새 주석 id(UUID v4)를 만듭니다. `crypto.randomUUID` 가 없으면 난수 바이트로 만듭니다. */
export function newAnnotationId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoApi?.getRandomValues) cryptoApi.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let historySeq = 0;

/** 실행 취소 단계 id 를 만듭니다. */
function nextHistoryId(): string {
  historySeq += 1;
  return `h${historySeq}`;
}

const NO_ANNOTATIONS: readonly Annotation[] = [];
const NO_IDS: readonly string[] = [];

/** 탭 상태별 `selectedAnnotations` 결과입니다(같은 탭 상태면 같은 배열을 돌려주려고 기억). */
const selectionCache = new WeakMap<AnnotTabState, readonly Annotation[]>();

/** 빈 탭 상태입니다. */
function emptyTabState(): AnnotTabState {
  return {
    byPage: new Map(),
    selectedId: null,
    selectedIds: NO_IDS,
    editingId: null,
    canUndo: false,
    canRedo: false,
    dirty: false,
    saving: false,
  };
}

/** 새 탭 내부 자료입니다. */
function createTabData(docId: number): TabData {
  return {
    docId,
    saved: new Map(),
    loading: new Set(),
    pending: [],
    sendQueue: [],
    sending: false,
    sendFailures: 0,
    retryTimer: null,
    drainWaiters: [],
    undo: [],
    redo: [],
    position: 'base',
    savedPosition: 'base',
    saveGen: 0,
    loadGen: 0,
    savePromise: null,
    previews: new Map(),
    listingStarted: false,
    recovering: null,
  };
}

/** 지금 위치가 저장 시점과 다르면 dirty 입니다. */
function isDirty(data: TabData): boolean {
  return data.position !== data.savedPosition;
}

/** 탭 제목을 찾습니다(알림 문구용). */
function tabTitle(tabId: string): string {
  return useDocsStore.getState().tabs.find((tab) => tab.id === tabId)?.title ?? '문서';
}

/** 탭 문서에 그 쪽이 있는지 확인합니다(쪽 편집으로 쪽 수가 줄었으면 없는 쪽을 다시 읽지 않게). */
function pageExists(tabId: string, page: number): boolean {
  const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
  return tab !== undefined && page >= 0 && page < tab.doc.pageCount;
}

/** 쪽 목록을 쪽 번호별로 묶습니다. */
function groupByPage(annotations: readonly Annotation[]): Map<number, Annotation[]> {
  const grouped = new Map<number, Annotation[]>();
  for (const annotation of annotations) {
    const list = grouped.get(annotation.page);
    if (list) list.push(annotation);
    else grouped.set(annotation.page, [annotation]);
  }
  return grouped;
}

export const useAnnotStore = create<AnnotState>()((set, get) => {
  /** 탭 상태 하나를 바꿉니다(새 Map·새 객체로 바꿔 구독자가 알아차리게). */
  function patchTab(tabId: string, patch: Partial<AnnotTabState> | ((state: AnnotTabState) => Partial<AnnotTabState>)): void {
    set((state) => {
      const current = state.tabs.get(tabId);
      if (!current) return state;
      const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
      const tabs = new Map(state.tabs);
      tabs.set(tabId, next);
      return { tabs };
    });
  }

  /** 실행 취소 가능 여부와 dirty 를 내부 자료에서 다시 계산해 반영하고, 탭 막대 표시도 맞춥니다. */
  function syncFlags(tabId: string, data: TabData): void {
    const dirty = isDirty(data);
    patchTab(tabId, { canUndo: data.undo.length > 0, canRedo: data.redo.length > 0, dirty });
    useDocsStore.getState().setTabDirty(tabId, dirty, 'annots');
  }

  /**
   * 연산을 화면 상태에 적용하고, 이번 연산으로 사라진 주석을 선택·편집에서 뺍니다(여러 선택이면 사라진 것만 빠짐).
   * 원래 없던 id(오버레이가 아직 commit 하지 않은 새 텍스트 상자·메모 초안)를 가리키는 편집은 그대로 둡니다.
   */
  function applyToView(tabId: string, ops: readonly AnnotOp[]): void {
    patchTab(tabId, (state) => {
      const byPage = applyOpsToPages(state.byPage, ops);
      const removed = (id: string | null) =>
        id !== null && findAnnotation(state.byPage, id) !== null && findAnnotation(byPage, id) === null;
      const kept = state.selectedIds.filter((id) => !removed(id));
      const selection = kept.length === state.selectedIds.length ? {} : { selectedIds: kept, selectedId: kept.at(-1) ?? null };
      return {
        byPage,
        ...selection,
        listTarget: state.listTarget && byPage.get(state.listTarget.page)?.some((item) => item.id === state.listTarget?.id)
          ? state.listTarget : undefined,
        editingId: removed(state.editingId) ? null : state.editingId,
      };
    });
  }

  /** 대기 중인 전송 결과를 알려 줍니다. */
  function settleDrain(data: TabData, drained: boolean): void {
    const waiters = data.drainWaiters.splice(0);
    for (const resolve of waiters) resolve(drained);
  }

  /**
   * 전송 대기열을 맨 앞부터 순서대로 보냅니다. 앞 묶음이 성공해야 다음 묶음을 보냅니다.
   * 실패하면 그 묶음을 맨 앞에 남겨 두고 알림을 띄운 뒤, 정해진 간격으로 다시 시도합니다.
   */
  async function pump(tabId: string): Promise<void> {
    const data = tabData.get(tabId);
    if (!data || data.sending) return;
    if (data.retryTimer) {
      clearTimeout(data.retryTimer);
      data.retryTimer = null;
    }
    data.sending = true;
    try {
      while (data.sendQueue.length > 0) {
        const batch = data.sendQueue[0] ?? [];
        try {
          await getBackend().applyAnnotationOps(data.docId, batch);
        } catch (error) {
          if (tabData.get(tabId) !== data) return;
          data.sendFailures += 1;
          useDocsStore
            .getState()
            .pushNotice(`주석 변경을 임시 보관하지 못했습니다(${tabTitle(tabId)}). 자동으로 다시 시도합니다.`, error);
          const delay = SEND_RETRY_DELAYS_MS[data.sendFailures - 1];
          if (delay !== undefined) {
            data.retryTimer = setTimeout(() => {
              data.retryTimer = null;
              void pump(tabId);
            }, delay);
          }
          settleDrain(data, false);
          return;
        }
        if (tabData.get(tabId) !== data) return;
        data.sendQueue.shift();
        data.sendFailures = 0;
      }
      settleDrain(data, true);
    } finally {
      data.sending = false;
    }
  }

  /** 대기열을 지금 보내고 모두 보냈는지 기다립니다. */
  function drain(tabId: string, data: TabData): Promise<boolean> {
    if (data.sendQueue.length === 0 && !data.sending) return Promise.resolve(true);
    const result = new Promise<boolean>((resolve) => data.drainWaiters.push(resolve));
    if (!data.sending) void pump(tabId);
    return result;
  }

  /** 연산을 미저장 목록과 전송 대기열에 넣고 보냅니다. */
  function enqueue(tabId: string, data: TabData, ops: AnnotOp[]): void {
    if (ops.length === 0) return;
    data.pending.push(...ops);
    data.sendQueue.push(ops);
    void pump(tabId);
  }

  /**
   * 저장이 성공한 뒤 내부 자료를 맞춥니다.
   * 저장에 포함된 연산(`count` 개)을 읽어 둔 쪽의 "저장된 상태"에 반영하고 미저장 목록에서 뺍니다.
   */
  function afterWrite(data: TabData, count: number, position: string): void {
    const included = data.pending.slice(0, count);
    data.pending = data.pending.slice(count);
    for (const [page, list] of data.saved) data.saved.set(page, overlayPage(page, list, included));
    data.saveGen += 1;
    data.savedPosition = position;
  }

  /**
   * 문서 상태 묶음과 보내지 못한 연산을 모두 코어에 보낸 뒤 `write` 로 파일에 씁니다.
   * 보내는 사이 책갈피가 또 바뀌면 다시 보내, `write` 를 부르는 순간 코어에 쌓인 것과 여기서 아는 것이 같게 합니다.
   * 옛 책갈피를 읽지 못한 탭이면 묶음 없이(null) 주석만 씁니다.
   */
  async function writeSettled(tabId: string, data: TabData, write: (docState: DocStateWrite | null) => Promise<boolean>): Promise<boolean> {
    for (;;) {
      // 보내지 못했으면 문서 상태 쪽이 알림을 띄웁니다.
      const docState = await prepareDocStateWrite(tabId);
      if (!docState) return false;
      if (!(await drain(tabId, data))) {
        useDocsStore
          .getState()
          .pushNotice(`주석 변경을 아직 보관하지 못해 저장하지 못했습니다: ${tabTitle(tabId)}. 잠시 뒤 다시 저장해 주세요.`);
        return false;
      }
      if (docState === 'unreadable') return write(null);
      if (isLatestDocStateWrite(tabId, docState)) return write(docState);
    }
  }

  /** 저장 작업을 한 번에 하나만 돌리고, 끝나면 저장 중 표시를 풉니다. */
  function runExclusive(tabId: string, data: TabData, work: () => Promise<boolean>): Promise<boolean> {
    patchTab(tabId, { saving: true });
    const promise = work().finally(() => {
      if (data.savePromise === promise) data.savePromise = null;
      if (tabData.get(tabId) === data) {
        patchTab(tabId, { saving: false });
        syncFlags(tabId, data);
      }
    });
    data.savePromise = promise;
    return promise;
  }

  /** 읽은 쪽 주석을 화면 상태에 반영합니다(저장된 상태 위에 미저장 연산을 겹침). */
  function installPage(tabId: string, data: TabData, page: number, annotations: Annotation[]): void {
    data.saved.set(page, annotations);
    const view = overlayPage(page, annotations, data.pending);
    patchTab(tabId, (state) => {
      const byPage = new Map(state.byPage);
      byPage.set(page, view);
      return { byPage };
    });
  }

  /**
   * 선택을 `ids` 로 바꿉니다. `selectedId` 는 마지막 원소입니다.
   * 선택이 실제로 바뀌면 남은 미리보기를 먼저 되돌립니다(코어에 없는 모습이 화면에 남지 않게).
   */
  function setSelection(tabId: string, ids: readonly string[]): void {
    const state = get().tabs.get(tabId);
    if (!state) return;
    const same = ids.length === state.selectedIds.length && ids.every((id, i) => id === state.selectedIds[i]);
    if (same && !state.listTarget) return;
    get().cancelPreview(tabId);
    patchTab(tabId, { listTarget: undefined, selectedIds: ids.length === 0 ? NO_IDS : [...ids], selectedId: ids.at(-1) ?? null });
  }

  /** 미리보기 전 원래 모습을 고려해 지금 주석을 찾습니다. */
  function currentOf(tabId: string, data: TabData) {
    const byPage = get().tabs.get(tabId)?.byPage ?? new Map();
    return (id: string) => data.previews.get(id) ?? findAnnotation(byPage, id);
  }

  /**
   * 도구를 바꿉니다. 손·꺼내기 도구(주석을 건드리지 않는 도구)가 되면 모든 탭의 미리보기를 되돌리고 선택·편집 대상을 한 번에 풉니다.
   * 그래서 그 도구를 쓰는 동안 Delete·방향키·Enter 가 숨은 선택에 닿지 않습니다.
   * 편집 대상을 풀면 오버레이가 편집 중이던 글을 확정합니다(Esc 로 편집을 끝낼 때와 같은 경로).
   */
  function changeTool(tool: Tool): void {
    if (!isReadOnlyTool(tool)) {
      if (get().tool !== tool) set({ tool });
      return;
    }
    for (const tabId of get().tabs.keys()) get().cancelPreview(tabId);
    set((state) => {
      let tabs: Map<string, AnnotTabState> | null = null;
      for (const [tabId, tab] of state.tabs) {
        if (tab.selectedIds.length === 0 && tab.selectedId === null && tab.editingId === null) continue;
        tabs ??= new Map(state.tabs);
        tabs.set(tabId, { ...tab, selectedIds: NO_IDS, selectedId: null, editingId: null });
      }
      if (tabs) return { tool, tabs };
      // 이미 그 도구이고 풀 것도 없으면 상태를 그대로 둡니다(구독자에게 알리지 않음).
      return state.tool === tool ? state : { tool };
    });
  }

  /** 주석을 고르거나 편집 대상으로 정하기 전에 부릅니다. 손·꺼내기 도구면 선택 도구로 바꿉니다. */
  function leaveHandForSelecting(): void {
    const next = toolForSelecting(get().tool);
    if (next !== get().tool) changeTool(next);
  }

  return {
    tool: DEFAULT_REST_TOOL,
    toolSticky: loadSticky(),
    restTool: DEFAULT_REST_TOOL,
    highlightMode: loadHighlightMode(),
    styles: loadStyles(),
    tabs: new Map(),
    listings: new Map(),
    listFilters: new Map(),
    recovery: [],

    locateAnnotation: (tabId, { page, id }) => {
      get().cancelPreview(tabId);
      patchTab(tabId, {
        selectedId: null,
        selectedIds: NO_IDS,
        listTarget: { page, id, started: performance.now() },
      });
    },

    setListFilter: (tabId, filter) => {
      if (!get().tabs.has(tabId)) return;
      set({ listFilters: new Map(get().listFilters).set(tabId, filter) });
    },

    setTool: (tool) => changeTool(tool),

    setToolSticky: (sticky) => {
      saveSticky(sticky);
      set({ toolSticky: sticky });
    },

    setRestTool: (restTool) => {
      const { tool, restTool: previous } = get();
      if (restTool === previous) return;
      set({ restTool });
      const next = toolAfterRestChange(tool, previous, restTool);
      if (next !== tool) changeTool(next);
    },

    setHighlightMode: (mode) => {
      saveHighlightMode(mode);
      set({ highlightMode: mode });
    },

    setStyle: (kind, patch) => {
      const styles = { ...get().styles, [kind]: sanitizeStyle(kind, { ...get().styles[kind], ...patch }, get().styles[kind]) };
      saveStyles(styles);
      set({ styles });
      announceSharedChange('annot-styles');
    },

    reloadStyles: () => set({ styles: loadStyles() }),

    ensurePage: (tabId, page) => {
      const data = tabData.get(tabId);
      const state = get().tabs.get(tabId);
      if (!data || !state || state.byPage.has(page) || data.loading.has(page)) return;
      data.loading.add(page);
      const generation = data.saveGen;
      const loadGen = data.loadGen;
      /** 다시 읽기(reloadTab) 전에 시작한 읽기면 결과를 버리고, 쪽이 아직 있으면 새 세대로 다시 읽습니다. */
      const staleRetry = () => {
        if (data.loadGen === loadGen) return false;
        if (pageExists(tabId, page)) get().ensurePage(tabId, page);
        return true;
      };
      getBackend()
        .listAnnotations(data.docId, page, 1)
        .then(
          (chunk) => {
            if (tabData.get(tabId) !== data) return;
            // 읽기 표시는 새 세대가 다시 세웠을 수 있으므로 옛 세대 결과는 건드리지 않습니다.
            if (staleRetry()) return;
            data.loading.delete(page);
            // 읽는 사이 저장이 끝났으면 저장 전 파일을 읽었을 수 있으므로 다시 읽습니다.
            if (data.saveGen !== generation) {
              get().ensurePage(tabId, page);
              return;
            }
            if (get().tabs.get(tabId)?.byPage.has(page)) return;
            installPage(tabId, data, page, chunk.annotations.filter((annotation) => annotation.page === page));
          },
          (error: unknown) => {
            if (tabData.get(tabId) !== data) return;
            if (staleRetry()) return;
            data.loading.delete(page);
            if (get().tabs.get(tabId)?.byPage.has(page)) return;
            useDocsStore.getState().pushNotice(`주석을 읽지 못했습니다(${page + 1}쪽).`, error);
          },
        );
    },

    select: (tabId, id) => {
      if (id !== null && getActivePane(tabId) === 'reference') return;
      if (id !== null && get().tabs.has(tabId)) leaveHandForSelecting();
      setSelection(tabId, id === null ? NO_IDS : [id]);
    },

    selectMany: (tabId, ids) => {
      if (ids.length > 0 && getActivePane(tabId) === 'reference') return;
      const state = get().tabs.get(tabId);
      if (!state) return;
      // 읽기 전용·모르는 id 는 빼고, 같은 id 는 한 번만 둡니다.
      const found: Annotation[] = [];
      for (const id of new Set(ids)) {
        const annotation = findAnnotation(state.byPage, id);
        if (annotation && !annotation.foreign) found.push(annotation);
      }
      // 여러 선택은 한 쪽 안에서만 합니다. 쪽이 섞였으면 마지막(가장 최근) 것의 쪽만 남깁니다.
      const page = found.at(-1)?.page;
      const picked = found.filter((annotation) => annotation.page === page).map((annotation) => annotation.id);
      if (picked.length > 0) leaveHandForSelecting();
      setSelection(tabId, picked);
    },

    setEditing: (tabId, id) => {
      if (id !== null && getActivePane(tabId) === 'reference') return;
      if (id !== null && get().tabs.has(tabId)) leaveHandForSelecting();
      patchTab(tabId, { editingId: id });
    },

    commit: (tabId, ops) => {
      const data = tabData.get(tabId);
      if (!data || ops.length === 0 || isTabMoving(tabId)) return;
      const prepared = prepareCommit(currentOf(tabId, data), ops, new Date().toISOString());
      for (const { op, reason } of prepared.skipped) console.warn(`주석 연산을 무시했습니다: ${reason}`, op);
      for (const op of prepared.forward) data.previews.delete(op.type === 'delete' ? op.id : op.annotation.id);
      if (prepared.forward.length === 0) return;

      const entry: HistoryEntry = { id: nextHistoryId(), forward: prepared.forward, inverse: prepared.inverse };
      data.undo.push(entry);
      data.redo = [];
      data.position = entry.id;
      applyToView(tabId, prepared.forward);
      enqueue(tabId, data, prepared.forward);
      syncFlags(tabId, data);

      // 도구 유지 모드가 아니면 주석을 하나 만든 뒤 쉬는 도구로 돌아갑니다(손 도구면 선택도 풀림).
      // 손·선택·지우개 도구에서 들어온 create(실행 취소가 아닌 다른 경로)는 도구를 바꾸지 않습니다.
      if (prepared.forward.some((op) => op.type === 'create')) {
        const { tool, toolSticky, restTool } = get();
        const next = toolAfterCreate(tool, toolSticky, restTool);
        if (next !== tool) changeTool(next);
      }
    },

    undo: (tabId) => {
      const data = tabData.get(tabId);
      if (!data || isTabMoving(tabId)) return;
      const entry = data.undo.pop();
      if (!entry) return;
      data.redo.push(entry);
      data.position = data.undo.at(-1)?.id ?? 'base';
      applyToView(tabId, entry.inverse);
      enqueue(tabId, data, entry.inverse);
      syncFlags(tabId, data);
    },

    redo: (tabId) => {
      const data = tabData.get(tabId);
      if (!data || isTabMoving(tabId)) return;
      const entry = data.redo.pop();
      if (!entry) return;
      data.undo.push(entry);
      data.position = entry.id;
      applyToView(tabId, entry.forward);
      enqueue(tabId, data, entry.forward);
      syncFlags(tabId, data);
    },

    save: (tabId, options = {}) => {
      const data = tabData.get(tabId);
      if (!data || isTabMoving(tabId)) return Promise.resolve(false);
      if (data.savePromise) return data.savePromise;
      // 바꿨다가 되돌려 저장 시점과 같아져도(dirty 아님) 코어에는 그 연산들이 미저장으로 남습니다.
      // 쪽 편집은 미저장 연산이 하나라도 있으면 거절되므로, 남은 연산이 있으면 기록해 비웁니다.
      const annotsClean = !isDirty(data) && data.sendQueue.length === 0 && data.pending.length === 0;
      if (annotsClean && !docStateNeedsWrite(tabId, options.explicit === true)) return Promise.resolve(true);
      return runExclusive(tabId, data, () =>
        writeSettled(tabId, data, async (docState) => {
          const position = data.position;
          const count = data.pending.length;
          try {
            const outcome = await getBackend().save(data.docId);
            if (tabData.get(tabId) !== data) return true;
            afterWrite(data, count, position);
            const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
            if (tab) {
              if (docState) commitDocStateWrite(tabId, docState, tab.doc.path);
              await useDocsStore
                .getState()
                .replaceTabDoc(tabId, { ...tab.doc, fileSize: outcome.fileSize, recoverableOps: 0, docState: docState?.state ?? tab.doc.docState });
            }
            return true;
          } catch (error) {
            useDocsStore.getState().pushNotice(`저장하지 못했습니다: ${tabTitle(tabId)}`, error, { situation: 'save', tabId });
            return false;
          }
        }),
      );
    },

    saveAs: async (tabId) => {
      const data = tabData.get(tabId);
      if (!data || isTabMoving(tabId)) return false;
      // 저장이 진행 중이면 끝난 뒤에 시작합니다.
      if (data.savePromise) await data.savePromise;
      const title = tabTitle(tabId);
      let path: string | null;
      try {
        path = await getBackend().pickSavePath(title);
      } catch (error) {
        useDocsStore.getState().pushNotice('저장 대화상자를 띄우지 못했습니다.', error);
        return false;
      }
      if (!path || tabData.get(tabId) !== data || isTabMoving(tabId)) return false;
      const target = path;
      return runExclusive(tabId, data, () =>
        writeSettled(tabId, data, async (docState) => {
          const position = data.position;
          const count = data.pending.length;
          try {
            const info = await getBackend().saveAs(data.docId, target);
            if (tabData.get(tabId) !== data) return true;
            afterWrite(data, count, position);
            const state = info.docState ?? docState?.state ?? null;
            if (docState && state) commitDocStateWrite(tabId, { ...docState, state }, info.path);
            await useDocsStore.getState().replaceTabDoc(tabId, { ...info, docState: state });
            return true;
          } catch (error) {
            useDocsStore.getState().pushNotice(`다른 이름으로 저장하지 못했습니다: ${title}`, error, { situation: 'save-as', tabId });
            return false;
          }
        }),
      );
    },

    previewAnnotation: (tabId, annotation) => {
      const data = tabData.get(tabId);
      const state = get().tabs.get(tabId);
      if (!data || !state) return;
      const original = data.previews.get(annotation.id) ?? findAnnotation(state.byPage, annotation.id);
      if (!original || original.foreign) return;
      data.previews.set(annotation.id, original);
      patchTab(tabId, { byPage: applyOpsToPages(state.byPage, [{ type: 'update', annotation }]) });
    },

    cancelPreview: (tabId) => {
      const data = tabData.get(tabId);
      const state = get().tabs.get(tabId);
      if (!data || !state || data.previews.size === 0) return;
      const restore: AnnotOp[] = [...data.previews.values()].map((annotation) => ({ type: 'update', annotation }));
      data.previews.clear();
      patchTab(tabId, { byPage: applyOpsToPages(state.byPage, restore) });
    },

    deleteSelected: (tabId) => {
      if (getActivePane(tabId) === 'reference') return;
      const state = get().tabs.get(tabId);
      if (!state || state.editingId) return;
      const ops: AnnotOp[] = get()
        .selectedAnnotations(tabId)
        .filter((annotation) => !annotation.foreign)
        .map((annotation) => ({ type: 'delete', id: annotation.id, page: annotation.page }));
      get().commit(tabId, ops);
    },

    restyleSelection: (tabId, patch, preview = false) => {
      const targets = get()
        .selectedAnnotations(tabId)
        .filter((annotation) => !annotation.foreign);
      const restyled = targets.map((annotation) => ({ ...annotation, style: { ...annotation.style, ...patch } }));
      if (preview) {
        for (const annotation of restyled) get().previewAnnotation(tabId, annotation);
        return;
      }
      get().commit(
        tabId,
        restyled.map((annotation) => ({ type: 'update', annotation })),
      );
    },

    loadAllAnnotations: async (tabId) => {
      const data = tabData.get(tabId);
      const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
      if (!data || !tab || data.listingStarted) return;
      data.listingStarted = true;
      const total = tab.doc.pageCount;
      const setListing = (listing: AnnotListing) =>
        set((state) => {
          const listings = new Map(state.listings);
          listings.set(tabId, listing);
          return { listings };
        });
      setListing({ status: 'loading', scannedPages: 0, totalPages: total });

      const loadGen = data.loadGen;
      /** 탭이 닫혔거나 다시 읽기(reloadTab)가 일어났으면 이 읽기를 그만둡니다(다시 읽기가 새로 시작함). */
      const abandoned = () => tabData.get(tabId) !== data || data.loadGen !== loadGen;
      let from: number | null = 0;
      while (from !== null) {
        const generation = data.saveGen;
        let chunk;
        try {
          chunk = await getBackend().listAnnotations(data.docId, from, ANNOT_LIST_CHUNK_PAGES);
        } catch (error) {
          if (abandoned()) return;
          data.listingStarted = false;
          setListing({ status: 'error', scannedPages: from, totalPages: total, error: errorMessage(error) });
          useDocsStore.getState().pushNotice('주석 목록을 읽지 못했습니다.', error);
          return;
        }
        if (abandoned()) return;
        // 읽는 사이 저장이 끝났으면 이 묶음을 다시 읽습니다.
        if (data.saveGen !== generation) continue;
        const end = chunk.nextPage ?? total;
        if (chunk.nextPage !== null && chunk.nextPage <= from) {
          data.listingStarted = false;
          setListing({ status: 'error', scannedPages: from, totalPages: total, error: '목록 읽기가 진행하지 않습니다' });
          return;
        }
        const grouped = groupByPage(chunk.annotations);
        const loadedNow = get().tabs.get(tabId)?.byPage ?? new Map();
        const additions = new Map<number, Annotation[]>();
        for (let page = from; page < end; page += 1) {
          // 개별 쪽 요청이 진행 중이어도 묶음에서 먼저 채웁니다. 늦게 온 개별 결과는 이미 채워진 쪽을 건너뜁니다.
          if (loadedNow.has(page)) continue;
          const saved = grouped.get(page) ?? [];
          data.saved.set(page, saved);
          additions.set(page, overlayPage(page, saved, data.pending));
        }
        if (additions.size > 0) {
          patchTab(tabId, (state) => {
            const byPage = new Map(state.byPage);
            for (const [page, list] of additions) byPage.set(page, list);
            return { byPage };
          });
        }
        setListing({ status: chunk.nextPage === null ? 'done' : 'loading', scannedPages: end, totalPages: total });
        from = chunk.nextPage;
      }
    },

    reloadTab: (tabId) => {
      const data = tabData.get(tabId);
      const state = get().tabs.get(tabId);
      if (!data || !state) return;
      // 미저장 연산은 옛 쪽 번호를 가리키므로 함께 버리면 사용자의 작업을 잃습니다. 정상이면 없으므로 경고만 남깁니다.
      if (data.pending.length > 0) {
        console.warn(
          `[annots] 저장하지 않은 주석 연산 ${data.pending.length}개가 남아 있어 다시 읽지 않습니다(${tabTitle(tabId)}).`,
        );
        return;
      }
      const relist = data.listingStarted;
      // 세대를 올려 그 전에 시작한 쪽 읽기·전체 읽기의 결과를 버리게 합니다.
      data.loadGen += 1;
      data.saved.clear();
      data.loading.clear();
      data.undo = [];
      data.redo = [];
      data.position = 'base';
      data.savedPosition = 'base';
      data.previews.clear();
      data.listingStarted = false;
      set((current) => {
        const tabs = new Map(current.tabs);
        // 저장 중 표시는 진행 중인 저장 작업이 끝날 때 스스로 풉니다.
        tabs.set(tabId, { ...emptyTabState(), saving: state.saving });
        const listings = new Map(current.listings);
        listings.delete(tabId);
        return { tabs, listings };
      });
      syncFlags(tabId, data);
      if (relist) void get().loadAllAnnotations(tabId);
    },

    settleTab: async (tabId) => {
      const data = tabData.get(tabId);
      if (!data) return false;
      if (data.recovering) await data.recovering;
      if (data.savePromise) await data.savePromise;
      return drain(tabId, data);
    },

    resolveRecovery: async (tabId, restore) => {
      set((state) => ({ recovery: state.recovery.filter((prompt) => prompt.tabId !== tabId) }));
      const data = tabData.get(tabId);
      if (!data) return;
      let recovered: () => void = () => {};
      data.recovering = new Promise((resolve) => (recovered = resolve));
      const backend = getBackend();
      try {
        if (!restore) {
          await backend.discardRecoveredOps(data.docId);
          return;
        }
        const { ops, docState } = await backend.takeRecoveredOps(data.docId);
        if (tabData.get(tabId) !== data) return;
        // 되살린 변경은 코어에 이미 미저장 상태로 남아 있으므로 다시 보내지 않고 화면·미저장 목록에만 겹칩니다.
        if (ops.length > 0) {
          data.pending.push(...ops);
          data.savedPosition = null;
          applyToView(tabId, ops);
          syncFlags(tabId, data);
        }
        if (docState) await restoreDocState(tabId, docState);
      } catch (error) {
        useDocsStore
          .getState()
          .pushNotice(restore ? '저장하지 않은 변경을 되살리지 못했습니다.' : '저장하지 않은 지난 변경을 버리지 못했습니다. 문서를 닫았다가 다시 열면 정리됩니다.', error);
      } finally {
        data.recovering = null;
        recovered();
      }
    },

    selectedAnnotation: (tabId) => {
      const state = get().tabs.get(tabId);
      return state?.selectedId ? findAnnotation(state.byPage, state.selectedId) : null;
    },

    selectedAnnotations: (tabId) => {
      const state = get().tabs.get(tabId);
      if (!state || state.selectedIds.length === 0) return NO_ANNOTATIONS;
      const cached = selectionCache.get(state);
      if (cached) return cached;
      const found: Annotation[] = [];
      for (const id of state.selectedIds) {
        const annotation = findAnnotation(state.byPage, id);
        if (annotation) found.push(annotation);
      }
      selectionCache.set(state, found);
      return found;
    },
  };
});

/** 다른 창에서 받아 둔 상태입니다(탭 id → 내부 자료). 탭이 생기면 옮기고 지웁니다. */
const adopted = new Map<string, { data: TabData; listed: boolean; filter?: AnnotationFilter }>();

/** 탭의 주석 상태를 넘길 모양으로 꺼냅니다. 보내지 못한 연산이 없어야 합니다(`settleTab`). 탭이 없으면 null 입니다. */
export function exportAnnotTab(tabId: string): AnnotTabSnapshot | null {
  const data = tabData.get(tabId);
  if (!data) return null;
  const { listings, listFilters } = useAnnotStore.getState();
  const filter = listFilters.get(tabId);
  return {
    saved: [...data.saved],
    pending: data.pending,
    undo: data.undo,
    redo: data.redo,
    position: data.position,
    savedPosition: data.savedPosition,
    listed: listings.get(tabId)?.status === 'done',
    ...(filter && { filter: { kinds: [...filter.kinds], colors: [...filter.colors], query: filter.query } }),
  };
}

/**
 * 넘겨받은 상태를 새 탭의 것으로 받아 둡니다. 탭을 목록에 넣기 전에 부릅니다.
 * 실행 취소 단계 id 는 창마다 매기는 번호라 새로 매깁니다. 단계에 남아 있지 않은 저장 시점도 새 번호로 바꿔, 이 창의
 * 다른 단계와 우연히 같아져 미저장이 아닌 것으로 보이지 않게 합니다.
 */
export function importAnnotTab(tabId: string, docId: number, snapshot: AnnotTabSnapshot): void {
  const { filter } = snapshot;
  const ids = new Map<string, string>([['base', 'base']]);
  const renew = (id: string): string => {
    const known = ids.get(id);
    if (known) return known;
    const next = nextHistoryId();
    ids.set(id, next);
    return next;
  };
  const steps = (entries: readonly HistoryEntry[]) => entries.map((entry) => ({ ...entry, id: renew(entry.id) }));
  adopted.set(tabId, {
    data: {
      ...createTabData(docId),
      saved: new Map(snapshot.saved),
      pending: [...snapshot.pending],
      undo: steps(snapshot.undo),
      redo: steps(snapshot.redo),
      position: renew(snapshot.position),
      savedPosition: snapshot.savedPosition === null ? null : renew(snapshot.savedPosition),
      listingStarted: snapshot.listed,
    },
    listed: snapshot.listed,
    ...(filter && { filter: { kinds: new Set(filter.kinds), colors: new Set(filter.colors), query: filter.query } }),
  });
}

/** 받아 둔 내부 자료로 화면 상태를 만듭니다. */
function tabStateOf(data: TabData): AnnotTabState {
  return {
    ...emptyTabState(),
    byPage: new Map([...data.saved].map(([page, list]) => [page, overlayPage(page, list, data.pending)])),
    canUndo: data.undo.length > 0,
    canRedo: data.redo.length > 0,
    dirty: isDirty(data),
  };
}

/** 저장·복구 중이 아니고 보낼 연산도 편집 중인 글도 없어 지금 넘길 수 있는지 봅니다. */
export function isAnnotTabSettled(tabId: string): boolean {
  const data = tabData.get(tabId);
  return (
    data !== undefined &&
    data.savePromise === null &&
    data.recovering === null &&
    !data.sending &&
    data.sendQueue.length === 0 &&
    !useAnnotStore.getState().tabs.get(tabId)?.editingId
  );
}

/** 열린 탭에 맞춰 탭 상태를 만들거나 지웁니다. 복구할 연산이 있는 문서는 복구 질문을 쌓습니다. */
function syncWithDocs(tabs: readonly DocTab[]): void {
  const open = new Set(tabs.map((tab) => tab.id));
  const state = useAnnotStore.getState();
  let changed = false;
  const nextTabs = new Map(state.tabs);
  const nextListings = new Map(state.listings);
  const listFilters = new Map(state.listFilters);
  let recovery = state.recovery;

  for (const tab of tabs) {
    if (nextTabs.has(tab.id)) continue;
    const received = adopted.get(tab.id);
    if (received) {
      adopted.delete(tab.id);
      tabData.set(tab.id, received.data);
      nextTabs.set(tab.id, tabStateOf(received.data));
      const totalPages = tab.doc.pageCount;
      if (received.listed) nextListings.set(tab.id, { status: 'done', scannedPages: totalPages, totalPages });
      if (received.filter) listFilters.set(tab.id, received.filter);
      changed = true;
      continue;
    }
    tabData.set(tab.id, createTabData(tab.doc.docId));
    nextTabs.set(tab.id, emptyTabState());
    if (tab.doc.recoverableOps > 0) recovery = [...recovery, { tabId: tab.id, title: tab.title, count: tab.doc.recoverableOps }];
    changed = true;
  }
  for (const tabId of [...nextTabs.keys()]) {
    if (open.has(tabId)) continue;
    const data = tabData.get(tabId);
    if (data?.retryTimer) clearTimeout(data.retryTimer);
    if (data) for (const resolve of data.drainWaiters.splice(0)) resolve(false);
    tabData.delete(tabId);
    nextTabs.delete(tabId);
    nextListings.delete(tabId);
    listFilters.delete(tabId);
    recovery = recovery.filter((prompt) => prompt.tabId !== tabId);
    changed = true;
  }
  if (changed) useAnnotStore.setState({ tabs: nextTabs, listings: nextListings, listFilters, recovery });
}

useDocsStore.subscribe((state, previous) => {
  if (state.tabs !== previous.tabs) syncWithDocs(state.tabs);
});
onTabAdopting((tabId, docId, stores) => importAnnotTab(tabId, docId, stores.annots));

/**
 * 코어에 보냈거나 보낼 미저장 변경이 남아 있는지 봅니다. 주석 연산뿐 아니라 문서 상태(책갈피·책 쪽 번호) 변경도 포함합니다.
 * 바꿨다가 되돌리면 `dirty` 는 false 지만 연산은 남으므로, 쪽 편집처럼 미저장 변경이 없어야 하는 일은 이것으로 확인합니다.
 */
export function hasUnsavedAnnotationOps(tabId: string): boolean {
  const data = tabData.get(tabId);
  return Boolean(data && (data.pending.length > 0 || data.sendQueue.length > 0)) || hasPendingDocState(tabId);
}

/**
 * 스토어와 내부 자료를 처음으로 되돌립니다(테스트용). 설정 저장소의 모양·유지 모드·형광펜 방식을 다시 읽고,
 * 쉬는 도구는 기본값(`DEFAULT_REST_TOOL`)으로, 도구는 그 쉬는 도구로 되돌립니다.
 */
export function resetAnnotStore(): void {
  for (const data of tabData.values()) if (data.retryTimer) clearTimeout(data.retryTimer);
  tabData.clear();
  adopted.clear();
  useAnnotStore.setState({
    tool: DEFAULT_REST_TOOL,
    restTool: DEFAULT_REST_TOOL,
    toolSticky: loadSticky(),
    highlightMode: loadHighlightMode(),
    styles: loadStyles(),
    tabs: new Map(),
    listings: new Map(),
    listFilters: new Map(),
    recovery: [],
  });
  syncWithDocs(useDocsStore.getState().tabs);
}

/** 종류의 지금 기본 모양입니다. */
export function styleFor(kind: AnnotKind): AnnotStyle {
  return useAnnotStore.getState().styles[kind];
}

/** 도구가 만드는 종류 중 대표(모양을 보여 줄) 종류입니다. 형광펜은 지금 방식을 따릅니다. */
export function primaryKindForTool(tool: Tool): AnnotKind | null {
  return kindsForTool(tool, useAnnotStore.getState().highlightMode)[0] ?? null;
}
