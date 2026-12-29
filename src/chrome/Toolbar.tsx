// 상단의 얇은 도구 막대 1줄입니다(스펙 5.1).
// [열기(문서가 있으면 시작 화면)·사이드바] | [뒤로·앞으로] [이전·쪽 번호·다음·책갈피] | [배율·맞춤·여백 잘라 보기·보기 방식▾] | [주석 도구 슬롯] ··· [상태] [검색·쪽 개요·집중·더보기▾] [끝 슬롯]
// 여백 잘라 보기 단추는 켜져 있으면 눌린 모양이고, 표본 쪽을 재는 동안 작은 점이 깜박이며, 이름·툴팁에 상태를 덧붙입니다.
// 자주 쓰지 않는 것(새 창·탭 분리·창 합치기, 나누기·합치기·인쇄·테마·설정, 다른 이름으로 저장)은 더보기 메뉴에 모아 한 줄을 지킵니다.
// '보기 방식▾' 메뉴에는 보기 방식과 그 책의 보기 옵션(표지·여백 잘라 보기·돋보기·회전·전체 화면·책 쪽 번호)이 있습니다.
// 창이 좁으면 가로로 스크롤하지 않고 우선순위가 낮은 항목부터 더보기 메뉴로 접습니다(`toolbar-overflow.ts`).
// 더보기의 묶음은 창 너비와 무관하게 같은 이름과 순서를 유지합니다.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';

