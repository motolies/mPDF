// 보기 관련 명령과 단축키입니다.
// - 보기 방식 전환(활성 탭만, 책마다 기억)과 설정 화면의 기본 보기 방식(따로 정하지 않은 탭이 따라감)
// - 활성 탭의 표지·여백 잘라 보기·보기 회전, 돋보기(켜 두기·Z 를 누르는 동안), 쪽 맞춤, 쪽 번호 칸 포커스
// - 뒤로·앞으로, 사이드바 열고 닫기(겹쳐 띄운 사이드바는 Esc 로 닫기), 문서 안 링크, 현재 쪽 책갈피, 이전·다음 쪽
// - 우클릭 메뉴 차단
// 문서에 작용하는 단축키는 활성 탭이 없거나 쪽 개요가 덮고 있으면 아무 일도 하지 않습니다(키는 가져가 브라우저 기본 동작을 막음).
// 앱 메뉴에도 있는 보기 명령(layout-*, crop-margins)은 화면 단축키도 명령 표(`runCommand`)를 거쳐, macOS 에서 메뉴가
// 같은 가속기를 먼저 가져가 명령을 보내도 한 번의 키 입력은 한 번만 실행합니다.
import { getBackend, type PageLink, type PdfRect } from '../ipc';
import type { PageLayoutMode, ViewerState } from '../viewer/contract';
import {
  docViewOf,
  followsDefaultLayout,
  goBack,
  goForward,
  isSidebarOverlay,
  jumpTo,
  useBookmarkStore,
  useDocViewStore,
  useDocsStore,
  useSettingsStore,
  useUiStore,
} from '../store';
import { getViewer, getViewerState } from '../viewer';
import { registerCommand, runCommand } from './commands';
import { askConfirm } from './dialogs';
import { returnFocusToDocument } from './focus-document';
import { getShortcutManager, isEditableTarget, isModalOpen, type ShortcutManager } from './shortcuts';

/** 보기 방식 단축키입니다(Cmd+P 는 인쇄라서 숫자 키로 둠). */
export const LAYOUT_SHORTCUTS: Readonly<Record<PageLayoutMode, string>> = {
  continuous: 'Mod+1',
  single: 'Mod+2',
  spread: 'Mod+3',
};
/** 보기 방식의 화면 이름입니다(앱 메뉴의 항목 이름과 같음). */
export const LAYOUT_LABELS: Readonly<Record<PageLayoutMode, string>> = {
  continuous: '연속 보기',
  single: '한 쪽씩 보기',
  spread: '두 쪽 펼쳐 보기',
};
export const LAYOUT_MODES: readonly PageLayoutMode[] = ['continuous', 'single', 'spread'];
/** 현재 쪽 책갈피 단축키입니다. */
export const BOOKMARK_SHORTCUT = 'Mod+D';
/** 폭 맞춤·쪽 맞춤 단축키입니다. */
export const FIT_WIDTH_SHORTCUT = 'Mod+0';
export const FIT_PAGE_SHORTCUT = 'Mod+9';
/** 쪽 번호 칸으로 가는 단축키입니다. */
export const GO_TO_PAGE_SHORTCUT = 'Mod+G';
/** 뒤로·앞으로 단축키입니다. */
export const BACK_SHORTCUT = 'Mod+[';
export const FORWARD_SHORTCUT = 'Mod+]';
/** 여백 잘라 보기 단축키입니다. */
export const CROP_SHORTCUT = 'Mod+K';
/** 보기 회전 단축키입니다(시계·반시계). */
export const ROTATE_CW_SHORTCUT = 'Mod+R';
export const ROTATE_CCW_SHORTCUT = 'Mod+L';
/** 누르는 동안 돋보기를 보이는 키입니다. */
export const MAGNIFIER_KEY = 'Z';
/** 사이드바 열고 닫기 단축키입니다. */
export const SIDEBAR_SHORTCUT = 'Alt+Mod+S';
/** 도구 막대 쪽 번호 칸의 DOM id 입니다(`GO_TO_PAGE_SHORTCUT` 이 포커스를 줌). */
export const PAGE_INPUT_ID = 'toolbar-page-input';
/** 사이드바 책갈피 패널의 식별자입니다(`panels.tsx` 의 BOOKMARKS_PANEL.id 와 같음, 순환 import 를 피해 글자로 둠). */
const BOOKMARKS_PANEL_ID = 'bookmarks';

