// 컨트롤러의 입력 경로를 화면에 붙인 상태에서 확인합니다: 탐색 키(배치별 동작, 연속 보기 ←/→ 규칙),
// 손 도구의 끌어서 화면 이동(임계값·스크롤 이동·옵션 끔), `focus()` 와 포커스 테두리 조건.
// 테스트 환경에는 DOM 이 없으므로, 컨트롤러가 쓰는 만큼만 흉내 낸 스크롤 요소와 window·document 를 씁니다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PageSize, SavedView } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import type { DocTab } from '../store/contract';
import { PAN_START_THRESHOLD_PX, SCROLL_LINE_PX } from './constants';
import type { NavKey, PageLayoutMode, ViewerOptions } from './contract';
import { ViewerController } from './controller';
import type { DocLayout } from './layout';

const A4: PageSize = { width: 595, height: 842 };
const VIEW_WIDTH = 800;
const VIEW_HEIGHT = 600;

/** 같은 크기 쪽 `count` 개짜리 탭입니다. */
function makeTab(count: number): DocTab {
  return {
    id: 'tab',
    doc: { docId: 1, path: '/mock/a.pdf', pageCount: count } as unknown as DocTab['doc'],
    title: 'a.pdf',
    pageSizes: Array.from({ length: count }, () => A4),
    dirty: false,
  };
}

/** 값을 범위로 자릅니다. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 스크롤 컨테이너(`.mpdf-viewer`) 흉내입니다. 내용 크기는 React 가 그린 배치(마지막으로 반영한 스냅샷)를 따르고,
 * 스크롤 위치는 브라우저처럼 범위 안으로 잘립니다. 스크롤 이벤트는 자동으로 보내지 않습니다(`fireScroll`).
 */
class FakeViewport extends EventTarget {
  clientWidth = VIEW_WIDTH;
  clientHeight = VIEW_HEIGHT;
  clientLeft = 0;
  clientTop = 0;
  focused = false;
  readonly focusCalls: Array<FocusOptions | undefined> = [];
  readonly captured = new Set<number>();
  private readonly attributes = new Map<string, string>();
  private left = 0;
  private top = 0;

  constructor(private readonly content: () => DocLayout) {
    super();
  }

  get scrollWidth(): number {
    return Math.max(this.clientWidth, this.content().contentWidth);
  }

  get scrollHeight(): number {
    return Math.max(this.clientHeight, this.content().contentHeight);
  }

  get scrollLeft(): number {
    return this.left;
  }

  set scrollLeft(value: number) {
    this.left = clamp(value, 0, this.scrollWidth - this.clientWidth);
  }

  get scrollTop(): number {
    return this.top;
  }

  set scrollTop(value: number) {
    this.top = clamp(value, 0, this.scrollHeight - this.clientHeight);
  }

