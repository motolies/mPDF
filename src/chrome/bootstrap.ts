// 앱이 시작될 때 한 번 연결하는 것들입니다.
// - 테마를 문서에 반영, 최근 파일 읽기, 시작 시 넘어온 파일 열기, 실행 중 열기 요청(파일 연결·끌어다 놓기) 구독
// - 창 닫기 요청(Backend.onCloseRequested)에서 닫기 전 확인 후 모든 탭의 보기 위치 저장
// - 창을 숨기거나 내리기 직전에도 보기 위치 저장(보조)
// - 앱 명령 표에 기본 명령(close-tab, settings, print, overview, focus-mode, reading-fullscreen, check-update, new-window, detach-tab, merge-windows, layout-*, crop-margins) 등록,
//   앱 메뉴 명령(Backend.onMenuCommand) 구독
// - 뷰어 몫의 전역 단축키 등록, 보기 단축키(보기 방식·책갈피·맞춤·회전·잘라 보기·돋보기 등)·앱 동작 단축키 등록,
//   웹뷰 기본 우클릭 메뉴 차단
// - 쪽 넘김 키(←/→/↑/↓·PageUp/PageDown·Space·Home/End)를 포커스 위치와 무관하게 받는 전역 단축키 등록
// - 포커스가 들어올 때의 입력 종류(포인터·키보드) 기록, 대화상자가 닫힌 뒤 포커스를 문서로 돌려주기
// - 설정의 도구 유지·기본 도구 값과 주석 스토어 연결
// - 다른 창의 신호(함께 쓰는 값의 변경, 이 창의 문서를 보이라는 요청) 받기
// - 탭 이동(다른 창이 보낸 탭 받기, 보낸 탭의 결과, 모든 창 합치기 요청) 연결
// - 업데이트 상태 읽기와 상태 변화(Backend.onUpdateChanged) 구독
// - 창 제목을 활성 문서 이름·저장 안 됨 표시에 맞추기, 창 폭(사이드바 겹침 판단)·OS 쪽 전체 화면 상태 따라가기
import { useEffect } from 'react';

import { getBackend, type Backend } from '../ipc';
import { NARROW_WINDOW_QUERY, selectActiveTab, useDocsStore, useSearchStore, useUiStore, useUpdateStore } from '../store';
import { getViewer } from '../viewer';
import { registerAnnotCommands, registerAnnotShortcuts } from './annot-commands';
import { bindReadingFullscreenSync, registerAppActionCommands, registerAppActionShortcuts, registerStartScreenKeys } from './app-actions';
import { registerAnnotCloseHandling } from './close-flow';
import { registerCommand, runCommand } from './commands';
import { bindDialogFocusReturn, returnFocusToDocument, trackFocusOrigin } from './focus-document';
import { registerNavigationKeys } from './nav-keys';
import { bindAnnotationSettings } from './settings-sync';
import { connectOtherWindows } from './shared-sync';
import { useShortcut } from './shortcuts';
import { connectTabTransfers } from './tab-transfer';
import { bindThemeToDocument } from './theme';
import { evictThumbnails } from './thumbnail-loader';
import {
  FIT_WIDTH_SHORTCUT,
  bindMagnifierHold,
  blockNativeContextMenu,
  registerLayoutCommands,
  registerSidebarOverlayKeys,
  registerViewShortcuts,
} from './view-commands';

/** 시작 시 넘어온 파일은 한 번만 받습니다(StrictMode 의 이중 실행에서도). */
let pendingFilesTaken = false;
/**
 * 창 닫기 처리기는 앱 수명 동안 한 번만 등록하고 해제하지 않습니다.
 * 계약상 처리기는 하나뿐이라, StrictMode 의 등록·해제·재등록 사이에 늦게 온 해제가 새 등록을 지우지 않게 하려는 것입니다.
 */
let closeHandlerRegistered = false;
/** 메뉴 명령도 같은 이유로 앱 수명 동안 한 번만 구독합니다(두 구독이 겹치면 명령이 두 번 실행됨). */
let menuSubscribed = false;
/** 탭 이동도 앱 수명 동안 한 번만 연결합니다(두 번 연결하면 같은 요청에 두 번 답함). */
let transfersConnected = false;

