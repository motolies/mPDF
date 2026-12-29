// 도구 막대 메뉴 항목입니다.
// - '보기 방식' 메뉴: 보기 방식 세 가지와 그 책의 보기 옵션(표지·여백 잘라 보기·돋보기·보기 회전·전체 화면·책 쪽 번호)
// - 더보기 메뉴에 들어갈, 좁은 창에서 접힌 도구 막대 항목(`toolbar-overflow.ts`)
// 도구 막대와 같은 이름·아이콘·단축키를 쓰고, 분할 단추(형광펜▾·도형▾)는 종류별 항목으로 풉니다.
import type { ReactNode } from 'react';

import type { Tool } from '../annot/contract';
import { useAnnotStore, useDocsStore, useUiStore, type CropState, type DocView } from '../store';
import type { PageLayoutMode, ViewerState } from '../viewer/contract';
import { getViewer } from '../viewer';
import { toggleSplit } from '../viewer/panes';
import { MARKUP_TOOLS, SHAPE_TOOLS, TOOL_META } from './annot-meta';
import { FOCUS_SHORTCUT, OVERVIEW_SHORTCUT, readingFullscreenShortcut, toggleFocusMode } from './app-actions';
import { openBookPageDialog } from './BookPageDialog';
import { runCommand } from './commands';
import {
  BackIcon,
  BookmarkIcon,
  ContinuousIcon,
  CropIcon,
  FitPageIcon,
  FitWidthIcon,
  FocusIcon,
  ForwardIcon,
  FullscreenIcon,
  MagnifierIcon,
  OverviewIcon,
  PageNumberIcon,
  PinIcon,
  RotateClockwiseIcon,
  RotateCounterClockwiseIcon,
  SidebarIcon,
  SinglePageIcon,
  SpreadIcon,
} from './icons';
import type { MenuEntry, MenuItemEntry } from './MenuButton';
import { FOLD_ORDER, type FoldId } from './toolbar-overflow';
import {
  BACK_SHORTCUT,
  BOOKMARK_SHORTCUT,
  CROP_SHORTCUT,
  FIT_PAGE_SHORTCUT,
  FIT_WIDTH_SHORTCUT,
  FORWARD_SHORTCUT,
  LAYOUT_LABELS,
  LAYOUT_MODES,
  LAYOUT_SHORTCUTS,
  MAGNIFIER_KEY,
  ROTATE_CCW_SHORTCUT,
  ROTATE_CW_SHORTCUT,
  SIDEBAR_SHORTCUT,
  applyLayoutMode,
  goBackActive,
  goForwardActive,
  rotateActiveView,
  toggleBookmarkAtCurrentPage,
  toggleCoverAlone,
  toggleCropMargins,
  toggleMagnifier,
} from './view-commands';

/** 보기 방식별 아이콘입니다. */
export const LAYOUT_ICONS: Readonly<Record<PageLayoutMode, ReactNode>> = {
  continuous: <ContinuousIcon />,
  single: <SinglePageIcon />,
  spread: <SpreadIcon />,
};

/** 여백 잘라 보기 단추의 상태별 이름(접근 가능한 이름이자 툴팁)입니다. 접혀 더보기 메뉴에 들어가도 같은 이름을 씁니다. */
const CROP_LABELS: Readonly<Record<CropState, string>> = {
  off: '여백 잘라 보기',
  measuring: '여백 잘라 보기 · 재는 중',
  on: '여백 잘라 보기 · 켜짐',
  none: '여백 잘라 보기 · 켜짐, 잘라 낼 여백 없음',
};

/** 여백 잘라 보기 단추의 이름입니다. 꺼짐 밖의 상태(재는 중·켜짐·여백 없음)를 덧붙입니다. */
export function cropButtonLabel(state: CropState): string {
  return CROP_LABELS[state];
}

/** '보기 방식' 메뉴를 만드는 데 쓰는 상태입니다. */
export interface ViewMenuState {
  /** 활성 탭입니다. 없으면 문서에 작용하는 항목을 쓸 수 없습니다. */
  tabId: string | null;
  /** 활성 탭의 보기 상태입니다. */
  view: DocView;
  /** 메뉴로 켜 둔 돋보기인지입니다. */
  magnifier: boolean;
  /** 전체 화면으로 읽는 중인지입니다. */
  readingFullscreen: boolean;
  split: boolean;
}

