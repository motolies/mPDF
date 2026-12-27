// 컨트롤러의 보기 상태 경로를 화면에 붙인 상태에서 확인합니다: `restoreView`(쪽·쪽 안 위치·배율 되돌리기),
// 보기 회전(요청의 rotate·돌아간 그림 기준 영역·유효 쪽 정보), 여백 잘라 보기(잘린 바깥 타일 생략·위치 유지),
// 돋보기 정보원의 위치 찾기, 값이 없을 때 지금과 같은 동작.
// 테스트 환경에는 DOM 이 없으므로 컨트롤러가 쓰는 만큼만 흉내 낸 스크롤 요소와 window·document 를 씁니다.
// 렌더 요청은 스케줄러에 넘기는 "원하는 작업 전체"(`RenderScheduler.sync`)를 엿봐 확인합니다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Backend, PageInsets, PageSize, PdfRect, SavedView } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { createPageTransform, withViewRotation } from '../lib/coords';
import type { DocTab } from '../store/contract';
import { ARRIVAL_CUE_MS } from './constants';
import type { PageLayoutMode, ViewerOptions } from './contract';
import { ViewerController, type SplitStart } from './controller';
import { findPageAt, sheetBox, type DocLayout } from './layout';
import { closeSplit, getActivePane, isSplit, setActivePane, toggleSplit, type ViewerPane } from './panes';
import { getSplitStart, getViewer, getViewerState, onViewerRegistered, registerViewer, viewerDebugStats } from './registry';
import { RenderScheduler, type RenderJob } from './scheduler';

const A4: PageSize = { width: 595, height: 842 };
const VIEW_WIDTH = 800;
const VIEW_HEIGHT = 600;

/** 같은 크기 쪽 `count` 개짜리 탭입니다. */
function makeTab(count: number, size: PageSize = A4): DocTab {
  return {
    id: 'tab',
    doc: { docId: 1, path: '/mock/a.pdf', pageCount: count } as unknown as DocTab['doc'],
    title: 'a.pdf',
    pageSizes: Array.from({ length: count }, () => size),
    dirty: false,
  };
}

/** 값을 범위로 자릅니다. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 스크롤 컨테이너 흉내입니다. 내용 크기는 마지막으로 반영한 배치를 따르고, 스크롤 위치는 범위 안으로 잘립니다. */
class FakeViewport extends EventTarget {
  clientWidth = VIEW_WIDTH;
  clientHeight = VIEW_HEIGHT;
  clientLeft = 0;
  clientTop = 0;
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

  hasPointerCapture(): boolean {
    return false;
  }

  focus(): void {}
}

interface Mounted {
  controller: ViewerController;
  el: FakeViewport;
  /** React 가 스냅샷을 DOM 에 반영한 것처럼 `afterCommit` 을 부릅니다. */
  commit: () => void;
  layout: () => DocLayout;
}

const mounted: ViewerController[] = [];
let frames: FrameRequestCallback[] = [];

/** 그림이 오지 않는(계속 기다리는) 목 백엔드입니다. 캔버스를 만들지 않게 합니다. */
function quietBackend() {
  return { ...createMockBackend(), renderTile: () => new Promise<never>(() => {}) };
}

/** 컨트롤러를 만들어 가짜 스크롤 요소에 붙이고 처음 보기 상태까지 반영합니다. */
function mount(
  mode: PageLayoutMode,
  view: SavedView | SplitStart | null,
  options: ViewerOptions = {},
  count = 20,
  size: PageSize = A4,
  backend: Backend = quietBackend(),
  pane: ViewerPane = 'primary',
  width = VIEW_WIDTH,
): Mounted {
  const controller = new ViewerController(makeTab(count, size), view, mode, options, backend, pane);
  let committed: DocLayout = controller.getSnapshot().layout;
  const el = new FakeViewport(() => committed);
  el.clientWidth = width;
  const commit = () => {
    const snapshot = controller.getSnapshot();
    committed = snapshot.layout;
    controller.afterCommit(snapshot);
  };
  controller.mount(el as unknown as HTMLElement);
  mounted.push(controller);
  commit();
  return { controller, el, commit, layout: () => controller.getSnapshot().layout };
}

/** 쌓인 화면 갱신 예약을 실행합니다. */
function flushFrames(): void {
  const list = frames;
  frames = [];
  for (const callback of list) callback(performance.now());
}

/** 비동기(쪽 정보 받기)가 끝나기를 기다립니다. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** DOM 에 올린 쪽에 타일 자리를 붙이고 화면을 갱신해, 컨트롤러가 원하는 렌더 작업 전체를 돌려줍니다. */
function wantedJobs(view: Mounted): RenderJob[] {
  const spy = vi.spyOn(RenderScheduler.prototype, 'sync');
  try {
    const { first, last } = view.controller.getSnapshot();
    const host = { appendChild: () => {}, childElementCount: 0 } as unknown as HTMLElement;
    for (let page = first; page <= last; page += 1) view.controller.attachHost(page, host);
    flushFrames();
    return (spy.mock.calls.at(-1)?.[0] ?? []) as RenderJob[];
  } finally {
    spy.mockRestore();
  }
}