  getBoundingClientRect(): DOMRect {
    return { left: 0, top: 0, right: VIEW_WIDTH, bottom: VIEW_HEIGHT, width: VIEW_WIDTH, height: VIEW_HEIGHT } as DOMRect;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  setPointerCapture(id: number): void {
    this.captured.add(id);
  }

  releasePointerCapture(id: number): void {
    if (this.captured.delete(id)) this.dispatchEvent(pointerEvent('lostpointercapture', { pointerId: id }));
  }

  hasPointerCapture(id: number): boolean {
    return this.captured.has(id);
  }

  /** 포커스를 받습니다. 이미 포커스가 있으면 브라우저처럼 focus 이벤트를 다시 보내지 않습니다. */
  focus(options?: FocusOptions): void {
    this.focusCalls.push(options);
    if (this.focused) return;
    this.focused = true;
    this.dispatchEvent(new Event('focus'));
  }

  blur(): void {
    if (!this.focused) return;
    this.focused = false;
    this.dispatchEvent(new Event('blur'));
  }
}

/** 속성을 덧붙인 이벤트를 만듭니다(테스트 환경에 KeyboardEvent·PointerEvent 가 없음). */
function withProps(type: string, props: Record<string, unknown>): Event {
  const event = new Event(type, { cancelable: true });
  return Object.assign(event, props);
}

/** 마우스 왼쪽 버튼 기준의 포인터 이벤트입니다. */
function pointerEvent(type: string, props: Record<string, unknown> = {}): Event {
  return withProps(type, {
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: type === 'pointerup' || type === 'lostpointercapture' ? 0 : 1,
    clientX: 0,
    clientY: 0,
    ctrlKey: false,
    ...props,
  });
}

/** 보조키 없는 키 이벤트입니다. */
function keyEvent(type: 'keydown' | 'keyup', key: string, props: Record<string, unknown> = {}): Event {
  return withProps(type, { key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...props });
}

interface Mounted {
  controller: ViewerController;
  el: FakeViewport;
  /** React 가 스냅샷을 DOM 에 반영한 것처럼 `afterCommit` 을 부릅니다. */
  commit: () => void;
  /** 브라우저가 보내는 scroll 이벤트를 흉내 냅니다. */
  fireScroll: () => void;
  state: () => ReturnType<ViewerController['getState']>;
}

const mounted: ViewerController[] = [];

/** 컨트롤러를 만들어 가짜 스크롤 요소에 붙이고 처음 보기 상태까지 반영합니다. */
function mount(mode: PageLayoutMode, view: SavedView | null, options: ViewerOptions = {}, count = 20): Mounted {
  const controller = new ViewerController(makeTab(count), view, mode, { pageTurnAnimation: false, ...options }, createMockBackend());
  let committed: DocLayout = controller.getSnapshot().layout;
  const el = new FakeViewport(() => committed);
  const commit = () => {
    const snapshot = controller.getSnapshot();
    committed = snapshot.layout;
    controller.afterCommit(snapshot);
  };
  controller.mount(el as unknown as HTMLElement);
  mounted.push(controller);
  commit();
  return {
    controller,
    el,
    commit,
    fireScroll: () => el.dispatchEvent(new Event('scroll')),
    state: () => controller.getState(),
  };
}

/** 키를 누르고 새 배치가 있으면 반영합니다. */
function press(target: Mounted, key: NavKey, shift = false): boolean {
  const handled = target.controller.handle.navigateByKey(key, shift);
  target.commit();
  return handled;
}

/** 손 도구로 (x0, y0) 에서 눌러 points 를 차례로 지나 뗍니다. */
function drag(el: FakeViewport, from: [number, number], points: Array<[number, number]>, release = true): void {
  el.dispatchEvent(pointerEvent('pointerdown', { clientX: from[0], clientY: from[1] }));
  for (const [x, y] of points) el.dispatchEvent(pointerEvent('pointermove', { clientX: x, clientY: y }));
  if (release) {
    const last = points.at(-1) ?? from;
    el.dispatchEvent(pointerEvent('pointerup', { clientX: last[0], clientY: last[1] }));
  }
}

const FIT_PAGE: SavedView = { page: 0, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 };
const FIT_WIDTH: SavedView = { page: 0, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 };
const ZOOM_2: SavedView = { page: 0, pageOffset: 0, zoomMode: 'custom', zoom: 2 };

let fakeWindow: EventTarget;

beforeEach(() => {
  fakeWindow = Object.assign(new EventTarget(), {
    devicePixelRatio: 1,
    setTimeout: (handler: () => void, ms?: number) => setTimeout(handler, ms),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  });
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

afterEach(() => {
  for (const controller of mounted.splice(0)) controller.unmount();
  vi.unstubAllGlobals();
});

describe('navigateByKey — 연속 보기', () => {
  it('가로로 스크롤할 것이 없으면(폭 맞춤) ←/→ 가 이전·다음 쪽으로 옮깁니다', () => {
    const view = mount('continuous', FIT_WIDTH);
    expect(view.el.scrollWidth).toBe(view.el.clientWidth);
    expect(press(view, 'ArrowRight')).toBe(true);
    expect(view.state().page).toBe(1);
    const layout = view.controller.getSnapshot().layout;
    // 그 쪽 위 끝이 화면 위에 옵니다(nextPage 와 같음).
    expect(view.el.scrollTop).toBeCloseTo(layout.tops[1]! - layout.gap / 2);
    expect(press(view, 'ArrowRight')).toBe(true);
    expect(view.state().page).toBe(2);
    expect(press(view, 'ArrowLeft')).toBe(true);
    expect(view.state().page).toBe(1);
    expect(view.el.scrollLeft).toBe(0);
  });

  it('확대해 가로로 넘치면 ←/→ 는 쪽을 옮기지 않고 가로로 한 줄 스크롤합니다', () => {
    const view = mount('continuous', ZOOM_2);
    expect(view.el.scrollWidth).toBeGreaterThan(view.el.clientWidth);
    const left = view.el.scrollLeft;
    expect(press(view, 'ArrowRight')).toBe(true);
    expect(view.el.scrollLeft).toBe(left + SCROLL_LINE_PX);
    expect(press(view, 'ArrowLeft')).toBe(true);
    expect(view.el.scrollLeft).toBe(left);
    expect(view.state().page).toBe(0);
  });

  it('↑/↓ 는 한 줄, PageUp/PageDown·Space 는 한 화면, Home/End 는 맨 위·맨 아래입니다', () => {
    const view = mount('continuous', FIT_WIDTH);
    const screen = VIEW_HEIGHT - SCROLL_LINE_PX;
    // 처음 보기는 첫 쪽 위 끝(쪽 사이 간격의 절반만큼 아래)입니다.
    const start = view.el.scrollTop;
    press(view, 'ArrowDown');
    expect(view.el.scrollTop).toBe(start + SCROLL_LINE_PX);
    press(view, 'ArrowUp');
    expect(view.el.scrollTop).toBe(start);
    press(view, 'PageDown');
    expect(view.el.scrollTop).toBe(start + screen);
    press(view, ' ');
    expect(view.el.scrollTop).toBe(start + 2 * screen);
    press(view, ' ', true);
    expect(view.el.scrollTop).toBe(start + screen);
    press(view, 'PageUp');
    expect(view.el.scrollTop).toBe(start);
    press(view, 'End');
    expect(view.el.scrollTop).toBe(view.el.scrollHeight - view.el.clientHeight);
    press(view, 'Home');
    expect(view.el.scrollTop).toBe(0);
  });
});

describe('navigateByKey — 한 쪽씩·두 쪽 보기', () => {
  it('한 쪽씩 보기(쪽 맞춤): ←/→·↑/↓·PageUp/PageDown·Space 모두 이웃 쪽으로, Home/End 는 첫·끝 쪽', () => {
    const view = mount('single', FIT_PAGE, {}, 10);
    press(view, 'ArrowRight');
    expect(view.state().page).toBe(1);
    // 쪽이 화면에 다 들어와 위·아래 끝에 모두 닿아 있으므로 ↓ 도 곧바로 넘깁니다.
    press(view, 'ArrowDown');
    expect(view.state().page).toBe(2);
    press(view, 'PageDown');
    expect(view.state().page).toBe(3);
    press(view, ' ');
    expect(view.state().page).toBe(4);
    press(view, ' ', true);
    expect(view.state().page).toBe(3);
    press(view, 'ArrowUp');
    expect(view.state().page).toBe(2);
    press(view, 'ArrowLeft');
    expect(view.state().page).toBe(1);
    press(view, 'End');
    expect(view.state().page).toBe(9);
    // 마지막 쪽에서 더 넘겨도 그대로이고, 처리한 키로 알립니다(기본 스크롤을 막도록).
    expect(press(view, 'ArrowRight')).toBe(true);
    expect(view.state().page).toBe(9);
    press(view, 'Home');
    expect(view.state().page).toBe(0);
  });

  it('한 쪽씩 보기(확대): ↓ 는 쪽 안에서 한 줄씩, 아래 끝에 닿은 뒤에 넘기고 ↑ 로 돌아오면 이전 쪽 아래 끝입니다', () => {
    const view = mount('single', ZOOM_2, {}, 5);
    press(view, 'ArrowDown');
    expect(view.state().page).toBe(0);
    expect(view.el.scrollTop).toBe(SCROLL_LINE_PX);
    press(view, 'End');
    expect(view.state().page).toBe(4);
    press(view, 'Home');
    // 아래 끝까지 내린 뒤 ↓ 를 누르면 다음 쪽 위 끝에서 시작합니다.
    view.el.scrollTop = view.el.scrollHeight;
    press(view, 'ArrowDown');
    expect(view.state().page).toBe(1);
    expect(view.el.scrollTop).toBe(0);
    // 위 끝에서 ↑ 를 누르면 이전 쪽의 아래 끝으로 갑니다.
    press(view, 'ArrowUp');
    expect(view.state().page).toBe(0);
    expect(view.el.scrollTop).toBe(view.el.scrollHeight - view.el.clientHeight);
  });

  it('두 쪽 보기는 펼침 단위로 넘깁니다(첫 쪽 혼자)', () => {
    const view = mount('spread', FIT_PAGE, { spreadCoverAlone: true }, 10);
    press(view, 'ArrowRight');
    expect(view.state().page).toBe(1);
    press(view, 'ArrowRight');
    expect(view.state().page).toBe(3);
    press(view, 'ArrowLeft');
    expect(view.state().page).toBe(1);
  });
});

describe('navigateByKey — 처리하지 않는 경우와 keydown', () => {
  it('화면에 붙기 전이거나 탐색 키가 아니면 false 입니다', () => {
    const controller = new ViewerController(makeTab(5), null, 'continuous', undefined, createMockBackend());
    expect(controller.handle.navigateByKey('ArrowRight')).toBe(false);
    const view = mount('continuous', FIT_WIDTH);
    expect(view.controller.handle.navigateByKey('a' as NavKey)).toBe(false);
    expect(view.controller.handle.navigateByKey('Tab' as NavKey)).toBe(false);
  });

  it('문서 영역의 keydown 은 navigateByKey 로 처리하고 기본 동작을 막아 전역 단축키가 다시 처리하지 않게 합니다', () => {
    const view = mount('single', FIT_PAGE, {}, 10);
    const event = keyEvent('keydown', 'ArrowRight');
    view.el.dispatchEvent(event);
    view.commit();
    expect(event.defaultPrevented).toBe(true);
    expect(view.state().page).toBe(1);
  });

  it('보조키가 붙었거나 안쪽 요소(주석 이동)가 이미 처리한 키, 탐색 키가 아닌 키는 건드리지 않습니다', () => {
    const view = mount('single', FIT_PAGE, {}, 10);
    const withMeta = keyEvent('keydown', 'ArrowRight', { metaKey: true });
    view.el.dispatchEvent(withMeta);
    expect(withMeta.defaultPrevented).toBe(false);
    const handledInside = keyEvent('keydown', 'ArrowRight');
    handledInside.preventDefault();
    view.el.dispatchEvent(handledInside);
    const letter = keyEvent('keydown', 'v');
    view.el.dispatchEvent(letter);
    expect(letter.defaultPrevented).toBe(false);
    view.commit();
    expect(view.state().page).toBe(0);
  });
});

describe('손 도구(dragToPan)', () => {
  it('켜면 grab 커서 표시를 붙이고, 임계값을 넘게 끌면 포인터를 잡아 내용이 포인터를 따라오게 스크롤합니다', () => {
    const view = mount('continuous', ZOOM_2, { dragToPan: true });
    expect(view.el.hasAttribute('data-pan')).toBe(true);
    const left = view.el.scrollLeft;
    const top = view.el.scrollTop;
    view.el.dispatchEvent(pointerEvent('pointerdown', { clientX: 300, clientY: 300 }));
    view.el.dispatchEvent(pointerEvent('pointermove', { clientX: 260, clientY: 220 }));
    expect(view.el.hasPointerCapture(1)).toBe(true);
    expect(view.el.hasAttribute('data-panning')).toBe(true);
    // 누른 자리부터 움직인 만큼(임계값 포함) 반대로 스크롤합니다.
    expect(view.el.scrollLeft).toBe(left + 40);
    expect(view.el.scrollTop).toBe(top + 80);
    view.el.dispatchEvent(pointerEvent('pointermove', { clientX: 270, clientY: 230 }));
    expect(view.el.scrollLeft).toBe(left + 30);
    expect(view.el.scrollTop).toBe(top + 70);
    view.el.dispatchEvent(pointerEvent('pointerup', { clientX: 270, clientY: 230 }));
    expect(view.el.hasPointerCapture(1)).toBe(false);
    expect(view.el.hasAttribute('data-panning')).toBe(false);
    // 브라우저가 보내는 scroll 이벤트는 사용자 스크롤로 처리되어 현재 쪽 고정을 풉니다.
    view.fireScroll();
    expect(view.state().page).toBe(0);
  });

  it('임계값보다 덜 움직이면 끌기가 아니라 클릭입니다(스크롤 그대로, 포인터를 잡지 않음, click 도 막지 않음)', () => {
    const view = mount('continuous', ZOOM_2, { dragToPan: true });
    const left = view.el.scrollLeft;
    const nearly = PAN_START_THRESHOLD_PX - 1;
    drag(view.el, [300, 300], [[300 + nearly, 300]]);
    expect(view.el.scrollLeft).toBe(left);
    expect(view.el.captured.size).toBe(0);
    const click = new Event('click', { cancelable: true });
    view.el.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
  });

  it('끌기를 마친 뒤 따라오는 click 한 번만 막습니다', () => {
    const view = mount('continuous', ZOOM_2, { dragToPan: true });
    drag(view.el, [300, 300], [[250, 300]]);
    const first = new Event('click', { cancelable: true });
    view.el.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    const second = new Event('click', { cancelable: true });
    view.el.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
  });

  it('한 쪽씩 보기에서 가장자리 너머로 끌어도 쪽을 넘기지 않습니다', () => {
    const view = mount('single', ZOOM_2, { dragToPan: true }, 5);
    // 오른쪽 끝을 지나 멀리 끕니다(내용은 왼쪽으로).
    drag(view.el, [700, 300], [[600, 300], [100, 300], [-2000, 300]]);
    view.fireScroll();
    view.commit();
    expect(view.el.scrollLeft).toBe(view.el.scrollWidth - view.el.clientWidth);
    expect(view.state().page).toBe(0);
    drag(view.el, [300, 300], [[300, 100], [300, -3000]]);
    view.fireScroll();
    view.commit();
    expect(view.el.scrollTop).toBe(view.el.scrollHeight - view.el.clientHeight);
    expect(view.state().page).toBe(0);
  });

  it('꺼져 있거나, 터치·오른쪽 버튼·스크롤 막대 위에서 누르면 끌지 않습니다', () => {
    const off = mount('continuous', ZOOM_2);
    expect(off.el.hasAttribute('data-pan')).toBe(false);
    const left = off.el.scrollLeft;
    drag(off.el, [300, 300], [[200, 300]]);
    expect(off.el.scrollLeft).toBe(left);

    const view = mount('continuous', ZOOM_2, { dragToPan: true });
    const start = view.el.scrollLeft;
    for (const props of [{ pointerType: 'touch' }, { button: 2 }, { ctrlKey: true }]) {
      view.el.dispatchEvent(pointerEvent('pointerdown', { clientX: 300, clientY: 300, ...props }));
      view.el.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 300, ...props }));
      view.el.dispatchEvent(pointerEvent('pointerup', { clientX: 200, clientY: 300, ...props }));
    }
    expect(view.el.scrollLeft).toBe(start);
    // 세로 스크롤 막대(내용 영역 오른쪽 밖)를 누른 경우입니다.
    view.el.clientWidth = VIEW_WIDTH - 15;
    drag(view.el, [VIEW_WIDTH - 5, 300], [[VIEW_WIDTH - 100, 300]]);
    expect(view.el.scrollLeft).toBe(start);
  });

  it('영역 밖에서 버튼을 떼어 pointerup 을 놓친 누름은 다음 움직임에서 끝냅니다', () => {
    const view = mount('continuous', ZOOM_2, { dragToPan: true });
    const left = view.el.scrollLeft;
    view.el.dispatchEvent(pointerEvent('pointerdown', { clientX: 300, clientY: 300 }));
    view.el.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 300, buttons: 0 }));
    view.el.dispatchEvent(pointerEvent('pointermove', { clientX: 100, clientY: 300 }));
    expect(view.el.scrollLeft).toBe(left);
  });

  it('옵션을 끄면 커서 표시와 진행 중인 끌기를 바로 걷습니다', () => {
    const view = mount('continuous', ZOOM_2, { dragToPan: true });
    drag(view.el, [300, 300], [[250, 300]], false);
    expect(view.el.hasAttribute('data-panning')).toBe(true);
    view.controller.setOptions({ pageTurnAnimation: false, dragToPan: false });
    expect(view.el.hasAttribute('data-pan')).toBe(false);
    expect(view.el.hasAttribute('data-panning')).toBe(false);
    expect(view.el.captured.size).toBe(0);
    const left = view.el.scrollLeft;
    view.el.dispatchEvent(pointerEvent('pointermove', { clientX: 100, clientY: 300 }));
    expect(view.el.scrollLeft).toBe(left);
    // 다시 켜면 커서 표시가 돌아옵니다.
    view.controller.setOptions({ pageTurnAnimation: false, dragToPan: true });
    expect(view.el.hasAttribute('data-pan')).toBe(true);
  });
});