/** 활성 탭 id 입니다. */
function activeTabId(): string | null {
  return useDocsStore.getState().activeTabId;
}

/** 문서에 작용하는 보기 단축키를 받을 수 있는지 봅니다(열린 문서가 있고 쪽 개요가 덮고 있지 않음). */
export function viewKeysActive(): boolean {
  return activeTabId() !== null && !useUiStore.getState().overviewOpen;
}

/** 보기 방식에 맞는 배율 규칙입니다(연속은 폭 맞춤, 한 쪽·두 쪽은 쪽 맞춤). */
export function zoomModeForLayout(mode: PageLayoutMode): 'fit-width' | 'fit-page' {
  return mode === 'continuous' ? 'fit-width' : 'fit-page';
}

/** 활성 탭의 보기 방식입니다. 열린 문서가 없으면 설정의 기본값입니다. */
export function currentLayoutMode(): PageLayoutMode {
  return docViewOf(activeTabId()).layoutMode;
}

/**
 * 활성 탭의 보기 방식을 바꾸고(그 책에 기억) 배율 규칙을 적용합니다. 열린 문서가 없으면 아무 일도 하지 않습니다.
 * 설정의 기본값과 다른 탭은 바뀌지 않습니다.
 */
export function applyLayoutMode(mode: PageLayoutMode): void {
  const tabId = activeTabId();
  if (!tabId) return;
  useDocViewStore.getState().setLayoutMode(tabId, mode);
  getViewer(tabId)?.setZoomMode(zoomModeForLayout(mode));
}

/** 기본 보기 방식이 바뀌었을 때, 따로 정하지 않아 기본값을 따라가는 열린 탭에 배율 규칙을 적용합니다. */
function applyZoomToFollowers(mode: PageLayoutMode): void {
  for (const tab of useDocsStore.getState().tabs) {
    if (followsDefaultLayout(tab.id)) getViewer(tab.id)?.setZoomMode(zoomModeForLayout(mode));
  }
}

/** 설정 화면에서 기본 보기 방식을 바꿉니다. 따로 바꾼 적 없는 열린 탭은 따라가며 배율 규칙도 함께 적용합니다. */
export function setDefaultLayoutMode(mode: PageLayoutMode): void {
  const before = useSettingsStore.getState().settings.view.layoutMode;
  useSettingsStore.getState().update('view', { layoutMode: mode });
  if (before !== mode) applyZoomToFollowers(mode);
}

/** 보기 설정을 기본값으로 되돌립니다. 기본 보기 방식이 바뀌면 따라가는 탭에 배율 규칙을 적용합니다. */
export function resetViewSettings(): void {
  const before = useSettingsStore.getState().settings.view.layoutMode;
  useSettingsStore.getState().reset('view');
  const after = useSettingsStore.getState().settings.view.layoutMode;
  if (before !== after) applyZoomToFollowers(after);
}

/**
 * 앱 메뉴의 보기 명령(보기 방식 layout-*, 여백 잘라 보기 crop-margins)을 명령 표에 등록하고, 해제 함수를 돌려줍니다.
 * 여백 잘라 보기는 다른 보기 단축키와 같이 열린 문서가 있고 쪽 개요가 덮고 있지 않을 때만 하며(`viewKeysActive`),
 * 메뉴로 왔을 때 모달 대화상자가 떠 있으면 하지 않습니다(화면 단축키는 대화상자 안에서 관리자가 거름).
 */
export function registerLayoutCommands(): () => void {
  const offs = [
    registerCommand('layout-continuous', () => applyLayoutMode('continuous')),
    registerCommand('layout-single', () => applyLayoutMode('single')),
    registerCommand('layout-spread', () => applyLayoutMode('spread')),
    registerCommand('crop-margins', () => {
      if (viewKeysActive() && !isModalOpen()) toggleCropMargins();
    }),
  ];
  return () => offs.forEach((off) => off());
}