/** 렌더 작업 중 한 쪽의 선명한 타일만 고릅니다. */
function tilesOf(jobs: RenderJob[], page: number): RenderJob[] {
  return jobs.filter((job) => job.key.startsWith(`t|${page}|`));
}

/** 네 변을 같은 비율로 자르는 쪽별 배열입니다. */
function cropAll(count: number, insets: PageInsets): PageInsets[] {
  return Array.from({ length: count }, () => insets);
}

/** 쪽 전체 상자 기준으로 화면 위쪽 가운데 지점의 쪽·비율입니다. */
function topCenterFraction(view: Mounted): { page: number; fx: number; fy: number } {
  const layout = view.layout();
  const x = view.el.scrollLeft + VIEW_WIDTH / 2;
  const y = view.el.scrollTop;
  const page = findPageAt(layout, y);
  const sheet = sheetBox(layout, page);
  return { page, fx: (x - sheet.left) / sheet.width, fy: (y - sheet.top) / sheet.height };
}

const FIT_PAGE: SavedView = { page: 0, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 };
const FIT_WIDTH: SavedView = { page: 0, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 };
const ZOOM_1: SavedView = { page: 0, pageOffset: 0, zoomMode: 'custom', zoom: 1 };
const ZOOM_2: SavedView = { page: 0, pageOffset: 0, zoomMode: 'custom', zoom: 2 };

beforeEach(() => {
  frames = [];
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      devicePixelRatio: 1,
      setTimeout: (handler: () => void, ms?: number) => setTimeout(handler, ms),
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    }),
  );
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

afterEach(() => {
  for (const controller of mounted.splice(0)) controller.unmount();
  vi.unstubAllGlobals();
});

describe('한 문서 나란히 보기', () => {
  it('활성 화면의 핸들과 상태만 바뀌며 이전 화면에 남은 포커스가 탐색 키를 가로채지 않습니다', () => {
    const primary = mount('single', { ...ZOOM_1, page: 4 });
    const removePrimary = registerViewer('tab', primary.controller);
    toggleSplit('tab');
    const reference = mount('single', getSplitStart('tab'), {}, 20, A4, quietBackend(), 'reference');
    const removeReference = registerViewer('tab', reference.controller, 'reference');
    try {
      expect(getViewerState('tab', 'reference')?.page).toBe(4);
      expect(getViewer('tab')).toBe(primary.controller.handle);
      setActivePane('tab', 'reference');
      expect(getViewer('tab')).toBe(reference.controller.handle);
      expect(getActivePane('other')).toBe('primary');
      getViewer('tab')?.setZoom(1.75);
      getViewer('tab')?.goToPage(9);
      reference.commit();
      expect(getViewerState('tab')).toMatchObject({ page: 9, zoom: 1.75 });
      const key = () => Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowRight' });
      expect(primary.el.dispatchEvent(key())).toBe(true);
      expect(reference.el.dispatchEvent(key())).toBe(false);
      expect(getViewerState('tab')?.page).toBe(10);
      expect(getViewerState('tab', 'primary')).toMatchObject({ page: 4, zoom: 1 });
      closeSplit('tab');
      setActivePane('tab', 'reference');
      expect(isSplit('tab')).toBe(false);
      expect(getViewerState('tab')).toMatchObject({ page: 4, zoom: 1 });
    } finally {
      removeReference();
      removePrimary();
      closeSplit('tab');
    }
  });

  it.each(['continuous', 'single', 'spread'] as const)('%s에서 확대해 가로로 옮긴 위치와 지정한 쪽까지 복사합니다', (mode) => {
    const primary = mount(mode, ZOOM_2, { spreadCoverAlone: true });
    primary.controller.handle.goToPage(8);
    primary.commit();
    primary.el.scrollLeft = mode === 'spread' ? 1300 : 80;
    primary.el.scrollTop += 123;
    const start = primary.controller.getSplitStart();
    const reference = mount(mode, start, { spreadCoverAlone: true }, 20, A4, quietBackend(), 'reference', 395);
    const anchor = reference.controller.getSplitStart().anchor;
    expect(anchor?.page).toBe(start.anchor?.page);
    expect(anchor?.fx).toBeCloseTo(start.anchor!.fx, 9);
    expect(anchor?.fy).toBeCloseTo(start.anchor!.fy, 9);
    expect(reference.controller.getState().page).toBe(8);
    // 기록용 값에는 가로 위치와 펼침 안에서 따로 고른 쪽을 넣지 않습니다.
    expect(reference.controller.getSavedView()).toEqual(start.view);
    reference.controller.unmount();
    reference.controller.mount(reference.el as unknown as HTMLElement);
    reference.commit();
    expect(reference.controller.getSplitStart().anchor?.fx).toBeCloseTo(start.anchor!.fx, 9);
    expect(reference.controller.getState().page).toBe(8);
  });

  it('반복해서 열고 닫을 때 참고 화면의 렌더 요청만 취소하고 등록을 해제합니다', () => {
    const issued: number[] = [];
    const cancelled: number[] = [];
    const backend: Backend = {
      ...quietBackend(),
      renderTile: (request) => {
        issued.push(request.requestId);
        return new Promise<never>(() => {});
      },
      cancelRenders: async (_, ids) => { cancelled.push(...ids); },
    };
    const primary = mount('single', FIT_PAGE, {}, 20, A4, backend);
    const removePrimary = registerViewer('tab', primary.controller);
    const registered = vi.fn();
    const off = onViewerRegistered(registered);
    try {
      wantedJobs(primary);
      const original = issued.length;
      expect(original).toBeGreaterThan(0);
      for (let i = 0; i < 3; i++) {
        toggleSplit('tab');
        const reference = mount('single', FIT_PAGE, {}, 20, A4, backend, 'reference');
        const remove = registerViewer('tab', reference.controller, 'reference');
        wantedJobs(reference);
        expect(registered).toHaveBeenLastCalledWith('tab', reference.controller.handle);
        expect(viewerDebugStats('tab', 'reference')?.inFlight).toBeGreaterThan(0);
        closeSplit('tab');
        reference.controller.unmount();
        remove();
        expect(viewerDebugStats('tab', 'reference')).toBeNull();
        expect(getViewer('tab')).toBe(primary.controller.handle);
        expect(viewerDebugStats('tab')?.inFlight).toBe(original);
        expect(new Set(issued).size).toBe(issued.length);
        expect(cancelled).toEqual(issued.slice(original));
      }
      expect(registered).toHaveBeenCalledTimes(3);
    } finally {
      off();
      removePrimary();
      closeSplit('tab');
    }
  });
});

