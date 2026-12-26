// 설정 스토어입니다(`settings-contract.ts` 의 `SettingsStore` 구현).
// - 값은 설정 저장소(`prefs`)의 'mpdf.settings' 에 한 덩어리로 기억하고, 빠지거나 틀린 필드는 기본값으로 채웁니다.
// - 이 키가 아직 없으면 예전 키(mpdf.theme, mpdf.sidebar, mpdf.layout, mpdf.annot.sticky)의 값을 처음 한 번 옮겨 옵니다.
// - 테마·보기 방식·사이드바 열림/패널의 원본은 이 스토어입니다(화면은 이 값을 읽습니다).
import { create } from 'zustand';

import type { AnnotKind, AnnotStyle } from '../ipc';
import type { PageLayoutMode, PaperTone, TurnSensitivity } from '../viewer/contract';
import { storedStrokeWidthLimits } from './annot-styles';
import { readPref, writePref } from './prefs';
import { announceSharedChange } from './shared-change';
import {
  DEFAULT_SETTINGS,
  type AnnotationSettings,
  type AppearanceSettings,
  type Settings,
  type SettingsStore,
  type ThemeSetting,
  type ViewSettings,
} from './settings-contract';

export const SETTINGS_PREF_KEY = 'mpdf.settings';
/** 옮겨 오는 예전 키입니다. */
const LEGACY_KEYS = {
  theme: 'mpdf.theme',
  sidebar: 'mpdf.sidebar',
  layout: 'mpdf.layout',
  sticky: 'mpdf.annot.sticky',
} as const;

/** 툴팁 지연의 허용 범위(밀리초)입니다. */
export const TOOLTIP_DELAY_RANGE = { min: 0, max: 2000 } as const;

const ANNOT_KINDS: readonly AnnotKind[] = [
  'highlight',
  'underline',
  'strikeout',
  'areaHighlight',
  'marker',
  'freeText',
  'square',
  'circle',
  'line',
  'arrow',
  'ink',
  'note',
];
const HEX = /^#[0-9a-f]{6}$/;

/** 객체가 아니면 빈 객체로 바꿉니다. */
function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

/** 허용 값 중 하나면 그 값, 아니면 기본값입니다. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** 참·거짓이면 그 값, 아니면 기본값입니다. */
function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** 수를 범위로 자르고, 수가 아니면 기본값입니다. */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.min(max, Math.max(min, value))) : fallback;
}

/** 보기 설정을 검증합니다. */
function sanitizeView(raw: unknown): ViewSettings {
  const value = asRecord(raw);
  const d = DEFAULT_SETTINGS.view;
  return {
    layoutMode: oneOf<PageLayoutMode>(value.layoutMode, ['continuous', 'single', 'spread'], d.layoutMode),
    zoomMode: oneOf(value.zoomMode, ['fit-width', 'fit-page'] as const, d.zoomMode),
    openAt: oneOf(value.openAt, ['last', 'first'] as const, d.openAt),
    pageTurnAnimation: bool(value.pageTurnAnimation, d.pageTurnAnimation),
    snapToFit: bool(value.snapToFit, d.snapToFit),
    turnSensitivity: oneOf<TurnSensitivity>(value.turnSensitivity, ['low', 'normal', 'high'], d.turnSensitivity),
    paperTone: oneOf<PaperTone>(value.paperTone, ['none', 'sepia', 'night'], d.paperTone),
    spreadCoverAlone: bool(value.spreadCoverAlone, d.spreadCoverAlone),
    cropMargins: bool(value.cropMargins, d.cropMargins),
  };
}

