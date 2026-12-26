// 도구 막대·메뉴·단축키가 함께 부르는 앱 동작입니다(M3): 설정 열기, 새 창, 시작 화면 켜고 끄기, 쪽 개요, 집중 모드, 전체 화면으로 읽기, 인쇄·나누기·합치기, 업데이트 확인.
// 메뉴 명령(settings, print, overview, focus-mode, reading-fullscreen, check-update)과 화면 단축키·도구 막대 단추가 같은 명령 표를 거칩니다.
// 쪽 개요가 떠 있는 동안에는 쪽 작업 화면이 'overview' 명령을 덮어 받아 적용하지 않은 편집을 확인합니다.
import { getBackend, type Backend } from '../ipc';
import { openMergeDialog, openSplitDialog, printDocument } from '../pages';
import { isStartCovering, isTabMoving, useDocsStore, useSearchStore, useUiStore, useUpdateStore } from '../store';
import { registerCommand, runCommand } from './commands';
import { isMenuOpen } from './nav-keys';
import { getShortcutManager, isMacPlatform, isModalOpen, type ShortcutManager } from './shortcuts';
import { detachTab, mergeAllWindows } from './tab-transfer';

/** 설정 단축키입니다(macOS 관례). */
export const SETTINGS_SHORTCUT = 'Mod+,';
/** 새 창 단축키입니다(셸 메뉴 가속기와 같은 키). */
export const NEW_WINDOW_SHORTCUT = 'Mod+N';
/** 인쇄 단축키입니다. */
export const PRINT_SHORTCUT = 'Mod+P';
/** 집중 모드 단축키입니다(Ctrl+Cmd+F 는 macOS 전체 화면이라 피함). */
export const FOCUS_SHORTCUT = 'Mod+Shift+F';
/** 쪽 개요 단축키입니다(셸 메뉴 가속기와 같은 키). */
export const OVERVIEW_SHORTCUT = 'Mod+Shift+O';
/** 전체 화면으로 읽기 단축키입니다. macOS 는 Ctrl+Cmd+F(시스템 관례), 그 밖에서는 F11 입니다. 둘 다 받습니다. */
export const READING_FULLSCREEN_KEYS: readonly string[] = ['Ctrl+Meta+F', 'F11'];
/** 창 크기 변경이 멈춘 뒤 OS 쪽 전체 화면 상태를 다시 보기까지 기다리는 시간입니다. */
export const FULLSCREEN_SYNC_DELAY_MS = 200;

/** 이 플랫폼에서 화면에 보일 전체 화면으로 읽기 단축키입니다. */
export function readingFullscreenShortcut(isMac: boolean = isMacPlatform()): string {
  return isMac ? 'Ctrl+Meta+F' : 'F11';
}

/** 쪽 개요가 열려 있는지 확인합니다. 열린 동안 주석 도구·검색 단축키를 끄는 데 씁니다. */
export function isOverviewOpen(): boolean {
  return useUiStore.getState().overviewOpen;
}

/** 활성 탭 id 입니다. */
function activeTabId(): string | null {
  return useDocsStore.getState().activeTabId;
}

/** 설정 대화상자를 엽니다. */
export function openSettings(): void {
  useUiStore.getState().setSettingsOpen(true);
}

/** 쪽 개요를 열거나 닫습니다. 열린 문서가 없거나 다른 창으로 옮기는 중이면 열지 않고, 열 때는 검색 막대를 닫습니다(개요가 덮음). */
export function toggleOverview(): void {
  const ui = useUiStore.getState();
  const tabId = activeTabId();
  if (ui.overviewOpen) {
    ui.setOverviewOpen(false);
  } else if (tabId && !isTabMoving(tabId)) {
    useSearchStore.getState().closeSearch();
    ui.setOverviewOpen(true);
  }
}

/**
 * 시작 화면을 켜거나 끕니다(도구 막대의 폴더 단추). 켤 때는 문서에 딸린 검색 막대와 쪽 개요를 닫습니다.
 * 열린 문서가 하나도 없으면 시작 화면이 이미 떠 있으므로 열기 대화상자를 띄웁니다.
 */
export function toggleStart(): void {
  const docs = useDocsStore.getState();
  if (docs.activeTabId) {
    useSearchStore.getState().closeSearch();
    useUiStore.getState().setOverviewOpen(false);
    docs.showStart();
  } else if (isStartCovering(docs)) {
    docs.leaveStart();
  } else {
    void docs.pickAndOpen();
  }
}

/** 집중 모드를 켜거나 끕니다. */
export function toggleFocusMode(): void {
  const ui = useUiStore.getState();
  ui.setFocusMode(!ui.focusMode);
}

