import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { setBackend } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { createMemoryStorage, resetDocsStore, setPrefStorage, useDocsStore, type DocTab } from '../store';
import { DocTabItem, isTabCloseKey, tabBarShown, whenPointerReleased } from './TabBar';

describe('탭 줄 보이기', () => {
  it("'자동'이면 탭이 둘 이상일 때만, '항상'이면 탭이 하나여도 보이고, 열린 문서가 없으면 어느 쪽이든 숨깁니다", () => {
    expect(tabBarShown('auto', 0)).toBe(false);
    expect(tabBarShown('auto', 1)).toBe(false);
    expect(tabBarShown('auto', 2)).toBe(true);
    expect(tabBarShown('always', 0)).toBe(false);
    expect(tabBarShown('always', 1)).toBe(true);
  });
});

describe('옮기는 중인 탭', () => {
  it('쓸 수 없음과 까닭을 보조기기에도 알립니다', () => {
    const tab = { id: 't', title: 'a.pdf', dirty: false, pageSizes: [], doc: { path: '/a.pdf' } } as unknown as DocTab;
    const html = renderToStaticMarkup(createElement(DocTabItem, { tab, active: true, moving: true }));
    expect(html).toContain('data-moving="true"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('다른 창으로 옮기는 중');
    expect(renderToStaticMarkup(createElement(DocTabItem, { tab, active: true }))).not.toContain('aria-disabled');
  });
});

describe('우클릭 메뉴를 띄우는 때', () => {
  it('누른 단추를 뗀 다음에 띄우고, 누르지 않았으면(키보드) 바로 띄웁니다', async () => {
    const listeners = new Map<string, () => void>();
    const target = {
      addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
      removeEventListener: (type: string) => void listeners.delete(type),
    } as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>;
    await whenPointerReleased(false, target);
    expect(listeners.size).toBe(0);

    let released = false;
    const waiting = whenPointerReleased(true, target).then(() => (released = true));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(released).toBe(false);
    listeners.get('pointerup')?.();
    await waiting;
    expect(listeners.size).toBe(0);
  });
});

describe('탭 줄의 키보드', () => {
  afterEach(() => {
    setBackend(null);
    setPrefStorage(null);
  });

  it('포커스가 있는 탭에서 Delete·Backspace 만 그 탭을 닫고, 화살표·Home/End 는 탭 사이를 옮기지 않습니다(쪽 넘김에 넘김)', () => {
    expect(isTabCloseKey('Delete')).toBe(true);
    expect(isTabCloseKey('Backspace')).toBe(true);
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' ', 'Enter']) {
      expect(isTabCloseKey(key)).toBe(false);
    }
  });

  it('탭과 닫기 단추는 활성 탭이어도 Tab 에 멈추지 않습니다(tabindex=-1)', async () => {
    setPrefStorage(createMemoryStorage());
    resetDocsStore();
    setBackend(createMockBackend());
    await useDocsStore.getState().openPath('/a.pdf');
    const tab = useDocsStore.getState().tabs[0];
    expect(tab).toBeDefined();
    if (!tab) return;
    for (const active of [true, false]) {
      const html = renderToStaticMarkup(createElement(DocTabItem, { tab, active }));
      expect(html.match(/tabindex="-1"/g)).toHaveLength(2);
      expect(html).not.toContain('tabindex="0"');
    }
  });
});