describe('restoreView', () => {
  it('쪽·쪽 안 위치·배율을 되돌립니다(getSavedView 의 반대)', () => {
    const view = mount('continuous', FIT_WIDTH);
    const saved: SavedView = { page: 6, pageOffset: 0.25, zoomMode: 'custom', zoom: 1.5 };
    view.controller.handle.restoreView(saved);
    view.commit();
    expect(view.controller.getState()).toMatchObject({ zoom: 1.5, zoomMode: 'custom' });
    const back = view.controller.getSavedView();
    expect(back.page).toBe(6);
    expect(back.pageOffset).toBeCloseTo(0.25, 9);
    const scrollTop = view.el.scrollTop;
    // 다른 곳으로 갔다가 되돌리면 같은 위치입니다.
    view.controller.handle.setZoomMode('fit-width');
    view.controller.handle.goToPage(15);
    view.commit();
    view.controller.handle.restoreView(back);
    view.commit();
    expect(view.el.scrollTop).toBeCloseTo(scrollTop, 9);
    expect(view.controller.getState().zoom).toBe(1.5);
  });

  it('맞춤 모드면 배율을 다시 계산하고, 쪽 안 비율이 0 이면 그 쪽 위 끝(간격 절반 위)입니다', () => {
    const view = mount('continuous', ZOOM_2);
    view.controller.handle.restoreView({ page: 3, pageOffset: 0, zoomMode: 'fit-width', zoom: 9 });
    view.commit();
    const layout = view.layout();
    expect(view.controller.getState().zoomMode).toBe('fit-width');
    expect(layout.widths[3]! + 2 * layout.padding).toBeLessThanOrEqual(VIEW_WIDTH);
    expect(view.el.scrollTop).toBeCloseTo(layout.tops[3]! - layout.gap / 2, 9);
  });

  it('쪽 수가 줄어 없는 쪽이면 마지막 쪽으로 갑니다', () => {
    const continuous = mount('continuous', FIT_WIDTH);
    continuous.controller.handle.restoreView({ page: 99, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 });
    continuous.commit();
    expect(continuous.controller.getSavedView().page).toBe(19);
    expect(continuous.controller.getState().page).toBe(19);
    // 첫 쪽 혼자 20쪽: …, [17,18], [19]
    const spread = mount('spread', FIT_PAGE);
    spread.controller.handle.restoreView({ page: 99, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 });
    spread.commit();
    expect(spread.controller.getState().page).toBe(19);
  });

  it('한 쪽씩·두 쪽 보기는 그 쪽이 든 단위로 옮기고 쪽 안 위치를 되살립니다', () => {
    const single = mount('single', ZOOM_2, {}, 10);
    single.controller.handle.restoreView({ page: 4, pageOffset: 0.5, zoomMode: 'custom', zoom: 2 });
    single.commit();
    expect(single.controller.getState().page).toBe(4);
    expect(single.controller.getSavedView().pageOffset).toBeCloseTo(0.5, 9);
    const spread = mount('spread', FIT_PAGE, { spreadCoverAlone: true }, 10);
    spread.controller.handle.restoreView({ page: 8, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 });
    spread.commit();
    // 첫 쪽 혼자: 8쪽은 [7,8]
    expect(spread.controller.getState().page).toBe(7);
  });

  it('화면에 붙기 전이면 보관했다가 붙을 때 적용합니다', () => {
    const controller = new ViewerController(makeTab(20), null, 'continuous', undefined, quietBackend());
    const saved: SavedView = { page: 5, pageOffset: 0.5, zoomMode: 'custom', zoom: 2 };
    controller.handle.restoreView(saved);
    expect(controller.getSavedView()).toEqual(saved);
    expect(controller.getState()).toMatchObject({ zoom: 2, zoomMode: 'custom' });
    let committed = controller.getSnapshot().layout;
    const el = new FakeViewport(() => committed);
    controller.mount(el as unknown as HTMLElement);
    mounted.push(controller);
    committed = controller.getSnapshot().layout;
    controller.afterCommit(controller.getSnapshot());
    const back = controller.getSavedView();
    expect(back.page).toBe(5);
    expect(back.pageOffset).toBeCloseTo(0.5, 9);
  });

  it('사각형을 맞추려고 기다리던 쪽 이동은 버립니다(되돌린 위치를 덮어쓰지 않음)', async () => {
    const view = mount('continuous', ZOOM_2);
    view.controller.handle.goToPage(12, { left: 300, bottom: 300, right: 350, top: 350 });
    view.controller.handle.restoreView({ page: 2, pageOffset: 0.1, zoomMode: 'custom', zoom: 2 });
    view.commit();
    const top = view.el.scrollTop;
    await settle();
    expect(view.el.scrollTop).toBe(top);
    expect(view.controller.getSavedView().page).toBe(2);
  });
});