/** 활성 탭의 '첫 쪽을 표지로 따로 두기'를 뒤집습니다(그 책에 기억). */
export function toggleCoverAlone(): void {
  const tabId = activeTabId();
  if (tabId) useDocViewStore.getState().setCoverAlone(tabId, !docViewOf(tabId).coverAlone);
}

/** 활성 탭의 여백 잘라 보기를 켜거나 끕니다(그 책에 기억). */
export function toggleCropMargins(): void {
  const tabId = activeTabId();
  if (tabId) useDocViewStore.getState().setCropMargins(tabId, !docViewOf(tabId).cropMargins);
}

/** 활성 탭의 보기를 시계(90)·반시계(-90) 방향으로 돌립니다(파일은 바꾸지 않음). */
export function rotateActiveView(by: 90 | -90): void {
  const tabId = activeTabId();
  if (tabId) useDocViewStore.getState().rotateView(tabId, by);
}

/** 메뉴의 돋보기(켜 두기)를 뒤집습니다. */
export function toggleMagnifier(): void {
  const ui = useUiStore.getState();
  ui.setMagnifierPinned(!ui.magnifierPinned);
}

/** 활성 탭을 쪽 맞춤으로 바꿉니다. */
export function fitPage(): void {
  const tabId = activeTabId();
  if (tabId) getViewer(tabId)?.setZoomMode('fit-page');
}

/** 활성 탭을 폭 맞춤으로 바꿉니다. */
export function fitWidth(): void {
  const tabId = activeTabId();
  if (tabId) getViewer(tabId)?.setZoomMode('fit-width');
}

/**
 * 도구 막대의 쪽 번호 칸에 포커스를 주고 글자를 모두 고릅니다. 집중 모드에서는 포커스가 들어가면 도구 막대가 내려옵니다.
 * 칸이 없거나 쓸 수 없으면(열린 문서 없음) false 입니다.
 */
export function focusPageInput(doc: Pick<Document, 'getElementById'> | null = typeof document === 'undefined' ? null : document): boolean {
  const input = doc?.getElementById(PAGE_INPUT_ID) as HTMLInputElement | null | undefined;
  if (!input || input.disabled) return false;
  input.focus();
  input.select();
  return true;
}

/** 활성 탭의 이동 기록에서 뒤로 갑니다. */
export function goBackActive(): void {
  const tabId = activeTabId();
  if (tabId) goBack(tabId);
}

/** 활성 탭의 이동 기록에서 앞으로 갑니다. */
export function goForwardActive(): void {
  const tabId = activeTabId();
  if (tabId) goForward(tabId);
}

/**
 * 문서 안 링크를 엽니다. 쪽 링크는 그 쪽(도착 위치가 있으면 그 자리)으로 뛰고(이동 기록에 남김),
 * 바깥 주소는 주소 전체를 보여 주고 확인을 받은 뒤 기본 프로그램으로 엽니다.
 */
export function activateLink(tabId: string, link: PageLink): void {
  const { target } = link;
  if (target.type === 'page') {
    const point = target.point;
    const rect: PdfRect | undefined = point ? { left: point.x, right: point.x, top: point.y, bottom: point.y } : undefined;
    jumpTo(tabId, target.page, rect);
    return;
  }
  void openExternalLink(target.uri);
}

/** 바깥 주소를 열지 묻고, 확인하면 엽니다. 열지 못하면 알림을 남깁니다. */
export async function openExternalLink(uri: string): Promise<void> {
  const confirmed = await askConfirm({ title: '이 주소를 열까요?', message: uri, confirmLabel: '열기', tone: 'primary' });
  if (!confirmed) return;
  try {
    await getBackend().openExternal(uri);
  } catch (error) {
    useDocsStore.getState().pushNotice('주소를 열지 못했습니다.', error);
  }
}

/**
 * 활성 탭의 현재 쪽 책갈피를 켜거나 끕니다. 뷰어가 없으면 아무것도 하지 않습니다.
 * 현재 쪽은 쪽 번호 칸·책갈피 단추와 같은 값(`ViewerState.page`)입니다.
 * 새로 달 때는 사이드바를 책갈피 패널로 열고 그 항목의 이름 입력을 바로 시작합니다(끄는 것은 바로 끔).
 */
