import { beforeEach, describe, expect, it } from 'vitest';

import { createMemoryStorage, setPrefStorage, type PrefStorage } from './prefs';
import { SETTINGS_PREF_KEY, TOOLTIP_DELAY_RANGE, loadSettings, sanitizeSettings, useSettingsStore } from './settings';
import { DEFAULT_SETTINGS } from './settings-contract';

let storage: PrefStorage;

/** 새 저장소로 바꾸고 스토어가 그 값을 읽게 합니다(앱을 다시 켠 상황). */
function restartWith(next: PrefStorage): void {
  storage = next;
  setPrefStorage(storage);
  useSettingsStore.getState().reload();
}

/** 저장소에 기억된 설정입니다. */
function stored(): unknown {
  return JSON.parse(storage.getItem(SETTINGS_PREF_KEY) ?? 'null');
}

beforeEach(() => restartWith(createMemoryStorage()));

describe('설정 읽기', () => {
  it('처음이면 기본값으로 시작하고 바로 기억합니다', () => {
    expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS);
    expect(stored()).toEqual(DEFAULT_SETTINGS);
  });

  it('예전 키(테마·사이드바·보기 방식·도구 유지)의 값을 처음 한 번 옮겨 옵니다', () => {
    const legacy = createMemoryStorage();
    legacy.setItem('mpdf.theme', '"dark"');
    legacy.setItem('mpdf.sidebar', JSON.stringify({ open: false, panel: 'outline', width: 300 }));
    legacy.setItem('mpdf.layout', '"single"');
    legacy.setItem('mpdf.annot.sticky', 'true');
    restartWith(legacy);

    const { settings } = useSettingsStore.getState();
    expect(settings.appearance).toMatchObject({ theme: 'dark', sidebarOpen: false, sidebarPanel: 'outline' });
    expect(settings.view.layoutMode).toBe('single');
    expect(settings.annotation.keepTool).toBe(true);

    // 옮긴 뒤에는 새 키가 원본이라 예전 키가 바뀌어도 따라가지 않습니다.
    legacy.setItem('mpdf.theme', '"light"');
    restartWith(legacy);
    expect(useSettingsStore.getState().settings.appearance.theme).toBe('dark');
  });

  it('손상된 저장 값이면 기본값으로 대신합니다', () => {
    const broken = createMemoryStorage();
    broken.setItem(SETTINGS_PREF_KEY, '{not json');
    restartWith(broken);
    // 읽을 수 없는 값은 없는 것으로 보고 예전 키 → 기본값 순서로 채웁니다.
    expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS);
  });

  it('빠지거나 틀린 필드는 기본값으로, 범위를 벗어난 수는 잘라서 채웁니다', () => {
    const settings = sanitizeSettings({
      view: { layoutMode: 'grid', zoomMode: 'custom', paperTone: 'sepia' },
      appearance: { theme: 'sepia', tooltipDelayMs: 99999, tooltips: 'yes' },
      annotation: {
        keepTool: true,
        defaultStyles: {
          highlight: { color: '#FFCC00', fillColor: null, opacity: 5, strokeWidth: 1, fontSize: 12 },
          square: { color: 'red', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 12 },
          bogus: { color: '#000000', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 12 },
        },
      },
    });
    expect(settings.view).toEqual({ ...DEFAULT_SETTINGS.view, paperTone: 'sepia' });
    expect(settings.appearance.theme).toBe('system');
    expect(settings.appearance.tooltips).toBe(true);
    expect(settings.appearance.tooltipDelayMs).toBe(TOOLTIP_DELAY_RANGE.max);
    // 색은 소문자로, 불투명도는 1로 자르고, 틀린 색·모르는 종류는 버립니다.
    expect(settings.annotation.defaultStyles).toEqual({
      highlight: { color: '#ffcc00', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 12 },
    });
    expect(settings.annotation.keepTool).toBe(true);
  });

  it('자유 형광펜의 기본 굵기는 4~30pt 로, 다른 종류는 12pt 까지로 자릅니다', () => {
    const style = { color: '#ffd400', fillColor: null, opacity: 0.4, fontSize: 14 };
    const { defaultStyles } = sanitizeSettings({
      annotation: { defaultStyles: { marker: { ...style, strokeWidth: 20 }, ink: { ...style, strokeWidth: 20 } } },
    }).annotation;
    expect(defaultStyles.marker?.strokeWidth).toBe(20);
    expect(defaultStyles.ink?.strokeWidth).toBe(12);
  });

  it('시작 화면 모양은 격자·목록만 받고, 없거나 틀리면 격자입니다', () => {
    expect(sanitizeSettings({}).appearance.startView).toBe('grid');
    expect(sanitizeSettings({ appearance: { startView: 'list' } }).appearance.startView).toBe('list');
    expect(sanitizeSettings({ appearance: { startView: 'table' } }).appearance.startView).toBe('grid');
  });

  it('탭 줄은 자동·항상, 사이드바 여는 방식은 자동·붙이기·겹치기만 받고, 없거나 틀리면 자동입니다', () => {
    expect(DEFAULT_SETTINGS.appearance).toMatchObject({ tabBar: 'auto', sidebarMode: 'auto' });
    expect(sanitizeSettings({ appearance: { tabBar: 'always', sidebarMode: 'overlay' } }).appearance).toMatchObject({
      tabBar: 'always',
      sidebarMode: 'overlay',
    });
    expect(sanitizeSettings({ appearance: { tabBar: 'never', sidebarMode: 'floating' } }).appearance).toMatchObject({
      tabBar: 'auto',
      sidebarMode: 'auto',
    });
    // 이 항목이 생기기 전에 기억한 설정(필드 없음)도 자동으로 시작합니다.
    const old = createMemoryStorage();
    old.setItem(SETTINGS_PREF_KEY, JSON.stringify({ appearance: { theme: 'dark' } }));
    restartWith(old);
    expect(useSettingsStore.getState().settings.appearance).toMatchObject({ theme: 'dark', tabBar: 'auto', sidebarMode: 'auto' });
  });

  it('기본 도구는 손이 기본값이고, 손·선택 밖의 값은 손으로 대신합니다', () => {
    expect(DEFAULT_SETTINGS.annotation.defaultTool).toBe('hand');
    expect(sanitizeSettings({ annotation: { defaultTool: 'select' } }).annotation.defaultTool).toBe('select');
    expect(sanitizeSettings({ annotation: { defaultTool: 'ink' } }).annotation.defaultTool).toBe('hand');
    // 기본 도구가 생기기 전에 기억한 설정(필드 없음)도 손으로 시작합니다.
    const old = createMemoryStorage();
    old.setItem(SETTINGS_PREF_KEY, JSON.stringify({ annotation: { keepTool: true } }));
    restartWith(old);
    expect(useSettingsStore.getState().settings.annotation).toMatchObject({ keepTool: true, defaultTool: 'hand' });
  });
});