describe('두 쪽 보기에서 쪽 누르기', () => {
  /** 화면에서 그 쪽의 가운데 좌표입니다. */
  function centerOf(view: Mounted, page: number): { clientX: number; clientY: number } {
    const layout = view.controller.getSnapshot().layout;
    return {
      clientX: layout.lefts[page]! + layout.widths[page]! / 2 - view.el.scrollLeft,
      clientY: layout.tops[page]! + layout.heights[page]! / 2 - view.el.scrollTop,
    };
  }

  it('누른 쪽이 현재 쪽이 되고(도착 표시 없음), 쪽을 넘기면 다시 왼쪽입니다', () => {
    for (const dragToPan of [false, true]) {
      const view = mount('spread', { ...FIT_PAGE, page: 5 }, { spreadCoverAlone: true, dragToPan });
      expect(view.state().page).toBe(5);
      view.el.dispatchEvent(pointerEvent('pointerdown', centerOf(view, 6)));
      view.el.dispatchEvent(pointerEvent('pointerup', centerOf(view, 6)));
      expect(view.state().page).toBe(6);
      expect(view.controller.getSnapshot().cue).toBeNull();
      view.el.dispatchEvent(pointerEvent('pointerdown', centerOf(view, 5)));
      view.el.dispatchEvent(pointerEvent('pointerup', centerOf(view, 5)));
      expect(view.state().page).toBe(5);
      view.el.dispatchEvent(pointerEvent('pointerdown', centerOf(view, 6)));
      view.el.dispatchEvent(pointerEvent('pointerup', centerOf(view, 6)));
      press(view, 'ArrowRight');
      expect(view.state().page).toBe(7);
    }
  });

  it('오른쪽 버튼이나 쪽 밖을 누르면 현재 쪽을 바꾸지 않습니다', () => {
    const view = mount('spread', { ...FIT_PAGE, page: 5 }, { spreadCoverAlone: true });
    view.el.dispatchEvent(pointerEvent('pointerdown', { ...centerOf(view, 6), button: 2 }));
    expect(view.state().page).toBe(5);
    view.el.dispatchEvent(pointerEvent('pointerdown', { clientX: VIEW_WIDTH / 2, clientY: 1 }));
    expect(view.state().page).toBe(5);
  });
});