/**
 * '보기 방식' 메뉴 항목입니다. 세 가지 방식(하나 고르기) 뒤에 그 책의 보기 옵션을 둡니다.
 * 보기 방식·표지·여백 잘라 보기·책 쪽 번호는 그 책에 기억하고, 돋보기·보기 회전·전체 화면은 기억하지 않습니다.
 * 도구 막대에서 접히면 같은 항목이 더보기 메뉴에 들어갑니다.
 */
export function viewMenuEntries({ tabId, view, magnifier, readingFullscreen, split }: ViewMenuState): MenuEntry[] {
  const disabled = tabId === null;
  return [
    ...LAYOUT_MODES.map(
      (mode): MenuItemEntry => ({
        kind: 'item',
        id: mode,
        label: LAYOUT_LABELS[mode],
        icon: LAYOUT_ICONS[mode],
        shortcut: LAYOUT_SHORTCUTS[mode],
        checked: view.layoutMode === mode,
        disabled,
        onSelect: () => applyLayoutMode(mode),
      }),
    ),
    { kind: 'separator', id: 'sep-view-options' },
    {
      kind: 'item',
      id: 'split-view',
      label: '나란히 보기',
      role: 'checkbox',
      checked: split,
      disabled,
      onSelect: () => {
        if (tabId) toggleSplit(tabId);
      },
    },
    {
      kind: 'item',
      id: 'cover-alone',
      label: '첫 쪽을 표지로 따로 두기',
      role: 'checkbox',
      checked: view.coverAlone,
      disabled,
      onSelect: toggleCoverAlone,
    },
    {
      kind: 'item',
      id: 'crop-margins',
      label: '여백 잘라 보기',
      icon: <CropIcon />,
      shortcut: CROP_SHORTCUT,
      role: 'checkbox',
      checked: view.cropMargins,
      disabled,
      onSelect: toggleCropMargins,
    },
    {
      kind: 'item',
      id: 'magnifier',
      label: '돋보기',
      icon: <MagnifierIcon />,
      // 메뉴의 체크는 켜 두기이고, 키는 누르는 동안만 켭니다.
      shortcut: MAGNIFIER_KEY,
      role: 'checkbox',
      checked: magnifier,
      disabled,
      onSelect: toggleMagnifier,
    },
    {
      kind: 'item',
      id: 'rotate-cw',
      label: '시계 방향으로 돌리기',
      icon: <RotateClockwiseIcon />,
      shortcut: ROTATE_CW_SHORTCUT,
      disabled,
      onSelect: () => rotateActiveView(90),
    },
    {
      kind: 'item',
      id: 'rotate-ccw',
      label: '반시계 방향으로 돌리기',
      icon: <RotateCounterClockwiseIcon />,
      shortcut: ROTATE_CCW_SHORTCUT,
      disabled,
      onSelect: () => rotateActiveView(-90),
    },
    { kind: 'separator', id: 'sep-view-more' },
    {
      kind: 'item',
      id: 'reading-fullscreen',
      label: '전체 화면으로 읽기',
      icon: <FullscreenIcon />,
      shortcut: readingFullscreenShortcut(),
      role: 'checkbox',
      checked: readingFullscreen,
      onSelect: () => runCommand('reading-fullscreen', 'ui'),
    },
    {
      kind: 'item',
      id: 'book-page',
      label: '책 쪽 번호 맞추기…',
      icon: <PageNumberIcon />,
      disabled,
      // 대화상자가 포커스를 가져갑니다(닫히면 대화상자 처리가 문서로 돌려줌).
      keepsFocus: true,
      onSelect: () => {
        if (tabId) openBookPageDialog(tabId);
      },
    },
  ];
}

/** 더보기 메뉴의 접힌 항목을 만드는 데 쓰는 도구 막대 상태입니다. */
export interface ToolbarState {
  hasDoc: boolean;
  viewerState: ViewerState | null;
  sidebarOpen: boolean;
  bookmarked: boolean;
  overviewOpen: boolean;
  reference: boolean;
  focusMode: boolean;
  tool: Tool;
  /** 도구 유지가 켜져 있는지입니다. */
  sticky: boolean;
  /** 이동 기록에서 뒤로·앞으로 갈 수 있는지입니다. */
  canBack: boolean;
  canForward: boolean;
  /** 활성 탭의 여백 잘라 보기 상태입니다. 열린 문서가 없으면 'off' 입니다. */
  cropState: CropState;
}