describe('설정 바꾸기', () => {
  it('바꾼 값을 바로 기억하고 다시 켜도 유지합니다', () => {
    useSettingsStore.getState().update('view', { openAt: 'first', zoomMode: 'fit-page' });
    useSettingsStore.getState().update('appearance', { tooltipDelayMs: 800 });
    restartWith(storage);
    const { settings } = useSettingsStore.getState();
    expect(settings.view).toMatchObject({ openAt: 'first', zoomMode: 'fit-page' });
    expect(settings.appearance.tooltipDelayMs).toBe(800);
    expect(loadSettings()).toEqual(settings);
  });

  it('바꾼 값도 검증합니다(범위 밖 지연은 잘림)', () => {
    useSettingsStore.getState().update('appearance', { tooltipDelayMs: -50 });
    expect(useSettingsStore.getState().settings.appearance.tooltipDelayMs).toBe(TOOLTIP_DELAY_RANGE.min);
  });

  it('한 묶음을 바꿔도 다른 묶음은 같은 객체로 남습니다(그 묶음만 읽는 화면은 다시 그리지 않음)', () => {
    const before = useSettingsStore.getState().settings;
    useSettingsStore.getState().update('appearance', { tooltips: false });
    const after = useSettingsStore.getState().settings;
    expect(after.appearance).not.toBe(before.appearance);
    expect(after.view).toBe(before.view);
    expect(after.annotation).toBe(before.annotation);
  });

  it('여백 잘라 보기 기본값은 꺼짐이고, 참·거짓만 받으며 보기 묶음을 되돌리면 꺼짐으로 돌아갑니다', () => {
    expect(DEFAULT_SETTINGS.view.cropMargins).toBe(false);
    expect(sanitizeSettings({ view: { cropMargins: true } }).view.cropMargins).toBe(true);
    expect(sanitizeSettings({ view: { cropMargins: 'yes' } }).view.cropMargins).toBe(false);
    expect(sanitizeSettings({ view: { cropMargins: null } }).view.cropMargins).toBe(false);

    const store = useSettingsStore.getState();
    store.update('view', { cropMargins: true });
    expect((stored() as { view: { cropMargins: boolean } }).view.cropMargins).toBe(true);
    useSettingsStore.getState().reset('view');
    expect(useSettingsStore.getState().settings.view.cropMargins).toBe(false);
  });

  it('묶음별로, 또는 전체를 기본값으로 되돌립니다', () => {
    const store = useSettingsStore.getState();
    store.update('view', { layoutMode: 'spread' });
    store.update('appearance', { theme: 'dark' });
    store.reset('view');
    expect(useSettingsStore.getState().settings.view).toEqual(DEFAULT_SETTINGS.view);
    expect(useSettingsStore.getState().settings.appearance.theme).toBe('dark');

    useSettingsStore.getState().reset();
    expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS);
    expect(stored()).toEqual(DEFAULT_SETTINGS);
  });

  it('되돌린 값은 기본값 상수와 다른 객체입니다(나중에 바꿔도 기본값이 오염되지 않음)', () => {
    useSettingsStore.getState().reset();
    expect(useSettingsStore.getState().settings.annotation.defaultStyles).not.toBe(DEFAULT_SETTINGS.annotation.defaultStyles);
  });
});
