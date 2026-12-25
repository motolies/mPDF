// 테마 선택을 문서(<html data-theme>, <meta name="color-scheme">)에 반영합니다.
// 색은 `tokens.css` 의 light-dark() 가 계산된 color-scheme 을 따르므로, 여기서는 속성만 바꿉니다.
import { useSyncExternalStore } from 'react';

import { SETTINGS_PREF_KEY, useSettingsStore, type ThemePreference } from '../store';

/** 테마 반영에 필요한 최소 문서 인터페이스입니다(테스트에서 가짜 문서를 넘기기 위해 좁힘). */
export interface ThemeTarget {
  documentElement: Pick<HTMLElement, 'setAttribute' | 'removeAttribute'>;
  querySelector(selector: string): { setAttribute(name: string, value: string): void } | null;
}

/**
 * 테마 선택을 문서에 반영합니다.
 * 'system' 이면 data-theme 을 지워 CSS 기본값(`color-scheme: light dark`)이 OS 설정을 따르게 합니다.
 */
export function applyTheme(theme: ThemePreference, target: ThemeTarget = document): void {
  if (theme === 'system') target.documentElement.removeAttribute('data-theme');
  else target.documentElement.setAttribute('data-theme', theme);
  // 스크롤바·폼 컨트롤 같은 브라우저 UI 도 같은 방식을 따르도록 meta 도 맞춥니다.
  target.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme === 'system' ? 'light dark' : theme);
}

/** 지금 테마 선택입니다(설정 스토어가 원본). */
export function currentTheme(): ThemePreference {
  return useSettingsStore.getState().settings.appearance.theme;
}

/** 테마 선택을 바꿉니다(설정에 기억하고 바로 반영). */
export function setTheme(theme: ThemePreference): void {
  useSettingsStore.getState().update('appearance', { theme });
}

const THEME_ORDER: readonly ThemePreference[] = ['system', 'light', 'dark'];

/** 시스템 → 밝게 → 어둡게 → 시스템 순서로 바꿉니다. */
export function cycleTheme(): void {
  const index = THEME_ORDER.indexOf(currentTheme());
  setTheme(THEME_ORDER[(index + 1) % THEME_ORDER.length] ?? 'system');
}

/**
 * 설정의 테마를 문서에 계속 반영하고, 다른 창에서 바꾼 설정도 따라갑니다.
 * 반환값을 호출하면 구독을 끊습니다.
 */
export function bindThemeToDocument(): () => void {
  applyTheme(currentTheme());
  const unsubscribe = useSettingsStore.subscribe((state, previous) => {
    if (state.settings.appearance.theme !== previous.settings.appearance.theme) applyTheme(state.settings.appearance.theme);
  });
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SETTINGS_PREF_KEY) useSettingsStore.getState().reload();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', onStorage);
  };
}

const DARK_QUERY = '(prefers-color-scheme: dark)';

/** OS 가 어두운 테마인지 구독합니다. */
function subscribeSystemScheme(listener: () => void): () => void {
  const query = window.matchMedia(DARK_QUERY);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

/** 지금 OS 설정이 어두운 테마인지 돌려줍니다(시스템 따름 상태 표시용). */
export function useSystemPrefersDark(): boolean {
  return useSyncExternalStore(
    subscribeSystemScheme,
    () => window.matchMedia(DARK_QUERY).matches,
    () => false,
  );
}

/** 테마 선택의 화면 이름입니다. */
export function themeLabel(theme: ThemePreference, systemDark: boolean): string {
  if (theme === 'light') return '밝게';
  if (theme === 'dark') return '어둡게';
  return `시스템 설정(지금 ${systemDark ? '어둡게' : '밝게'})`;
}