/** 활성 탭의 뷰어입니다. */
function activeViewer() {
  const tabId = useDocsStore.getState().activeTabId;
  return tabId ? getViewer(tabId) : null;
}

/**
 * 접힌 항목을 더보기 메뉴 항목으로 바꿉니다. 도구 막대와 같은 순서(왼쪽부터)이고 같은 이름·단축키를 씁니다.
 * 켜고 끄는 단추는 menuitemcheckbox, 여럿 중 하나(맞춤·보기 방식·주석 도구)는 menuitemradio 입니다.
 * `viewEntries` 는 '보기 방식' 메뉴의 항목(`viewMenuEntries`)입니다.
 */
export function foldedMenuEntries(folded: ReadonlySet<FoldId>, state: ToolbarState, viewEntries: readonly MenuEntry[]): MenuEntry[] {
  if (folded.size === 0) return [];
  const entries: MenuEntry[] = [];
  const toolsDisabled = !state.hasDoc || state.overviewOpen || state.reference;

  if (folded.has('sidebar')) {
    entries.push({
      kind: 'item',
      id: 'fold-sidebar',
      label: '사이드바',
      icon: <SidebarIcon />,
      shortcut: SIDEBAR_SHORTCUT,
      role: 'checkbox',
      checked: state.hasDoc && state.sidebarOpen,
      disabled: !state.hasDoc,
      onSelect: () => useUiStore.getState().toggleSidebar(),
    });
  }
  if (folded.has('history')) {
    entries.push(
      {
        kind: 'item',
        id: 'fold-back',
        label: '뒤로',
        icon: <BackIcon />,
        shortcut: BACK_SHORTCUT,
        disabled: !state.canBack,
        onSelect: goBackActive,
      },
      {
        kind: 'item',
        id: 'fold-forward',
        label: '앞으로',
        icon: <ForwardIcon />,
        shortcut: FORWARD_SHORTCUT,
        disabled: !state.canForward,
        onSelect: goForwardActive,
      },
    );
  }
  if (folded.has('bookmark')) {
    entries.push({
      kind: 'item',
      id: 'fold-bookmark',
      label: '현재 쪽 책갈피',
      icon: <BookmarkIcon filled={state.bookmarked} />,
      shortcut: BOOKMARK_SHORTCUT,
      role: 'checkbox',
      checked: state.bookmarked,
      disabled: !state.viewerState,
      // 새로 달면 사이드바의 이름 입력란이 포커스를 받습니다.
      keepsFocus: !state.bookmarked && !state.focusMode,
      onSelect: toggleBookmarkAtCurrentPage,
    });
  }
  if (folded.has('fit-width')) {
    entries.push({
      kind: 'item',
      id: 'fold-fit-width',
      label: '폭 맞춤',
      icon: <FitWidthIcon />,
      shortcut: FIT_WIDTH_SHORTCUT,
      checked: state.viewerState?.zoomMode === 'fit-width',
      disabled: !state.viewerState,
      onSelect: () => activeViewer()?.setZoomMode('fit-width'),
    });
  }
  if (folded.has('fit-page')) {
    entries.push({
      kind: 'item',
      id: 'fold-fit-page',
      label: '쪽 맞춤',
      icon: <FitPageIcon />,
      shortcut: FIT_PAGE_SHORTCUT,
      checked: state.viewerState?.zoomMode === 'fit-page',
      disabled: !state.viewerState,
      onSelect: () => activeViewer()?.setZoomMode('fit-page'),
    });
  }
  // 보기 방식도 접혔으면 그 묶음에 같은 '여백 잘라 보기' 항목이 있으므로 따로 넣지 않습니다.
  if (folded.has('crop') && !folded.has('layout')) {
    entries.push({
      kind: 'item',
      id: 'fold-crop',
      label: cropButtonLabel(state.cropState),
      icon: <CropIcon />,
      shortcut: CROP_SHORTCUT,
      role: 'checkbox',
      checked: state.cropState !== 'off',
      disabled: !state.hasDoc,
      onSelect: toggleCropMargins,
    });
  }
  if (folded.has('layout')) {
    entries.push({ kind: 'group-label', id: 'fold-layout-label', label: '보기 방식' }, ...viewEntries);
  }

  const toolFolds: Array<[FoldId, readonly Tool[]]> = [
    ['tool-extract', ['extract']],
    ['tool-markup', MARKUP_TOOLS],
    ['tool-freeText', ['freeText']],
    ['tool-shapes', SHAPE_TOOLS],
    ['tool-ink', ['ink']],
    ['tool-note', ['note']],
    ['tool-eraser', ['eraser']],
  ];
  const foldedTools = toolFolds.filter(([id]) => folded.has(id)).flatMap(([, tools]) => tools);
  if (foldedTools.length > 0 || folded.has('pin')) {
    if (entries.length > 0) entries.push({ kind: 'separator', id: 'fold-sep-tools' });
    entries.push({ kind: 'group-label', id: 'fold-tools-label', label: '주석 도구' }, ...foldedTools.map((tool) => toolEntry(tool, state)));
  }
  if (folded.has('pin')) {
    entries.push({
      kind: 'item',
      id: 'fold-pin',
      label: '도구 유지',
      icon: <PinIcon />,
      role: 'checkbox',
      checked: state.sticky,
      disabled: toolsDisabled,
      onSelect: () => {
        const annot = useAnnotStore.getState();
        annot.setToolSticky(!annot.toolSticky);
      },
    });
  }

  const viewItems: MenuEntry[] = [];
  if (folded.has('overview')) {
    viewItems.push({
      kind: 'item',
      id: 'fold-overview',
      label: '쪽 개요',
      icon: <OverviewIcon />,
      shortcut: OVERVIEW_SHORTCUT,
      role: 'checkbox',
      checked: state.overviewOpen,
      disabled: !state.hasDoc && !state.overviewOpen,
      // 쪽 개요가 열리면 그쪽이 포커스를 가져갑니다.
      keepsFocus: true,
      onSelect: () => runCommand('overview', 'ui'),
    });
  }
  if (folded.has('focus')) {
    viewItems.push({
      kind: 'item',
      id: 'fold-focus',
      label: '집중 모드',
      icon: <FocusIcon />,
      shortcut: FOCUS_SHORTCUT,
      role: 'checkbox',
      checked: state.focusMode,
      onSelect: toggleFocusMode,
    });
  }
  if (viewItems.length > 0) {
    if (entries.length > 0) entries.push({ kind: 'separator', id: 'fold-sep-view' });
    entries.push(...viewItems);
  }
  return entries;
}