export function toggleBookmarkAtCurrentPage(): void {
  const tabId = activeTabId();
  const page = tabId ? getViewerState(tabId)?.page : undefined;
  if (!tabId || page === undefined) return;
  const bookmarks = useBookmarkStore.getState();
  const adding = !(bookmarks.tabs.get(tabId)?.list ?? []).some((bookmark) => bookmark.page === page);
  // 집중 모드에서는 사이드바가 숨어 입력란을 보여 줄 수 없으므로 이름 없이 달기만 합니다.
  const rename = adding && !useUiStore.getState().focusMode;
  if (rename) useUiStore.getState().showSidebarPanel(BOOKMARKS_PANEL_ID);
  void bookmarks.toggle(tabId, page, { rename });
}

/** 이전·다음 쪽 단추를 쓸 수 있는지 정합니다. 뷰어가 없거나 첫·마지막 쪽이면 쓸 수 없습니다. */
export function pageStepAvailability(state: ViewerState | null): { prev: boolean; next: boolean } {
  if (!state || state.pageCount === 0) return { prev: false, next: false };
  return { prev: state.page > 0, next: state.page < state.pageCount - 1 };
}

/** 활성 탭을 한 쪽 앞(-1)·뒤(1)로 넘깁니다. 두 보기 방식 모두에서 뷰어가 처리합니다. */
export function stepPage(direction: -1 | 1): void {
  const tabId = activeTabId();
  const viewer = tabId ? getViewer(tabId) : null;
  if (!viewer) return;
  if (direction < 0) viewer.prevPage();
  else viewer.nextPage();
}

/** 문서에 작용하는 동작을, 받을 수 있을 때만 실행하도록 감쌉니다(키는 늘 가져감). */
function whenViewActive(action: () => void): () => void {
  return () => {
    if (viewKeysActive()) action();
  };
}

/** 보기 단축키를 등록하고, 해제 함수를 돌려줍니다. */
export function registerViewShortcuts(manager: ShortcutManager = getShortcutManager()): () => void {
  const hasActiveTab = () => activeTabId() !== null;
  const offs = [
    // 메뉴가 같은 가속기를 가져가면 메뉴 명령(layout-*)으로 오고, 두 경로가 겹쳐도 명령 표가 한 번만 실행합니다.
    ...LAYOUT_MODES.map((mode) =>
      manager.register({
        keys: LAYOUT_SHORTCUTS[mode],
        run: () => runCommand(`layout-${mode}`, 'shortcut'),
        allowInInput: true,
        description: LAYOUT_LABELS[mode],
      }),
    ),
    manager.register({ keys: BOOKMARK_SHORTCUT, run: toggleBookmarkAtCurrentPage, when: hasActiveTab, description: '현재 쪽 책갈피' }),
    // 아래는 브라우저 기본 동작(새로 고침·주소 칸·뒤로 가기 등)이 있는 키라 받을 수 없을 때도 키를 가져갑니다.
    manager.register({ keys: FIT_PAGE_SHORTCUT, run: whenViewActive(fitPage), allowInInput: true, description: '쪽 맞춤' }),
    manager.register({
      keys: GO_TO_PAGE_SHORTCUT,
      run: whenViewActive(() => void focusPageInput()),
      allowInInput: true,
      description: '쪽으로 이동',
    }),
    manager.register({ keys: BACK_SHORTCUT, run: whenViewActive(goBackActive), allowInInput: true, description: '뒤로' }),
    manager.register({ keys: FORWARD_SHORTCUT, run: whenViewActive(goForwardActive), allowInInput: true, description: '앞으로' }),
    // 메뉴 명령과 같은 명령을 부릅니다. 받을 수 있는지는 명령 처리기가 보므로 키는 늘 가져갑니다(두 경로가 겹쳐도 한 번만 실행).
    manager.register({
      keys: CROP_SHORTCUT,
      run: () => runCommand('crop-margins', 'shortcut'),
      allowInInput: true,
      description: '여백 잘라 보기',
    }),
    manager.register({
      keys: ROTATE_CW_SHORTCUT,
      run: whenViewActive(() => rotateActiveView(90)),
      allowInInput: true,
      description: '시계 방향으로 돌리기',
    }),
    manager.register({
      keys: ROTATE_CCW_SHORTCUT,
      run: whenViewActive(() => rotateActiveView(-90)),
      allowInInput: true,
      description: '반시계 방향으로 돌리기',
    }),
    manager.register({
      keys: SIDEBAR_SHORTCUT,
      run: whenViewActive(() => useUiStore.getState().toggleSidebar()),
      allowInInput: true,
      description: '사이드바',
    }),
    // 돋보기 키는 누르는 동안만 켭니다(뗄 때·창을 떠날 때 `bindMagnifierHold` 가 끔). 자동 반복은 관리자가 거릅니다.
    manager.register({
      keys: MAGNIFIER_KEY,
      run: () => useUiStore.getState().setMagnifierHeld(true),
      when: viewKeysActive,
      description: '누르는 동안 돋보기',
    }),
    // 켜 둔 돋보기는 Esc 로 끕니다. 주석 Esc·검색 닫기보다 나중에, 집중 모드·전체 화면 나가기보다 먼저 듭니다.
    manager.register({
      keys: 'Escape',
      run: () => useUiStore.getState().setMagnifierPinned(false),
      when: () => useUiStore.getState().magnifierPinned,
      description: '돋보기 끄기',
    }),
  ];
  return () => offs.forEach((off) => off());
}