/** 앱 최상위에서 한 번 부르는 시작 훅입니다. */
export function useAppBootstrap(): void {
  useEffect(() => trackFocusOrigin(), []);
  useEffect(() => bindDialogFocusReturn(), []);
  useEffect(() => bindThemeToDocument(), []);
  useEffect(() => registerAppCommands(), []);
  useEffect(() => registerAnnotCommands(), []);
  useEffect(() => registerAppActionCommands(), []);
  useEffect(() => registerLayoutCommands(), []);
  useEffect(() => bindAnnotationSettings(), []);
  useEffect(() => registerAnnotCloseHandling(), []);
  useEffect(() => connectBackendEvents(), []);
  useEffect(() => connectOtherWindows(), []);
  useEffect(() => connectUpdates(), []);
  useEffect(() => connectWindowLifecycle(), []);
  useEffect(() => blockNativeContextMenu(), []);
  useEffect(() => bindDocumentTitle(), []);
  useEffect(() => bindNarrowWindow(), []);
  useEffect(() => bindReadingFullscreenSync(), []);
  useEffect(() => bindMagnifierHold(), []);
  // 전체 화면에서 Esc의 기본 동작을 막는 처리는 우선순위가 가장 낮아 먼저 등록합니다.
  useEffect(() => registerAppActionShortcuts(), []);
  useEffect(() => registerViewShortcuts(), []);
  // 쪽 넘김 키는 다른 단축키와 겹치지 않지만, 처리하지 않으면 다음 단축키로 넘기므로 낮은 쪽에 둡니다.
  useEffect(() => registerNavigationKeys(), []);
  // 나중에 등록한 단축키가 먼저 검사됩니다. 주석 단축키를 먼저 등록해, 검색이 열려 있을 때는 검색 닫기 Esc 가 이기게 합니다.
  useEffect(() => registerAnnotShortcuts(), []);
  // 겹쳐 띄운 사이드바의 Esc 는 주석 Esc 보다 먼저, 검색 닫기 Esc 보다는 나중에 듭니다.
  useEffect(() => registerSidebarOverlayKeys(), []);
  useGlobalShortcuts();
  // 시작 화면이 문서를 덮고 있을 때의 Esc 는 모든 Esc 보다 먼저 듭니다.
  useEffect(() => registerStartScreenKeys(), []);
}

/**
 * 창 제목을 활성 문서의 이름과 저장 안 됨 표시에 맞춥니다(탭 줄을 숨겼을 때 그 자리를 대신함). 해제 함수를 돌려줍니다.
 * 같은 값이면 다시 보내지 않고, 열린 문서가 없으면 기본 제목으로 되돌립니다. 바꾸지 못해도 화면 동작은 그대로입니다.
 */
export function bindDocumentTitle(backend: Pick<Backend, 'setDocumentTitle'> = getBackend()): () => void {
  let last: string | null = null;
  const sync = () => {
    const tab = selectActiveTab(useDocsStore.getState());
    const key = tab ? `${tab.dirty ? '*' : ' '}${tab.title}` : '';
    if (key === last) return;
    last = key;
    backend.setDocumentTitle(tab?.title ?? null, tab?.dirty ?? false).catch((error: unknown) => {
      console.warn('창 제목을 바꾸지 못했습니다', error);
    });
  };
  sync();
  return useDocsStore.subscribe(sync);
}