/** 화면 설정을 검증합니다. */
function sanitizeAppearance(raw: unknown): AppearanceSettings {
  const value = asRecord(raw);
  const d = DEFAULT_SETTINGS.appearance;
  return {
    theme: oneOf<ThemeSetting>(value.theme, ['system', 'light', 'dark'], d.theme),
    sidebarOpen: bool(value.sidebarOpen, d.sidebarOpen),
    sidebarPanel: typeof value.sidebarPanel === 'string' && value.sidebarPanel ? value.sidebarPanel : d.sidebarPanel,
    tooltips: bool(value.tooltips, d.tooltips),
    tooltipDelayMs: clampNumber(value.tooltipDelayMs, TOOLTIP_DELAY_RANGE.min, TOOLTIP_DELAY_RANGE.max, d.tooltipDelayMs),
    showProgress: bool(value.showProgress, d.showProgress),
    tabBar: oneOf(value.tabBar, ['auto', 'always'] as const, d.tabBar),
    sidebarMode: oneOf(value.sidebarMode, ['auto', 'docked', 'overlay'] as const, d.sidebarMode),
    startView: oneOf(value.startView, ['grid', 'list'] as const, d.startView),
  };
}

/** 모양 하나를 검증합니다. 틀리면 null(그 종류는 설정 없음)입니다. */
function sanitizeStyle(kind: AnnotKind, raw: unknown): AnnotStyle | null {
  const value = asRecord(raw);
  if (typeof value.color !== 'string' || !HEX.test(value.color.toLowerCase())) return null;
  const fill = value.fillColor;
  const number = (v: unknown, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : null;
  const opacity = number(value.opacity, 0.1, 1);
  const width = storedStrokeWidthLimits(kind);
  const strokeWidth = number(value.strokeWidth, width.min, width.max);
  const fontSize = number(value.fontSize, 6, 72);
  if (opacity === null || strokeWidth === null || fontSize === null) return null;
  return {
    color: value.color.toLowerCase(),
    fillColor: typeof fill === 'string' && HEX.test(fill.toLowerCase()) ? fill.toLowerCase() : null,
    opacity,
    strokeWidth,
    fontSize,
  };
}

/** 주석 설정을 검증합니다. */
function sanitizeAnnotation(raw: unknown): AnnotationSettings {
  const value = asRecord(raw);
  const d = DEFAULT_SETTINGS.annotation;
  const stored = asRecord(value.defaultStyles);
  const defaultStyles: Partial<Record<AnnotKind, AnnotStyle>> = {};
  for (const kind of ANNOT_KINDS) {
    const style = sanitizeStyle(kind, stored[kind]);
    if (style) defaultStyles[kind] = style;
  }
  return {
    keepTool: bool(value.keepTool, d.keepTool),
    defaultTool: oneOf(value.defaultTool, ['hand', 'select'] as const, d.defaultTool),
    defaultStyles,
    confirmOnClose: bool(value.confirmOnClose, d.confirmOnClose),
  };
}

/** 묶음별 검증 함수입니다. */
const SANITIZERS: { [K in keyof Settings]: (raw: unknown) => Settings[K] } = {
  view: sanitizeView,
  appearance: sanitizeAppearance,
  annotation: sanitizeAnnotation,
};

/** 저장된 값을 검증해 설정 전체로 만듭니다. */
export function sanitizeSettings(raw: unknown): Settings {
  const value = asRecord(raw);
  return {
    view: SANITIZERS.view(value.view),
    appearance: SANITIZERS.appearance(value.appearance),
    annotation: SANITIZERS.annotation(value.annotation),
  };
}

/** 예전 키의 값을 설정 모양으로 옮깁니다. 값이 없는 항목은 기본값입니다. */
function migrateLegacy(): Settings {
  const sidebar = asRecord(readPref(LEGACY_KEYS.sidebar));
  return sanitizeSettings({
    view: { layoutMode: readPref(LEGACY_KEYS.layout) },
    appearance: {
      theme: readPref(LEGACY_KEYS.theme),
      sidebarOpen: sidebar.open,
      sidebarPanel: sidebar.panel,
    },
    annotation: { keepTool: readPref(LEGACY_KEYS.sticky) },
  });
}

/** 설정을 읽습니다. 처음이면 예전 키에서 옮겨 와 바로 기억합니다. */
export function loadSettings(): Settings {
  const stored = readPref(SETTINGS_PREF_KEY);
  if (stored !== null) return sanitizeSettings(stored);
  const migrated = migrateLegacy();
  writePref(SETTINGS_PREF_KEY, migrated);
  return migrated;
}

/** 설정 스토어 전체 상태입니다. */
export interface SettingsState extends SettingsStore {
  /** 저장소의 값 전체를 다시 읽습니다(앱을 다시 켠 상황, 테스트). 바뀐 묶음만 새 객체가 됩니다. */
  reload(): void;
  /** 다른 창의 변경을 저장소에서 다시 읽습니다. 창마다 두는 값은 이 창의 것을 지키고, 다른 창에 다시 알리지 않습니다. */
  reloadShared(): void;
}

/**
 * 창마다 따로 두는 화면 설정입니다. 한 창에서 사이드바를 접거나 패널을 바꿔도 다른 창에서 보던 화면이 바뀌지 않게 합니다.
 * 저장은 다른 설정과 함께 하므로, 다음 실행이나 새 창의 처음 값은 마지막에 설정을 저장한 창의 것입니다.
 */
const PER_WINDOW_APPEARANCE = ['sidebarOpen', 'sidebarPanel'] as const satisfies readonly (keyof AppearanceSettings)[];

/** `next` 에서 창마다 두는 값만 `own` 의 것으로 바꿉니다. */
function withOwnWindowValues(own: Settings, next: Settings): Settings {
  const kept = Object.fromEntries(PER_WINDOW_APPEARANCE.map((key) => [key, own.appearance[key]]));
  return { ...next, appearance: { ...next.appearance, ...kept } };
}

/** 두 설정에서 내용이 같은 묶음은 앞의 객체를 그대로 씁니다. 모두 같으면 앞의 설정 자체를 돌려줍니다. */
function keepSameSections(current: Settings, next: Settings): Settings {
  const same = (section: keyof Settings) => JSON.stringify(current[section]) === JSON.stringify(next[section]);
  if (same('view') && same('appearance') && same('annotation')) return current;
  return {
    view: same('view') ? current.view : next.view,
    appearance: same('appearance') ? current.appearance : next.appearance,
    annotation: same('annotation') ? current.annotation : next.annotation,
  };
}

/** 다른 창도 따라야 하는 값이 바뀌었는지 확인합니다. 창마다 두는 값만 바뀌었으면 false 입니다. */
function changesOtherWindows(current: Settings, next: Settings): boolean {
  return keepSameSections(current, withOwnWindowValues(current, next)) !== current;
}

export const useSettingsStore = create<SettingsState>()((set, get) => ({
  settings: loadSettings(),

  update: (section, patch) => {
    const current = get().settings;
    // 한 묶음만 바꾸고, 바꾼 값도 같은 규칙으로 검증해 범위를 벗어난 값이 기억되지 않게 합니다.
    // 다른 묶음은 같은 객체를 그대로 두어 그 묶음만 읽는 화면이 다시 그려지지 않게 합니다.
    const sanitized = SANITIZERS[section]({ ...current[section], ...patch });
    const next: Settings = { ...current, [section]: sanitized };
    writePref(SETTINGS_PREF_KEY, next);
    set({ settings: next });
    if (changesOtherWindows(current, next)) announceSharedChange('settings');
  },

  reset: (section) => {
    const current = get().settings;
    const next: Settings = section
      ? { ...current, [section]: structuredClone(DEFAULT_SETTINGS[section]) }
      : structuredClone(DEFAULT_SETTINGS);
    writePref(SETTINGS_PREF_KEY, next);
    set({ settings: next });
    if (changesOtherWindows(current, next)) announceSharedChange('settings');
  },

  reload: () => set((state) => ({ settings: keepSameSections(state.settings, loadSettings()) })),

  reloadShared: () =>
    set(({ settings }) => ({ settings: keepSameSections(settings, withOwnWindowValues(settings, loadSettings())) })),
}));