/** OS 가 창을 전체 화면으로 바꿨다고 한 번이라도 알려 왔는지입니다. 들어가는 중의 늦은 상태를 '풀렸다'로 잘못 보지 않게 합니다. */
let fullscreenSeen = false;

/**
 * 전체 화면으로 읽기를 켜거나 끕니다. 켜면 창을 전체 화면으로 바꾸고 집중 모드를 켜며, 끄면 둘 다 끕니다.
 * 창을 바꾸지 못하면 알림을 남기고, 켜던 중이었으면 집중 모드도 되돌립니다.
 */
export async function setReadingFullscreen(on: boolean): Promise<void> {
  const ui = useUiStore.getState();
  fullscreenSeen = false;
  ui.setReadingFullscreen(on);
  ui.setFocusMode(on);
  try {
    await getBackend().setFullscreen(on);
  } catch (error) {
    if (on) {
      useUiStore.getState().setReadingFullscreen(false);
      useUiStore.getState().setFocusMode(false);
    }
    useDocsStore.getState().pushNotice(on ? '전체 화면으로 바꾸지 못했습니다.' : '전체 화면을 끝내지 못했습니다.', error);
  }
}

/** 전체 화면으로 읽기를 뒤집습니다(메뉴·단축키·도구 막대 메뉴 공통). */
export function toggleReadingFullscreen(): void {
  void setReadingFullscreen(!useUiStore.getState().readingFullscreen);
}

/**
 * 전체 화면으로 읽는 중에 OS 쪽에서 전체 화면이 풀렸는지(녹색 단추 등) 확인하고, 풀렸으면 집중 모드도 끕니다.
 * 들어가는 도중의 확인이 '아직 아님'을 돌려줄 수 있어, 한 번 전체 화면임을 본 뒤에 풀린 것만 반영합니다.
 */
export async function syncReadingFullscreen(backend: Pick<Backend, 'isFullscreen'> = getBackend()): Promise<void> {
  if (!useUiStore.getState().readingFullscreen) return;
  let fullscreen: boolean;
  try {
    fullscreen = await backend.isFullscreen();
  } catch (error) {
    console.warn('전체 화면 상태를 확인하지 못했습니다', error);
    return;
  }
  const ui = useUiStore.getState();
  if (!ui.readingFullscreen) return;
  if (fullscreen) {
    fullscreenSeen = true;
    return;
  }
  if (!fullscreenSeen) return;
  fullscreenSeen = false;
  ui.setReadingFullscreen(false);
  ui.setFocusMode(false);
}

/** 창 크기가 바뀌고 멈추면 전체 화면 상태를 맞춥니다. 해제 함수를 돌려줍니다. */
export function bindReadingFullscreenSync(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onResize = () => {
    if (!useUiStore.getState().readingFullscreen) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void syncReadingFullscreen();
    }, FULLSCREEN_SYNC_DELAY_MS);
  };
  target.addEventListener('resize', onResize);
  return () => {
    if (timer !== null) clearTimeout(timer);
    target.removeEventListener('resize', onResize);
  };
}

/** 활성 문서를 인쇄합니다(미저장 주석은 쪽 작업 화면이 먼저 저장). */
export function printActive(): void {
  const tabId = activeTabId();
  if (tabId) void printDocument(tabId);
}

/** 활성 문서의 나누기 대화상자를 엽니다. */
export function splitActive(): void {
  const tabId = activeTabId();
  if (tabId) openSplitDialog(tabId);
}

/** 합치기 대화상자를 엽니다(열린 문서가 없어도 됨). */
export function mergeDocuments(): void {
  openMergeDialog();
}

/** 새 창을 엽니다. 열지 못하면 알림을 남깁니다. */
export async function openNewWindow(): Promise<void> {
  try {
    await getBackend().newWindow();
  } catch (error) {
    useDocsStore.getState().pushNotice('새 창을 열지 못했습니다.', error);
  }
}

/** 활성 탭을 새 창으로 분리합니다. 보이는 문서가 없으면 아무것도 하지 않습니다. */
function detachActive(): void {
  const tabId = activeTabId();
  if (tabId) void detachTab(tabId);
}

/** 새 버전이 있는지 지금 확인합니다(앱 메뉴, 설정의 '지금 확인'). 결과는 알림으로 알립니다. */
export function checkForUpdate(): void {
  void useUpdateStore.getState().check();
}

