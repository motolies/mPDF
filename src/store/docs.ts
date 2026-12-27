// 열린 문서 탭, 최근 파일, 사용자에게 보일 알림의 스토어입니다.
// 백엔드는 `getBackend()` 로만 부르고, 읽던 자리는 기본 화면에서만 읽습니다.
import { create } from 'zustand';

import {
  getBackend,
  toIpcError,
  type DocId,
  type DocumentInfo,
  type ErrorCode,
  type OutlineNode,
  type PageSize,
  type RecentFile,
  type SavedView,
  type StateView,
} from '../ipc';
import { getViewer } from '../viewer';
import { closeSplit } from '../viewer/panes';
import { getCloseGuardFallback, hasCloseGuards, runCloseGuards } from './close-guard';
import type { DocTab } from './contract';
import { useSettingsStore } from './settings';
import type { ViewSettings } from './settings-contract';
import { announceSharedChange } from './shared-change';
import type { TabStoreSnapshots, TabTransfer } from './tab-transfer';

/** 기억한 보기 위치가 없을 때 쓰는 처음 보기 상태입니다(첫 쪽, 설정의 확대 방식). */
export function defaultInitialView(zoomMode: ViewSettings['zoomMode']): SavedView {
  return { page: 0, pageOffset: 0, zoomMode, zoom: 1 };
}

/** 쪽이 바뀐 뒤 보기 위치를 저장하기까지 기다리는 시간입니다. */
export const VIEW_SAVE_DELAY_MS = 1500;

/** 같은 알림을 너무 많이 쌓지 않도록 보이는 최대 개수입니다. */
const MAX_NOTICES = 4;
/** 안내 알림이 떠 있는 시간(밀리초)입니다. */
export const INFO_NOTICE_MS = 4000;

/**
 * 오류가 났을 때 하던 일입니다. 화면은 오류 종류 코드와 이 값으로 사용자 문구(무엇이 잘못됐고 무엇을 하면 되는지)를 고릅니다.
 * 'open-recent' 는 최근 파일 목록에서 연 경우입니다(없는 파일 안내가 다름).
 */
export type ErrorSituation =
  | 'open'
  | 'open-recent'
  | 'save'
  | 'save-as'
  | 'page-edit'
  | 'split'
  | 'merge'
  | 'print'
  | 'export'
  | 'general';

/** 창을 닫기 전에, 옮기는 중인 탭의 결과를 기다리는 상한입니다(셸은 10초 안에 결과를 알림). */
export const MOVE_SETTLE_LIMIT_MS = 12_000;

/** 탭의 저장 안 된 변경이 어디에서 왔는지입니다. 하나라도 있으면 탭이 미저장입니다. */
export type DirtySource = 'annots' | 'doc-state';

/** 알림을 띄울 때 함께 넘기는 맥락입니다. */
export interface NoticeContext {
  /** 하던 일입니다. 없으면 'general' 입니다. */
  situation?: ErrorSituation;
  /** 관련 탭입니다. 알림의 행동 단추(다른 이름으로 저장 등)가 이 탭에 대해 실행됩니다. */
  tabId?: string;
  /**
   * 알림의 성격입니다. 생략하면 오류('error')입니다.
   * 'info' 는 한 일을 알리는 안내(예: '글자 6자를 복사했습니다.')로, 경고 모양 없이 잠깐 떴다가 저절로 사라집니다.
   */
  tone?: 'error' | 'info';
  /**
   * 같은 일의 알림을 묶는 이름입니다(예: `crop:<탭 id>`). 같은 key 의 알림이 떠 있으면 쌓지 않고 그 알림을 새 것으로 바꿉니다.
   */
  key?: string;
}

/** 사용자에게 보이는 알림(주로 오류) 한 건입니다. */
export interface Notice {
  id: number;
  /** 무엇을 하다가 실패했는지입니다(예: '파일을 열 수 없습니다: a.pdf'). 알림의 머리 줄입니다. */
  message: string;
  /** 원인의 오류 종류 코드입니다. 원인 없이 띄운 알림이면 없습니다. */
  code?: ErrorCode;
  /** 하던 일입니다. 원인이 있는 알림에만 있습니다. */
  situation?: ErrorSituation;
  /** 관련 탭입니다. */
  tabId?: string;
  /** 원인의 원문 메시지(개발자용)입니다. 화면에는 '자세히'를 열었을 때만 보입니다. */
  detail?: string;
  /** 안내 알림이면 'info' 입니다. 오류 알림에는 없습니다. */
  tone?: 'info';
  /** 같은 일의 알림을 묶는 이름입니다(`NoticeContext.key`). 같은 key 의 새 알림이 오면 이 알림을 바꿔 끼웁니다. */
  key?: string;
}

/** 탭별 목차 불러오기 상태입니다. */
export type OutlineState =
  | { status: 'loading' }
  | { status: 'ready'; nodes: OutlineNode[] }
  | { status: 'error'; message: string };

export interface OpenOptions {
  /**
   * 복원할 보기 상태입니다. 주지 않으면 최근 파일 목록의 값과 PDF에 기록된 자리 중 최근 것을 씁니다.
   * `null` 을 주면 복원하지 않습니다(첫 쪽, 폭 맞춤).
   */
  initialView?: SavedView | null;
  /** 최근 파일 목록에서 연 경우 true 입니다(열기 실패 안내가 달라짐). */
  fromRecent?: boolean;
}