describe('보기 회전', () => {
  it('타일·미리보기 요청에 rotate 를 넣고, 요청 영역은 돌아간 그림 기준입니다', () => {
    const view = mount('continuous', ZOOM_2, { viewRotation: 90 }, 3);
    const jobs = wantedJobs(view);
    const preview = jobs.find((job) => job.key.startsWith('p|0|'))!;
    // A4 를 돌리면 842 × 595 이고 미리보기의 긴 변은 400 장치 픽셀입니다.
    expect(preview.params).toMatchObject({ rotate: 90, x: 0, y: 0, width: 400, height: Math.floor((595 * 400) / 842) });
    const tiles = tilesOf(jobs, 0);
    expect(tiles.length).toBeGreaterThan(0);
    for (const tile of tiles) {
      expect(tile.params.rotate).toBe(90);
      expect(tile.params.x + tile.params.width).toBeLessThanOrEqual(1684);
      expect(tile.params.y + tile.params.height).toBeLessThanOrEqual(1190);
    }
    // 격자의 폭이 돌아간 쪽 폭(842 × 2)이어야 두 번째 열 타일이 남은 660px 입니다.
    expect(tiles.some((tile) => tile.params.x === 1024 && tile.params.width === 1684 - 1024)).toBe(true);
  });

  it('회전이 0 이면 요청에 rotate 를 넣지 않습니다(지금과 같은 요청)', () => {
    const view = mount('continuous', ZOOM_2, {}, 3);
    const jobs = wantedJobs(view);
    expect(jobs.length).toBeGreaterThan(0);
    for (const job of jobs) expect('rotate' in job.params).toBe(false);
  });

  it('값이 바뀌면 지금 쪽을 유지한 채 배치와 맞춤 배율을 다시 만듭니다', () => {
    const single = mount('single', { ...FIT_PAGE, page: 3 }, { pageTurnAnimation: false }, 10);
    const before = single.controller.getState().zoom;
    single.controller.setOptions({ pageTurnAnimation: false, viewRotation: 90 });
    single.commit();
    const layout = single.layout();
    expect(single.controller.getState().page).toBe(3);
    expect(layout.widths[3]!).toBeGreaterThan(layout.heights[3]!);
    expect(single.controller.getState().zoom).not.toBe(before);
    expect(single.controller.getSnapshot().viewRotation).toBe(90);
    // 쪽 맞춤이므로 돌아간 쪽이 화면에 꼭 들어갑니다.
    expect(layout.contentWidth).toBeLessThanOrEqual(VIEW_WIDTH);
    expect(layout.contentHeight).toBeLessThanOrEqual(VIEW_HEIGHT);

    const continuous = mount('continuous', { ...FIT_WIDTH, page: 5 });
    continuous.controller.setOptions({ viewRotation: 270 });
    continuous.commit();
    const rotated = continuous.layout();
    expect(continuous.controller.getState().page).toBe(5);
    expect(continuous.el.scrollTop).toBeCloseTo(rotated.tops[5]! - rotated.gap / 2, 9);
  });

  it('값이 바뀌면 그림을 모두 버리고 새 세대로 다시 요청합니다', () => {
    const view = mount('continuous', ZOOM_2, {}, 3);
    const before = wantedJobs(view);
    view.controller.setOptions({ viewRotation: 180 });
    view.commit();
    const after = wantedJobs(view);
    const keys = new Set(before.map((job) => job.key));
    expect(after.length).toBeGreaterThan(0);
    for (const job of after) {
      expect(keys.has(job.key)).toBe(false);
      expect(job.params.rotate).toBe(180);
    }
  });

  it('쪽 정보(오버레이·검색 강조·링크 문맥)는 회전을 더한 유효 쪽 정보입니다', async () => {
    const view = mount('continuous', FIT_WIDTH, {}, 3);
    view.controller.setOverlayEnabled(true);
    wantedJobs(view);
    await settle();
    expect(view.controller.getSnapshot().pageInfos.get(0)).toMatchObject({ rotation: 0, size: A4 });
    view.controller.setOptions({ viewRotation: 90 });
    view.commit();
    expect(view.controller.getSnapshot().pageInfos.get(0)).toMatchObject({
      rotation: 90,
      size: { width: 842, height: 595 },
    });
  });
});

