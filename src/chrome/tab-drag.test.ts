import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { setBackend, type Backend, type WindowAtPoint } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { resetAnnotStore, resetDocsStore, useDocsStore, type DocTab } from '../store';
import { DocTabItem } from './TabBar';
import { detachPosition, dropGap, finishDrag, indexForGap, outsideDrop, tabDragEnabled, viewportPoint } from './tab-drag';
import { resetTabTransfers } from './tab-transfer';

const strip = { left: 0, top: 40, right: 600, bottom: 72 };
/** 폭 100 의 탭 셋입니다. */
const tabs = [0, 100, 200].map((left) => ({ left, top: 40, right: left + 100, bottom: 72 }));

describe('놓일 자리', () => {
  it('탭의 가운데를 넘으면 그 뒤이고, 탭 뒤의 빈 곳은 맨 뒤입니다', () => {
    const at = (x: number, y = 50) => dropGap(strip, tabs, x, y);
    expect([10, 49, 51, 149, 151, 251, 590].map((x) => at(x))).toEqual([0, 0, 1, 1, 2, 3, 3]);
  });

  it('탭 줄 밖이면 없습니다', () => {
    for (const [x, y] of [[50, 39], [50, 73], [-1, 50], [601, 50]] as const) expect(dropGap(strip, tabs, x, y)).toBeNull();
  });

  it('끌던 탭이 빠지는 만큼 순번을 당기고, 제자리의 앞뒤 틈은 그대로입니다', () => {
    expect([0, 1, 2, 3].map((gap) => indexForGap(1, gap))).toEqual([0, 1, 1, 2]);
  });
});

describe('탭 줄 밖에 놓기', () => {
  it('다른 창이면 옮기고, 자기 창이면 그대로, 창 밖이면 탭이 둘 이상일 때만 분리합니다', () => {
    expect(outsideDrop({ label: 'doc-1', current: false }, 1)).toEqual({ kind: 'move', label: 'doc-1' });
    expect(outsideDrop({ label: 'main', current: true }, 3)).toEqual({ kind: 'none' });
    expect(outsideDrop(null, 2)).toEqual({ kind: 'detach' });
    expect(outsideDrop(null, 1)).toEqual({ kind: 'none' });
  });

  it('놓은 점이 새 창의 탭 줄 높이에 오게 합니다(다른 모니터의 음수 좌표도)', () => {
    const inset = { x: 0, y: 32 };
    expect(detachPosition({ x: 500, y: 300, inset }, strip)).toEqual({ x: 440, y: 212 });
    expect(detachPosition({ x: -900, y: 10, inset }, strip)).toEqual({ x: -960, y: -78 });
  });
});

describe('실제 창에서 잰 값', () => {
  // 창 바깥 (60,120), 제목 막대 32, 놓은 점 화면 (182,207).
  const pointer = { pressed: false, x: 182, y: 207, local: { x: 122, y: 55 }, inset: { x: 0, y: 32 } };
  const measuredStrip = { left: 0, top: 40, right: 1100, bottom: 71 };
  const measuredTabs = [[0, 105], [106, 214], [214, 319]].map(([left = 0, right = 0]) => ({ left, right, top: 40, bottom: 71 }));

  it('뷰포트 좌표로 첫째와 둘째 탭 사이입니다', () => {
    expect(dropGap(measuredStrip, measuredTabs, pointer.local.x, pointer.local.y)).toBe(1);
  });

  it('끄는 동안의 자리(제목 막대 포함)는 거리를 빼야 탭 줄 안이 됩니다', () => {
    const over = { x: 122, y: 87 };
    expect(dropGap(measuredStrip, measuredTabs, over.x, over.y)).toBeNull();
    expect(viewportPoint(over, pointer.inset)).toEqual(pointer.local);
    expect(viewportPoint(over, null)).toBeNull();
    expect(viewportPoint(null, pointer.inset)).toBeNull();
  });
});