export interface DocsState {
  tabs: DocTab[];
  /** 보이는 탭입니다. 탭이 있는데 null 이면 시작 화면이 문서를 덮고 있는 것입니다(`isStartCovering`). */
  activeTabId: string | null;
  /** 시작 화면이 문서를 덮고 있을 때 돌아갈 탭입니다. 그 탭이 닫혔거나 덮고 있지 않으면 null 입니다. */
  resumeTabId: string | null;
  /** 탭별로 `Viewer` 에 넘길 처음 보기 상태입니다. 탭을 만들 때 정해지고 바뀌지 않습니다. */
  initialViews: Record<string, SavedView | null>;
  /** 여는 중인 경로입니다. 같은 경로를 겹쳐 열지 않는 데 씁니다. */
  opening: string[];
  recentFiles: RecentFile[];
  /** 최근 파일 목록을 읽어 보았으면(실패 포함) true 입니다. 시작 화면이 읽기 전에 '기록 없음'을 잠깐 그리지 않게 합니다. */
  recentReady: boolean;
  notices: Notice[];
  outlines: Record<string, OutlineState>;
  /**
   * 다른 창과 주고받는 중인 탭들입니다. 넘긴 상태와 어긋나지 않게 결과가 정해질 때까지 편집·저장·닫기를 받지 않습니다
   * (화면은 흐리게, 스토어의 바꾸는 동작은 `isTabMoving` 으로 거름).
   */
  movingTabs: ReadonlySet<string>;

  /**
   * 경로로 문서를 열고 새 탭의 id 를 돌려줍니다. 이미 열려 있으면 그 탭으로 전환합니다.
   * 다른 창에 열려 있으면 셸이 그 창을 앞으로 가져오므로 알림 없이 null 입니다.
   */
  openPath(path: string, options?: OpenOptions): Promise<string | null>;
  /** 여러 경로를 차례로 엽니다. 마지막으로 연 탭이 활성 탭이 됩니다. */
  openPaths(paths: readonly string[]): Promise<void>;
  /** 열기 대화상자를 띄워 고른 파일을 엽니다. */
  pickAndOpen(): Promise<void>;
  /**
   * 탭을 닫습니다. 닫기 전 확인 가드(`registerCloseGuard`)를 거치고, 보기 위치를 저장한 뒤 세션을 닫습니다.
   * 가드가 없으면 같은 틱에서 탭을 목록에서 뺍니다. 닫았으면 true, 가드가 막았으면 false 입니다.
   */
  closeTab(tabId: string): Promise<boolean>;
  /** 탭을 목록의 `toIndex` 자리(옮긴 뒤의 순번, 범위를 벗어나면 끝으로 맞춤)로 옮깁니다. 활성 탭과 돌아갈 탭은 그대로입니다. */
  moveTab(tabId: string, toIndex: number): void;
  /** 탭을 '이동 중'으로 표시하거나 풉니다. */
  setTabMoving(tabId: string, moving: boolean): void;
  /**
   * 다른 창이 넘긴 탭을 만들고 새 id 를 돌려줍니다. 문서를 다시 열지 않고(`docId` 그대로) 딸린 상태도 백엔드에서 읽지 않습니다.
   * `index` 자리(없으면 맨 뒤)에 넣고, 확정 전이므로 '이동 중'으로 둡니다. 창을 닫는 중이거나 이미 있는 문서면 던집니다.
   */
  adoptTab(transfer: TabTransfer, index?: number | null): string;
  /** 다른 창이 가져간 탭을 목록에서만 뺍니다. 문서 세션을 닫지 않고 보기 위치도 저장하지 않습니다(이제 받은 창의 몫). */
  releaseTab(tabId: string): void;
  /** 탭을 활성화합니다. 떠나는 탭의 보기 위치를 저장합니다. */
  activateTab(tabId: string): void;
  /** 문서 번호로 탭을 활성화합니다(다른 창에서 같은 파일을 열려 할 때 셸이 요청). 시작 화면이 덮고 있어도 그 탭을 보입니다. 없는 번호면 무시합니다. */
  activateDoc(docId: DocId): void;
  /** 탭을 그대로 둔 채 시작 화면을 띄웁니다. 떠나는 탭의 보기 위치를 저장하고 돌아갈 탭으로 기억합니다. 활성 탭이 없으면 아무 일도 하지 않습니다. */
  showStart(): void;
  /** 시작 화면에서 읽던 탭으로 돌아갑니다. 그 탭이 닫혔으면 마지막 탭입니다. 문서를 덮고 있지 않으면 아무 일도 하지 않습니다. */
  leaveStart(): void;
  /** 활성 탭 기준으로 앞(1)·뒤(-1) 탭으로 순환 이동합니다. 시작 화면이 문서를 덮고 있으면 읽던 탭으로 돌아갑니다. */
  activateRelativeTab(delta: 1 | -1): void;
  /**
   * 탭의 저장 안 된 변경 표시를 출처별로 바꿉니다. `DocTab.dirty` 는 모든 출처를 합친 값입니다.
   * `source` 를 생략하면 주석 쪽('annots')입니다.
   */
  setTabDirty(tabId: string, dirty: boolean, source?: DirtySource): void;
  /**
   * 저장·다른 이름으로 저장 뒤 탭의 문서 정보를 바꿉니다.
   * 경로가 바뀌면 탭 제목을 새 파일 이름으로 바꾸고 최근 파일에 기록합니다.
   */
  replaceTabDoc(tabId: string, doc: DocumentInfo): Promise<void>;
  /**
   * 쪽 편집(순서 변경·삭제·회전) 뒤 탭을 새 문서 정보로 갱신합니다(쪽 작업 화면이 부름, docId 는 그대로).
   * 쪽 크기를 다시 읽어 탭의 `doc`·`pageSizes`·`title` 을 한 번에 바꾸고, 목차를 다시 읽고,
   * `onTabRefreshed` 구독자(주석 스토어 다시 읽기, 검색 다시 하기)를 기다린 뒤 경로나 쪽 수가 바뀌었으면 최근 파일에 기록합니다.
   * 탭이 없거나 쪽 크기를 못 읽으면(알림을 남김) false 입니다.
   */
  refreshTab(tabId: string, info: DocumentInfo): Promise<boolean>;

