// 앱 상태 스토어(Zustand)의 진입점입니다.
// - docs        : 열린 문서 탭, 최근 파일, 알림, 창 닫기 준비
// - settings    : 설정(테마·보기 방식·사이드바·툴팁·주석 기본값, `settings-contract.ts` 구현)
// - ui          : 화면 배치의 런타임 상태(사이드바 너비·겹침, 쪽 개요·집중 모드, 전체 화면 읽기, 돋보기)
// - search      : 검색 세션
// - close-guard : 탭·창을 닫기 전 확인 훅(M2 가 저장하지 않은 변경 확인에 사용)
// - annots      : 주석 편집 상태(`src/annot/contract.ts` 의 AnnotStore 구현)
// - bookmarks   : 책갈피의 화면 값과 이름 고치기
// - doc-state   : PDF 안에 보관하는 문서 상태 묶음(책갈피·책 쪽 번호·읽던 자리)의 미저장 판정·저장·옛 값 이전
// - doc-view    : 탭별 보기 상태(책마다 기억하는 보기 방식·표지·여백 잘라 보기·책 쪽 번호, 보기 회전)
// - nav-history : 이동 기록(뒤로·앞으로)
// - shared-change : 창 사이에 함께 쓰는 값을 바꿨음을 다른 창에 알리기(받는 쪽은 `src/chrome/shared-sync.ts`)
// - tab-transfer : 탭의 화면 상태를 다른 창에 넘길 묶음으로 만들고 풀기
// - update      : 인앱 업데이트 상태(확인·자동 확인 설정·다시 시작)
import { useAnnotStore as annotStoreForRefresh } from './annots';
import { onTabRefreshed as subscribeTabRefresh } from './docs';

export type { CropState, DocTab, DocView, DocViewStore } from './contract';
export {
  docViewOf,
  followsDefaultLayout,
  resetDocViewStore,
  useDocView,
  useDocViewStore,
  type DocViewState,
  type DocViewTab,
} from './doc-view';
export {
  clearNavHistory,
  goBack,
  goForward,
  jumpTo,
  useNavHistory,
  type NavHistoryState,
} from './nav-history';
export {
  VIEW_SAVE_DELAY_MS,
  defaultInitialView,
  errorMessage,
  fileNameOf,
  isTabMoving,
  isWindowClosing,
  onTabOpening,
  onTabRefreshed,
  resetDocsStore,
  isStartCovering,
  selectActiveTab,
  useDocsStore,
  type DirtySource,
  type DocsState,
  type ErrorSituation,
  type Notice,
  type NoticeContext,
  type OpenOptions,
  type OutlineState,
  type TabOpeningListener,
  type TabRefreshListener,
} from './docs';
export { SEARCH_CHUNK_PAGES, resetSearchStore, useSearchStore, type SearchState, type SearchStatus } from './search';
export {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_OVERLAY_BELOW_PX,
  NARROW_WINDOW_QUERY,
  LAYOUT_PREF_KEY,
  SIDEBAR_PREF_KEY,
  THEME_PREF_KEY,
  clampSidebarWidth,
  isSidebarOverlay,
  sidebarOpenNow,
  useMagnifierActive,
  useSidebarOpen,
  useSidebarOverlay,
  useUiStore,
  type SidebarPanelId,
  type ThemePreference,
  type UiState,
} from './ui';
export { announceSharedChange } from './shared-change';
export { exportTab, isTabSettled, parseTabTransfer, settleTab, type TabStoreSnapshots, type TabTransfer } from './tab-transfer';
export { createMemoryStorage, getPrefStorage, setPrefStorage, type PrefStorage } from './prefs';
export {
  SETTINGS_PREF_KEY,
  TOOLTIP_DELAY_RANGE,
  loadSettings,
  sanitizeSettings,
  useSettingsStore,
  type SettingsState,
} from './settings';
export {
  DEFAULT_SETTINGS,
  type AnnotationSettings,
  type AppearanceSettings,
  type Settings,
  type SettingsStore,
  type ThemeSetting,
  type ViewSettings,
} from './settings-contract';
export {
  registerCloseGuard,
  resetCloseGuards,
  setCloseGuardFallback,
  type CloseGuard,
  type CloseGuardFallback,
} from './close-guard';
export {
  ANNOT_LIST_CHUNK_PAGES,
  hasUnsavedAnnotationOps,
  newAnnotationId,
  primaryKindForTool,
  resetAnnotStore,
  styleFor,
  useAnnotStore,
  type AnnotListing,
  type AnnotState,
  type RecoveryPrompt,
} from './annots';
export {
  ALL_KINDS,
  ANNOT_HIGHLIGHT_MODE_PREF_KEY,
  ANNOT_STICKY_PREF_KEY,
  ANNOT_STYLES_PREF_KEY,
  COLOR_PRESETS,
  DEFAULT_STYLES,
  MARKER_WIDTH_PRESETS,
  STYLE_LIMITS,
  kindsForTool,
  strokeWidthLimits,
} from './annot-styles';
export { applyOpsToPages, findAnnotation, overlayPage, prepareCommit, type PreparedCommit } from './annot-ops';
export {
  bookmarkLabel,
  normalizeBookmarkName,
  normalizeBookmarks,
  resetBookmarkStore,
  useBookmarkStore,
  type BookmarkRename,
  type BookmarkState,
  type TabBookmarks,
} from './bookmarks';
export { adoptWrittenDocState, currentDocState, holdDocState, resetDocStateStore, whenDocStateReady } from './doc-state';
export { resetUpdateStore, useUpdateStore, type UpdateState } from './update';

// 쪽 편집 뒤 탭 갱신(refreshTab) 때 주석 스토어가 그 탭의 저장본·쪽별 주석·선택·실행 취소 기록을 다시 읽게 잇습니다.
// docs ↔ annots 를 서로 직접 import 하면 모듈 평가 순서가 꼬이므로 두 모듈을 모두 읽은 이 진입점에서 연결합니다.
// reloadTab 은 상태를 바로 비우고 다시 읽기는 저절로 이어지므로(동기) refreshTab 이 기다릴 것이 없습니다.
subscribeTabRefresh((tabId) => annotStoreForRefresh.getState().reloadTab(tabId));
