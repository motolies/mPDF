import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { DEFAULT_STYLES, createMemoryStorage, resetAnnotStore, setPrefStorage, useAnnotStore, useSettingsStore } from '../store';
import { bindAnnotationSettings, defaultStyleFor, resetToolStyles } from './settings-sync';

let unbind: (() => void) | null = null;

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  useSettingsStore.getState().reload();
  resetAnnotStore();
});

afterEach(() => {
  unbind?.();
  unbind = null;
  setPrefStorage(null);
});

describe('도구 유지 설정 연결', () => {
  it('시작할 때 설정 값을 주석 스토어에 맞춥니다', () => {
    useSettingsStore.getState().update('annotation', { keepTool: true });
    useAnnotStore.getState().setToolSticky(false);
    unbind = bindAnnotationSettings();
    expect(useAnnotStore.getState().toolSticky).toBe(true);
  });

  it('설정에서 바꾸면 주석 스토어가, 도구 막대에서 바꾸면 설정이 따라갑니다', () => {
    unbind = bindAnnotationSettings();
    useSettingsStore.getState().update('annotation', { keepTool: true });
    expect(useAnnotStore.getState().toolSticky).toBe(true);

    useAnnotStore.getState().setToolSticky(false);
    expect(useSettingsStore.getState().settings.annotation.keepTool).toBe(false);

    // 묶음을 기본값으로 되돌려도 따라갑니다.
    useAnnotStore.getState().setToolSticky(true);
    useSettingsStore.getState().reset('annotation');
    expect(useAnnotStore.getState().toolSticky).toBe(false);
  });

  it('해제하면 더 따라가지 않습니다', () => {
    const off = bindAnnotationSettings();
    off();
    useSettingsStore.getState().update('annotation', { keepTool: true });
    expect(useAnnotStore.getState().toolSticky).toBe(false);
  });
});

describe('기본 도구 설정 연결', () => {
  it('시작할 때 설정의 기본 도구를 쉬는 도구로 알려 주고, 지금 도구도 그 도구가 됩니다', () => {
    useSettingsStore.getState().update('annotation', { defaultTool: 'select' });
    unbind = bindAnnotationSettings();
    expect(useAnnotStore.getState()).toMatchObject({ restTool: 'select', tool: 'select' });
  });

  it('설정에서 바꾸거나 묶음을 되돌리면 쉬는 도구가 따라갑니다', () => {
    unbind = bindAnnotationSettings();
    expect(useAnnotStore.getState().restTool).toBe('hand');
    useSettingsStore.getState().update('annotation', { defaultTool: 'select' });
    expect(useAnnotStore.getState().restTool).toBe('select');
    useSettingsStore.getState().reset('annotation');
    expect(useAnnotStore.getState().restTool).toBe('hand');
  });

  it('해제하면 더 따라가지 않습니다', () => {
    const off = bindAnnotationSettings();
    off();
    useSettingsStore.getState().update('annotation', { defaultTool: 'select' });
    expect(useAnnotStore.getState().restTool).toBe('hand');
  });
});

describe('기본 모양', () => {
  it('설정에서 정한 값이 없으면 앱 기본 모양입니다', () => {
    expect(defaultStyleFor('square')).toEqual(DEFAULT_STYLES.square);
    const green = { ...DEFAULT_STYLES.square, color: '#00aa00' };
    useSettingsStore.getState().update('annotation', { defaultStyles: { square: green } });
    expect(defaultStyleFor('square')).toEqual(green);
  });

  it('도구 모양 되돌리기는 마지막에 쓴 모양을 종류별 기본 모양으로 바꿉니다', () => {
    const green = { ...DEFAULT_STYLES.square, color: '#00aa00' };
    useSettingsStore.getState().update('annotation', { defaultStyles: { square: green } });
    useAnnotStore.getState().setStyle('square', { color: '#123456' });
    useAnnotStore.getState().setStyle('circle', { color: '#654321' });

    resetToolStyles();

    expect(useAnnotStore.getState().styles.square).toEqual(green);
    expect(useAnnotStore.getState().styles.circle).toEqual(DEFAULT_STYLES.circle);
  });
});