  /** 탭의 현재 보기 위치를 바로 저장합니다. */
  saveTabView(tabId: string): Promise<void>;
  /** 보기 위치 저장을 디바운스로 예약합니다(스크롤 중 잦은 저장 방지). */
  scheduleViewSave(tabId: string): void;
  /** 모든 탭의 보기 위치를 바로 저장하고, 저장이 모두 끝나면 풀립니다. 저장 실패는 알림으로만 남기고 거부하지 않습니다. */
  flushViews(): Promise<void>;
  /**
   * 창 닫기 요청을 처리합니다(`Backend.onCloseRequested` 처리기).
   * 닫기 전 확인 가드를 거친 뒤 모든 탭의 보기 위치를 저장하고, 문서 세션을 닫아(미저장 연산 저널 삭제) true 를 돌려줍니다.
   * 가드가 막거나 가드가 오류를 내면 false(닫기 취소)이고, 보기 위치 저장이 실패해도 닫기는 막지 않습니다.
   * 옮기는 중인 탭이 있으면 결과를 먼저 기다리고, 닫는 동안에는 새 탭을 받거나 보내지 않습니다.
   */
  prepareWindowClose(): Promise<boolean>;

  loadRecent(): Promise<void>;
  /** 최근 파일을 즐겨찾기에 넣거나 빼고 목록을 다시 읽습니다. 실패하면 알림을 남깁니다. */
  setRecentPinned(path: string, pinned: boolean): Promise<void>;
  /** 최근 파일 기록에서 한 건을 지우고(파일은 그대로) 목록을 다시 읽습니다. 실패하면 알림을 남깁니다. */
  removeRecent(path: string): Promise<void>;
  /** 최근 파일을 Finder(파일 탐색기)에서 보여 줍니다. 실패하면 알림을 남깁니다. */
  revealRecent(path: string): Promise<void>;
  loadOutline(tabId: string): Promise<void>;
  /**
   * 알림을 띄웁니다. `cause` 가 있으면 오류 종류 코드와 원문을 함께 담고, 취소('cancelled')면 띄우지 않습니다.
   * `context.situation` 은 화면이 사용자 문구를 고르는 데 씁니다.
   * `context.key` 가 있으면 같은 key 의 알림을 지우고(자동 닫힘 타이머도 정리) 새 알림을 맨 뒤에 넣습니다.
   * key 가 없으면 같은 내용이 이미 떠 있을 때 다시 쌓지 않습니다.
   */
  pushNotice(message: string, cause?: unknown, context?: NoticeContext): void;
  dismissNotice(id: number): void;
}

let tabSeq = 0;
let noticeSeq = 0;
/** 안내 알림을 저절로 닫는 타이머입니다(알림 id → 타이머). */
const noticeTimers = new Map<number, ReturnType<typeof setTimeout>>();
/** 탭별 보기 저장 예약 타이머입니다. */
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** 경로별로 마지막으로 저장한 보기 상태(JSON, 저장 시각 제외)입니다. 같은 값을 다시 보내지 않습니다. */
const lastSavedViews = new Map<string, string>();
/** 탭별로 저장 안 된 변경이 있는 출처입니다. */
const dirtySources = new Map<string, Set<DirtySource>>();
/**
 * 경로별 `touchRecent` 완료 약속입니다(실패해도 끝나면 풀림).
 * 백엔드는 최근 목록에 있는 문서만 `saveView` 로 갱신하므로, 저장은 이 약속이 끝난 뒤에 보냅니다.
 */
const recentTouches = new Map<string, Promise<void>>();
/** 최근 파일 목록을 한 번이라도 읽었는지 여부입니다. */
let recentLoaded = false;
/** 직전 닫기에서 가드가 오류를 냈으면 그 오류입니다. 다음 닫기 때 탈출구를 묻는 데 씁니다. */
let lastGuardError: { error: unknown } | null = null;
/** 창 닫기를 준비하는 중이거나 마쳤으면 true 입니다. 이때 받은 탭은 확인 없이 닫히므로 받지 않습니다. */
let windowClosing = false;

/** 창을 닫는 중인지 봅니다. */
export function isWindowClosing(): boolean {
  return windowClosing;
}

/** 다른 창과 주고받는 중인 탭인지 봅니다. */
export function isTabMoving(tabId: string): boolean {
  return useDocsStore.getState().movingTabs.has(tabId);
}

/** 옮기는 중인 탭의 결과가 모두 정해질 때까지 기다립니다. 상한이 지나면 그냥 풀립니다. */
function whenMovesSettled(): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      off();
      resolve();
    };
    const timer = setTimeout(finish, MOVE_SETTLE_LIMIT_MS);
    const off = useDocsStore.subscribe((state) => {
      if (state.movingTabs.size === 0) finish();
    });
  });
}

/** 다른 창이 넘긴 탭을 목록에 넣기 직전에 부를 함수입니다. 스토어마다 자기 몫을 받아 두었다가 탭이 생길 때 씁니다. */
export type TabAdoptingListener = (tabId: string, docId: DocId, stores: TabStoreSnapshots) => void;
const adoptingListeners = new Set<TabAdoptingListener>();

/** 넘겨받은 탭이 목록에 들어가기 직전을 구독합니다. 반환값을 호출하면 끊습니다. 리스너가 던지면 탭을 만들지 않습니다. */
export function onTabAdopting(listener: TabAdoptingListener): () => void {
  adoptingListeners.add(listener);
  return () => adoptingListeners.delete(listener);
}

/** 쪽 편집 뒤 탭이 새로 고쳐졌을 때 부를 함수입니다. 약속을 돌려주면 `refreshTab` 이 끝날 때까지 기다립니다. */
export type TabRefreshListener = (tabId: string) => void | Promise<void>;
const refreshListeners = new Set<TabRefreshListener>();

/**
 * 쪽 편집 뒤 탭 갱신(`refreshTab`)을 구독합니다. 반환값을 호출하면 끊습니다.
 * 주석·검색 스토어처럼 쪽 번호에 기대는 상태가 여기서 다시 읽습니다(이 모듈이 그쪽을 직접 import 하면 순환이 생김).
 */
export function onTabRefreshed(listener: TabRefreshListener): () => void {
  refreshListeners.add(listener);
  return () => refreshListeners.delete(listener);
}

