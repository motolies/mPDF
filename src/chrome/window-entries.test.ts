import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { setBackend, type WindowInfo } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { resetDocsStore, useDocsStore } from '../store';
import { registerCommand, resetCommands } from './commands';
import type { MenuEntry, MenuItemEntry } from './MenuButton';
import { tabMenuEntries, windowMenuEntries } from './window-entries';

const items = (entries: readonly MenuEntry[]) => entries.filter((entry): entry is MenuItemEntry => entry.kind === 'item');
const shown = (entries: readonly MenuEntry[]) => items(entries).map((entry) => [entry.label, entry.disabled ?? false]);

/** 실제 창 목록의 모양입니다. 제목에는 앱 이름과 저장 안 됨 표시가 붙습니다. */
const windows: WindowInfo[] = [
  { label: 'main', title: '책.pdf — mPDF', document: '책.pdf', current: true },
  { label: 'doc-1', title: '● 논문.pdf — mPDF', document: '논문.pdf', current: false },
  { label: 'doc-2', title: `${'가'.repeat(40)} — mPDF`, document: '가'.repeat(40), current: false },
  { label: 'doc-3', title: 'mPDF', document: null, current: false },
];

beforeEach(() => {
  resetCommands();
  resetDocsStore();
  setBackend(createMockBackend());
});

afterEach(() => setBackend(null));

describe('더보기 메뉴의 창 항목', () => {
  it('창을 하나만 띄우는 환경에서는 새 창만 보입니다', () => {
    expect(shown(windowMenuEntries({ supported: false, canDetach: true, windowCount: 3 }))).toEqual([['새 창', false]]);
  });

  it('탭이 하나면 분리를, 창이 하나면 합치기를 쓸 수 없습니다', () => {
    expect(shown(windowMenuEntries({ supported: true, canDetach: false, windowCount: 1 }))).toEqual([
      ['새 창', false],
      ['탭을 새 창으로 분리', true],
      ['모든 창 합치기', true],
    ]);
    expect(shown(windowMenuEntries({ supported: true, canDetach: true, windowCount: 2 })).map(([, disabled]) => disabled)).toEqual([false, false, false]);
  });

  it('메뉴와 같은 명령을 부릅니다', () => {
    const ran: string[] = [];
    registerCommand('detach-tab', () => void ran.push('detach-tab'));
    registerCommand('merge-windows', () => void ran.push('merge-windows'));
    for (const entry of windowMenuEntries({ supported: true, canDetach: true, windowCount: 2 }).slice(1)) entry.onSelect();
    expect(ran).toEqual(['detach-tab', 'merge-windows']);
  });
});

describe('탭 우클릭 메뉴', () => {
  it('다른 창마다 옮기기 항목을 두고(이 창은 뺌), 문서 이름으로 구별하며(긴 이름은 줄임), 구분선 뒤에 탭 닫기를 둡니다', () => {
    const entries = tabMenuEntries('t', { supported: true, tabCount: 2, windows });
    expect(shown(entries)).toEqual([
      ['새 창으로 분리', false],
      ["'논문.pdf' 창으로 옮기기", false],
      [`'${'가'.repeat(31)}…' 창으로 옮기기`, false],
      ['빈 창으로 옮기기', false],
      ['탭 닫기', false],
    ]);
    expect(entries.at(-2)?.kind).toBe('separator');
  });

  it('탭이 하나면 분리할 수 없지만 다른 창으로 옮길 수는 있습니다', () => {
    expect(shown(tabMenuEntries('t', { supported: true, tabCount: 1, windows: windows.slice(0, 2) }))).toEqual([
      ['새 창으로 분리', true],
      ["'논문.pdf' 창으로 옮기기", false],
      ['탭 닫기', false],
    ]);
  });

  it('창을 하나만 띄우는 환경에서는 탭 닫기만 있고, 누르면 닫습니다', async () => {
    const tabId = (await useDocsStore.getState().openPath('/a.pdf')) ?? '';
    const entries = items(tabMenuEntries(tabId, { supported: false, tabCount: 1, windows }));
    expect(entries.map((entry) => entry.label)).toEqual(['탭 닫기']);
    entries[0]?.onSelect();
    await vi.waitFor(() => expect(useDocsStore.getState().tabs).toEqual([]));
  });
});