import { openQuickOcr } from './SearchOcr';
import { openShortcutHelp } from './ShortcutHelp';
import { openScan } from '../scan/bridge';
import { isMacPlatform } from './shortcuts';
import { getBackend } from '../ipc';
import type { ViewerState } from '../viewer/contract';
import {
  jumpTo,
  useAnnotStore,
  useBookmarkStore,
  useDocView,
  useDocsStore,
  useNavHistory,
  useSearchStore,
  useSettingsStore,
  useSidebarOpen,
  useUiStore,
  type CropState,
  type ThemePreference,
} from '../store';
import { getViewer, useViewerState } from '../viewer';
import { useActivePane, useSplit } from '../viewer/panes';
import { SAVE_AS_SHORTCUT } from './AnnotationTools';
import {
  FOCUS_SHORTCUT,
  OVERVIEW_SHORTCUT,
  PRINT_SHORTCUT,
  SETTINGS_SHORTCUT,
  mergeDocuments,
  openSettings,
  printActive,
  splitActive,
  toggleFocusMode,
  toggleStart,
} from './app-actions';
import { runCommand } from './commands';
import { focusDocument } from './focus-document';
import {
  BackIcon,
  BookmarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CropIcon,
  FitPageIcon,
  FitWidthIcon,
  FocusIcon,
  ForwardIcon,
  GearIcon,
  MergeIcon,
  MoreIcon,
  NewWindowIcon,
  PenIcon,
  ListViewIcon,
  OpenIcon,
  OverviewIcon,
  PrintIcon,
  SaveIcon,
  SearchIcon,
  SidebarIcon,
  SplitIcon,
  ThemeDarkIcon,
  ThemeLightIcon,
  ThemeSystemIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './icons';
import { MenuButton, type MenuEntry, type MenuSection } from './MenuButton';
import { pageLabel, parsePageInput } from './page-labels';
import { ariaKeyShortcuts } from './shortcuts';
import { setTheme, themeLabel, useSystemPrefersDark } from './theme';
import { useToolbarFocus } from './toolbar-focus';
import { LAYOUT_ICONS, cropButtonLabel, toolbarMenuGroups, viewMenuEntries, type ToolbarState } from './toolbar-more-entries';
import { ToolbarFoldContext, foldIdForTool, useToolbarFolding, type FoldId } from './toolbar-overflow';
import { Fold } from './ToolbarFold';
import { ToolButton } from './ToolButton';
import { tooltipText } from './tooltip';
import {
  BACK_SHORTCUT,
  BOOKMARK_SHORTCUT,
  CROP_SHORTCUT,
  FIT_PAGE_SHORTCUT,
  FIT_WIDTH_SHORTCUT,
  FORWARD_SHORTCUT,
  GO_TO_PAGE_SHORTCUT,
  LAYOUT_LABELS,
  PAGE_INPUT_ID,
  SIDEBAR_SHORTCUT,
  goBackActive,
  goForwardActive,
  pageStepAvailability,
  stepPage,
  toggleBookmarkAtCurrentPage,
  toggleCropMargins,
} from './view-commands';
import { windowMenuEntries } from './window-entries';

export interface ToolbarProps {
  /**
   * 주석 도구 버튼이 들어갈 자리입니다(M2). 내용이 자기 `role="group"` 을 정합니다.
   * 버튼은 `ToolButton` 을 쓰면 도구 막대의 포커스 규칙(Tab 이 건너뜀, 포인터로 누른 뒤 문서로 복귀)에 자동으로 포함되고,
   * 접을 수 있는 항목은 `Fold` 로 감쌉니다.
   */
  toolSlot?: ReactNode;
  /** 오른쪽 끝에 붙일 내용입니다(엔진 상태 배지 등). */
  endSlot?: ReactNode;
}

const NO_KEEP: ReadonlySet<FoldId> = new Set();

/** 도구 막대입니다. 모든 조작 대상은 활성 탭의 뷰어입니다. */
export function Toolbar({ toolSlot, endSlot }: ToolbarProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  useToolbarFocus(rowRef);

  const activeTabId = useDocsStore((state) => state.activeTabId);
  const opening = useDocsStore((state) => state.opening.length > 0);
  const hasTabs = useDocsStore((state) => state.tabs.length > 0);
  const viewerState = useViewerState(activeTabId ?? '');
  const sidebarOpen = useSidebarOpen();
  const view = useDocView(activeTabId);
  const history = useNavHistory(activeTabId);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const overviewOpen = useUiStore((state) => state.overviewOpen);
  const focusMode = useUiStore((state) => state.focusMode);
  const magnifierPinned = useUiStore((state) => state.magnifierPinned);
  const readingFullscreen = useUiStore((state) => state.readingFullscreen);
  const searchOpen = useSearchStore((state) => state.open);
  const tool = useAnnotStore((state) => state.tool);
  const sticky = useAnnotStore((state) => state.toolSticky);
  const bookmarks = useBookmarkStore((state) => (activeTabId ? state.tabs.get(activeTabId)?.list : undefined));
  const bookmarked = viewerState !== null && (bookmarks ?? []).some((bookmark) => bookmark.page === viewerState.page);
  const step = pageStepAvailability(viewerState);

  // 지금 고른 주석 도구는 폭이 모자라도 도구 막대에 남깁니다.
  const keepId = foldIdForTool(tool);
  const keep = useMemo(() => (keepId ? new Set<FoldId>([keepId]) : NO_KEEP), [keepId]);
  const folded = useToolbarFolding(rowRef, keep);

  const hasDoc = activeTabId !== null;
  const viewer = () => (activeTabId ? getViewer(activeTabId) : null);
  const zoomText = viewerState ? `${Math.round(viewerState.zoom * 100)}%` : '';
  // 열린 문서가 없으면 설정의 기본값이 켜져 있어도 꺼진 모양으로 둡니다(잴 문서가 없음).
  const cropState: CropState = hasDoc ? view.cropState : 'off';

  const split = useSplit(activeTabId);
  const reference = useActivePane(activeTabId) === 'reference';
  const viewEntries = viewMenuEntries({ tabId: activeTabId, view, magnifier: magnifierPinned, readingFullscreen, split });

  const state: ToolbarState = {
    hasDoc,
    viewerState,
    sidebarOpen,
    bookmarked,
    overviewOpen,
    reference,
    focusMode,
    tool,
    sticky,
    canBack: history.canBack,
    canForward: history.canForward,
    cropState,
  };

  return (
    <header className="toolbar">
      <ToolbarFoldContext.Provider value={folded}>
        <div ref={rowRef} role="toolbar" aria-label="문서 도구" className="toolbar__row">
          <div role="group" aria-label="파일" className="toolbar__group">
            {/* 문서가 있으면 시작 화면을 켜고 끄는 단추입니다. 파일 고르기는 시작 화면의 'PDF 열기'와 Mod+O 가 맡습니다. */}
            {hasTabs ? (
              <ToolButton label="시작 화면" pressed={!hasDoc} onClick={toggleStart}>
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2 7 8 2l6 5v7H9.75V9.5h-3.5V14H2Z" />
                </svg>
              </ToolButton>
            ) : (
              <ToolButton label="열기" shortcut="Mod+O" onClick={toggleStart}>
                <OpenIcon />
              </ToolButton>
            )}
            {hasDoc ? (
              <Fold id="sidebar">
                <ToolButton label="사이드바" shortcut={SIDEBAR_SHORTCUT} pressed={sidebarOpen} onClick={() => toggleSidebar()}>
                  <SidebarIcon />
                </ToolButton>
              </Fold>
            ) : null}
          </div>

          {hasDoc ? (
            <>
              <span role="separator" aria-orientation="vertical" className="toolbar__separator" />
              <Fold id="history">
                <ToolButton label="뒤로" shortcut={BACK_SHORTCUT} disabled={!history.canBack} onClick={goBackActive}>
                  <BackIcon />
                </ToolButton>
                <ToolButton label="앞으로" shortcut={FORWARD_SHORTCUT} disabled={!history.canForward} onClick={goForwardActive}>
                  <ForwardIcon />
                </ToolButton>
              </Fold>
              <ToolButton label="이전 쪽" disabled={!step.prev} onClick={() => stepPage(-1)}>
                <ChevronLeftIcon />
              </ToolButton>
              <PageNavigator tabId={activeTabId} state={viewerState} bookPageStart={view.bookPageStart} />
              <ToolButton label="다음 쪽" disabled={!step.next} onClick={() => stepPage(1)}>
                <ChevronRightIcon />
              </ToolButton>
              <Fold id="bookmark">
                <ToolButton
                  label="현재 쪽 책갈피"
                  shortcut={BOOKMARK_SHORTCUT}
                  hint={bookmarked ? undefined : '— 달면 사이드바에서 이름을 바로 입력합니다'}
                  pressed={bookmarked}
                  disabled={!viewerState}
                  // 새로 달면 사이드바의 이름 입력란이 포커스를 받습니다(집중 모드에서는 입력란을 열지 않음).
                  keepFocus={!bookmarked && !focusMode}
                  onClick={toggleBookmarkAtCurrentPage}
                >
                  <BookmarkIcon filled={bookmarked} />
                </ToolButton>
              </Fold>

              <span role="separator" aria-orientation="vertical" className="toolbar__separator" />
              <div role="group" aria-label="배율" className="toolbar__group">
                <ToolButton label="축소" shortcut="Mod+-" disabled={!viewerState} onClick={() => viewer()?.zoomOut()}>
                  <ZoomOutIcon />
                </ToolButton>
                <button
                  type="button"
                  className="toolbar__zoom"
                  aria-label={viewerState ? `배율 ${zoomText}, 실제 크기로` : '실제 크기로'}
                  data-tooltip="실제 크기(100%)로"
                  aria-disabled={!viewerState || undefined}
                  onClick={viewerState ? () => viewer()?.setZoom(1) : undefined}
                >
                  {zoomText}
                </button>
                <ToolButton label="확대" shortcut="Mod+=" disabled={!viewerState} onClick={() => viewer()?.zoomIn()}>
                  <ZoomInIcon />
                </ToolButton>
                <Fold id="fit-width">
                  <ToolButton
                    label="폭 맞춤"
                    shortcut={FIT_WIDTH_SHORTCUT}
                    pressed={viewerState?.zoomMode === 'fit-width'}
                    disabled={!viewerState}
                    onClick={() => viewer()?.setZoomMode('fit-width')}
                  >
                    <FitWidthIcon />
                  </ToolButton>
                </Fold>
                <Fold id="fit-page">
                  <ToolButton
                    label="쪽 맞춤"
                    shortcut={FIT_PAGE_SHORTCUT}
                    pressed={viewerState?.zoomMode === 'fit-page'}
                    disabled={!viewerState}
                    onClick={() => viewer()?.setZoomMode('fit-page')}
                  >
                    <FitPageIcon />
                  </ToolButton>
                </Fold>
                <Fold id="crop">
                  <ToolButton
                    label={cropButtonLabel(cropState)}
                    shortcut={CROP_SHORTCUT}
                    pressed={cropState !== 'off'}
                    busy={cropState === 'measuring'}
                    disabled={!hasDoc}
                    onClick={toggleCropMargins}
                  >
                    <CropIcon />
                  </ToolButton>
                </Fold>
                <Fold id="layout">
                  <MenuButton
                    label={`보기 방식: ${LAYOUT_LABELS[view.layoutMode]}`}
                    menuLabel="보기 방식"
                    icon={LAYOUT_ICONS[view.layoutMode]}
                    entries={viewEntries}
                    disabled={!hasDoc}
                  />
                </Fold>
              </div>

              {toolSlot ? <span role="separator" aria-orientation="vertical" className="toolbar__separator" /> : null}
            </>
          ) : null}

          {/* 시작 화면에서도 도구별로 마지막에 고른 종류를 기억하도록 슬롯은 유지합니다. */}
          {toolSlot ? (
            <div className="toolbar__slot" data-slot="annotation-tools" hidden={!hasDoc}>
              {toolSlot}
            </div>
          ) : null}
          <span className="toolbar__spacer" />
          <span role="status" className="toolbar__status">
            {opening ? (
              <>
                <span className="toolbar__spinner" aria-hidden="true" />
                <span className="toolbar__status-text">문서를 여는 중…</span>
              </>
            ) : null}
          </span>

          {/* 접어도 모자랄 만큼 좁으면(엔진 경고 배지 등) 가로로 스크롤되며, 이때도 보기 묶음은 오른쪽 끝에 붙어 늘 보입니다. */}
          <div role="group" aria-label="보기" className="toolbar__group toolbar__group--end">
            {hasDoc ? (
              <>
                <ToolButton
                  label="검색"
                  shortcut="Mod+F"
                  hint={overviewOpen ? '— 쪽 개요를 닫은 뒤 쓸 수 있습니다' : undefined}
                  pressed={searchOpen}
                  disabled={!hasDoc || overviewOpen}
                  onClick={() => {
                    const search = useSearchStore.getState();
                    if (search.open) search.closeSearch();
                    else search.openSearch();
                  }}
                >
                  <SearchIcon />
                </ToolButton>
                {/* 개요가 떠 있는 동안은 쪽 작업 화면이 'overview' 명령을 덮어 받아, 적용하지 않은 편집이 있으면 묻습니다. */}
                <Fold id="overview">
                  <ToolButton
                    label="쪽 개요"
                    shortcut={OVERVIEW_SHORTCUT}
                    pressed={overviewOpen}
                    disabled={!hasDoc && !overviewOpen}
                    onClick={() => runCommand('overview', 'ui')}
                  >
                    <OverviewIcon />
                  </ToolButton>
                </Fold>
              </>
            ) : null}
            <Fold id="focus">
              <ToolButton label="집중 모드" shortcut={FOCUS_SHORTCUT} pressed={focusMode} onClick={toggleFocusMode}>
                <FocusIcon />
              </ToolButton>
            </Fold>
            <MoreMenu state={state} viewEntries={viewEntries} />
          </div>
          {endSlot}
        </div>
      </ToolbarFoldContext.Provider>
    </header>
  );
}

/** 더보기 메뉴입니다. 파일 작업과 설정은 첫 단계에, 자주 쓰는 도구의 목록은 기능별로 묶습니다. */
function MoreMenu({
  state,
  viewEntries,
}: {
  state: ToolbarState;
  viewEntries: readonly MenuEntry[];
}) {
  const theme = useSettingsStore((settings) => settings.settings.appearance.theme);
  const systemDark = useSystemPrefersDark();
  const activeTabId = useDocsStore((docs) => docs.activeTabId);
  const saving = useAnnotStore((annots) => (activeTabId ? annots.tabs.get(activeTabId)?.saving ?? false : false));
  const canDetach = useDocsStore((docs) => docs.activeTabId !== null && docs.tabs.length > 1 && !docs.movingTabs.has(docs.activeTabId));
  const { count: windowCount, refresh } = useWindowCount();
  const { hasDoc } = state;
  const themeItem = (value: ThemePreference, icon: ReactNode): MenuEntry => ({
    kind: 'item',
    id: `theme-${value}`,
    label: themeLabel(value, systemDark),
    icon,
    checked: theme === value,
    onSelect: () => setTheme(value),
  });
  const groups = toolbarMenuGroups(state, viewEntries);
  const entries: (MenuEntry | MenuSection)[] = [
    { kind: 'section', id: 'view', label: '보기', icon: <FitPageIcon />, entries: groups.view },
    { kind: 'section', id: 'tools', label: '주석 도구', icon: <PenIcon />, entries: groups.tools },
    {
      kind: 'section',
      id: 'pages',
      label: '쪽 관리',
      icon: <OverviewIcon />,
      entries: [
        ...groups.pages,
        { kind: 'item', id: 'split', label: '나누기…', icon: <SplitIcon />, disabled: !hasDoc, keepsFocus: true, onSelect: splitActive },
        { kind: 'item', id: 'merge', label: '합치기…', icon: <MergeIcon />, keepsFocus: true, onSelect: mergeDocuments },
      ],
    },
    {
      kind: 'section',
      id: 'windows',
      label: '창',
      icon: <NewWindowIcon />,
      entries: windowMenuEntries({ supported: getBackend().supportsWindows(), canDetach, windowCount }),
    },
    { kind: 'separator', id: 'sep-window' },
    {
      kind: 'item',
      id: 'save-as',
      label: '다른 이름으로 저장…',
      icon: <SaveIcon />,
      shortcut: SAVE_AS_SHORTCUT,
      disabled: !hasDoc || saving,
      keepsFocus: true,
      onSelect: () => runCommand('save-as', 'ui'),
    },
    {
      kind: 'item',
      id: 'print',
      label: '인쇄…',
      icon: <PrintIcon />,
      shortcut: PRINT_SHORTCUT,
      disabled: !hasDoc,
      keepsFocus: true,
      onSelect: printActive,
    },
    {
      kind: 'item',
      id: 'scan', label: '북스캔 작업…', icon: <OpenIcon />, keepsFocus: true, onSelect: () => openScan(),
    },
    {
      kind: 'item',
      id: 'ocr',
      label: '문서 글자 인식(OCR)…',
      icon: <SearchIcon />,
      disabled: !hasDoc || saving || !isMacPlatform(),
      keepsFocus: true,
      onSelect: () => void openQuickOcr(),
    },
    { kind: 'separator', id: 'sep-theme' },
    {
      kind: 'section',
      id: 'theme',
      label: '테마',
      icon: <ThemeSystemIcon />,
      entries: [
        themeItem('system', <ThemeSystemIcon />),
        themeItem('light', <ThemeLightIcon />),
        themeItem('dark', <ThemeDarkIcon />),
      ],
    },
    {
      kind: 'item',
      id: 'shortcut-help',
      label: '단축키 도움말…',
      icon: <ListViewIcon />,
      shortcut: 'F1',
      keepsFocus: true,
      onSelect: openShortcutHelp,
    },
    {
      kind: 'item',
      id: 'settings',
      label: '설정…',
      icon: <GearIcon />,
      shortcut: SETTINGS_SHORTCUT,
      keepsFocus: true,
      onSelect: openSettings,
    },
  ];
  return (
    <MenuButton label="더보기" menuLabel="더보기" icon={<MoreIcon />} entries={entries} className="menu-trigger--more" focusFirst onOpen={refresh} />
  );
}

/** 떠 있는 창의 수입니다. 창이 앞으로 올 때와 `refresh` 를 부를 때(메뉴를 열 때) 다시 셉니다. */
function useWindowCount(): { count: number; refresh: () => void } {
  const [count, setCount] = useState(1);
  const refresh = useCallback(() => {
    getBackend()
      .listWindows()
      .then(
        (windows) => setCount(windows.length),
        (error: unknown) => console.warn('창 목록을 받지 못했습니다', error),
      );
  }, []);
  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);
  return { count, refresh };
}