/** 새 탭을 목록에 넣기 직전에 부를 함수입니다. 약속을 돌려주면 `openPath` 가 끝날 때까지 기다립니다. */
export type TabOpeningListener = (tab: DocTab) => void | Promise<void>;
const openingListeners = new Set<TabOpeningListener>();

/**
 * 새 탭이 목록에 들어가기 직전(뷰어가 붙기 전)을 구독합니다. 반환값을 호출하면 끊습니다.
 * 책마다 기억한 보기 설정처럼 뷰어가 처음 그릴 때부터 맞아야 하는 값을 여기서 미리 읽습니다.
 * 리스너의 실패는 탭 열기를 막지 않습니다(리스너가 스스로 알림을 남깁니다).
 */
export function onTabOpening(listener: TabOpeningListener): () => void {
  openingListeners.add(listener);
  return () => openingListeners.delete(listener);
}

/** 등록된 열기 직전 리스너를 모두 부르고 끝날 때까지 기다립니다. 실패는 기록만 합니다. */
async function notifyTabOpening(tab: DocTab): Promise<void> {
  const results = await Promise.allSettled([...openingListeners].map(async (listener) => listener(tab)));
  for (const result of results) if (result.status === 'rejected') console.error('새 탭 준비에 실패했습니다', result.reason);
}

/** 등록된 갱신 리스너를 모두 부르고 끝날 때까지 기다립니다. 하나가 실패해도 나머지는 계속합니다. */
async function notifyTabRefreshed(tabId: string, onError: (error: unknown) => void): Promise<void> {
  const results = await Promise.allSettled(
    [...refreshListeners].map(async (listener) => {
      await listener(tabId);
    }),
  );
  for (const result of results) if (result.status === 'rejected') onError(result.reason);
}

/** 새 탭 id 를 만듭니다. 같은 파일을 두 번 열어도 서로 다릅니다. */
function nextTabId(): string {
  tabSeq += 1;
  return `tab-${tabSeq}`;
}

/** 경로에서 파일 이름만 떼어 냅니다. macOS(`/`)와 Windows(`\`) 구분자를 모두 처리합니다. */
export function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/**
 * 오류 값의 원문 메시지(개발자용)를 돌려줍니다. `{ code, message }` 모양이면 message 입니다.
 * 사용자에게 보일 문구는 `src/chrome/error-messages.ts` 의 `errorText`·`describeError` 를 씁니다.
 */
export function errorMessage(error: unknown): string {
  return toIpcError(error).message;
}

/** 보기 상태에서 저장 시각을 뺍니다(뷰어에 넘기거나 같은 자리인지 견줄 때). */
function withoutSavedAt(view: SavedView): SavedView {
  const { page, pageOffset, zoomMode, zoom } = view;
  return { page, pageOffset, zoomMode, zoom };
}

/**
 * 기억한 자리를 고릅니다. PDF에 기록된 자리(`fileView`)와 앱 데이터의 자리 중 최근 것을 쓰고, 둘 다 없으면 null 입니다.
 * 앱 데이터에 저장 시각이 없으면(옛 기록) 마지막으로 연 시각으로 봅니다. 배율은 PC마다 다르므로 언제나 앱 데이터의 값입니다.
 */
function rememberedView(recent: RecentFile | undefined, fileView: StateView | null, zoomMode: ViewSettings['zoomMode']): SavedView | null {
  const local = recent?.view ? withoutSavedAt(recent.view) : null;
  const localAt = recent?.view?.savedAt ?? recent?.lastOpened ?? 0;
  if (!fileView || (local && localAt >= fileView.savedAt)) return local;
  return { ...(local ?? defaultInitialView(zoomMode)), page: fileView.page, pageOffset: fileView.pageOffset };
}

/** 키 하나를 뺀 새 객체를 돌려줍니다. */
function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** 예약된 보기 저장을 취소합니다. */
function cancelScheduledSave(tabId: string): void {
  const timer = saveTimers.get(tabId);
  if (timer !== undefined) {
    clearTimeout(timer);
    saveTimers.delete(tabId);
  }
}

/** 자동 저장·PDF 안의 읽던 자리·창 간 이동에 쓸 기본 화면의 보기 상태를 읽습니다. 뷰어가 아직 없거나 실패하면 null 입니다. */
export function readViewerView(tabId: string): SavedView | null {
  try {
    return getViewer(tabId, 'primary')?.getSavedView() ?? null;
  } catch (error) {
    console.warn('보기 상태를 읽지 못했습니다', error);
    return null;
  }
}