describe('여백 잘라 보기', () => {
  it('잘린 바깥의 타일은 요청하지 않습니다', () => {
    const tall: PageSize = { width: 595, height: 3000 };
    const plain = wantedJobs(mount('continuous', ZOOM_1, {}, 2, tall));
    const rows = (jobs: RenderJob[]) => [...new Set(tilesOf(jobs, 0).map((job) => job.params.y / 1024))].sort();
    expect(rows(plain)).toEqual([0]);
    // 위 40% 를 자르면 보이는 부분은 쪽 전체의 1200px 아래부터입니다.
    const crop = cropAll(2, { left: 0, top: 0.4, right: 0, bottom: 0 });
    const cropped = wantedJobs(mount('continuous', ZOOM_1, { cropInsets: crop }, 2, tall));
    expect(rows(cropped)).toEqual([1, 2]);
    for (const tile of tilesOf(cropped, 0)) expect(tile.params.y + tile.params.height).toBeGreaterThan(1200);
  });

  it('배열이 바뀌면 화면 위쪽 가운데의 내용 지점을 그 자리에 두고, 맞춤 배율은 잘린 크기로 다시 잡습니다', () => {
    const view = mount('continuous', FIT_WIDTH);
    view.controller.handle.restoreView({ page: 8, pageOffset: 0.3, zoomMode: 'fit-width', zoom: 1 });
    view.commit();
    const before = topCenterFraction(view);
    const zoom = view.controller.getState().zoom;
    view.controller.setOptions({ cropInsets: cropAll(20, { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1 }) });
    view.commit();
    const during = topCenterFraction(view);
    expect(during.page).toBe(before.page);
    expect(during.fy).toBeCloseTo(before.fy, 3);
    expect(during.fx).toBeCloseTo(before.fx, 3);
    expect(view.controller.getState().zoom).toBeGreaterThan(zoom);
    // 자른 폭에 맞췄으므로 보이는 쪽 + 여백이 화면 폭에 들어갑니다.
    const layout = view.layout();
    expect(layout.widths[8]! + 2 * layout.padding).toBeLessThanOrEqual(VIEW_WIDTH);
    // 끄면 처음 자리로 돌아옵니다.
    view.controller.setOptions({ cropInsets: null });
    view.commit();
    expect(view.controller.getState().zoom).toBe(zoom);
    expect(topCenterFraction(view).fy).toBeCloseTo(before.fy, 3);
  });

  it('getSavedView·restoreView 의 쪽 안 위치는 쪽 전체 기준이라 잘라 보기와 무관하게 같은 내용 지점입니다', () => {
    const saved: SavedView = { page: 4, pageOffset: 0.5, zoomMode: 'custom', zoom: 1 };
    const crop = cropAll(20, { left: 0, top: 0.2, right: 0, bottom: 0.1 });
    const cropped = mount('continuous', FIT_WIDTH, { cropInsets: crop });
    cropped.controller.handle.restoreView(saved);
    cropped.commit();
    const plain = mount('continuous', FIT_WIDTH);
    plain.controller.handle.restoreView(saved);
    plain.commit();
    for (const view of [cropped, plain]) {
      const sheet = sheetBox(view.layout(), 4);
      expect(view.el.scrollTop - sheet.top).toBeCloseTo(0.5 * 842, 6);
      expect(view.controller.getSavedView().pageOffset).toBeCloseTo(0.5, 9);
    }
  });

  it('값이 없거나(null) 자를 쪽이 없으면 배치와 요청이 지금과 같습니다', () => {
    const base = mount('continuous', ZOOM_2, {}, 5);
    const baseLayout = base.layout();
    const baseJobs = wantedJobs(base);
    for (const cropInsets of [null, [null, null, null]]) {
      const view = mount('continuous', ZOOM_2, { cropInsets }, 5);
      expect(view.layout()).toEqual(baseLayout);
      expect(wantedJobs(view).map((job) => [job.key, job.params, job.priority])).toEqual(
        baseJobs.map((job) => [job.key, job.params, job.priority]),
      );
    }
  });
});