/**
 * 쪽 칸에 친 글자를 쪽 번호(0부터)로 바꿉니다. 책 쪽 번호·로마 숫자(앞쪽)·`#17`(PDF 순번)은 `parsePageInput` 이 풀고,
 * 숫자만 쳤는데 범위를 벗어나면 처음(0 이하)·끝(넘침) 쪽으로 맞춥니다. 알 수 없는 글자면 null 입니다.
 */
export function resolvePageInput(text: string, bookPageStart: number | null, pageCount: number): number | null {
  const page = parsePageInput(text, bookPageStart, pageCount);
  if (page !== null || pageCount === 0) return page;
  const digits = text.trim();
  if (!/^\d+$/.test(digits)) return null;
  return Number.parseInt(digits, 10) <= 0 ? 0 : pageCount - 1;
}

/**
 * 쪽 번호 칸의 키 처리입니다. Esc 는 전역 Esc(검색 닫기)로 넘기지 않고, 입력을 되돌린 뒤(`revert`) 포커스를 문서로 돌려줍니다.
 * 화살표·Home·End 는 건드리지 않아 칸 안에서 커서만 옮깁니다(전역 쪽 넘김 키도 글자 입력란에서는 받지 않음).
 */
export function handlePageInputKey(event: { key: string; preventDefault(): void }, tabId: string | null, revert: () => void): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  revert();
  focusDocument(tabId);
}