export const useDocsStore = create<DocsState>()((set, get) => {
  /**
   * 문서를 열었거나 탭이 가리키는 파일이 바뀌었을 때(다른 이름으로 저장, 쪽 편집 뒤 새 파일) 최근 파일에 기록하고,
   * 다른 창에 알린 뒤 목록을 다시 읽습니다.
   * 새 경로의 보기 위치 저장도 이 기록이 끝난 뒤에 나가도록 같은 순서 보장을 씁니다.
   */
  async function recordRecent({ path, pageCount }: DocumentInfo): Promise<void> {
    const touched = getBackend().touchRecent(path, pageCount);
    recentTouches.set(
      path,
      touched.then(
        () => undefined,
        () => undefined,
      ),
    );
    try {
      await touched;
      announceSharedChange('recents');
      await get().loadRecent();
    } catch (error) {
      get().pushNotice('최근 파일 목록에 기록하지 못했습니다.', error);
    }
  }

  /**
   * 보기 상태를 백엔드에 저장하고 최근 파일 목록의 값도 맞춰 둡니다.
   * 저장 시각(`savedAt`)을 붙여 보내고, 직전에 저장한 자리·배율과 같으면 보내지 않습니다.
   */
  async function persistView(path: string, view: SavedView): Promise<void> {
    const key = JSON.stringify(withoutSavedAt(view));
    if (lastSavedViews.get(path) === key) return;
    const stamped: SavedView = { ...view, savedAt: Date.now() };
    // 문서를 연 직후라면 최근 목록 기록이 끝난 뒤에 저장해야 백엔드가 받아들입니다.
    await recentTouches.get(path);
    try {
      await getBackend().saveView(path, stamped);
      lastSavedViews.set(path, key);
      set((state) => ({
        recentFiles: state.recentFiles.map((recent) => (recent.path === path ? { ...recent, view: stamped } : recent)),
      }));
    } catch (error) {
      get().pushNotice('읽던 위치를 저장하지 못했습니다.', error);
    }
  }

  /**
   * 닫기 전 확인 가드를 묻습니다. 가드가 오류를 내면 알림을 남기고 false(닫지 않음)로 봅니다.
   * 저장하지 않은 변경을 지킬 기회를 남기기 위해, 확인하지 못했을 때는 닫지 않는 쪽을 고릅니다.
   */
  async function passesCloseGuards(tabs: readonly DocTab[]): Promise<boolean> {
    // 직전에 가드가 오류를 냈으면 먼저 탈출구를 묻습니다. 가드 버그로 영영 닫지 못하는 일을 막기 위해서입니다.
    if (lastGuardError) {
      const ask = getCloseGuardFallback();
      let choice: 'retry' | 'discard' | 'cancel' = 'discard';
      try {
        if (ask) choice = await ask(tabs, lastGuardError.error);
      } catch (error) {
        // 묻는 것조차 실패하면 닫습니다(묻지 못하는 상태로 창이 남지 않게).
        console.error('닫기 탈출구를 띄우지 못했습니다', error);
      }
      if (choice === 'cancel') return false;
      if (choice === 'discard') {
        lastGuardError = null;
        return true;
      }
    }
    try {
      const passed = await runCloseGuards(tabs);
      lastGuardError = null;
      return passed;
    } catch (error) {
      lastGuardError = { error };
      get().pushNotice('닫기 전 확인에 실패해 닫지 않았습니다. 다시 닫으면 저장하지 않고 닫을 수 있습니다.', error);
      return false;
    }
  }

  /** 탭과 딸린 상태를 목록에서 뺍니다. 활성 탭이었으면 그 자리의 탭(없으면 앞 탭)을 활성화합니다. */
  function removeTab(tabId: string): void {
    closeSplit(tabId);
    cancelScheduledSave(tabId);
    dirtySources.delete(tabId);
    set((state) => {
      const index = state.tabs.findIndex((tab) => tab.id === tabId);
      const remaining = state.tabs.filter((tab) => tab.id !== tabId);
      const movingTabs = new Set(state.movingTabs);
      movingTabs.delete(tabId);
      return {
        tabs: remaining,
        activeTabId: state.activeTabId === tabId ? ((remaining[index] ?? remaining[index - 1])?.id ?? null) : state.activeTabId,
        resumeTabId: state.resumeTabId === tabId ? null : state.resumeTabId,
        initialViews: omitKey(state.initialViews, tabId),
        outlines: omitKey(state.outlines, tabId),
        movingTabs,
      };
    });
  }

  /**
   * 창 닫기를 준비합니다(`prepareWindowClose` 본문). 옮기는 중인 탭이 상한까지 정해지지 않았으면 그 탭의 세션은
   * 누구의 것인지 모르므로 닫지 않습니다(닫으면 받은 창의 저장하지 않은 변경이 사라짐).
   */
  async function closeAllTabs(): Promise<boolean> {
    if (get().movingTabs.size > 0) await whenMovesSettled();
    if (!(await passesCloseGuards(get().tabs))) return false;
    try {
      // 쪽 안 세로 위치만 바뀐 경우처럼 자동 저장이 걸리지 않은 위치도 여기서 getSavedView 로 저장됩니다.
      await get().flushViews();
    } catch (error) {
      // 저장 실패로 창 닫기를 막지 않습니다.
      get().pushNotice('읽던 위치를 저장하지 못했습니다.', error);
    }
    if (get().tabs.length > 0) announceSharedChange('recents');
    // 닫기로 확정됐으므로(저장할 탭은 가드에서 저장했고, 나머지는 사용자가 버리기로 함) 문서 세션을 닫아
    // 미저장 연산의 저널을 지웁니다. 닫지 않고 앱이 끝나면 저널이 남아 다음에 열 때 복구를 묻습니다.
    const own = get().tabs.filter((tab) => !get().movingTabs.has(tab.id));
    await Promise.all(own.map((tab) => releaseDocument(tab.doc)));
    return true;
  }

  /** 백엔드의 문서 세션을 닫습니다. 실패하면 알림으로 알립니다. */
  async function releaseDocument(info: DocumentInfo): Promise<void> {
    try {
      await getBackend().closeDocument(info.docId);
    } catch (error) {
      get().pushNotice(`문서를 닫는 중 문제가 생겼습니다: ${fileNameOf(info.path)}`, error);
    }
  }

  return {
    tabs: [],
    activeTabId: null,
    resumeTabId: null,
    initialViews: {},
    opening: [],
    recentFiles: [],
    recentReady: false,
    notices: [],
    outlines: {},
    movingTabs: new Set(),

    openPath: async (path, options = {}) => {
      const existing = get().tabs.find((tab) => tab.doc.path === path);
      if (existing) {
        get().activateTab(existing.id);
        return existing.id;
      }
      if (get().opening.includes(path)) return null;

      set((state) => ({ opening: [...state.opening, path] }));
      const backend = getBackend();
      try {
        let info: DocumentInfo;
        try {
          info = await backend.openDocument(path);
        } catch (error) {
          // 이미 열린 파일이면 셸이 그 창을 앞으로 가져오고 `activateDoc` 으로 탭을 보이게 하므로 여기서는 할 일이 없습니다.
          if (toIpcError(error).code === 'already-open') return null;
          get().pushNotice(`파일을 열 수 없습니다: ${fileNameOf(path)}`, error, {
            situation: options.fromRecent ? 'open-recent' : 'open',
          });
          return null;
        }

        // 백엔드가 경로를 정규화해 돌려줄 수 있으므로 응답 경로로도 중복을 확인합니다.
        const duplicate = get().tabs.find((tab) => tab.doc.path === info.path);
        if (duplicate) {
          await releaseDocument(info);
          get().activateTab(duplicate.id);
          return duplicate.id;
        }

        let pageSizes: PageSize[];
        try {
          pageSizes = await backend.pageSizes(info.docId);
        } catch (error) {
          get().pushNotice(`쪽 정보를 읽을 수 없습니다: ${fileNameOf(info.path)}`, error);
          await releaseDocument(info);
          return null;
        }

        // 뷰어는 처음 마운트할 때 initialView 를 한 번만 읽으므로, 최근 목록을 아직 못 읽었으면 탭을 만들기 전에 읽습니다.
        if (options.initialView === undefined && !recentLoaded) await get().loadRecent();

        const tab: DocTab = {
          id: nextTabId(),
          doc: info,
          title: fileNameOf(info.path),
          pageSizes,
          dirty: false,
        };
        // 설정의 '열 때 갈 곳'이 첫 쪽이면 기억한 위치를 무시하고, 기억한 위치가 없으면 설정의 확대 방식으로 엽니다.
        const viewSettings = useSettingsStore.getState().settings.view;
        const recent = get().recentFiles.find((item) => item.path === info.path || item.path === path);
        const remembered =
          viewSettings.openAt === 'first'
            ? null
            : options.initialView !== undefined
              ? options.initialView
              : rememberedView(recent, info.docState?.view ?? null, viewSettings.zoomMode);
        // PDF에 기록된 자리가 앱 데이터보다 최근일 수 있으므로, 이번에 연 뒤의 첫 저장은 같은 자리라도 보냅니다.
        lastSavedViews.delete(info.path);
        const initialView: SavedView = remembered ?? defaultInitialView(viewSettings.zoomMode);
        // 책마다 기억한 보기 설정(보기 방식·여백 잘라 보기)을 뷰어가 붙기 전에 읽어 둡니다(처음 그린 뒤 배치가 바뀌지 않게).
        await notifyTabOpening(tab);

        const previous = get().activeTabId;
        if (previous) void get().saveTabView(previous);
        set((state) => ({
          tabs: [...state.tabs, tab],
          activeTabId: tab.id,
          resumeTabId: null,
          initialViews: { ...state.initialViews, [tab.id]: initialView },
        }));

        await recordRecent(info);
        return tab.id;
      } finally {
        set((state) => ({ opening: state.opening.filter((item) => item !== path) }));
      }
    },

    openPaths: async (paths) => {
      for (const path of paths) {
        await get().openPath(path);
      }
    },

    pickAndOpen: async () => {
      let paths: string[];
      try {
        paths = await getBackend().pickPdfFiles();
      } catch (error) {
        get().pushNotice('열기 대화상자를 띄우지 못했습니다.', error);
        return;
      }
      await get().openPaths(paths);
    },

    closeTab: async (tabId) => {
      const target = get().tabs.find((tab) => tab.id === tabId);
      if (!target || get().movingTabs.has(tabId)) return false;
      // 가드가 있을 때만 기다립니다. 없으면 같은 틱에서 탭을 빼 키보드 포커스 이동이 끊기지 않게 합니다.
      if (hasCloseGuards() && !(await passesCloseGuards([target]))) return false;

      // 확인을 기다리는 사이 목록이 바뀌었을 수 있어 다시 읽습니다.
      const tab = get().tabs.find((item) => item.id === tabId);
      if (!tab || get().movingTabs.has(tabId)) return false;

      // 뷰어가 사라지기 전에 보기 상태를 먼저 읽어 둡니다.
      const view = readViewerView(tabId);
      removeTab(tabId);

      if (view) {
        await persistView(tab.doc.path, view);
        // 다른 창이 이 파일을 이어서 열 때 옛 자리로 가지 않게, 읽던 자리가 바뀌었음을 알립니다.
        announceSharedChange('recents');
      }
      await releaseDocument(tab.doc);
      return true;
    },

    moveTab: (tabId, toIndex) => {
      const { tabs } = get();
      const from = tabs.findIndex((tab) => tab.id === tabId);
      const to = Math.max(0, Math.min(tabs.length - 1, toIndex));
      const tab = tabs[from];
      if (!tab || from === to) return;
      set({ tabs: tabs.toSpliced(from, 1).toSpliced(to, 0, tab) });
    },

    setTabMoving: (tabId, moving) => {
      if (get().movingTabs.has(tabId) === moving) return;
      set((state) => {
        const movingTabs = new Set(state.movingTabs);
        if (moving) movingTabs.add(tabId);
        else movingTabs.delete(tabId);
        return { movingTabs };
      });
    },

    adoptTab: (transfer, index) => {
      if (windowClosing) throw new Error('창을 닫는 중이라 탭을 받을 수 없습니다');
      if (get().tabs.some((tab) => tab.doc.docId === transfer.doc.docId)) throw new Error('이미 이 창에 있는 문서입니다');
      const tab: DocTab = {
        id: nextTabId(),
        // 복구할 연산은 보낸 창이 이미 처리했으므로 비워 복구를 다시 묻지 않게 합니다.
        doc: { ...transfer.doc, recoverableOps: 0 },
        title: transfer.title,
        pageSizes: transfer.pageSizes,
        dirty: transfer.dirtySources.length > 0,
      };
      for (const listener of adoptingListeners) listener(tab.id, tab.doc.docId, transfer.stores);
      dirtySources.set(tab.id, new Set(transfer.dirtySources));
      // 이 창에서 읽은 적이 있는 파일이면 그동안 다른 창이 자리를 바꿨으므로, 첫 저장은 같은 자리라도 보냅니다.
      lastSavedViews.delete(tab.doc.path);

      const { activeTabId, tabs } = get();
      const activate = transfer.activate || tabs.length === 0;
      if (activate && activeTabId) void get().saveTabView(activeTabId);
      set((state) => ({
        tabs: state.tabs.toSpliced(index ?? state.tabs.length, 0, tab),
        initialViews: { ...state.initialViews, [tab.id]: transfer.view },
        movingTabs: new Set(state.movingTabs).add(tab.id),
        ...(activate ? { activeTabId: tab.id, resumeTabId: null } : {}),
      }));
      return tab.id;
    },

    releaseTab: (tabId) => {
      if (get().tabs.some((tab) => tab.id === tabId)) removeTab(tabId);
    },

    activateTab: (tabId) => {
      const { activeTabId, tabs } = get();
      if (activeTabId === tabId || !tabs.some((tab) => tab.id === tabId)) return;
      // 떠나는 탭이 숨겨지기 전에 위치를 읽어 저장합니다.
      if (activeTabId) void get().saveTabView(activeTabId);
      set({ activeTabId: tabId, resumeTabId: null });
    },

    activateDoc: (docId) => {
      const tab = get().tabs.find((item) => item.doc.docId === docId);
      if (tab) get().activateTab(tab.id);
    },

    showStart: () => {
      const { activeTabId } = get();
      if (!activeTabId) return;
      // 뷰어가 숨겨지기 전에 위치를 읽어 저장합니다.
      void get().saveTabView(activeTabId);
      set({ activeTabId: null, resumeTabId: activeTabId });
    },

    leaveStart: () => {
      const { tabs, resumeTabId } = get();
      if (!isStartCovering(get())) return;
      const target = tabs.find((tab) => tab.id === resumeTabId) ?? tabs[tabs.length - 1];
      if (target) get().activateTab(target.id);
    },

    activateRelativeTab: (delta) => {
      const { tabs, activeTabId } = get();
      if (isStartCovering(get())) return get().leaveStart();
      if (tabs.length < 2) return;
      const index = tabs.findIndex((tab) => tab.id === activeTabId);
      const next = tabs[(index + delta + tabs.length) % tabs.length];
      if (next) get().activateTab(next.id);
    },

    setTabDirty: (tabId, dirty, source = 'annots') => {
      const tab = get().tabs.find((item) => item.id === tabId);
      if (!tab) return;
      const sources = dirtySources.get(tabId) ?? new Set<DirtySource>();
      dirtySources.set(tabId, sources);
      if (dirty) sources.add(source);
      else sources.delete(source);
      const merged = sources.size > 0;
      if (tab.dirty === merged) return;
      set((state) => ({ tabs: state.tabs.map((item) => (item.id === tabId ? { ...item, dirty: merged } : item)) }));
    },

    refreshTab: async (tabId, info) => {
      // 쪽 편집은 이미 적용됐으므로 쪽 크기를 다시 읽는 중에도 옛 참고 화면을 남기지 않습니다.
      closeSplit(tabId);
      if (!get().tabs.some((tab) => tab.id === tabId)) return false;
      let pageSizes: PageSize[];
      try {
        pageSizes = await getBackend().pageSizes(info.docId);
      } catch (error) {
        get().pushNotice(`쪽 정보를 다시 읽지 못했습니다: ${fileNameOf(info.path)}`, error);
        return false;
      }
      // 기다리는 사이 탭이 닫혔으면 버립니다.
      const tab = get().tabs.find((item) => item.id === tabId);
      if (!tab) return false;
      // 쪽 크기·문서 정보·제목을 한 번에 바꿔, 쪽 수와 쪽 크기 목록이 어긋난 중간 상태가 보이지 않게 합니다.
      // 쪽 순서가 바뀌었을 수 있으므로 목차도 버리고, 읽어 둔 적이 있으면 바로 다시 읽습니다.
      const recentChanged = tab.doc.path !== info.path || tab.doc.pageCount !== info.pageCount;
      const hadOutline = get().outlines[tabId] !== undefined;
      set((state) => ({
        tabs: state.tabs.map((item) =>
          item.id === tabId ? { ...item, doc: info, title: fileNameOf(info.path), pageSizes } : item,
        ),
        outlines: omitKey(state.outlines, tabId),
      }));
      if (hadOutline) void get().loadOutline(tabId);
      // 주석·검색 등 쪽 번호에 기대는 상태를 다시 만들게 알립니다(낡은 주석이 보이지 않게 최근 파일 기록보다 먼저).
      await notifyTabRefreshed(tabId, (error) => get().pushNotice('쪽 편집 뒤 화면을 새로 고치지 못했습니다.', error));
      // 쪽 수만 바뀌어도 기록합니다(시작 화면의 진행률이 옛 쪽 수로 계산되지 않게).
      if (recentChanged) await recordRecent(info);
      return true;
    },

    replaceTabDoc: async (tabId, doc) => {
      const tab = get().tabs.find((item) => item.id === tabId);
      if (!tab) return;
      const pathChanged = tab.doc.path !== doc.path;
      set((state) => ({
        tabs: state.tabs.map((item) => (item.id === tabId ? { ...item, doc, title: fileNameOf(doc.path) } : item)),
      }));
      if (pathChanged) await recordRecent(doc);
    },

    saveTabView: async (tabId) => {
      cancelScheduledSave(tabId);
      const tab = get().tabs.find((item) => item.id === tabId);
      if (!tab) return;
      const view = readViewerView(tabId);
      if (view) await persistView(tab.doc.path, view);
    },

    scheduleViewSave: (tabId) => {
      cancelScheduledSave(tabId);
      saveTimers.set(
        tabId,
        setTimeout(() => {
          saveTimers.delete(tabId);
          void get().saveTabView(tabId);
        }, VIEW_SAVE_DELAY_MS),
      );
    },

    flushViews: async () => {
      // saveTabView 는 실패를 알림으로 바꾸고 거부하지 않으므로 모두 끝날 때까지 기다리기만 합니다.
      await Promise.all(get().tabs.map((tab) => get().saveTabView(tab.id)));
    },

    prepareWindowClose: async () => {
      windowClosing = true;
      let ready = false;
      try {
        ready = await closeAllTabs();
        return ready;
      } finally {
        if (!ready) windowClosing = false;
      }
    },

    loadRecent: async () => {
      try {
        const recentFiles = await getBackend().recentFiles();
        recentLoaded = true;
        set({ recentFiles, recentReady: true });
      } catch (error) {
        set({ recentReady: true });
        get().pushNotice('최근 파일 목록을 읽지 못했습니다.', error);
      }
    },

    setRecentPinned: async (path, pinned) => {
      try {
        await getBackend().setRecentPinned(path, pinned);
      } catch (error) {
        get().pushNotice(pinned ? '즐겨찾기에 추가하지 못했습니다.' : '즐겨찾기를 해제하지 못했습니다.', error);
        return;
      }
      announceSharedChange('recents');
      await get().loadRecent();
    },

    removeRecent: async (path) => {
      try {
        await getBackend().removeRecent(path);
      } catch (error) {
        get().pushNotice(`목록에서 제거하지 못했습니다: ${fileNameOf(path)}`, error);
        return;
      }
      announceSharedChange('recents');
      await get().loadRecent();
    },

    revealRecent: async (path) => {
      try {
        await getBackend().revealRecent(path);
      } catch (error) {
        get().pushNotice(`파일 위치를 열지 못했습니다: ${fileNameOf(path)}`, error);
      }
    },

    loadOutline: async (tabId) => {
      const tab = get().tabs.find((item) => item.id === tabId);
      if (!tab || get().outlines[tabId]) return;
      // 이 읽기의 표식입니다. 기다리는 사이 다시 읽기(쪽 편집 뒤)가 시작되면 늦게 온 이 결과는 버립니다.
      const marker: OutlineState = { status: 'loading' };
      set((state) => ({ outlines: { ...state.outlines, [tabId]: marker } }));
      let next: OutlineState;
      try {
        next = { status: 'ready', nodes: await getBackend().outline(tab.doc.docId) };
      } catch (error) {
        next = { status: 'error', message: errorMessage(error) };
      }
      // 기다리는 사이 탭이 닫혔거나 다시 읽기가 시작됐으면 결과를 버립니다.
      if (get().outlines[tabId] !== marker) return;
      set((state) => ({ outlines: { ...state.outlines, [tabId]: next } }));
    },

    pushNotice: (message, cause, context = {}) => {
      const error = cause === undefined ? undefined : toIpcError(cause);
      // 취소는 사용자가 한 일이므로 오류로 알리지 않습니다.
      if (error?.code === 'cancelled') return;
      // 원인이 있으면 늘 오류입니다. 안내는 한 일을 알리는 것이라 콘솔에 오류로 남기지 않습니다.
      const info = context.tone === 'info' && !error;
      if (!info) console.error(message, cause);
      const { key } = context;
      let added: number | null = null;
      let replaced: number[] = [];
      set((state) => {
        // key 가 있으면 같은 일의 앞 알림을 바꿔 끼웁니다(켜고 끄기를 거듭해도 쌓이지 않게).
        const kept = key === undefined ? state.notices : state.notices.filter((notice) => notice.key !== key);
        // key 가 없으면 같은 내용이 이미 떠 있을 때 다시 쌓지 않습니다(반복 저장 실패 등).
        if (key === undefined && kept.some((notice) => notice.message === message && notice.detail === error?.message)) return state;
        replaced = state.notices.filter((notice) => !kept.includes(notice)).map((notice) => notice.id);
        noticeSeq += 1;
        added = noticeSeq;
        const notice: Notice = { id: noticeSeq, message };
        if (error) {
          notice.code = error.code;
          notice.situation = context.situation ?? 'general';
          notice.detail = error.message;
        }
        if (context.tabId !== undefined) notice.tabId = context.tabId;
        if (info) notice.tone = 'info';
        if (key !== undefined) notice.key = key;
        return { notices: [...kept, notice].slice(-MAX_NOTICES) };
      });
      // 바꿔 끼운 알림의 자동 닫힘 타이머를 정리합니다(새 알림을 엉뚱한 때에 닫지 않게).
      for (const id of replaced) {
        const timer = noticeTimers.get(id);
        if (timer === undefined) continue;
        clearTimeout(timer);
        noticeTimers.delete(id);
      }
      if (info && added !== null) {
        const id: number = added;
        noticeTimers.set(
          id,
          setTimeout(() => get().dismissNotice(id), INFO_NOTICE_MS),
        );
      }
    },

    dismissNotice: (id) => {
      const timer = noticeTimers.get(id);
      if (timer !== undefined) {
        clearTimeout(timer);
        noticeTimers.delete(id);
      }
      set((state) => ({ notices: state.notices.filter((notice) => notice.id !== id) }));
    },
  };
});