/**
 * 돋보기 키를 떼거나 창이 포커스를 잃으면 누르는 동안의 돋보기를 끕니다. 해제 함수를 돌려줍니다.
 * (키를 누른 채 다른 앱으로 가면 keyup 이 오지 않으므로 blur 로도 끕니다.)
 */
export function bindMagnifierHold(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  const release = () => useUiStore.getState().setMagnifierHeld(false);
  const onKeyUp = (event: Event) => {
    const { code, key } = event as KeyboardEvent;
    if (code === 'KeyZ' || (!code && key.toLowerCase() === 'z')) release();
  };
  target.addEventListener('keyup', onKeyUp);
  target.addEventListener('blur', release);
  return () => {
    target.removeEventListener('keyup', onKeyUp);
    target.removeEventListener('blur', release);
  };
}

/** 문서 위에 겹쳐 띄운 사이드바가 보이는지 봅니다(집중 모드에서는 사이드바가 숨으므로 아님). */
export function overlaySidebarShown(): boolean {
  const mode = useSettingsStore.getState().settings.appearance.sidebarMode;
  const ui = useUiStore.getState();
  return activeTabId() !== null && !ui.focusMode && isSidebarOverlay(mode, ui.narrowWindow) && ui.overlaySidebarOpen;
}

/** 겹쳐 띄운 사이드바를 닫고, 포커스가 사이드바에 있었으면 문서로 돌려줍니다. */
export function closeOverlaySidebar(): void {
  useUiStore.getState().toggleSidebar(false);
  returnFocusToDocument(activeTabId(), { within: '.sidebar' });
}

/**
 * 겹쳐 띄운 사이드바를 닫는 Esc 를 등록합니다. 주석 Esc 보다 먼저 들도록 주석 단축키 뒤에 등록합니다(검색 닫기 Esc 가 가장 먼저).
 * 사이드바의 글자 입력란(책갈피 이름)에서는 받지 않습니다.
 */
export function registerSidebarOverlayKeys(manager: ShortcutManager = getShortcutManager()): () => void {
  return manager.register({
    keys: 'Escape',
    run: closeOverlaySidebar,
    when: overlaySidebarShown,
    description: '사이드바 닫기',
  });
}

/**
 * 우클릭 시 웹뷰 기본 메뉴(새로 고침 등)를 띄울지 정합니다.
 * 글 입력란(input·textarea·contenteditable)에서만 기본 메뉴(잘라내기·복사·붙여넣기)를 남깁니다.
 */
export function keepsNativeContextMenu(target: EventTarget | null): boolean {
  return isEditableTarget(target);
}

/** 전역 우클릭 메뉴 차단을 켜고, 해제 함수를 돌려줍니다. */
export function blockNativeContextMenu(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  const onContextMenu = (event: Event) => {
    if (!keepsNativeContextMenu(event.target)) event.preventDefault();
  };
  target.addEventListener('contextmenu', onContextMenu);
  return () => target.removeEventListener('contextmenu', onContextMenu);
}