describe('여백 잘라 보기 — 두 쪽 보기 짝 맞춤', () => {
  const C: PageInsets = { left: 0.1, top: 0.05, right: 0.1, bottom: 0.05 };
  /** 2쪽(번호 2)만 자르지 않는 6쪽 배열입니다. */
  const crop: Array<PageInsets | null> = [C, C, null, C, C, C];

  /** 그 쪽이 잘려 보이는지(쪽 상자가 쪽 전체보다 좁은지) 봅니다. */
  function isCropped(layout: DocLayout, page: number): boolean {
    return layout.widths[page]! < layout.deviceWidths[page]! / layout.dpr;
  }

  it('펼침의 한 쪽이 자르지 않는 쪽이면 두 쪽 다 자르지 않고, 맞춤 배율은 그 크기로 잡습니다', () => {
    const view = mount('spread', { ...FIT_PAGE, page: 1 }, { spreadCoverAlone: true, cropInsets: crop }, 6);
    const layout = view.layout();
    // 표지 따로: [0] [1,2] [3,4] [5]
    expect([0, 1, 2, 3, 4, 5].map((page) => isCropped(layout, page))).toEqual([true, false, false, true, true, true]);
    // 지금 펼침 [1,2] 는 자르지 않으므로 잘라 보기가 없을 때와 배율이 같습니다.
    const plain = mount('spread', { ...FIT_PAGE, page: 1 }, { spreadCoverAlone: true }, 6);
    expect(view.controller.getState().zoom).toBe(plain.controller.getState().zoom);
  });

  it('두 쪽 보기로 들어가고 나올 때 짝 맞춤을 다시 하고, 지금 쪽과 맞춤 배율을 새 크기로 잡습니다', () => {
    const options: ViewerOptions = { spreadCoverAlone: true, cropInsets: crop };
    const view = mount('single', { ...FIT_PAGE, page: 1 }, options, 6);
    expect(isCropped(view.layout(), 1)).toBe(true);

    view.controller.setLayoutMode('spread');
    view.commit();
    expect(view.controller.getState()).toMatchObject({ page: 1, layoutMode: 'spread' });
    expect(isCropped(view.layout(), 1)).toBe(false);
    expect(isCropped(view.layout(), 2)).toBe(false);
    const freshSpread = mount('spread', { ...FIT_PAGE, page: 1 }, options, 6);
    expect(view.controller.getState().zoom).toBe(freshSpread.controller.getState().zoom);
    expect(view.layout()).toEqual(freshSpread.layout());

    view.controller.setLayoutMode('single');
    view.commit();
    expect(view.controller.getState()).toMatchObject({ page: 1, layoutMode: 'single' });
    expect(isCropped(view.layout(), 1)).toBe(true);
    expect(isCropped(view.layout(), 2)).toBe(false);
    const freshSingle = mount('single', { ...FIT_PAGE, page: 1 }, options, 6);
    expect(view.controller.getState().zoom).toBe(freshSingle.controller.getState().zoom);
    expect(view.layout()).toEqual(freshSingle.layout());
  });

  it('두 쪽 보기에서 표지 설정이 바뀌면 새 짝으로 다시 맞춥니다', () => {
    const view = mount('spread', { ...FIT_PAGE, page: 3 }, { spreadCoverAlone: true, cropInsets: crop }, 6);
    expect(isCropped(view.layout(), 1)).toBe(false);
    expect(isCropped(view.layout(), 3)).toBe(true);
    // 처음부터 둘씩: [0,1] [2,3] [4,5]. 3쪽은 자르지 않는 2쪽과 짝이 됩니다.
    view.controller.setOptions({ spreadCoverAlone: false, cropInsets: crop });
    view.commit();
    // 지금 쪽(3)은 새 펼침 [2,3] 의 오른쪽으로 남습니다.
    expect(view.controller.getState().page).toBe(3);
    expect(view.controller.getSnapshot().current).toBe(2);
    const layout = view.layout();
    expect([0, 1, 2, 3, 4, 5].map((page) => isCropped(layout, page))).toEqual([true, true, false, false, true, true]);
    const fresh = mount('spread', { ...FIT_PAGE, page: 3 }, { spreadCoverAlone: false, cropInsets: crop }, 6);
    expect(view.controller.getState().zoom).toBe(fresh.controller.getState().zoom);
    expect(layout).toEqual(fresh.layout());
  });

  it('연속 보기는 짝을 맞추지 않고, 표지 설정이 바뀌어도 그대로입니다', () => {
    const view = mount('continuous', FIT_WIDTH, { spreadCoverAlone: true, cropInsets: crop }, 6);
    expect([0, 1, 2, 3].map((page) => isCropped(view.layout(), page))).toEqual([true, true, false, true]);
    const layout = view.layout();
    view.controller.setOptions({ spreadCoverAlone: false, cropInsets: crop });
    expect(view.layout()).toBe(layout);
  });

  it('잘라 보기 값이 없으면 보기 방식·표지 전환 뒤 배치가 처음부터 그 방식으로 연 것과 같습니다', () => {
    const view = mount('continuous', { ...FIT_PAGE, page: 3 }, { spreadCoverAlone: true }, 6);
    view.controller.setLayoutMode('spread');
    view.commit();
    view.controller.setOptions({ spreadCoverAlone: false });
    view.commit();
    const fresh = mount('spread', { ...FIT_PAGE, page: 3 }, { spreadCoverAlone: false }, 6);
    expect(view.layout()).toEqual(fresh.layout());
    // 처음 연 화면은 펼침의 왼쪽(2)을, 전환한 화면은 보던 쪽(3)을 현재 쪽으로 봅니다.
    expect(fresh.controller.getState().page).toBe(2);
    expect(view.controller.getState()).toEqual({ ...fresh.controller.getState(), page: 3 });
  });
});

