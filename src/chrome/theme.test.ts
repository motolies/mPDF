import { describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { applyTheme, themeLabel, type ThemeTarget } from './theme';

/** 속성 변경을 기록하는 가짜 문서입니다. */
function fakeDocument() {
  const root = new Map<string, string>();
  const meta = new Map<string, string>([['content', 'light dark']]);
  const target: ThemeTarget = {
    documentElement: {
      setAttribute: (name, value) => void root.set(name, value),
      removeAttribute: (name) => void root.delete(name),
    },
    querySelector: (selector) =>
      selector === 'meta[name="color-scheme"]' ? { setAttribute: (name, value) => void meta.set(name, value) } : null,
  };
  return { target, root, meta };
}

describe('applyTheme', () => {
  it('밝게·어둡게는 <html data-theme> 와 color-scheme meta 에 고정합니다', () => {
    const { target, root, meta } = fakeDocument();
    applyTheme('dark', target);
    expect(root.get('data-theme')).toBe('dark');
    expect(meta.get('content')).toBe('dark');

    applyTheme('light', target);
    expect(root.get('data-theme')).toBe('light');
    expect(meta.get('content')).toBe('light');
  });

  it('시스템 설정이면 data-theme 을 지워 OS 설정을 따르게 합니다', () => {
    const { target, root, meta } = fakeDocument();
    applyTheme('dark', target);
    applyTheme('system', target);
    expect(root.has('data-theme')).toBe(false);
    expect(meta.get('content')).toBe('light dark');
  });
});

describe('themeLabel', () => {
  it('시스템 설정에는 지금 적용된 모습을 함께 보여 줍니다', () => {
    expect(themeLabel('system', true)).toBe('시스템 설정(지금 어둡게)');
    expect(themeLabel('system', false)).toBe('시스템 설정(지금 밝게)');
    expect(themeLabel('dark', false)).toBe('어둡게');
  });
});