describe('focus() 와 포커스 테두리', () => {
  it('focus() 는 스크롤을 옮기지 않는 포커스를 주고, 키보드 조작(Esc) 뒤라도 테두리를 그리지 않습니다', () => {
    const view = mount('continuous', FIT_WIDTH);
    fakeWindow.dispatchEvent(keyEvent('keydown', 'Escape'));
    view.controller.handle.focus();
    expect(view.el.focusCalls).toEqual([{ preventScroll: true }]);
    expect(view.el.focused).toBe(true);
    expect(view.el.hasAttribute('data-keyboard-focus')).toBe(false);
  });

  it('Tab(Shift+Tab)으로 들어오면 테두리를 그리고, 포커스를 잃거나 마우스로 누르면 걷습니다', () => {
    const view = mount('continuous', FIT_WIDTH);
    fakeWindow.dispatchEvent(keyEvent('keydown', 'Tab', { shiftKey: true }));
    view.el.focus();
    expect(view.el.hasAttribute('data-keyboard-focus')).toBe(true);
    view.el.blur();
    expect(view.el.hasAttribute('data-keyboard-focus')).toBe(false);

    fakeWindow.dispatchEvent(keyEvent('keydown', 'Tab'));
    view.el.focus();
    expect(view.el.hasAttribute('data-keyboard-focus')).toBe(true);
    view.el.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 }));
    expect(view.el.hasAttribute('data-keyboard-focus')).toBe(false);
  });

  it('마우스로 누른 뒤의 포커스, Ctrl+Tab(탭 전환) 뒤의 포커스, Tab 을 뗀 뒤 코드가 준 포커스는 테두리가 없습니다', () => {
    const view = mount('continuous', FIT_WIDTH);
    fakeWindow.dispatchEvent(keyEvent('keydown', 'Tab'));
    fakeWindow.dispatchEvent(pointerEvent('pointerdown'));
    view.el.focus();
    expect(view.el.hasAttribute('data-keyboard-focus')).toBe(false);
    view.el.blur();

    fakeWindow.dispatchEvent(keyEvent('keydown', 'Tab', { ctrlKey: true }));
    view.controller.handle.focus();
    expect(view.el.hasAttribute('data-keyboard-focus')).toBe(false);
    view.el.blur();

    fakeWindow.dispatchEvent(keyEvent('keydown', 'Tab'));
    fakeWindow.dispatchEvent(keyEvent('keyup', 'Tab'));
    view.controller.handle.focus();
    expect(view.el.hasAttribute('data-keyboard-focus')).toBe(false);
  });

  it('화면에 붙기 전에는 focus() 가 아무 일도 하지 않습니다', () => {
    const controller = new ViewerController(makeTab(3), null, 'continuous', undefined, createMockBackend());
    expect(() => controller.handle.focus()).not.toThrow();
  });
});