/** 스토어와 모듈 상태(타이머, 저장 기록)를 처음으로 되돌립니다(테스트용). */
export function resetDocsStore(): void {
  for (const tab of useDocsStore.getState().tabs) closeSplit(tab.id);
  for (const timer of saveTimers.values()) clearTimeout(timer);
  for (const timer of noticeTimers.values()) clearTimeout(timer);
  noticeTimers.clear();
  saveTimers.clear();
  lastSavedViews.clear();
  dirtySources.clear();
  recentTouches.clear();
  recentLoaded = false;
  lastGuardError = null;
  windowClosing = false;
  useDocsStore.setState(useDocsStore.getInitialState(), true);
}

/** 시작 화면이 열린 문서를 덮고 있는지 확인합니다(탭은 있는데 활성 탭이 없음). */
export function isStartCovering(state: Pick<DocsState, 'tabs' | 'activeTabId'>): boolean {
  return state.activeTabId === null && state.tabs.length > 0;
}

/** 탭의 저장 안 된 변경이 있는 출처입니다(다른 창에 넘길 때). */
export function dirtySourcesOf(tabId: string): DirtySource[] {
  return [...(dirtySources.get(tabId) ?? [])];
}

/** 활성 탭을 돌려줍니다. 없으면 null 입니다. */
export function selectActiveTab(state: Pick<DocsState, 'tabs' | 'activeTabId'>): DocTab | null {
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? null;
}