describe('끝난 끌기', () => {
  const begin = vi.fn<Backend['transferTabBegin']>();
  const windowAt = vi.fn<Backend['windowAt']>();
  const pointerState = vi.fn<Backend['pointerState']>();
  const order = () => useDocsStore.getState().tabs.map((tab) => tab.title[0]).join('');

  /** 화면 (70,80), 뷰포트 (10,20)의 포인터입니다. */
  const state = (pressed = false) => ({ pressed, x: 70, y: 80, local: { x: 10, y: 20 }, inset: { x: 0, y: 32 } });

  /** 첫 탭의 끌기를 끝냅니다. `index` 는 놓은 자리가 자기 탭 줄일 때의 순번입니다. */
  async function finish(accepted: boolean, index: number | null) {
    const tabId = useDocsStore.getState().tabs[0]!.id;
    const indexAt = vi.fn(() => index);
    const onAnswered = vi.fn();
    await finishDrag({ tabId, accepted, client: { x: 11, y: 21 }, indexAt, positionFor: ({ x, y }) => ({ x: x - 1, y: y - 2 }), onAnswered });
    expect(onAnswered).toHaveBeenCalledTimes(1);
    return indexAt;
  }

  beforeEach(async () => {
    resetDocsStore();
    resetAnnotStore();
    resetTabTransfers();
    // 셸에 맡기는 것까지만 봅니다.
    begin.mockReset().mockRejectedValue(new Error('여기까지만 봅니다'));
    windowAt.mockReset().mockResolvedValue(null);
    pointerState.mockReset().mockResolvedValue(state());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setBackend({ ...createMockBackend(), supportsWindows: () => true, windowAt, pointerState, transferTabBegin: begin });
    await useDocsStore.getState().openPaths(['/a.pdf', '/b.pdf']);
  });

  afterEach(() => {
    setBackend(null);
    vi.restoreAllMocks();
  });

  it('받아들여졌고 놓은 자리가 자기 탭 줄이면 셸이 알려 준 뷰포트 좌표로 순서만 바꿉니다', async () => {
    const indexAt = await finish(true, 1);
    expect(indexAt.mock.calls).toEqual([[{ x: 10, y: 20 }]]);
    expect(order()).toBe('ba');
    expect(windowAt).not.toHaveBeenCalled();
  });

  it('셸이 답하지 못하면 이벤트의 뷰포트 좌표로 순서 바꾸기만 하고, 받아들여지지 않았으면 그것도 하지 않습니다', async () => {
    pointerState.mockRejectedValue(new Error('읽지 못함'));
    const indexAt = await finish(true, 1);
    expect(indexAt.mock.calls).toEqual([[{ x: 11, y: 21 }]]);
    expect(order()).toBe('ba');
    expect((await finish(false, 1)).mock.calls).toEqual([]);
    expect(order()).toBe('ba');
    await finish(true, null);
    expect(windowAt).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  });

  it.each<[string, boolean, WindowAtPoint | null, unknown]>([
    ['다른 창 본문', true, { label: 'doc-1', current: false }, { kind: 'window', label: 'doc-1' }],
    ['다른 창 제목 줄', false, { label: 'doc-1', current: false }, { kind: 'window', label: 'doc-1' }],
    ['창 밖', false, null, { kind: 'new', x: 69, y: 78 }],
    ['자기 창의 탭 줄 밖', true, { label: 'main', current: true }, undefined],
  ])('%s 에 놓으면 셸이 알려 준 포인터 위치로 정합니다', async (_name, accepted, over, target) => {
    windowAt.mockResolvedValue(over);
    await finish(accepted, null);
    expect(windowAt).toHaveBeenCalledWith(70, 80);
    expect(begin.mock.calls[0]?.[2]).toEqual(target);
    expect(order()).toBe('ab');
  });

  it('받아들여지지 않았는데 단추가 눌려 있으면(Esc) 어디에서든 그대로 둡니다', async () => {
    pointerState.mockResolvedValue(state(true));
    await finish(false, 1);
    await finish(false, null);
    expect(order()).toBe('ab');
    expect(windowAt).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  });

  it('포인터를 가장 먼저 묻습니다', async () => {
    windowAt.mockImplementation(async () => {
      expect(pointerState).toHaveBeenCalledTimes(1);
      return { label: 'main', current: true };
    });
    await finish(true, null);
    expect(windowAt).toHaveBeenCalledTimes(1);
  });

  it('포인터나 그 자리의 창을 알 수 없으면 옮기지 않습니다', async () => {
    windowAt.mockRejectedValueOnce(new Error('ipc 끊김'));
    await finish(false, null);
    pointerState.mockRejectedValue(new Error('읽지 못함'));
    await finish(false, null);
    expect(begin).not.toHaveBeenCalled();
  });
});

describe('끌 수 있는 탭', () => {
  it('macOS 이고 창을 여러 개 띄울 수 있을 때만 켭니다', () => {
    expect(tabDragEnabled(true, true)).toBe(true);
    expect(tabDragEnabled(true, false)).toBe(false);
    expect(tabDragEnabled(false, true)).toBe(false);
  });

  it('옮기는 중인 탭과 켜지 않은 환경의 탭은 끌리지 않습니다', () => {
    const tab = { id: 't', title: 'a.pdf', dirty: false, pageSizes: [], doc: { path: '/a.pdf' } } as unknown as DocTab;
    const html = (props: { draggable?: boolean; moving?: boolean }) => renderToStaticMarkup(createElement(DocTabItem, { tab, active: true, ...props }));
    expect(html({ draggable: true })).toContain('draggable="true"');
    expect(html({ draggable: true, moving: true })).not.toContain('draggable');
    expect(html({})).not.toContain('draggable');
  });
});