/** 주석 도구 하나의 항목입니다. */
function toolEntry(tool: Tool, state: ToolbarState): MenuItemEntry {
  const meta = TOOL_META[tool];
  return {
    kind: 'item',
    id: `fold-tool-${tool}`,
    label: meta.label,
    icon: meta.icon,
    shortcut: meta.shortcut,
    checked: state.tool === tool,
    disabled: !state.hasDoc || state.overviewOpen || state.reference,
    onSelect: () => useAnnotStore.getState().setTool(tool),
  };
}

/** 창 너비에 따라 위치가 바뀌지 않도록 접을 수 있는 항목을 모두 같은 묶음에 배치합니다. */
export function toolbarMenuGroups(state: ToolbarState, viewEntries: readonly MenuEntry[]) {
  const tools = new Set(FOLD_ORDER.filter((id) => id.startsWith('tool-') || id === 'pin'));
  const view = new Set(FOLD_ORDER.filter((id) => !tools.has(id) && id !== 'overview'));
  return {
    view: foldedMenuEntries(view, state, viewEntries.filter((entry) => entry.id !== 'book-page')),
    tools: [
      toolEntry('hand', state),
      toolEntry('select', state),
      ...foldedMenuEntries(tools, state, []).filter((entry) => entry.kind !== 'group-label'),
    ],
    pages: [
      ...foldedMenuEntries(new Set(['overview']), state, []),
      ...viewEntries.filter((entry) => entry.id === 'book-page'),
    ],
  };
}
