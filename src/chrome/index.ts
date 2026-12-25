// 앱 크롬 UI(도구 막대, 탭 막대, 사이드바, 검색, 시작 화면, 알림)의 진입점입니다.
// M2 확장 지점:
//   - 도구 막대 슬롯 : <Toolbar toolSlot={...} />  (버튼은 ToolButton 사용 권장)
//   - 사이드바 패널  : <Sidebar panels={[...DEFAULT_SIDEBAR_PANELS, myPanel]} />  (SidebarPanelDef)
//   - 단축키         : registerShortcut({ keys: 'V', run }) 또는 useShortcut('V', run)
//   - 쪽 오버레이    : <DocumentArea renderPageOverlay={...} />
//   - 앱 명령        : registerCommand('save', handler) + runCommand('save', 'shortcut')  (메뉴 명령과 같은 표)
export { useAppBootstrap } from './bootstrap';
export { AnnotationTools } from './AnnotationTools';
export { AnnotationListPanel } from './AnnotationListPanel';
export { BookPageDialogHost, openBookPageDialog } from './BookPageDialog';
export { DialogHost } from './DialogHost';
export { PropertiesBar } from './PropertiesBar';
export { registerAnnotCommands, registerAnnotShortcuts, escapeAnnotationStep } from './annot-commands';
export { createUnsavedChangesGuard, registerAnnotCloseHandling } from './close-flow';
export { askGuardFallback, askUnsavedChanges, settleDialog, useDialogStore } from './dialogs';
export {
  DUPLICATE_WINDOW_MS,
  createCommandBus,
  registerCommand,
  runCommand,
  type CommandBus,
  type CommandSource,
} from './commands';
export { DocumentArea, type DocumentAreaProps } from './DocumentArea';
export { EngineBadge } from './EngineBadge';
export * from './icons';
export { Notices } from './Notices';
export { ANNOTATIONS_PANEL, BOOKMARKS_PANEL, DEFAULT_SIDEBAR_PANELS, OUTLINE_PANEL, SEARCH_PANEL, THUMBNAILS_PANEL } from './panels';
export { StartScreen } from './StartScreen';
export { SearchResultsPanel } from './SearchResultsPanel';
export { BookmarksPanel } from './BookmarksPanel';
export {
  BOOKMARK_SHORTCUT,
  LAYOUT_LABELS,
  LAYOUT_MODES,
  LAYOUT_SHORTCUTS,
  activateLink,
  applyLayoutMode,
  blockNativeContextMenu,
  currentLayoutMode,
  keepsNativeContextMenu,
  pageStepAvailability,
  stepPage,
  registerLayoutCommands,
  registerViewShortcuts,
  setDefaultLayoutMode,
  toggleBookmarkAtCurrentPage,
} from './view-commands';
export {
  FOCUS_SHORTCUT,
  PRINT_SHORTCUT,
  SETTINGS_SHORTCUT,
  mergeDocuments,
  openSettings,
  printActive,
  registerAppActionCommands,
  registerAppActionShortcuts,
  setReadingFullscreen,
  splitActive,
  toggleFocusMode,
  toggleOverview,
  toggleReadingFullscreen,
} from './app-actions';
export { FocusReveal } from './FocusReveal';
export { MenuButton, type MenuButtonProps, type MenuEntry } from './MenuButton';
export { OverviewHost } from './OverviewHost';
export { ReadingProgress } from './ReadingProgress';
export { SettingsDialog } from './SettingsDialog';
export { bindAnnotationSettings, defaultStyleFor, resetToolStyles } from './settings-sync';
export { TooltipLayer } from './TooltipLayer';
export { TOOLTIP_WARM_MS, createTooltipController, placeTooltip, tooltipText } from './tooltip';
export { SearchBar } from './SearchBar';
export {
  ariaKeyShortcuts,
  createShortcutManager,
  formatCombo,
  getShortcutManager,
  isEditableTarget,
  isMacPlatform,
  registerShortcut,
  useShortcut,
  type ShortcutDefinition,
  type ShortcutManager,
  type ShortcutOptions,
} from './shortcuts';
export { Sidebar, type SidebarPanelDef, type SidebarProps } from './Sidebar';
export { TabBar } from './TabBar';
export { UpdateBadge } from './UpdateBadge';
export { applyTheme, bindThemeToDocument, currentTheme, cycleTheme, setTheme } from './theme';
export { ToolButton, type ToolButtonProps } from './ToolButton';
export { Toolbar, type ToolbarProps } from './Toolbar';