/**
 * 현재 쪽 / 전체 쪽 입력입니다. Enter 로 이동하고, Esc 로 입력을 되돌립니다. 어느 쪽이든 뒤이어 문서로 포커스를 돌려줍니다.
 * 책 쪽 번호를 맞췄으면 그 번호(앞쪽은 로마 숫자)로 보이고 받습니다. 이동은 이동 기록에 남깁니다(`jumpTo`).
 */
function PageNavigator({ tabId, state, bookPageStart }: { tabId: string | null; state: ViewerState | null; bookPageStart: number | null }) {
  const totalId = useId();
  // 입력 중일 때만 값을 따로 들고, 아니면 뷰어의 현재 쪽을 보여 줍니다.
  const [draft, setDraft] = useState<string | null>(null);
  const shown = state ? pageLabel(state.page, bookPageStart) : '';

  /**
   * 입력한 쪽으로 이동합니다(`resolvePageInput`). 알 수 없는 글자면 입력만 되돌립니다.
   * 이동한 뒤 문서로 포커스를 돌려주는 것은 도구 막대의 위임 처리(submit, `bindToolbarFocusReturn`)가 맡습니다.
   */
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!tabId || !state || draft === null) return;
    const page = resolvePageInput(draft, bookPageStart, state.pageCount);
    if (page !== null) jumpTo(tabId, page);
    setDraft(null);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => handlePageInputKey(event, tabId, () => setDraft(null));

  return (
    <form className="page-nav" role="group" aria-label="쪽 이동" onSubmit={submit}>
      <label htmlFor={PAGE_INPUT_ID} className="visually-hidden">
        쪽 번호
      </label>
      <input
        id={PAGE_INPUT_ID}
        className="page-nav__input"
        type="text"
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="go"
        aria-describedby={totalId}
        aria-keyshortcuts={ariaKeyShortcuts(GO_TO_PAGE_SHORTCUT)}
        data-tooltip={tooltipText(
          '쪽으로 이동',
          GO_TO_PAGE_SHORTCUT,
          bookPageStart === null ? undefined : '— #17 처럼 치면 파일의 17번째 쪽',
        )}
        disabled={!state}
        size={Math.max(2, String(state?.pageCount ?? 0).length, shown.length)}
        value={draft ?? shown}
        onFocus={(event) => {
          setDraft(shown);
          event.currentTarget.select();
        }}
        onBlur={() => setDraft(null)}
        // 숫자·로마 숫자(앞쪽)·# (PDF 순번)만 받습니다.
        onChange={(event) => setDraft(event.currentTarget.value.replace(/[^0-9ivxlcdmIVXLCDM#]/g, ''))}
        onKeyDown={onKeyDown}
      />
      <span id={totalId} className="page-nav__total">
        {state ? `/ ${state.pageCount}` : '/ –'}
        <span className="visually-hidden">쪽</span>
      </span>
    </form>
  );
}
