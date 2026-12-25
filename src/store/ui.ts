// 화면 배치의 런타임 상태 스토어입니다(사이드바 너비·겹침, 쪽 개요·집중 모드, 전체 화면 읽기, 돋보기).
// 테마·보기 방식·사이드바 열림/패널의 원본은 설정 스토어(`settings.ts`)이고, 이 스토어의 사이드바 동작은
// 그 설정을 바꿉니다(다음 실행에도 같은 상태로 시작). 단 문서 위에 겹쳐 띄운 사이드바의 열림은 기억하지 않습니다.
import { create } from 'zustand';

import { readPref, writePref } from './prefs';
import { useSettingsStore } from './settings';
import type { AppearanceSettings, ThemeSetting } from './settings-contract';

/** 테마 선택입니다. 'system' 은 OS 설정을 따릅니다. */
export type ThemePreference = ThemeSetting;

/** 사이드바 패널 식별자입니다('thumbnails', 'outline', 'bookmarks', 'annotations', 'search'). */
export type SidebarPanelId = string;

export const SIDEBAR_MIN_WIDTH = 160;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_DEFAULT_WIDTH = 240;
/** 사이드바 '자동' 방식에서 이 폭(CSS 픽셀)보다 좁은 창이면 사이드바를 문서 위에 겹쳐 띄웁니다. */
export const SIDEBAR_OVERLAY_BELOW_PX = 1000;
/** 좁은 창을 알아보는 미디어 조건입니다. */
export const NARROW_WINDOW_QUERY = `(max-width: ${SIDEBAR_OVERLAY_BELOW_PX - 0.02}px)`;

/** 예전 설정 키입니다. 설정 스토어가 처음 한 번 옮겨 옵니다. 사이드바 너비는 계속 'mpdf.sidebar' 에 둡니다. */
export const THEME_PREF_KEY = 'mpdf.theme';
export const SIDEBAR_PREF_KEY = 'mpdf.sidebar';
export const LAYOUT_PREF_KEY = 'mpdf.layout';

export interface UiState {
  /** 사이드바 너비(CSS 픽셀)입니다. 항상 최소·최대 범위 안입니다. */
  sidebarWidth: number;
  /** 창 폭이 `SIDEBAR_OVERLAY_BELOW_PX` 보다 좁은지 여부입니다(사이드바 '자동' 방식의 판단). */
  narrowWindow: boolean;
  /** 문서 위에 겹쳐 띄운 사이드바가 열려 있는지 여부입니다. 기억하지 않고 창 폭이 바뀌면 닫힙니다. */
  overlaySidebarOpen: boolean;
  /** 쪽 개요(격자)를 문서 영역에 덮어 보이는지 여부입니다. */
  overviewOpen: boolean;
  /** 집중 모드(도구 막대·탭·사이드바를 숨기고 문서만 보기) 여부입니다. 기억하지 않습니다. */
  focusMode: boolean;
  /** 전체 화면으로 읽기(창 전체 화면 + 집중 모드)를 켰는지 여부입니다. 기억하지 않습니다. */
  readingFullscreen: boolean;
  /** 메뉴로 켜 둔 돋보기입니다(Esc 로 끔). */
  magnifierPinned: boolean;
  /** 돋보기 키(Z)를 누르고 있는 동안 true 입니다. */
  magnifierHeld: boolean;
  /** 설정 대화상자가 열려 있는지 여부입니다. */
  settingsOpen: boolean;

  /**
   * 사이드바를 열거나 닫습니다. 인자가 없으면 뒤집습니다.
   * 문서 옆에 붙인 사이드바는 설정에 기억하고, 겹쳐 띄운 사이드바는 기억하지 않습니다.
   */
  toggleSidebar(open?: boolean): void;
  /** 패널을 고르고 사이드바를 엽니다(패널은 설정에 기억). */
  showSidebarPanel(panel: SidebarPanelId): void;
  setSidebarWidth(width: number): void;
  /** 창 폭이 좁은지 알려 줍니다. 바뀌면 겹쳐 띄운 사이드바를 닫습니다. */
  setNarrowWindow(narrow: boolean): void;
  setOverviewOpen(open: boolean): void;
  setFocusMode(on: boolean): void;
  setReadingFullscreen(on: boolean): void;
  setMagnifierPinned(on: boolean): void;
  setMagnifierHeld(on: boolean): void;
  setSettingsOpen(open: boolean): void;
  /** 저장소의 값을 다시 읽습니다(다른 창의 변경 반영, 테스트). */
  reloadPrefs(): void;
}

/** 너비를 허용 범위로 자릅니다. 숫자가 아니면 기본 너비입니다. */
export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

/** 사이드바를 문서 위에 겹쳐 띄우는지 정합니다('auto' 는 창이 좁을 때만). */
export function isSidebarOverlay(mode: AppearanceSettings['sidebarMode'], narrowWindow: boolean): boolean {
  return mode === 'overlay' || (mode === 'auto' && narrowWindow);
}

