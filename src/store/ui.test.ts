import { beforeEach, describe, expect, it } from 'vitest';

import { createMemoryStorage, setPrefStorage, type PrefStorage } from './prefs';
import { SETTINGS_PREF_KEY, useSettingsStore } from './settings';
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_PREF_KEY,
  isSidebarOverlay,
  sidebarOpenNow,
  useUiStore,
} from './ui';

let storage: PrefStorage;

/** 새 저장소로 바꾸고 스토어가 그 값을 읽게 합니다(앱을 다시 켠 상황). */
function restartWith(next: PrefStorage): void {
  storage = next;
  setPrefStorage(storage);
  useUiStore.getState().reloadPrefs();
}

beforeEach(() => {
  restartWith(createMemoryStorage());
  useUiStore.setState({ overviewOpen: false, focusMode: false, settingsOpen: false, narrowWindow: false, overlaySidebarOpen: false });
});

describe('사이드바 상태 기억', () => {
  it('접기·패널은 설정에, 너비는 사이드바 키에 저장하고 다시 켜도 유지합니다', () => {
    const ui = useUiStore.getState();
    ui.toggleSidebar(false);
    ui.showSidebarPanel('outline');
    ui.setSidebarWidth(300);
    ui.toggleSidebar();

    restartWith(storage);
    expect(useSettingsStore.getState().settings.appearance).toMatchObject({ sidebarOpen: false, sidebarPanel: 'outline' });
    expect(useUiStore.getState().sidebarWidth).toBe(300);
    expect(JSON.parse(storage.getItem(SIDEBAR_PREF_KEY) ?? '{}')).toEqual({ width: 300 });
    expect(JSON.parse(storage.getItem(SETTINGS_PREF_KEY) ?? '{}').appearance).toMatchObject({ sidebarOpen: false });
  });

  it('패널을 고르면 사이드바를 엽니다', () => {
    useUiStore.getState().toggleSidebar(false);
    useUiStore.getState().showSidebarPanel('thumbnails');
    expect(useSettingsStore.getState().settings.appearance.sidebarOpen).toBe(true);
  });

  it('예전 형식({ open, panel, width })의 너비도 읽습니다', () => {
    const legacy = createMemoryStorage();
    legacy.setItem(SIDEBAR_PREF_KEY, JSON.stringify({ open: true, panel: 'outline', width: 320 }));
    restartWith(legacy);
    expect(useUiStore.getState().sidebarWidth).toBe(320);
  });

  it('너비는 허용 범위로 자릅니다', () => {
    useUiStore.getState().setSidebarWidth(10);
    expect(useUiStore.getState().sidebarWidth).toBe(SIDEBAR_MIN_WIDTH);
    useUiStore.getState().setSidebarWidth(9999);
    expect(useUiStore.getState().sidebarWidth).toBe(SIDEBAR_MAX_WIDTH);
    useUiStore.getState().setSidebarWidth(Number.NaN);
    expect(useUiStore.getState().sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
  });
});

describe('런타임 화면 상태', () => {
  it('쪽 개요·집중 모드·설정 창 상태를 바꾸고, 저장소에는 쓰지 않습니다', () => {
    const memory = createMemoryStorage();
    let writes = 0;
    restartWith({ ...memory, setItem: (key, value) => void ((writes += 1), memory.setItem(key, value)) });
    writes = 0;
    const ui = useUiStore.getState();
    ui.setOverviewOpen(true);
    ui.setFocusMode(true);
    ui.setSettingsOpen(true);
    expect(useUiStore.getState()).toMatchObject({ overviewOpen: true, focusMode: true, settingsOpen: true });
    expect(writes).toBe(0);

    // 같은 값이면 상태를 새로 만들지 않습니다(구독자가 다시 그리지 않음).
    const before = useUiStore.getState();
    ui.setFocusMode(true);
    expect(useUiStore.getState()).toBe(before);
  });
});

describe('겹쳐 띄우는 사이드바', () => {
  it("'자동'은 창이 좁을 때만, '겹치기'는 늘, '붙이기'는 겹쳐 띄우지 않습니다", () => {
    expect(isSidebarOverlay('auto', false)).toBe(false);
    expect(isSidebarOverlay('auto', true)).toBe(true);
    expect(isSidebarOverlay('overlay', false)).toBe(true);
    expect(isSidebarOverlay('docked', true)).toBe(false);
  });

  it('겹쳐 띄운 사이드바의 열림은 기억하지 않고, 붙인 사이드바의 기억을 바꾸지 않으며, 창 폭이 바뀌면 닫힙니다', () => {
    useSettingsStore.getState().update('appearance', { sidebarMode: 'auto', sidebarOpen: true });
    useUiStore.setState({ narrowWindow: true, overlaySidebarOpen: false });
    expect(sidebarOpenNow()).toBe(false);

    useUiStore.getState().toggleSidebar();
    expect(sidebarOpenNow()).toBe(true);
    useUiStore.getState().toggleSidebar();
    expect(sidebarOpenNow()).toBe(false);
    useUiStore.getState().showSidebarPanel('bookmarks');
    expect(useUiStore.getState().overlaySidebarOpen).toBe(true);
    expect(useSettingsStore.getState().settings.appearance).toMatchObject({ sidebarOpen: true, sidebarPanel: 'bookmarks' });

    useUiStore.getState().setNarrowWindow(false);
    expect(useUiStore.getState().overlaySidebarOpen).toBe(false);
    // 넓어지면 붙인 사이드바의 기억대로 보입니다.
    expect(sidebarOpenNow()).toBe(true);
  });
});

describe('전체 화면 읽기·돋보기 상태', () => {
  it('바꾸고, 같은 값이면 상태를 새로 만들지 않습니다', () => {
    const ui = useUiStore.getState();
    ui.setReadingFullscreen(true);
    ui.setMagnifierPinned(true);
    ui.setMagnifierHeld(true);
    expect(useUiStore.getState()).toMatchObject({ readingFullscreen: true, magnifierPinned: true, magnifierHeld: true });
    const before = useUiStore.getState();
    ui.setMagnifierHeld(true);
    expect(useUiStore.getState()).toBe(before);
    useUiStore.setState({ readingFullscreen: false, magnifierPinned: false, magnifierHeld: false });
  });
});