/** 앱 메뉴 명령(settings·print·overview·focus-mode·reading-fullscreen·check-update·new-window·detach-tab·merge-windows)을 명령 표에 등록하고, 해제 함수를 돌려줍니다. */
export function registerAppActionCommands(): () => void {
  const guard = (action: () => void) => () => {
    if (!isModalOpen()) action();
  };
  const offs = [
    registerCommand('settings', guard(openSettings)),
    registerCommand('print', guard(printActive)),
    registerCommand('overview', guard(toggleOverview)),
    registerCommand('focus-mode', guard(toggleFocusMode)),
    registerCommand('reading-fullscreen', guard(toggleReadingFullscreen)),
    // 설정 창(모달)의 단추도 이 명령을 부르고, 확인은 화면을 바꾸지 않으므로 모달이 열려 있어도 받습니다.
    registerCommand('check-update', checkForUpdate),
    // 새 창도 이 창의 화면을 바꾸지 않습니다.
    registerCommand('new-window', () => void openNewWindow()),
    registerCommand('detach-tab', guard(detachActive)),
    registerCommand('merge-windows', guard(() => void mergeAllWindows())),
  ];
  return () => offs.forEach((off) => off());
}

/**
 * 앱 동작 단축키를 등록하고, 해제 함수를 돌려줍니다.
 * 집중 모드·전체 화면 읽기의 Esc 는 다른 Esc(검색 닫기·주석 선택 해제·돋보기 끄기)보다 나중에 듭니다(먼저 등록해 우선순위를 낮춤).
 * 전체 화면 읽기의 Esc 는 집중 모드 Esc 보다 먼저 들어 둘을 함께 끕니다.
 */
export function registerAppActionShortcuts(manager: ShortcutManager = getShortcutManager(), isMac: boolean = isMacPlatform()): () => void {
  const offs = [
    manager.register({ keys: SETTINGS_SHORTCUT, run: () => runCommand('settings', 'shortcut'), allowInInput: true, description: '설정' }),
    // 메뉴가 없는 환경(Windows)의 경로입니다. macOS 메뉴의 '새 창'은 Rust 가 바로 창을 만들어 명령 표의 중복 거르기를 거치지 않으므로,
    // 두 경로가 함께 와 창이 둘 열리지 않게 macOS 에서는 키를 받지 않고 메뉴에 맡깁니다.
    manager.register({
      keys: NEW_WINDOW_SHORTCUT,
      run: () => runCommand('new-window', 'shortcut'),
      when: () => !isMac,
      allowInInput: true,
      description: '새 창',
    }),
    // 열린 문서가 없어도 키를 가져가 막습니다(Windows WebView2 는 Ctrl+P 를 앱 화면 인쇄로 받음).
    manager.register({
      keys: PRINT_SHORTCUT,
      run: () => {
        if (activeTabId()) runCommand('print', 'shortcut');
      },
      allowInInput: true,
      description: '인쇄',
    }),
    manager.register({ keys: FOCUS_SHORTCUT, run: () => runCommand('focus-mode', 'shortcut'), allowInInput: true, description: '집중 모드' }),
    manager.register({
      keys: OVERVIEW_SHORTCUT,
      run: () => runCommand('overview', 'shortcut'),
      when: () => activeTabId() !== null || isOverviewOpen(),
      allowInInput: true,
      description: '쪽 개요',
    }),
    manager.register({
      keys: 'Escape',
      run: () => useUiStore.getState().setFocusMode(false),
      when: () => useUiStore.getState().focusMode,
      description: '집중 모드 나가기',
    }),
    manager.register({
      keys: READING_FULLSCREEN_KEYS,
      run: () => runCommand('reading-fullscreen', 'shortcut'),
      allowInInput: true,
      description: '전체 화면으로 읽기',
    }),
    manager.register({
      keys: 'Escape',
      run: () => void setReadingFullscreen(false),
      when: () => useUiStore.getState().readingFullscreen,
      description: '전체 화면 나가기',
    }),
  ];
  return () => offs.forEach((off) => off());
}

/**
 * 시작 화면이 문서를 덮고 있을 때 읽던 문서로 돌아가는 Esc 를 등록하고, 해제 함수를 돌려줍니다.
 * 그동안 다른 Esc(도구·집중 모드·돋보기 등)의 대상은 보이지 않으므로 이 Esc 가 먼저 들도록 가장 나중에 등록합니다.
 * 메뉴·대화상자가 열려 있으면 포커스가 그 밖에 있어도 받지 않아, Esc 가 그쪽을 닫습니다.
 */
export function registerStartScreenKeys(manager: ShortcutManager = getShortcutManager()): () => void {
  return manager.register({
    keys: 'Escape',
    run: () => useDocsStore.getState().leaveStart(),
    when: () => isStartCovering(useDocsStore.getState()) && !isMenuOpen() && !isModalOpen(),
    allowInInput: true,
    description: '읽던 문서로 돌아가기',
  });
}
