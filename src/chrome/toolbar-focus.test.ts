import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { bindToolbarFocus, skipToolbarItems } from './toolbar-focus';

/** 가짜 조작부입니다. */
interface FakeItem {
  tabIndex: number;
  closest(selector: string): object | null;
  focus: ReturnType<typeof vi.fn>;
}

/** 가짜 조작부를 만듭니다. `inMenu` 면 드롭다운 메뉴(popover) 안의 항목입니다. 처음 tabIndex 는 0(Tab 정지)입니다. */
function item(inMenu = false): FakeItem {
  return {
    tabIndex: 0,
    closest: (selector: string) => (inMenu && selector === '[popover]' ? {} : null),
    focus: vi.fn(),
  };
}

/** 도구 줄 행 역할의 가짜 요소입니다. `items` 를 바꾸면 행의 내용이 바뀐 것과 같습니다. */
function fakeRow(items: FakeItem[]) {
  const listeners = new Map<string, Array<(event: Event) => void>>();
  const root = {
    listeners,
    querySelectorAll: () => items,
    contains: (node: unknown) => items.includes(node as FakeItem),
    addEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((entry) => entry !== listener),
      );
    },
  };
  return root;
}

/** 가짜 MutationObserver 입니다. `trigger` 로 행의 변화를 알립니다. */
class FakeObserver {
  static instances: FakeObserver[] = [];
  options: MutationObserverInit | null = null;
  disconnected = false;
  private readonly callback: () => void;
  constructor(callback: () => void) {
    this.callback = callback;
    FakeObserver.instances.push(this);
  }
  observe(_target: unknown, options: MutationObserverInit) {
    this.options = options;
  }
  disconnect() {
    this.disconnected = true;
  }
  trigger() {
    this.callback();
  }
}

beforeEach(() => {
  FakeObserver.instances = [];
  vi.stubGlobal('MutationObserver', FakeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('skipToolbarItems (도구 줄은 Tab 이 건너뜀)', () => {
  it('도구 줄의 조작부를 모두 tabindex=-1 로 맞추고, 드롭다운 메뉴 안의 항목은 건드리지 않습니다', () => {
    const open = item();
    const pageInput = item();
    const menuItem = item(true);
    skipToolbarItems(fakeRow([open, pageInput, menuItem]) as unknown as ParentNode);
    expect(open.tabIndex).toBe(-1);
    expect(pageInput.tabIndex).toBe(-1);
    expect(menuItem.tabIndex).toBe(0);
  });
});

describe('bindToolbarFocus (도구 줄 포커스 규칙)', () => {
  it('붙이자마자 모든 항목을 -1 로 맞추고, 항목이 늘면 새 항목도 맞춥니다', () => {
    const items = [item(), item()];
    const row = fakeRow(items);
    const off = bindToolbarFocus(row as unknown as HTMLElement);
    expect(items.map((entry) => entry.tabIndex)).toEqual([-1, -1]);

    const observer = FakeObserver.instances[0];
    expect(observer?.options).toMatchObject({ childList: true, subtree: true });
    // 주석 도구 슬롯·엔진 배지처럼 나중에 들어온 항목입니다.
    const added = item();
    items.push(added);
    observer?.trigger();
    expect(added.tabIndex).toBe(-1);
    off();
  });

  it('화살표·Home/End 로 단추 사이를 옮기지 않습니다(행이 keydown 을 듣지 않음)', () => {
    const items = [item(), item()];
    const row = fakeRow(items);
    const off = bindToolbarFocus(row as unknown as HTMLElement);
    expect(row.listeners.get('keydown') ?? []).toEqual([]);
    // 포인터 조작 뒤 포커스 복귀 위임(click·submit·toggle)만 붙습니다.
    expect([...row.listeners.keys()].sort()).toEqual(['click', 'submit', 'toggle']);
    expect(items.every((entry) => entry.focus.mock.calls.length === 0)).toBe(true);
    off();
  });

  it('해제하면 관찰을 끊고 위임 리스너를 모두 뗍니다', () => {
    const row = fakeRow([item()]);
    const off = bindToolbarFocus(row as unknown as HTMLElement);
    off();
    expect(FakeObserver.instances[0]?.disconnected).toBe(true);
    expect([...row.listeners.values()].every((list) => list.length === 0)).toBe(true);
  });
});