describe('두 쪽 보기의 현재 쪽', () => {
  const SPREAD: ViewerOptions = { spreadCoverAlone: true, pageTurnAnimation: false };

  it('오른쪽 쪽으로 이동하면 그 쪽을 보고하고, 저장용 보기 상태는 펼침의 왼쪽 그대로입니다', () => {
    const view = mount('spread', FIT_PAGE, SPREAD);
    view.controller.handle.goToPage(6);
    view.commit();
    expect(view.controller.getState().page).toBe(6);
    expect(view.controller.getSavedView().page).toBe(5);
    // 같은 펼침 [5,6] 안의 이동도 보고가 바뀝니다.
    view.controller.handle.goToPage(5);
    expect(view.controller.getState().page).toBe(5);
    view.controller.handle.goToPage(6);
    expect(view.controller.getState().page).toBe(6);
  });

  it('쪽을 넘기거나 보기 상태를 되돌리면 다시 펼침의 왼쪽이고, 확대·스크롤로는 바뀌지 않습니다', () => {
    const view = mount('spread', FIT_PAGE, SPREAD);
    view.controller.handle.goToPage(6);
    view.commit();
    view.controller.handle.setZoom(2);
    view.commit();
    view.el.scrollTop = 100;
    view.el.dispatchEvent(new Event('scroll'));
    expect(view.controller.getState().page).toBe(6);
    view.controller.handle.nextPage();
    view.commit();
    expect(view.controller.getState().page).toBe(7);
    view.controller.handle.prevPage();
    view.commit();
    expect(view.controller.getState().page).toBe(5);

    view.controller.handle.goToPage(6);
    view.controller.handle.restoreView({ ...FIT_PAGE, page: 6 });
    view.commit();
    expect(view.controller.getState().page).toBe(5);
  });

  it('연속 보기에서 두 쪽 보기로, 다시 한 쪽씩 보기로 바꿔도 보던 쪽을 유지합니다', () => {
    const view = mount('continuous', { ...FIT_WIDTH, page: 10 });
    view.controller.handle.goToPage(10);
    view.controller.setLayoutMode('spread');
    view.commit();
    expect(view.controller.getState()).toMatchObject({ page: 10, layoutMode: 'spread' });
    expect(view.controller.getSnapshot().current).toBe(9);
    // 보기 방식 명령이 함께 부르는 쪽 맞춤도 쪽을 옮기지 않습니다.
    view.controller.handle.setZoomMode('fit-page');
    view.commit();
    expect(view.controller.getState().page).toBe(10);
    view.controller.setLayoutMode('single');
    view.commit();
    expect(view.controller.getState()).toMatchObject({ page: 10, layoutMode: 'single' });
  });

  it('쪽 수가 줄어 현재 쪽이 없어지면 마지막 쪽으로 자릅니다', () => {
    const view = mount('spread', FIT_PAGE, SPREAD);
    view.controller.handle.goToPage(18);
    view.commit();
    expect(view.controller.getState().page).toBe(18);
    view.controller.setTab(makeTab(18));
    view.commit();
    expect(view.controller.getState()).toMatchObject({ page: 17, pageCount: 18 });
  });
});