/** 창 폭이 사이드바 겹침 기준보다 좁은지 따라갑니다. 해제 함수를 돌려줍니다. */
function bindNarrowWindow(): () => void {
  if (typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(NARROW_WINDOW_QUERY);
  const onChange = () => useUiStore.getState().setNarrowWindow(query.matches);
  onChange();
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

/**
 * 최근 파일을 읽은 뒤 시작 시 넘어온 파일을 열고(기억된 위치 복원에 최근 목록이 필요), 실행 중 열기 요청을 구독합니다.
 * 반환값은 구독 해제 함수입니다.
 */
function connectBackendEvents(): () => void {
  const backend = getBackend();
  const docs = useDocsStore.getState();

  const ready = docs.loadRecent();
  if (!pendingFilesTaken) {
    pendingFilesTaken = true;
    void ready
      .then(() => backend.takePendingFiles())
      .then(
        (paths) => useDocsStore.getState().openPaths(paths),
        (error: unknown) => useDocsStore.getState().pushNotice('시작할 때 넘어온 파일을 받지 못했습니다.', error),
      );
  }

  if (!closeHandlerRegistered) {
    closeHandlerRegistered = true;
    void registerWindowCloseHandler(backend);
  }
  if (!menuSubscribed) {
    menuSubscribed = true;
    void subscribeMenuCommands(backend);
  }
  if (!transfersConnected) {
    transfersConnected = true;
    void connectTabTransfers(backend);
  }

  let disposed = false;
  let unsubscribe: (() => void) | null = null;
  backend
    .onOpenRequest((paths) => void useDocsStore.getState().openPaths(paths))
    .then(
      (off) => {
        // 구독이 끝나기 전에 정리됐으면(StrictMode 등) 바로 끊습니다.
        if (disposed) off();
        else unsubscribe = off;
      },
      (error: unknown) => useDocsStore.getState().pushNotice('파일 열기 요청을 받을 수 없습니다.', error),
    );

  // 닫힌 문서·쪽 편집한 문서의 썸네일 캐시를 비우고, 열린 문서가 없어지면 쪽 개요를 닫습니다.
  const offTabs = useDocsStore.subscribe((state, previous) => {
    if (state.activeTabId === null && previous.activeTabId !== null) useUiStore.getState().setOverviewOpen(false);
    if (state.tabs === previous.tabs) return;
    const current = new Map(state.tabs.map((tab) => [tab.id, tab]));
    for (const tab of previous.tabs) {
      const next = current.get(tab.id);
      if (!next || next.pageSizes !== tab.pageSizes) evictThumbnails(tab.doc.docId);
    }
  });

  return () => {
    disposed = true;
    unsubscribe?.();
    offTabs();
  };
}

/**
 * 업데이트 상태의 변화를 구독한 뒤 지금 상태를 읽습니다(사이에 바뀐 상태를 놓치지 않는 순서). 해제 함수를 돌려줍니다.
 * 구독하지 못해도 문서를 읽는 데는 지장이 없으므로 경고만 남기고, 상태는 그대로 읽습니다.
 */
export function connectUpdates(backend: Pick<Backend, 'onUpdateChanged'> = getBackend()): () => void {
  let disposed = false;
  let unsubscribe: (() => void) | null = null;
  void backend
    .onUpdateChanged((info) => useUpdateStore.getState().receive(info))
    .then(
      (off) => {
        // 구독이 끝나기 전에 정리됐으면(StrictMode 등) 바로 끊습니다.
        if (disposed) off();
        else unsubscribe = off;
      },
      (error: unknown) => console.warn('업데이트 상태의 변화를 받을 수 없습니다', error),
    )
    .then(() => (disposed ? undefined : useUpdateStore.getState().load()));
  return () => {
    disposed = true;
    unsubscribe?.();
  };
}

/**
 * 앱 기본 명령을 명령 표에 등록합니다. 반환값은 해제 함수입니다.
 * - close-tab: 활성 탭을 닫습니다(닫기 전 확인 가드를 거침). 시작 화면이 문서를 덮고 있으면 보이지 않는 탭을 닫지 않고
 *   읽던 문서로 돌아갑니다. 열린 탭이 없으면 아무것도 하지 않습니다.
 */
export function registerAppCommands(): () => void {
  return registerCommand('close-tab', () => {
    const docs = useDocsStore.getState();
    if (docs.activeTabId) void docs.closeTab(docs.activeTabId);
    else docs.leaveStart();
  });
}

/** 앱 메뉴 명령을 구독해 명령 표로 보냅니다. 구독에 실패하면 알림으로 알리고, 화면 단축키는 그대로 동작합니다. */
export async function subscribeMenuCommands(backend: Backend = getBackend()): Promise<void> {
  try {
    await backend.onMenuCommand((command) => {
      runCommand(command, 'menu');
    });
  } catch (error) {
    useDocsStore.getState().pushNotice('앱 메뉴 명령을 받을 수 없습니다. 단축키는 화면에서 처리합니다.', error);
  }
}

/**
 * 창 닫기 요청 처리기를 백엔드에 등록합니다. 처리기는 닫기 전 확인 → 모든 탭 보기 위치 저장 → true 순서입니다.
 * 예상하지 못한 오류가 나도 알림만 남기고 true 를 돌려 창 닫기를 막지 않습니다(가드가 막은 경우는 false).
 * 닫힐 때 셸에 알릴 이 창의 탭 경로를 읽는 함수도 함께 넘깁니다.
 */
export async function registerWindowCloseHandler(backend: Backend = getBackend()): Promise<void> {
  try {
    await backend.onCloseRequested(
      async () => {
        try {
          return await useDocsStore.getState().prepareWindowClose();
        } catch (error) {
          useDocsStore.getState().pushNotice('창을 닫기 전 처리에 실패했습니다.', error);
          return true;
        }
      },
      () => useDocsStore.getState().tabs.map((tab) => tab.doc.path),
    );
  } catch (error) {
    useDocsStore.getState().pushNotice('창 닫기 신호를 받을 수 없어, 닫을 때 읽던 위치가 저장되지 않을 수 있습니다.', error);
  }
}

/**
 * 창이 숨겨지거나 내려지기 직전에 보기 위치를 저장합니다(창 닫기 처리기의 보조 수단). 반환값은 해제 함수입니다.
 */
function connectWindowLifecycle(): () => void {
  const flush = () => void useDocsStore.getState().flushViews();
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    window.removeEventListener('pagehide', flush);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

/** 활성 탭의 뷰어 핸들을 돌려줍니다. */
function activeViewer() {
  const tabId = useDocsStore.getState().activeTabId;
  return tabId ? getViewer(tabId) : null;
}

/** 문서가 열려 있는지 확인합니다(단축키 활성 조건). */
const hasActiveTab = () => useDocsStore.getState().activeTabId !== null;

/** 스펙 5.2 중 뷰어 몫의 단축키를 등록합니다. */
function useGlobalShortcuts(): void {
  useShortcut('Mod+O', () => void useDocsStore.getState().pickAndOpen(), {
    allowInInput: true,
    description: '열기',
  });
  // 쪽 개요가 문서를 덮고 있는 동안에는 검색 막대가 개요 밑에 가려지므로 열지 않습니다.
  useShortcut('Mod+F', () => useSearchStore.getState().openSearch(), {
    allowInInput: true,
    when: () => hasActiveTab() && !useUiStore.getState().overviewOpen,
    description: '검색',
  });
  // 메뉴가 없는 환경(Windows, 브라우저)의 경로입니다. macOS 에서는 보통 메뉴가 먼저 가져가 close-tab 명령으로 옵니다.
  // 두 경로가 한 입력에 함께 오면 명령 표가 한 번만 실행합니다.
  useShortcut('Mod+W', () => runCommand('close-tab', 'shortcut'), {
    // 열린 탭이 없으면 처리하지 않아 OS 기본 동작(창 닫기)에 맡깁니다.
    // 시작 화면이 문서를 덮고 있을 때는 탭이 있으므로 받습니다(창이 닫히지 않게).
    allowInInput: true,
    when: () => useDocsStore.getState().tabs.length > 0,
    description: '탭 닫기',
  });
  useShortcut(['Mod+=', 'Mod+Shift+=', 'Mod+Plus'], () => activeViewer()?.zoomIn(), {
    allowInInput: true,
    allowRepeat: true,
    when: hasActiveTab,
    description: '확대',
  });
  useShortcut(['Mod+-', 'Mod+Shift+-'], () => activeViewer()?.zoomOut(), {
    allowInInput: true,
    allowRepeat: true,
    when: hasActiveTab,
    description: '축소',
  });
  useShortcut(FIT_WIDTH_SHORTCUT, () => activeViewer()?.setZoomMode('fit-width'), {
    allowInInput: true,
    when: hasActiveTab,
    description: '폭 맞춤',
  });
  // 검색 막대 밖에서 Esc 로 닫으면, 포커스가 검색 막대에 있었거나 갈 곳이 없을 때 문서로 돌려줍니다.
  useShortcut(
    'Escape',
    () => {
      useSearchStore.getState().closeSearch();
      returnFocusToDocument(useDocsStore.getState().activeTabId, { within: '.searchbar' });
    },
    {
      allowInInput: true,
      when: () => useSearchStore.getState().open,
      description: '검색 닫기',
    },
  );
  useShortcut(['Ctrl+Tab', 'Mod+Shift+]'], () => useDocsStore.getState().activateRelativeTab(1), {
    allowInInput: true,
    allowRepeat: true,
    description: '다음 탭',
  });
  useShortcut(['Ctrl+Shift+Tab', 'Mod+Shift+['], () => useDocsStore.getState().activateRelativeTab(-1), {
    allowInInput: true,
    allowRepeat: true,
    description: '이전 탭',
  });
}