/** 저장소의 사이드바 너비를 읽습니다. 예전 형식({ open, panel, width })에서도 너비만 씁니다. */
function loadSidebarWidth(): number {
  const raw = readPref(SIDEBAR_PREF_KEY);
  const width = typeof raw === 'object' && raw !== null ? (raw as { width?: unknown }).width : undefined;
  return clampSidebarWidth(typeof width === 'number' ? width : SIDEBAR_DEFAULT_WIDTH);
}

/** 지금 창이 좁은지 읽습니다. 창이 없는 환경(테스트)에서는 넓은 것으로 봅니다. */
function readNarrowWindow(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(NARROW_WINDOW_QUERY).matches;
}

export const useUiStore = create<UiState>()((set, get) => {
  /** 지금 사이드바가 겹쳐 뜨는 방식인지 봅니다. */
  const overlayNow = () => isSidebarOverlay(useSettingsStore.getState().settings.appearance.sidebarMode, get().narrowWindow);

  return {
    sidebarWidth: loadSidebarWidth(),
    narrowWindow: readNarrowWindow(),
    overlaySidebarOpen: false,
    overviewOpen: false,
    focusMode: false,
    readingFullscreen: false,
    magnifierPinned: false,
    magnifierHeld: false,
    settingsOpen: false,

    toggleSidebar: (open) => {
      if (overlayNow()) {
        set({ overlaySidebarOpen: open ?? !get().overlaySidebarOpen });
        return;
      }
      const current = useSettingsStore.getState().settings.appearance.sidebarOpen;
      useSettingsStore.getState().update('appearance', { sidebarOpen: open ?? !current });
    },

    showSidebarPanel: (panel) => {
      if (overlayNow()) {
        useSettingsStore.getState().update('appearance', { sidebarPanel: panel });
        set({ overlaySidebarOpen: true });
        return;
      }
      useSettingsStore.getState().update('appearance', { sidebarPanel: panel, sidebarOpen: true });
    },

    setSidebarWidth: (width) => {
      const sidebarWidth = clampSidebarWidth(width);
      set({ sidebarWidth });
      // 예전 키에 들어 있던 다른 값(open, panel)은 설정 스토어로 옮겨 갔으므로 너비만 남깁니다.
      writePref(SIDEBAR_PREF_KEY, { width: sidebarWidth });
    },

    setNarrowWindow: (narrow) => {
      if (get().narrowWindow !== narrow) set({ narrowWindow: narrow, overlaySidebarOpen: false });
    },

    setOverviewOpen: (open) => {
      if (get().overviewOpen !== open) set({ overviewOpen: open });
    },

    setFocusMode: (on) => {
      if (get().focusMode !== on) set({ focusMode: on });
    },

    setReadingFullscreen: (on) => {
      if (get().readingFullscreen !== on) set({ readingFullscreen: on });
    },

    setMagnifierPinned: (on) => {
      if (get().magnifierPinned !== on) set({ magnifierPinned: on });
    },

    setMagnifierHeld: (on) => {
      if (get().magnifierHeld !== on) set({ magnifierHeld: on });
    },

    setSettingsOpen: (open) => {
      if (get().settingsOpen !== open) set({ settingsOpen: open });
    },

    reloadPrefs: () => {
      useSettingsStore.getState().reload();
      set({ sidebarWidth: loadSidebarWidth() });
    },
  };
});

/** 사이드바가 지금 문서 위에 겹쳐 뜨는 방식인지 구독합니다. */
export function useSidebarOverlay(): boolean {
  const mode = useSettingsStore((state) => state.settings.appearance.sidebarMode);
  const narrow = useUiStore((state) => state.narrowWindow);
  return isSidebarOverlay(mode, narrow);
}

/** 사이드바가 지금 열려 있는지 구독합니다(붙인 방식은 설정, 겹친 방식은 이 스토어의 값). */
export function useSidebarOpen(): boolean {
  const overlay = useSidebarOverlay();
  const docked = useSettingsStore((state) => state.settings.appearance.sidebarOpen);
  const floating = useUiStore((state) => state.overlaySidebarOpen);
  return overlay ? floating : docked;
}

/** 사이드바가 지금 열려 있는지 돌려줍니다(훅 밖에서 씀). */
export function sidebarOpenNow(): boolean {
  const ui = useUiStore.getState();
  const appearance = useSettingsStore.getState().settings.appearance;
  return isSidebarOverlay(appearance.sidebarMode, ui.narrowWindow) ? ui.overlaySidebarOpen : appearance.sidebarOpen;
}

/** 돋보기를 지금 보여야 하는지 구독합니다(켜 두었거나 키를 누르고 있음). */
export function useMagnifierActive(): boolean {
  return useUiStore((state) => state.magnifierPinned || state.magnifierHeld);
}