describe('도착 표시', () => {
  const SPREAD: ViewerOptions = { spreadCoverAlone: true, pageTurnAnimation: false };
  const RECT: PdfRect = { left: 100, bottom: 400, right: 200, top: 450 };

  /** 지금 도착 표시를 두른 쪽입니다. 없으면 null 입니다. */
  function cuePage(view: Mounted): number | null {
    return view.controller.getSnapshot().cue?.page ?? null;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('두 쪽 보기에서 이동하면 도착한 쪽에 켜고, 시간이 지나면 끄며 알립니다', () => {
    const view = mount('spread', FIT_PAGE, SPREAD);
    view.controller.handle.goToPage(6);
    view.commit();
    expect(cuePage(view)).toBe(6);
    const listener = vi.fn();
    const off = view.controller.subscribe(listener);
    vi.advanceTimersByTime(ARRIVAL_CUE_MS - 1);
    expect(cuePage(view)).toBe(6);
    vi.advanceTimersByTime(1);
    expect(cuePage(view)).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });

  it('이어서 이동하면 새 번호로 다시 켜고, 시간도 새로 셉니다', () => {
    const view = mount('spread', FIT_PAGE, SPREAD);
    view.controller.handle.goToPage(6);
    const token = view.controller.getSnapshot().cue?.token;
    vi.advanceTimersByTime(ARRIVAL_CUE_MS - 100);
    view.controller.handle.goToPage(6);
    expect(view.controller.getSnapshot().cue?.token).not.toBe(token);
    vi.advanceTimersByTime(ARRIVAL_CUE_MS - 100);
    expect(cuePage(view)).toBe(6);
    vi.advanceTimersByTime(100);
    expect(cuePage(view)).toBeNull();
  });

  it('쪽을 넘기거나 보기 방식을 바꾸거나 화면에서 떼면 바로 지웁니다', () => {
    const view = mount('spread', FIT_PAGE, SPREAD);
    view.controller.handle.goToPage(6);
    view.controller.handle.nextPage();
    expect(cuePage(view)).toBeNull();
    view.controller.handle.goToPage(6);
    view.controller.setLayoutMode('continuous');
    expect(cuePage(view)).toBeNull();
    view.controller.setLayoutMode('spread');
    view.commit();
    view.controller.handle.goToPage(6);
    expect(cuePage(view)).toBe(6);
    view.controller.unmount();
    expect(cuePage(view)).toBeNull();
  });

  it('사각형이 있으면 현재 쪽이 바뀔 때만 켭니다', () => {
    const view = mount('spread', FIT_PAGE, SPREAD);
    view.controller.handle.goToPage(6, RECT);
    expect(cuePage(view)).toBe(6);
    vi.advanceTimersByTime(ARRIVAL_CUE_MS);
    view.controller.handle.goToPage(6, RECT);
    expect(cuePage(view)).toBeNull();
    // 같은 펼침이어도 쪽이 바뀌면 켭니다.
    view.controller.handle.goToPage(5, RECT);
    expect(cuePage(view)).toBe(5);
  });

  it('내부 이동(쪽 맞춤), 혼자인 쪽, 한 쪽씩·연속 보기에서는 켜지 않습니다', () => {
    const spread = mount('spread', { ...FIT_WIDTH, page: 5 }, SPREAD);
    spread.controller.handle.setZoomMode('fit-page');
    spread.commit();
    expect(cuePage(spread)).toBeNull();
    spread.controller.handle.goToPage(0);
    expect(cuePage(spread)).toBeNull();
    for (const mode of ['single', 'continuous'] as const) {
      const view = mount(mode, FIT_PAGE, SPREAD);
      view.controller.handle.goToPage(6);
      view.commit();
      expect(view.controller.getState().page).toBe(6);
      expect(cuePage(view)).toBeNull();
    }
  });
});

describe('사각형 맞춤·돋보기 위치 찾기', () => {
  it('goToPage(page, rect) 는 보기 회전·잘라 보기를 반영해 사각형이 화면 안에 들어오게 합니다', async () => {
    const crop = cropAll(10, { left: 0.2, top: 0, right: 0, bottom: 0 });
    const view = mount('continuous', ZOOM_2, { viewRotation: 90, cropInsets: crop }, 10);
    const rect: PdfRect = { left: 300, bottom: 400, right: 350, top: 450 };
    view.controller.handle.goToPage(6, rect);
    view.commit();
    await settle();
    const layout = view.layout();
    const info = await quietBackend().pageInfo(1, 6);
    const box = createPageTransform(withViewRotation(info, 90), layout.zoom).rectToView(rect);
    const sheet = sheetBox(layout, 6);
    const x0 = sheet.left + box.x;
    const y0 = sheet.top + box.y;
    expect(x0).toBeGreaterThanOrEqual(view.el.scrollLeft);
    expect(x0 + box.width).toBeLessThanOrEqual(view.el.scrollLeft + VIEW_WIDTH);
    expect(y0).toBeGreaterThanOrEqual(view.el.scrollTop);
    expect(y0 + box.height).toBeLessThanOrEqual(view.el.scrollTop + VIEW_HEIGHT);
  });

  it('돋보기 정보원은 보이는 쪽 상자 안의 점만 찾고, 위치는 쪽 전체 상자 기준입니다', () => {
    const crop = cropAll(3, { left: 0.2, top: 0, right: 0, bottom: 0 });
    const view = mount('continuous', ZOOM_1, { cropInsets: crop, viewRotation: 0 }, 3);
    const source = view.controller.magnifierSource(view.el as unknown as HTMLElement);
    const layout = view.layout();
    const sheet = sheetBox(layout, 0);
    const left = layout.lefts[0]!;
    const hit = source.locate(left + 10, 100)!;
    expect(hit.page).toBe(0);
    expect(hit.x).toBeCloseTo(left + 10 - sheet.left, 9);
    expect(hit.y).toBeCloseTo(view.el.scrollTop + 100 - sheet.top, 9);
    // 잘린 왼쪽 여백 자리, 화면 밖은 쪽 밖입니다.
    expect(source.locate(left - 5, 100)).toBeNull();
    expect(source.locate(-5, 100)).toBeNull();
    expect(source.element).toBe(view.el);
    expect([source.zoom(), source.dpr(), source.viewRotation()]).toEqual([1, 1, 0]);
  });

  it('두 쪽 보기에서 혼자인 표지 옆 빈 칸은 쪽 밖입니다', () => {
    const view = mount('spread', FIT_PAGE, { spreadCoverAlone: true }, 5);
    const source = view.controller.magnifierSource(view.el as unknown as HTMLElement);
    const layout = view.layout();
    const coverLeft = layout.lefts[0]! - view.el.scrollLeft;
    const y = layout.tops[0]! + 50 - view.el.scrollTop;
    expect(source.locate(coverLeft + 20, y)?.page).toBe(0);
    expect(source.locate(coverLeft - 40, y)).toBeNull();
  });
});
