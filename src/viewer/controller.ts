// 탭 하나의 뷰어 동작을 맡는 컨트롤러입니다.
//
// React 는 `ViewSnapshot`(배치·DOM 에 올릴 쪽 범위·쪽 정보·검색 강조)만 보고 쪽 상자를 그리고,
// 이 컨트롤러가 스크롤·확대·키보드·화면 복귀 이벤트와 타일 요청·캔버스 관리를 직접 처리합니다.
// 스크롤마다 React 를 다시 그리지 않도록, DOM 에 올릴 쪽 범위가 바뀔 때만 스냅샷을 새로 만듭니다.
import {
  getBackend,
  type Backend,
  type Bitmap,
  type PageInfo,
  type PageSize,
  type PdfRect,
  type SavedView,
  type SearchHit,
  type ViewRotation,
  type ZoomMode,
} from '../ipc';
import { createPageTransform, withViewRotation } from '../lib/coords';
import type { DocTab } from '../store/contract';
import {
  ARRIVAL_CUE_MS,
  FAST_SCROLL_ENTER,
  FAST_SCROLL_EXIT,
  FAST_TURN_INTERVAL_MS,
  FAST_TURN_SETTLE_MS,
  MAX_IN_FLIGHT,
  OVERSCAN_VIEWPORTS,
  PAGE_PADDING,
  PAGE_TURN_MS,
  PAN_START_THRESHOLD_PX,
  PREVIEW_CACHE_MAX_PIXELS,
  PREVIEW_LONG_EDGE,
  PREVIEW_SUFFICIENT_RATIO,
  RENDER_RETRY_MS,
  RESUME_GAP_MS,
  REVEAL_MARGIN_PX,
  SCROLL_LINE_PX,
  SCROLL_SETTLE_MS,
  SHARP_KEEP_PAGES,
  SHARP_PREFETCH_VIEWPORTS,
  SINGLE_NEIGHBOR_PAGES,
  SPREAD_GAP,
  TILE_CACHE_MAX_PIXELS,
  TILE_SIZE,
  WHEEL_GESTURE_GAP_MS,
  ZOOM_SETTLE_MS,
} from './constants';
import type { NavKey, PageLayoutMode, ViewerHandle, ViewerOptions, ViewerState } from './contract';
import { isTabNavigation, retainInputModality } from './input-modality';
import {
  anchorAt,
  anchorAtPage,
  buildViewGeometry,
  computeLayout,
  computeSingleLayout,
  computeSpreadLayout,
  distanceToBox,
  findPageAt,
  fitZoom,
  pageBox,
  pageRange,
  referencePageSize,
  resolveAnchor,
  sheetBox,
  spreadReferenceSize,
  unitCount,
  unitIndexOf,
  unitPages,
  unitRange,
  unitStartPage,
  type DocLayout,
  type LayoutAnchor,
  type SpreadPairing,
  type ViewGeometry,
} from './layout';
import type { MagnifierSource } from './Magnifier';
import { resolveViewerOptions, turnThresholds, type ResolvedViewerOptions } from './options';
import { PageTurnTracker, type ScrollEdges } from './page-turn';
import { getActivePane, type ViewerPane } from './panes';
import { composePriority, RenderScheduler, type RenderJob, type RenderParams } from './scheduler';
import { TileCache, type CachedTile, type TileKind } from './tile-cache';
import { pageDeviceSize, previewScale, scaleKey, tileRect, tilesInRegion } from './tiles';
import { clampZoom, snapToFit, stepZoom, zoomFromWheel } from './zoom';

/** 한 쪽에 표시할 검색 결과 한 건입니다. */
export interface PageHit {
  /** `setSearchHits` 로 받은 배열 안의 순번입니다. */
  index: number;
  rects: readonly PdfRect[];
  active: boolean;
}

/** React 가 그릴 때 보는 불변 상태입니다. */
export interface ViewSnapshot {
  readonly layout: DocLayout;
  /** DOM 에 올린 쪽 범위입니다. 없으면 -1 입니다. */
  readonly first: number;
  readonly last: number;
  /** 받아 둔 쪽 정보입니다. 보기 회전을 더한 유효 쪽 정보(`withViewRotation`)입니다. */
  readonly pageInfos: ReadonlyMap<number, PageInfo>;
  readonly hits: ReadonlyMap<number, readonly PageHit[]>;
  /** 쪽 배치 방식입니다. */
  readonly mode: PageLayoutMode;
  /** 한 쪽씩·두 쪽 보기의 지금 쪽입니다(두 쪽 보기는 펼침의 왼쪽, 연속 배치에서는 쓰지 않음). */
  readonly current: number;
  /** 쪽 넘김 전환 중이면 방향(1 다음, -1 이전), 아니면 0 입니다. 이때만 가로 미끄러짐 전환을 켭니다. */
  readonly turn: 1 | -1 | 0;
  /** 두 쪽 펼쳐 보기에서 첫 쪽을 혼자 두는지 여부입니다(이웃 펼침의 밀림 거리 계산에 씀). */
  readonly coverAlone: boolean;
  /** 지금 적용된 보기 회전입니다(오버레이 문맥에 넘김). 배치·쪽 정보와 함께 바뀝니다. */
  readonly viewRotation: ViewRotation;
  /** 두 쪽 보기에서 이동 직후 테두리를 강조할 쪽입니다. `token` 은 강조마다 달라 애니메이션을 새로 시작하게 합니다. */
  readonly cue: { readonly page: number; readonly token: number } | null;
}

/** 나란히 보기를 시작할 때만 복사하는 화면 위치입니다. 가로 기준점과 누른 쪽은 파일에 저장하지 않습니다. */
export interface SplitStart {
  view: SavedView;
  anchor: LayoutAnchor | null;
  unitFocus: number | null;
  pinnedPage: number | null;
}

/** 상태 확인용 요약입니다(개발 하니스·디버깅). */
export interface ViewerDebugStats {
  wanted: number;
  inFlight: number;
  cachedTiles: number;
  tilePixels: number;
  previewPixels: number;
  canvasesInDom: number;
  fastScrolling: boolean;
  zooming: boolean;
  suspended: boolean;
}

/** 렌더 작업에 붙이는 정보입니다. */
interface TileMeta {
  kind: TileKind;
  page: number;
  generation: string;
  scaleKey: string;
  fraction: CachedTile<HTMLCanvasElement>['fraction'];
}

/** WebKit 의 트랙패드 핀치 이벤트(GestureEvent)에서 쓰는 값입니다. 표준 타입에 없어 따로 적습니다. */
interface WebKitGestureEvent extends UIEvent {
  readonly scale: number;
  readonly clientX: number;
  readonly clientY: number;
}

// 우선순위 묶음입니다. 같은 묶음 안에서는 화면 가운데에 가까운 쪽부터, 쪽 안에서는 가까운 타일부터입니다.
const BAND_PREVIEW_VISIBLE = 0;
const BAND_TILE_VISIBLE = 1;
const BAND_PREVIEW_NEAR = 2;
const BAND_TILE_NEAR = 3;

const PREVIEW_SCALE_KEY = 'preview';
const FULL_FRACTION = { left: 0, top: 0, width: 1, height: 1 } as const;
const EMPTY_HITS: ReadonlyMap<number, readonly PageHit[]> = new Map();

/** 창마다 다른 수에서 시작합니다. 탭을 옮기는 동안 두 창이 같은 문서를 그려도 한 창의 취소가 다른 창의 요청에 닿지 않게 합니다. */
let lastRequestId = Math.floor(Math.random() * 2 ** 40);

/**
 * 렌더 요청 번호를 발급합니다. 앱 전체에서 하나씩 늘리므로 문서 안에서도 유일합니다.
 * 돋보기(`Magnifier.tsx`)도 같은 발급기를 써서 뷰어의 취소 번호와 겹치지 않게 합니다.
 */
export function nextRequestId(): number {
  lastRequestId += 1;
  return lastRequestId;
}

/** 현재 장치 픽셀 비율입니다. */
function currentDpr(): number {
  return typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
}

/** 값을 범위로 자릅니다. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 받은 RGBA 를 캔버스에 그립니다. 크기가 맞지 않으면 null 입니다. */
function bitmapToCanvas(bitmap: Bitmap): HTMLCanvasElement | null {
  const { width, height, rgba } = bitmap;
  const length = width * height * 4;
  if (width <= 0 || height <= 0 || rgba.length < length) {
    console.warn('[viewer] 렌더 결과의 크기가 맞지 않습니다', { width, height, bytes: rgba.length });
    return null;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  // ImageData 는 ArrayBuffer 위의 정확한 길이 배열만 받으므로, 공유 버퍼·여분 길이면 복사합니다.
  const data =
    rgba.buffer instanceof ArrayBuffer && rgba.length === length
      ? (rgba as Uint8ClampedArray<ArrayBuffer>)
      : new Uint8ClampedArray(rgba.subarray(0, length));
  context.putImageData(new ImageData(data, width, height), 0, 0);
  canvas.className = 'mpdf-tile';
  canvas.setAttribute('aria-hidden', 'true');
  return canvas;
}

/** 캐시에서 빠지는 캔버스를 DOM 에서 떼고 픽셀 메모리를 바로 돌려줍니다. */
function releaseCanvas(entry: CachedTile<HTMLCanvasElement>): void {
  const canvas = entry.surface;
  canvas.remove();
  canvas.width = 0;
  canvas.height = 0;
}

/** 캔버스를 쪽 상자 대비 비율로 배치합니다. 배율이 바뀌어도 같은 자리에 늘어나 보입니다. */
function placeCanvas(canvas: HTMLCanvasElement, fraction: TileMeta['fraction']): void {
  const style = canvas.style;
  style.left = `${fraction.left * 100}%`;
  style.top = `${fraction.top * 100}%`;
  style.width = `${fraction.width * 100}%`;
  style.height = `${fraction.height * 100}%`;
}

/** 움직임 줄이기 설정이면 true 입니다(쪽 넘김 전환을 생략). */
function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

const INTERACTIVE_TAGS: ReadonlySet<string> = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A']);

/** 포인터로 끌기를 시작하면 안 되는 조작 요소(그 안쪽 포함)입니다. */
const INTERACTIVE_SELECTOR = 'input, textarea, select, button, a[href], [contenteditable]:not([contenteditable="false"])';

/** `navigateByKey` 가 받는 키입니다(계약의 `NavKey`). 전역 단축키가 아무 키나 넘겨도 걸러 냅니다. */
const NAV_KEYS: ReadonlySet<string> = new Set<NavKey>([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);

/** 탐색 키인지 확인합니다. */
function isNavKey(key: string): key is NavKey {
  return NAV_KEYS.has(key);
}

/**
 * 키 입력을 가로채면 안 되는 요소(입력란·버튼 등)인지 확인합니다.
 * HTML 요소의 대문자 태그 이름으로 판정하므로 SVG 요소는 해당하지 않습니다(DOM 전역 없이도 판정).
 */
function isInteractiveTarget(target: EventTarget | null): boolean {
  const element = target as Partial<HTMLElement> | null;
  if (!element || typeof element.tagName !== 'string') return false;
  if (element.isContentEditable) return true;
  return INTERACTIVE_TAGS.has(element.tagName);
}

/** 포인터를 누른 자리가 `root` 안쪽의 조작 요소(편집 중인 글 상자 등)거나 그 안이면 true 입니다. */
function isInsideControl(target: EventTarget | null, root: HTMLElement): boolean {
  const element = target as Partial<Element> | null;
  if (!element || typeof element.closest !== 'function') return false;
  const control = element.closest(INTERACTIVE_SELECTOR);
  return control !== null && control !== root;
}

/** 손 도구로 끄는 중인 포인터입니다. `panning` 이 false 면 아직 끌기 임계값을 넘지 않은 누름입니다. */
interface PanGesture {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  panning: boolean;
}

/** 탭 하나의 뷰어 상태와 동작입니다. */
export class ViewerController {
  /** 바깥(크롬 트랙)에 주는 명령 핸들입니다. 메서드를 떼어 써도 됩니다. */
  readonly handle: ViewerHandle;

  private tab: DocTab;
  private readonly backend: Backend;
  private readonly scheduler: RenderScheduler<TileMeta>;
  private readonly cache: TileCache<HTMLCanvasElement>;
  private readonly hosts = new Map<number, HTMLElement>();

  private el: HTMLElement | null = null;
  private teardown: Array<() => void> = [];
  private dprTeardown: (() => void) | null = null;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private dpr: number;
  private zoom: number;
  private zoomMode: ZoomMode;
  /** 보기 회전·여백 잘라 보기를 반영한 배치 입력입니다. 쪽 크기·회전·잘라 보기 값이 바뀔 때만 새로 만듭니다. */
  private geometry: ViewGeometry;
  private reference: PageSize;
  private layout: DocLayout;
  private committedLayout: DocLayout | null = null;
  private snapshot: ViewSnapshot;
  private readonly listeners = new Set<() => void>();
  private publicState: ViewerState;
  private readonly stateListeners = new Set<() => void>();

  /** 처음 열 때(또는 다시 붙을 때) 되살릴 보기 상태입니다. */
  private restoreView: SavedView | null;
  private restoreAnchor: LayoutAnchor | null = null;
  private viewApplied = false;
  private pendingScroll: { left: number; top: number; layout: DocLayout } | null = null;
  /**
   * 컨테이너가 숨겨져(display:none 등으로 크기 0) 멈춘 동안 기억하는 스크롤 위치입니다. null 이면 보이는 상태입니다.
   * 숨은 요소의 scrollTop 은 0 으로 읽히거나 초기화될 수 있어 직접 기록해 둡니다.
   */
  private suspendedScroll: { left: number; top: number } | null = null;
  private expectedScroll: { left: number; top: number } | null = null;
  private pendingNavigation: { page: number; rect: PdfRect | undefined } | null = null;
  private navigationToken = 0;
  /** `goToPage` 로 옮긴 뒤 사용자가 스크롤하기 전까지 현재 쪽으로 보고할 쪽입니다. */
  private pinnedPage: number | null = null;

  private epoch = 0;
  private readonly pageGenerations = new Map<number, number>();

  /** 백엔드가 준 쪽 정보(파일 값)입니다. */
  private readonly pageInfos = new Map<number, PageInfo>();
  /** 보기 회전을 더한 유효 쪽 정보입니다. 회전이 0 이면 `pageInfos` 와 같은 객체를 담습니다. */
  private readonly viewInfos = new Map<number, PageInfo>();
  private readonly pageInfoRequests = new Map<number, Promise<PageInfo | null>>();
  private readonly pageInfoFailed = new Set<number>();
  private pageInfoFlushQueued = false;
  private overlayEnabled = false;
  /** 링크 층을 그리는지 여부입니다. 그릴 때는 올린 쪽의 쪽 정보를 받아 둡니다. */
  private linksEnabled = false;
  private hitsByPage: ReadonlyMap<number, readonly PageHit[]> = EMPTY_HITS;
  private lastHits: SearchHit[] | null = null;
  private lastActiveHit: number | null = null;

  private lastScrollTime = 0;
  private lastScrollTop = 0;
  private lastScrollLeft = 0;
  private fastScrolling = false;
  private zooming = false;
  private scrollSettleTimer = 0;
  private zoomSettleTimer = 0;
  private frame = 0;
  private frameRequestedAt = 0;
  private gestureStartZoom: number | null = null;

  /** 쪽 배치 방식과 한 쪽씩·두 쪽 보기의 지금 쪽(두 쪽 보기는 펼침의 왼쪽)입니다. */
  private layoutMode: PageLayoutMode;
  private current = 0;
  /**
   * 두 쪽 보기에서 지금 펼침 안의 현재 쪽(이동을 요청했거나 누른 쪽)입니다. null 이면 펼침의 왼쪽(`current`)입니다.
   * 보고(`updatePublicState`)에만 쓰고, 배치와 `getSavedView` 의 기준은 `current` 그대로입니다.
   */
  private unitFocus: number | null = null;
  private turnTimer = 0;
  /** 도착 표시를 지우는 타이머와 마지막 표시 번호입니다. */
  private cueTimer = 0;
  private cueToken = 0;
  private options: ResolvedViewerOptions;
  private readonly turnTracker: PageTurnTracker;
  /** 빠르게 이어 넘기는 중이면 선명한 타일을 미룹니다(메모리·IPC 절약). */
  private turningFast = false;
  private lastTurnAt = -Infinity;
  private fastTurnTimer = 0;
  /** 사용자 확대(핀치·Ctrl/Cmd+휠)가 멈추면 맞춤으로 붙여 볼지 여부와 그 기준점입니다. */
  private snapPending = false;
  private lastZoomAnchor: { x: number; y: number } | null = null;
  /** 손 도구로 누르거나 끄는 중인 포인터입니다. 없으면 null 입니다. */
  private pan: PanGesture | null = null;
  /** 끌기를 마친 직후 따라오는 click 한 번을 먹을지 여부입니다(끌기가 쪽 위 클릭으로 처리되지 않게). */
  private suppressClick = false;

  /** 탭과 처음 보기 상태로 컨트롤러를 만듭니다. DOM 은 `mount` 때 붙습니다. */
  constructor(
    tab: DocTab,
    start: SavedView | SplitStart | null,
    layoutMode: PageLayoutMode = 'continuous',
    options?: ViewerOptions,
    backend: Backend = getBackend(),
    private readonly pane: ViewerPane = 'primary',
  ) {
    let initialView: SavedView | null;
    if (start && 'view' in start) {
      initialView = start.view;
      this.restoreAnchor = start.anchor;
      this.unitFocus = start.unitFocus;
      this.pinnedPage = start.pinnedPage;
    } else {
      initialView = start;
    }
    this.tab = tab;
    this.backend = backend;
    this.layoutMode = layoutMode;
    this.options = resolveViewerOptions(options);
    const thresholds = turnThresholds(this.options.turnSensitivity);
    this.turnTracker = new PageTurnTracker({
      swipeThreshold: thresholds.swipe,
      edgeThreshold: thresholds.edge,
      gestureGapMs: WHEEL_GESTURE_GAP_MS,
    });
    this.current = this.unitStartFor(Math.trunc(initialView?.page ?? 0));
    this.dpr = currentDpr();
    this.geometry = buildViewGeometry(
      tab.pageSizes,
      this.options.viewRotation,
      this.options.cropInsets,
      this.spreadPairing(),
    );
    this.reference = referencePageSize(this.geometry.fitSizes);
    this.restoreView = initialView;
    this.zoomMode = initialView?.zoomMode ?? 'fit-width';
    this.zoom = this.zoomMode === 'custom' ? clampZoom(initialView?.zoom ?? 1) : 1;
    this.layout = this.buildLayout();
    this.snapshot = {
      layout: this.layout,
      first: -1,
      last: -1,
      pageInfos: new Map(),
      hits: EMPTY_HITS,
      mode: this.layoutMode,
      current: this.current,
      turn: 0,
      coverAlone: this.options.spreadCoverAlone,
      viewRotation: this.options.viewRotation,
      cue: null,
    };
    const pageCount = tab.pageSizes.length;
    this.publicState = {
      page: this.current,
      pageCount,
      zoom: this.zoom,
      zoomMode: this.zoomMode,
      layoutMode: this.layoutMode,
    };

    this.cache = new TileCache(releaseCanvas);
    this.scheduler = new RenderScheduler<TileMeta>({
      maxInFlight: MAX_IN_FLIGHT,
      retryAfterMs: RENDER_RETRY_MS,
      render: (request) => this.backend.renderTile(request),
      cancel: (docId, ids) => {
        this.backend.cancelRenders(docId, ids).catch((error: unknown) => {
          console.warn('[viewer] 렌더 취소 요청 실패', error);
        });
      },
      onResult: (job, bitmap) => this.handleRenderResult(job, bitmap),
      onError: (job, error) => console.warn(`[viewer] ${job.meta.page + 1}쪽 렌더 실패`, error),
      nextRequestId,
    });

    this.handle = {
      goToPage: (page, rect) => this.goToPage(page, rect, true),
      nextPage: () => this.stepPage(1),
      prevPage: () => this.stepPage(-1),
      navigateByKey: (key, shift) => this.navigateByKey(key, shift),
      focus: () => this.focus(),
      setZoom: (zoom) => this.zoomTo(zoom, 'custom', this.viewportCenter()),
      setZoomMode: (mode) => this.setZoomMode(mode),
      zoomIn: () => this.zoomTo(stepZoom(this.zoom, 1), 'custom', this.viewportCenter()),
      zoomOut: () => this.zoomTo(stepZoom(this.zoom, -1), 'custom', this.viewportCenter()),
      getSavedView: () => this.getSavedView(),
      restoreView: (view) => this.restoreSavedView(view),
      setSearchHits: (hits, activeIndex) => this.setSearchHits(hits, activeIndex),
      invalidate: (page) => this.invalidate(page),
    };
  }

  // ───────────── React 연결 ─────────────

  /** 스냅샷 변경을 구독합니다(`useSyncExternalStore` 용). */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 현재 스냅샷입니다. 바뀔 때만 새 객체입니다. */
  readonly getSnapshot = (): ViewSnapshot => this.snapshot;

  /** 공개 상태(`ViewerState`) 변경을 구독합니다. */
  subscribeState(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** 공개 상태입니다. 바뀔 때만 새 객체입니다. */
  getState(): ViewerState {
    return this.publicState;
  }

  /** 스크롤 컨테이너를 붙이고 이벤트를 연결합니다. 다시 붙여도(Strict Mode) 안전합니다. */
  mount(el: HTMLElement): void {
    if (this.el === el) return;
    if (this.el) this.unmount();
    this.el = el;
    this.dpr = currentDpr();

    const listen = (target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions) => {
      target.addEventListener(type, handler, options);
      this.teardown.push(() => target.removeEventListener(type, handler, options));
    };
    listen(el, 'scroll', this.onScroll, { passive: true });
    listen(el, 'wheel', this.onWheel as EventListener, { passive: false });
    listen(el, 'keydown', this.onKeyDown as EventListener);
    listen(el, 'gesturestart', this.onGestureStart, { passive: false });
    listen(el, 'gesturechange', this.onGestureChange, { passive: false });
    listen(el, 'gestureend', this.onGestureEnd, { passive: false });
    listen(document, 'visibilitychange', this.onVisibilityChange);
    // 손 도구(끌어서 화면 이동)입니다. 옵션이 꺼져 있으면 처리기가 바로 돌아갑니다.
    listen(el, 'pointerdown', this.onPointerDown as EventListener);
    listen(el, 'pointermove', this.onPointerMove as EventListener);
    listen(el, 'pointerup', this.onPointerEnd as EventListener);
    listen(el, 'pointercancel', this.onPointerEnd as EventListener);
    listen(el, 'lostpointercapture', this.onPointerEnd as EventListener);
    listen(el, 'click', this.onClickCapture, { capture: true });
    // 포커스 테두리는 Tab 으로 들어왔을 때만 그립니다(창 전체의 직전 입력을 기억).
    listen(el, 'focus', this.onFocus);
    listen(el, 'blur', this.onBlur);
    this.teardown.push(retainInputModality(window));
    this.syncPanCursor();

    const observer = new ResizeObserver(() => this.handleResize());
    observer.observe(el);
    this.teardown.push(() => observer.disconnect());
    this.watchDpr();
    this.handleResize();
  }

  /** 스크롤 컨테이너를 떼고 요청·캔버스를 정리합니다. 다시 붙으면 지금 위치로 되돌아옵니다. */
  unmount(): void {
    const el = this.el;
    if (!el) return;
    if (this.viewApplied) {
      this.restoreView = this.getSavedView();
      // Strict Mode에서 참고 화면이 다시 붙는 경우에도 가로 위치가 중앙으로 돌아가지 않아야 합니다.
      if (this.pane === 'reference') this.restoreAnchor = this.anchorAtViewport(this.viewportWidth / 2, 0);
    }
    this.viewApplied = false;
    this.endPan();
    this.suppressClick = false;
    el.removeAttribute('data-pan');
    el.removeAttribute('data-keyboard-focus');
    for (const dispose of this.teardown.splice(0)) dispose();
    this.dprTeardown?.();
    this.dprTeardown = null;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.clearSettleTimers();
    this.clearTurn();
    this.clearFastTurn();
    this.turnTracker.reset();
    this.scheduler.reset();
    this.cache.clear();
    this.pendingScroll = null;
    this.suspendedScroll = null;
    this.expectedScroll = null;
    this.committedLayout = null;
    this.el = null;
  }

  /** React 가 스냅샷을 DOM 에 반영한 직후 부릅니다. 새 배치에 맞춘 스크롤 위치를 이때 적용합니다. */
  afterCommit(committed: ViewSnapshot): void {
    this.committedLayout = committed.layout;
    const pending = this.pendingScroll;
    if (!pending || !this.el || pending.layout !== committed.layout) return;
    this.pendingScroll = null;
    this.applyScroll(pending.left, pending.top);
  }

  /**
   * 탭 값이 바뀌었을 때 부릅니다. 쪽 크기 배열이 바뀌면(쪽 편집: 순서 변경·삭제·회전, docId 는 그대로)
   * 배치와 그림을 새로 만듭니다. 쪽 수가 줄어 지금 쪽이 범위를 벗어나면 마지막 쪽으로 옮깁니다.
   * 쪽 번호가 가리키는 내용이 달라졌을 수 있으므로 타일·쪽 정보·검색 강조를 모두 버립니다(검색 강조는 크롬이 다시 설정).
   */
  setTab(tab: DocTab): void {
    if (tab === this.tab) return;
    const sizesChanged = tab.pageSizes !== this.tab.pageSizes;
    // 새 배치를 만들기 전에(옛 배치 기준으로) 연속 배치의 기준점을 잡아 둡니다.
    const keepAnchor = sizesChanged && this.viewApplied && this.el !== null && !this.paged;
    const anchor = keepAnchor ? this.anchorAtViewport(this.viewportWidth / 2, 0) : null;
    this.tab = tab;
    if (!sizesChanged) return;
    const lastPage = Math.max(0, tab.pageSizes.length - 1);
    this.rebuildGeometry();
    this.epoch += 1;
    this.pageGenerations.clear();
    this.pageInfos.clear();
    this.viewInfos.clear();
    this.pageInfoRequests.clear();
    this.pageInfoFailed.clear();
    this.cache.clear();
    this.scheduler.reset();
    this.clearTurn();
    this.turnTracker.reset();
    this.hitsByPage = EMPTY_HITS;
    this.lastHits = null;
    this.lastActiveHit = null;
    this.current = this.unitStartFor(Math.min(this.current, lastPage));
    if (this.pinnedPage !== null) this.pinnedPage = Math.min(this.pinnedPage, lastPage);
    if (this.unitFocus !== null) this.unitFocus = Math.min(this.unitFocus, lastPage);
    if (this.restoreView) this.restoreView = { ...this.restoreView, page: Math.min(this.restoreView.page, lastPage) };
    if (this.pendingNavigation) {
      this.pendingNavigation = { ...this.pendingNavigation, page: Math.min(this.pendingNavigation.page, lastPage) };
    }
    this.snapshot = { ...this.snapshot, pageInfos: new Map(), hits: EMPTY_HITS };
    if (!this.viewApplied || !this.el) {
      this.relayout();
      this.publishRange(0);
      this.updatePublicState();
      return;
    }
    if (this.zoomMode !== 'custom') this.zoom = this.fitZoomFor(this.zoomMode);
    this.relayout();
    if (this.paged) this.requestScroll(this.centeredScrollLeft(), 0);
    else this.scrollToAnchor(anchor, this.viewportWidth / 2, 0);
    this.updatePublicState();
  }

  /** 쪽 오버레이를 그리는지 알려 줍니다. 그릴 때만 쪽 정보를 미리 받습니다. */
  setOverlayEnabled(enabled: boolean): void {
    if (this.overlayEnabled === enabled) return;
    this.overlayEnabled = enabled;
    if (enabled) this.scheduleUpdate();
  }

  /** 링크 층을 그리는지 알려 줍니다(`onLinkActivate` 가 있을 때). 그릴 때만 올린 쪽의 쪽 정보를 미리 받습니다. */
  setLinksEnabled(enabled: boolean): void {
    if (this.linksEnabled === enabled) return;
    this.linksEnabled = enabled;
    if (enabled) this.scheduleUpdate();
  }

  /**
   * 쪽 배치 방식을 바꿉니다. 지금 쪽을 유지합니다. 확대 방식은 그대로 둡니다(화면 쪽이 필요하면 setZoomMode).
   * 한 쪽씩 보기로 바꾸면 그 쪽 위쪽에서, 연속 배치로 바꾸면 그 쪽 위 끝이 화면 위에 오게 합니다.
   * 잘라 보기 값이 있고 두 쪽 보기로 들어가거나 나오면 펼침 짝 맞춤이 달라지므로 배치 입력을 다시 만듭니다.
   */
  setLayoutMode(mode: PageLayoutMode): void {
    if (mode === this.layoutMode) return;
    const page = this.publicState.page;
    const pairingChanged = (mode === 'spread') !== (this.layoutMode === 'spread');
    this.layoutMode = mode;
    if (pairingChanged && this.options.cropInsets) this.rebuildGeometry();
    this.current = this.unitStartFor(page);
    this.unitFocus = mode === 'spread' ? page : null;
    this.clearTurn();
    this.turnTracker.reset();
    this.pinnedPage = null;
    // 맞춤 기준(가운데값 ↔ 지금 쪽)이 바뀌므로 맞춤 모드면 배율을 다시 잡습니다.
    if (this.zoomMode !== 'custom' && this.viewApplied) this.zoom = this.fitZoomFor(this.zoomMode);
    this.relayout();
    if (!this.viewApplied || !this.el) {
      this.publishRange(0);
      this.updatePublicState();
      return;
    }
    if (this.paged) {
      this.requestScroll(this.centeredScrollLeft(), 0);
    } else {
      this.pinnedPage = this.current;
      this.requestScroll(this.currentScroll().left, this.layout.tops[this.current]! - this.layout.gap / 2);
    }
    this.updatePublicState();
  }

  /**
   * 동작 옵션(설정 화면 값)을 바꿉니다. 다시 마운트하지 않고 바로 반영합니다.
   * - 넘김 민감도: 휠 판정 임계값을 바꿉니다. 넘김 전환·맞춤 붙기: 다음 동작부터 적용합니다.
   * - 첫 쪽 혼자(두 쪽 보기): 펼침 짝이 바뀌므로 지금 쪽을 유지한 채 배치를 다시 만듭니다.
   *   잘라 보기 값이 있으면 펼침 짝 맞춤도 달라지므로 배치 입력(`rebuildGeometry`)부터 다시 만듭니다.
   * - 끌어서 화면 이동: 커서를 바로 바꾸고, 끄면 진행 중인 끌기도 바로 끝냅니다.
   * - 보기 회전: 그림을 모두 새로 받고, 지금 쪽을 유지한 채 배치·맞춤 배율을 다시 만듭니다(쪽의 위 끝부터 보임).
   * - 여백 잘라 보기(배열 정체성으로 판단): 화면 위쪽 가운데의 내용 지점이 그 자리에 머물도록 배치를 다시 만듭니다.
   * - 종이색·돋보기는 화면(Viewer)이 처리하므로 여기서는 다루지 않습니다.
   */
  setOptions(options: ViewerOptions | undefined): void {
    const next = resolveViewerOptions(options);
    const previous = this.options;
    const rotationChanged = next.viewRotation !== previous.viewRotation;
    const cropChanged = next.cropInsets !== previous.cropInsets;
    const coverChanged = next.spreadCoverAlone !== previous.spreadCoverAlone;
    const attached = this.viewApplied && this.el !== null;
    // 잘라 보기만 바뀌면 옛 배치에서 기준점을 잡아 두었다가 새 배치의 같은 자리에 둡니다(기준점은 쪽 전체 기준).
    const anchor =
      attached && cropChanged && !rotationChanged && !coverChanged
        ? this.anchorAtViewport(this.viewportWidth / 2, 0)
        : null;
    const page = this.publicState.page;
    this.options = next;
    if (next.turnSensitivity !== previous.turnSensitivity) {
      const thresholds = turnThresholds(next.turnSensitivity);
      this.turnTracker.setThresholds(thresholds.swipe, thresholds.edge);
    }
    if (next.dragToPan !== previous.dragToPan) {
      if (!next.dragToPan) this.endPan();
      this.syncPanCursor();
    }
    // 두 쪽 보기에서 표지 설정이 바뀌면 짝이 달라져 잘라 보기의 짝 맞춤도 다시 해야 합니다.
    const pairingChanged = coverChanged && this.layoutMode === 'spread' && next.cropInsets !== null;
    if (rotationChanged || cropChanged || pairingChanged) {
      this.rebuildGeometry(rotationChanged);
    } else if (!coverChanged) {
      return;
    } else if (this.layoutMode !== 'spread') {
      this.publishRange(this.currentScroll().top);
      return;
    }
    if (!anchor) {
      this.current = this.unitStartFor(page);
      this.unitFocus = this.layoutMode === 'spread' ? page : null;
    }
    this.clearTurn();
    this.turnTracker.reset();
    if (this.zoomMode !== 'custom' && this.viewApplied) this.zoom = this.fitZoomFor(this.zoomMode);
    this.relayout();
    if (!attached) {
      this.publishRange(0);
      this.updatePublicState();
      return;
    }
    if (anchor) {
      this.scrollToAnchor(anchor, this.viewportWidth / 2, 0);
    } else if (this.paged) {
      this.requestScroll(this.centeredScrollLeft(), 0);
    } else {
      // 연속 보기에서 회전·첫 쪽 혼자가 바뀌면 지금 쪽의 위 끝을 화면 위에 둡니다.
      this.pinnedPage = page;
      this.requestScroll(this.centeredScrollLeft(), this.layout.tops[page]! - this.layout.gap / 2);
    }
    this.updatePublicState();
  }

  /**
   * 탭의 쪽 크기·보기 회전·잘라 보기 값(두 쪽 보기면 펼침 짝 맞춤까지)으로 배치 입력과 맞춤 기준을 다시 만듭니다.
   * `rotationChanged` 면 돌아간 그림은 크기·내용이 달라 늘려 보여 줄 수 없으므로 그림을 모두 버리고(세대도 올림),
   * 유효 쪽 정보를 새 회전으로 다시 만듭니다. 배치(`relayout`)는 호출자가 합니다.
   */
  private rebuildGeometry(rotationChanged = false): void {
    const rotation = this.options.viewRotation;
    this.geometry = buildViewGeometry(this.tab.pageSizes, rotation, this.options.cropInsets, this.spreadPairing());
    this.reference = referencePageSize(this.geometry.fitSizes);
    if (!rotationChanged) return;
    this.epoch += 1;
    this.cache.clear();
    this.scheduler.reset();
    this.viewInfos.clear();
    for (const [page, info] of this.pageInfos) this.viewInfos.set(page, withViewRotation(info, rotation));
    this.snapshot = { ...this.snapshot, pageInfos: new Map(this.viewInfos), viewRotation: rotation };
  }

  /** 쪽 상자 안의 타일 자리(DOM)가 생겼을 때 부릅니다. 보관 중인 그림을 바로 붙입니다. */
  attachHost(page: number, host: HTMLElement): void {
    this.hosts.set(page, host);
    for (const entry of this.cache.forPage(page)) {
      if (entry.surface.parentNode !== host) host.appendChild(entry.surface);
    }
    this.scheduleUpdate();
  }

  /** 쪽 상자가 DOM 에서 빠질 때 부릅니다. 그림은 캐시에 남겨 다시 올 때 씁니다. */
  detachHost(page: number, host: HTMLElement): void {
    if (this.hosts.get(page) !== host) return;
    this.hosts.delete(page);
    for (const entry of this.cache.forPage(page)) {
      if (entry.surface.parentNode === host) entry.surface.remove();
    }
  }

  /** 상태 요약을 돌려줍니다(개발 하니스·디버깅용). */
  debugStats(): ViewerDebugStats {
    const stats = this.scheduler.stats();
    let canvasesInDom = 0;
    for (const host of this.hosts.values()) canvasesInDom += host.childElementCount;
    return {
      wanted: stats.wanted,
      inFlight: stats.inFlight,
      cachedTiles: this.cache.size,
      tilePixels: this.cache.totalPixels('tile'),
      previewPixels: this.cache.totalPixels('preview'),
      canvasesInDom,
      fastScrolling: this.fastScrolling,
      zooming: this.zooming,
      suspended: this.suspendedScroll !== null,
    };
  }

  // ───────────── ViewerHandle ─────────────

  /**
   * 쪽으로 이동합니다. `rect` 를 주면 그 영역이 보이도록 맞춥니다(이미 보이면 움직이지 않음).
   * `announce` 는 바깥(공개 핸들)에서 온 이동인지 여부입니다. 두 쪽 보기에서 도착 표시(`showArrivalCue`)를 켤 때 씁니다.
   */
  private goToPage(page: number, rect?: PdfRect, announce = false): void {
    const count = this.layout.count;
    if (count === 0 || !Number.isFinite(page)) return;
    const target = clamp(Math.trunc(page), 0, count - 1);
    const token = ++this.navigationToken;
    if (!this.el || !this.viewApplied) {
      this.pendingNavigation = { page: target, rect };
      return;
    }
    const info = rect ? this.pageInfos.get(target) : undefined;
    if (this.paged) {
      // 한 쪽씩·두 쪽 보기: 그 쪽이 든 단위로 넘긴 뒤(이웃이면 미끄러짐 전환) 사각형이 있으면 쪽 안에서 맞춥니다.
      const previousPage = this.publicState.page;
      const distance = this.unitOf(target) - this.unitOf(this.current);
      if (distance !== 0) this.showPage(target, 'top', Math.abs(distance) === 1);
      else if (!rect) this.requestScroll(this.centeredScrollLeft(), 0);
      // 넘김(`showUnit`)이 펼침 안의 현재 쪽을 지우므로 그 뒤에 지정하고, 같은 펼침 안의 이동도 알리도록 다시 보고합니다.
      this.unitFocus = target;
      this.updatePublicState();
      // 같은 쪽 안에서 검색 결과를 넘길 때처럼 현재 쪽이 그대로인 사각형 이동은 표시하지 않습니다.
      if (announce && (!rect || target !== previousPage)) this.showArrivalCue(target);
      if (rect && info) this.revealRect(target, rect, info);
    } else {
      this.pinnedPage = target;
      if (rect && info) {
        this.revealRect(target, rect, info);
        return;
      }
      this.requestScroll(this.currentScroll().left, this.layout.tops[target]! - this.layout.gap / 2);
    }
    if (rect && info) return;
    if (rect) {
      void this.loadPageInfo(target).then((loaded) => {
        if (loaded && token === this.navigationToken && this.el) this.revealRect(target, rect, loaded);
      });
    }
  }

  /** 맞춤 모드로 바꿉니다. 쪽 맞춤이면 현재 쪽이 화면에 꼭 들어오게 옮깁니다. */
  setZoomMode(mode: Exclude<ZoomMode, 'custom'>): void {
    if (!this.viewApplied || !this.el) {
      this.zoomTo(this.zoom, mode, this.viewportCenter());
      return;
    }
    const page = this.publicState.page;
    this.zoomTo(this.fitZoomFor(mode), mode, this.viewportCenter());
    if (mode === 'fit-page') this.goToPage(page);
  }

  /** 기본 화면이 너비 변경 때 보존할 위쪽 가운데 지점을 참고 화면에서도 똑같이 맞춥니다. */
  getSplitStart(): SplitStart {
    return {
      view: this.getSavedView(),
      anchor: this.viewApplied ? this.anchorAtViewport(this.viewportWidth / 2, 0) : null,
      unitFocus: this.unitFocus,
      pinnedPage: this.pinnedPage,
    };
  }

  /**
   * 지금 보기 상태를 저장용 값으로 돌려줍니다. 화면 위쪽 가장자리가 걸친 쪽과 그 쪽 안의 비율입니다.
   * 비율은 쪽 전체(잘리기 전) 높이 기준이라 여백 잘라 보기를 켜고 끈 뒤에 되돌려도 같은 내용 지점입니다.
   */
  getSavedView(): SavedView {
    if (!this.el || !this.viewApplied || this.layout.count === 0) {
      return (
        this.restoreView ?? {
          page: this.pendingNavigation?.page ?? 0,
          pageOffset: 0,
          zoomMode: this.zoomMode,
          zoom: this.zoom,
        }
      );
    }
    const top = this.currentScroll().top;
    const page = this.paged ? this.current : Math.max(0, findPageAt(this.layout, top));
    const sheet = sheetBox(this.layout, page);
    const pageOffset = sheet.height > 0 ? clamp((top - sheet.top) / sheet.height, 0, 1) : 0;
    return { page, pageOffset, zoomMode: this.zoomMode, zoom: this.zoom };
  }

  /**
   * `getSavedView` 로 받은 보기 상태(쪽, 쪽 안 위치, 배율)로 되돌립니다(이동 기록의 뒤로·앞으로).
   * 쪽 수가 줄어 없는 쪽이면 마지막 쪽으로 갑니다. 처음 열 때의 복원과 같은 경로(`applyView`)를 씁니다.
   * 진행 중인 쪽 이동(사각형 맞춤 대기)과 넘김 전환은 버립니다. 화면에 붙기 전이면 붙을 때 적용합니다.
   */
  restoreSavedView(view: SavedView): void {
    const count = this.layout.count;
    if (count === 0) return;
    const page = clamp(Number.isFinite(view.page) ? Math.trunc(view.page) : 0, 0, count - 1);
    const target: SavedView = { ...view, page };
    this.navigationToken += 1;
    this.pendingNavigation = null;
    this.restoreAnchor = null;
    this.pinnedPage = null;
    this.unitFocus = null;
    this.clearTurn();
    this.turnTracker.reset();
    if (!this.el || !this.viewApplied) {
      this.restoreView = target;
      this.zoomMode = target.zoomMode;
      if (target.zoomMode === 'custom') this.zoom = clampZoom(target.zoom);
      this.current = this.unitStartFor(page);
      this.relayout();
      this.publishRange(0);
      this.updatePublicState();
      return;
    }
    this.applyView(target);
    this.updatePublicState();
  }

  /**
   * 돋보기가 쓸 정보원을 만듭니다. `element` 는 이 컨트롤러가 붙은 스크롤 요소입니다.
   * 위치 찾기는 여백 잘라 보기(잘린 바깥은 쪽 밖)와 보기 회전(돌아간 쪽 기준)을 반영합니다.
   */
  magnifierSource(element: HTMLElement): MagnifierSource {
    return {
      element,
      locate: (clientX, clientY) => this.locatePoint(clientX, clientY),
      zoom: () => this.layout.zoom,
      dpr: () => this.layout.dpr,
      viewRotation: () => this.options.viewRotation,
    };
  }

  /**
   * 화면 좌표의 점이 놓인 쪽과, 그 쪽 전체 상자(잘리기 전, 보기 회전 적용 후) 좌상단 기준 CSS 픽셀 위치입니다.
   * 보이는 쪽 상자(잘린 바깥 제외) 안일 때만 돌려주고, 쪽 사이 간격·여백·스크롤 막대 위면 null 입니다.
   * 한 쪽씩·두 쪽 보기는 지금 단위의 쪽만 봅니다(이웃 단위는 화면 밖).
   */
  private locatePoint(clientX: number, clientY: number): { page: number; x: number; y: number } | null {
    const el = this.el;
    const layout = this.layout;
    if (!el || !this.viewApplied || this.suspendedScroll || layout.count === 0) return null;
    const rect = el.getBoundingClientRect();
    const localX = clientX - rect.left - el.clientLeft;
    const localY = clientY - rect.top - el.clientTop;
    if (localX < 0 || localY < 0 || localX >= this.viewportWidth || localY >= this.viewportHeight) return null;
    const scroll = this.currentScroll();
    const x = scroll.left + localX;
    const y = scroll.top + localY;
    const candidates = this.paged ? this.currentUnitPages() : [findPageAt(layout, y)];
    for (const page of candidates) {
      const box = pageBox(layout, page);
      if (x < box.left || x >= box.left + box.width || y < box.top || y >= box.top + box.height) continue;
      const sheet = sheetBox(layout, page);
      return { page, x: x - sheet.left, y: y - sheet.top };
    }
    return null;
  }

  /** 검색 결과 강조를 바꿉니다. 같은 결과 배열에서 활성 결과만 바뀌면 두 쪽만 새로 만듭니다. */
  setSearchHits(hits: SearchHit[], activeIndex: number | null): void {
    let byPage: Map<number, PageHit[]>;
    if (hits === this.lastHits && this.hitsByPage !== EMPTY_HITS) {
      byPage = new Map(this.hitsByPage as Map<number, PageHit[]>);
      for (const index of [this.lastActiveHit, activeIndex]) {
        const page = index === null ? undefined : hits[index]?.page;
        if (page === undefined) continue;
        byPage.set(
          page,
          (byPage.get(page) ?? []).map((hit) => ({ ...hit, active: hit.index === activeIndex })),
        );
      }
    } else {
      byPage = new Map();
      hits.forEach((hit, index) => {
        const list = byPage.get(hit.page) ?? [];
        list.push({ index, rects: hit.rects, active: index === activeIndex });
        byPage.set(hit.page, list);
      });
    }
    this.lastHits = hits;
    this.lastActiveHit = activeIndex;
    this.hitsByPage = hits.length === 0 ? EMPTY_HITS : byPage;
    this.snapshot = { ...this.snapshot, hits: this.hitsByPage };
    this.emit();
    this.scheduleUpdate();
  }

  /** 한 쪽(또는 전체)의 그림을 새로 받게 합니다. 새 그림이 올 때까지 이전 그림을 보여 줍니다. */
  invalidate(page?: number): void {
    if (page === undefined) this.epoch += 1;
    else this.pageGenerations.set(page, (this.pageGenerations.get(page) ?? 0) + 1);
    this.scheduleUpdate();
  }

  /**
   * 탐색 키 하나를 처리합니다. 문서 영역의 keydown 과 전역 단축키(포커스 위치와 무관한 쪽 넘김)가 함께 씁니다.
   * 한 쪽씩·두 쪽 보기는 `handlePagedKey`, 연속 보기는 `handleContinuousKey` 가 맡습니다.
   * 화면에 붙기 전·숨은 탭·빈 문서이거나 탐색 키가 아니면 처리하지 않고 false 를 돌려줍니다.
   */
  navigateByKey(key: string, shift = false): boolean {
    if (!isNavKey(key) || !this.el || !this.viewApplied || this.suspendedScroll || this.layout.count === 0) {
      return false;
    }
    return this.paged ? this.handlePagedKey(key, shift) : this.handleContinuousKey(key, shift);
  }

  /** 문서 영역에 키보드 포커스를 줍니다. 스크롤 위치는 그대로 두고, 테두리는 `onFocus` 가 입력 방식을 보고 정합니다. */
  focus(): void {
    this.el?.focus({ preventScroll: true });
  }

  // ───────────── 배치·스크롤 ─────────────

  /** 현재 배율·화면 폭으로 배치를 만듭니다. 쪽 크기·잘라 낼 비율은 보기 회전을 반영한 값(`geometry`)입니다. */
  private buildLayout(): DocLayout {
    const { sizes, insets } = this.geometry;
    const options = { insets };
    if (this.layoutMode === 'spread') {
      return computeSpreadLayout(
        sizes,
        this.zoom,
        this.dpr,
        this.viewportWidth,
        this.viewportHeight,
        this.current,
        this.options.spreadCoverAlone,
        options,
      );
    }
    if (this.layoutMode === 'single') {
      return computeSingleLayout(
        sizes,
        this.zoom,
        this.dpr,
        this.viewportWidth,
        this.viewportHeight,
        this.current,
        options,
      );
    }
    return computeLayout(sizes, this.zoom, this.dpr, this.viewportWidth, options);
  }

  /** 내용이 화면보다 넓을 때 가로 가운데로 맞춘 스크롤 위치입니다. */
  private centeredScrollLeft(): number {
    return Math.max(0, (this.layout.contentWidth - this.viewportWidth) / 2);
  }

  /** 지금 스크롤이 닿아 있는 가장자리입니다(1px 여유). */
  private scrollEdges(): ScrollEdges {
    const { left, top } = this.currentScroll();
    const maxLeft = Math.max(0, this.layout.contentWidth - this.viewportWidth);
    const maxTop = Math.max(0, this.layout.contentHeight - this.viewportHeight);
    return { top: top <= 1, bottom: top >= maxTop - 1, left: left <= 1, right: left >= maxLeft - 1 };
  }

  /**
   * 한 쪽씩·두 쪽 보기에서 `page` 가 든 단위(쪽·펼침)로 넘깁니다. `landing` 은 새 쪽을 위 끝·아래 끝 중 어디서 보여 줄지,
   * `animate` 면(움직임 줄이기 설정이 아닐 때) 짧은 가로 미끄러짐 전환을 켭니다.
   * 타일은 쪽마다 따로 붙어 있어 전환 중에도 요청·취소가 쪽 단위로 그대로 정리됩니다.
   */
  private showPage(page: number, landing: 'top' | 'bottom', animate: boolean): void {
    const count = this.layout.count;
    if (count === 0) return;
    this.showUnit(this.unitOf(clamp(page, 0, count - 1)), landing, animate);
  }

  /**
   * 넘김 단위(쪽·펼침) 번호로 넘깁니다. 범위 밖이거나 지금 단위면 아무것도 하지 않습니다.
   * 단위가 바뀌면 펼침 안의 현재 쪽 지정과 도착 표시를 지웁니다(현재 쪽은 새 펼침의 왼쪽).
   */
  private showUnit(unit: number, landing: 'top' | 'bottom', animate: boolean): void {
    const total = this.unitTotal();
    if (total === 0 || unit < 0 || unit >= total) return;
    const currentUnit = this.unitOf(this.current);
    if (unit === currentUnit) return;
    const direction = unit > currentUnit ? 1 : -1;
    this.current = this.unitFirstPage(unit);
    this.unitFocus = null;
    this.clearCue();
    this.noteTurn();
    // 휠 판정기는 비우지 않습니다. 쓸기로 넘긴 뒤 남은 관성 이벤트가 같은 동작으로 묶여야 한 번만 넘깁니다.
    if (animate && this.el && this.options.pageTurnAnimation && !prefersReducedMotion()) this.startTurn(direction);
    // 맞춤 모드면 새 쪽 크기에 맞춰 배율을 다시 잡습니다(크기가 다른 쪽도 꼭 맞게).
    if (this.zoomMode !== 'custom' && this.viewApplied) this.zoom = this.fitZoomFor(this.zoomMode);
    this.relayout();
    const top = landing === 'bottom' ? this.layout.contentHeight : 0;
    this.requestScroll(this.centeredScrollLeft(), top);
    this.updatePublicState();
  }

  /** 다음·이전 쪽(두 쪽 보기는 펼침)으로 넘깁니다. 연속 배치에서는 그 쪽 위 끝으로 옮깁니다. */
  private stepPage(direction: 1 | -1): void {
    if (this.paged) this.showUnit(this.unitOf(this.current) + direction, 'top', true);
    else this.goToPage(this.publicState.page + direction);
  }

  /** 배치 입력의 펼침 짝 정보입니다. 두 쪽 보기일 때만 있고, 연속·한 쪽씩 보기는 짝을 맞추지 않습니다(null). */
  private spreadPairing(): SpreadPairing | null {
    return this.layoutMode === 'spread' ? { coverAlone: this.options.spreadCoverAlone } : null;
  }

  /** 쪽을 넘기는 배치(한 쪽씩·두 쪽)인지 여부입니다. */
  private get paged(): boolean {
    return this.layoutMode !== 'continuous';
  }

  /** 쪽이 속한 넘김 단위 번호입니다. */
  private unitOf(page: number): number {
    return unitIndexOf(page, this.layoutMode, this.options.spreadCoverAlone);
  }

  /** 넘김 단위의 첫 쪽(두 쪽 보기는 왼쪽)입니다. */
  private unitFirstPage(unit: number): number {
    return unitPages(unit, this.layoutMode, this.tab.pageSizes.length, this.options.spreadCoverAlone)[0] ?? 0;
  }

  /** 지금 단위의 쪽들입니다(두 쪽 보기는 펼침의 한두 쪽). */
  private currentUnitPages(): number[] {
    return unitPages(this.unitOf(this.current), this.layoutMode, this.layout.count, this.options.spreadCoverAlone);
  }

  /** 넘김 단위 수입니다. */
  private unitTotal(): number {
    return unitCount(this.layoutMode, this.tab.pageSizes.length, this.options.spreadCoverAlone);
  }

  /** 쪽을 범위 안으로 자르고 그 쪽이 든 단위의 첫 쪽으로 바꿉니다(두 쪽 보기의 지금 쪽 = 펼침 왼쪽). */
  private unitStartFor(page: number): number {
    return unitStartPage(page, this.layoutMode, this.tab.pageSizes.length, this.options.spreadCoverAlone);
  }

  /**
   * 넘긴 시각을 기록합니다. 앞 넘김과의 간격이 짧으면 빠른 넘김으로 보고, 멈출 때까지 선명한 타일을 미룹니다.
   * 지나가는 쪽마다 타일을 받지 않아 웹뷰 메모리(받은 RGBA 버퍼·캔버스)가 덜 오릅니다.
   */
  private noteTurn(): void {
    const now = performance.now();
    if (now - this.lastTurnAt < FAST_TURN_INTERVAL_MS) this.turningFast = true;
    this.lastTurnAt = now;
    if (!this.turningFast) return;
    if (this.fastTurnTimer) clearTimeout(this.fastTurnTimer);
    this.fastTurnTimer = window.setTimeout(() => {
      this.fastTurnTimer = 0;
      this.turningFast = false;
      this.scheduleUpdate();
    }, FAST_TURN_SETTLE_MS);
  }

  /** 빠른 넘김 상태를 지웁니다. */
  private clearFastTurn(): void {
    if (this.fastTurnTimer) clearTimeout(this.fastTurnTimer);
    this.fastTurnTimer = 0;
    this.turningFast = false;
    this.lastTurnAt = -Infinity;
  }

  /** 넘김 전환을 켜고, 끝나면 끕니다. */
  private startTurn(direction: 1 | -1): void {
    if (this.turnTimer) clearTimeout(this.turnTimer);
    this.snapshot = { ...this.snapshot, turn: direction };
    this.turnTimer = window.setTimeout(() => {
      this.turnTimer = 0;
      this.snapshot = { ...this.snapshot, turn: 0 };
      this.emit();
    }, PAGE_TURN_MS + 50);
  }

  /** 도착한 쪽의 테두리 강조를 켜고 `ARRIVAL_CUE_MS` 뒤에 끕니다. 두 쪽이 보이는 펼침에서만 켭니다. */
  private showArrivalCue(page: number): void {
    if (this.layoutMode !== 'spread' || this.currentUnitPages().length !== 2) return;
    if (this.cueTimer) clearTimeout(this.cueTimer);
    const token = ++this.cueToken;
    this.snapshot = { ...this.snapshot, cue: { page, token } };
    this.emit();
    this.cueTimer = window.setTimeout(() => {
      this.cueTimer = 0;
      if (this.snapshot.cue?.token !== token) return;
      this.snapshot = { ...this.snapshot, cue: null };
      this.emit();
    }, ARRIVAL_CUE_MS);
  }

  /** 도착 표시를 지웁니다. 알림은 뒤이어 새 배치를 내보내는 호출자(`publishRange`)가 합니다. */
  private clearCue(): void {
    if (this.cueTimer) clearTimeout(this.cueTimer);
    this.cueTimer = 0;
    if (this.snapshot.cue) this.snapshot = { ...this.snapshot, cue: null };
  }

  /** 넘김 전환 상태와 도착 표시를 지웁니다(배치 전환·해제 때). */
  private clearTurn(): void {
    this.clearCue();
    if (this.turnTimer) clearTimeout(this.turnTimer);
    this.turnTimer = 0;
    if (this.snapshot.turn !== 0) this.snapshot = { ...this.snapshot, turn: 0 };
  }

  /** 배치를 다시 계산합니다. */
  private relayout(): void {
    this.layout = this.buildLayout();
  }

  /**
   * 맞춤 모드의 배율입니다. 연속 배치는 쪽 크기 가운데값(표지처럼 튀는 쪽에 끌려가지 않게)을,
   * 한 쪽씩 보기는 지금 보이는 쪽 크기를, 두 쪽 보기는 지금 펼침 전체를 기준으로 합니다(보이는 것이 꼭 맞아야 함).
   * 크기는 보기 회전·여백 잘라 보기를 반영한 보이는 크기(`geometry.fitSizes`)입니다.
   */
  private fitZoomFor(mode: Exclude<ZoomMode, 'custom'>): number {
    const sizes = this.geometry.fitSizes;
    if (this.layoutMode === 'single') {
      // 한 쪽씩 보기의 내용 영역은 쪽 + 위아래 여백이므로, 세로도 여백 두 번을 빼야 스크롤 없이 꼭 맞습니다.
      const page = sizes[this.current] ?? this.reference;
      return clampZoom(
        fitZoom(mode, page, this.viewportWidth, this.viewportHeight, this.dpr, { gap: 2 * PAGE_PADDING }),
      );
    }
    if (this.layoutMode === 'spread') {
      // 두 쪽 보기는 펼친 두 쪽 전체(혼자인 쪽은 두 배 폭)를 기준으로, 두 쪽 사이 간격만큼 화면 폭을 줄여 맞춥니다.
      const pages = unitPages(this.unitOf(this.current), 'spread', sizes.length, this.options.spreadCoverAlone);
      const reference = spreadReferenceSize(pages, sizes) ?? this.reference;
      // 배치와 같은 장치 픽셀 간격을 빼야 반올림 차이로 1px 가로 스크롤이 생기지 않습니다.
      const innerGap = Math.round(SPREAD_GAP * this.dpr) / this.dpr;
      return clampZoom(
        fitZoom(mode, reference, this.viewportWidth - innerGap, this.viewportHeight, this.dpr, { gap: 2 * PAGE_PADDING }),
      );
    }
    return clampZoom(fitZoom(mode, this.reference, this.viewportWidth, this.viewportHeight, this.dpr));
  }

  /** 화면 가운데(컨테이너 기준)입니다. */
  private viewportCenter(): { x: number; y: number } {
    return { x: this.viewportWidth / 2, y: this.viewportHeight / 2 };
  }

  /** 적용 대기 중인 위치까지 반영한 현재 스크롤 위치입니다. */
  private currentScroll(): { left: number; top: number } {
    if (this.pendingScroll) return { left: this.pendingScroll.left, top: this.pendingScroll.top };
    if (this.suspendedScroll) return { ...this.suspendedScroll };
    if (!this.el) return { left: 0, top: 0 };
    return { left: this.el.scrollLeft, top: this.el.scrollTop };
  }

  /** 컨테이너 기준 좌표의 내용 지점을 기준점으로 바꿉니다. */
  private anchorAtViewport(x: number, y: number): LayoutAnchor | null {
    const scroll = this.currentScroll();
    if (this.paged) return anchorAtPage(this.layout, this.pageUnderX(scroll.left + x), scroll.left + x, scroll.top + y);
    return anchorAt(this.layout, scroll.left + x, scroll.top + y);
  }

  /** 지금 단위의 쪽 중 내용 좌표 x 가 걸친(없으면 가장 가까운) 쪽입니다. 두 쪽 보기에서 확대 기준 쪽을 고릅니다. */
  private pageUnderX(x: number): number {
    const pages = unitPages(this.unitOf(this.current), this.layoutMode, this.layout.count, this.options.spreadCoverAlone);
    let best = this.current;
    let bestDistance = Infinity;
    for (const page of pages) {
      const left = this.layout.lefts[page]!;
      const right = left + this.layout.widths[page]!;
      const d = x < left ? left - x : x > right ? x - right : 0;
      if (d < bestDistance) {
        bestDistance = d;
        best = page;
      }
    }
    return best;
  }

  /** 기준점이 컨테이너 좌표 (x, y) 에 오도록 스크롤을 맞춥니다. */
  private scrollToAnchor(anchor: LayoutAnchor | null, x: number, y: number): void {
    if (!anchor) {
      const scroll = this.currentScroll();
      this.requestScroll(scroll.left, scroll.top);
      return;
    }
    const point = resolveAnchor(this.layout, anchor);
    this.requestScroll(point.x - x, point.y - y);
  }

  /**
   * 스크롤 위치를 바꿉니다. 배치가 이미 DOM 에 반영돼 있으면 바로 옮기고,
   * 아니면 새 스냅샷을 내보낸 뒤 React 가 반영을 마쳤을 때(`afterCommit`) 옮깁니다.
   */
  private requestScroll(left: number, top: number): void {
    const target = {
      left: clamp(left, 0, Math.max(0, this.layout.contentWidth - this.viewportWidth)),
      top: clamp(top, 0, Math.max(0, this.layout.contentHeight - this.viewportHeight)),
      layout: this.layout,
    };
    if (this.suspendedScroll) {
      // 숨은 동안에는 DOM 을 건드리지 않고 기억만 해 두었다가, 다시 보일 때 적용합니다.
      this.suspendedScroll = { left: target.left, top: target.top };
      this.publishRange(target.top);
      this.updatePublicState();
      return;
    }
    if (this.el && this.layout === this.committedLayout && this.layout === this.snapshot.layout) {
      this.pendingScroll = null;
      this.applyScroll(target.left, target.top);
      return;
    }
    this.pendingScroll = target;
    this.publishRange(target.top);
    this.updatePublicState();
  }

  /** DOM 스크롤 위치를 옮기고 그 결과로 화면을 갱신합니다. */
  private applyScroll(left: number, top: number): void {
    const el = this.el;
    if (!el) return;
    el.scrollLeft = left;
    el.scrollTop = top;
    this.expectedScroll = { left: el.scrollLeft, top: el.scrollTop };
    this.lastScrollLeft = el.scrollLeft;
    this.lastScrollTop = el.scrollTop;
    this.onPositionChanged();
  }

  /** 위치가 바뀐 뒤 쪽 범위·공개 상태·타일 갱신을 차례로 처리합니다. */
  private onPositionChanged(): void {
    this.publishRange(this.currentScroll().top);
    this.updatePublicState();
    this.scheduleUpdate();
  }

  /** DOM 에 올릴 쪽 범위입니다. 화면 위·아래로 화면 높이만큼 더 올립니다. */
  private computeRange(scrollTop: number): { first: number; last: number } {
    if (!this.viewApplied || this.viewportHeight <= 0) return { first: -1, last: -1 };
    if (this.paged) {
      // 지금 단위 ± 이웃 단위의 쪽들입니다(두 쪽 보기면 펼침 단위).
      const range = unitRange(
        this.current,
        this.layoutMode,
        this.layout.count,
        this.options.spreadCoverAlone,
        SINGLE_NEIGHBOR_PAGES,
      );
      return range ?? { first: -1, last: -1 };
    }
    const overscan = this.viewportHeight * OVERSCAN_VIEWPORTS;
    const range = pageRange(this.layout, scrollTop - overscan, scrollTop + this.viewportHeight + overscan);
    return range ?? { first: -1, last: -1 };
  }

  /** 배치나 쪽 범위가 바뀌었으면 새 스냅샷을 내보냅니다. */
  private publishRange(scrollTop: number): void {
    const range = this.computeRange(scrollTop);
    const current = this.snapshot;
    if (
      current.layout === this.layout &&
      current.first === range.first &&
      current.last === range.last &&
      current.mode === this.layoutMode &&
      current.current === this.current &&
      current.coverAlone === this.options.spreadCoverAlone
    ) {
      return;
    }
    this.snapshot = {
      ...current,
      layout: this.layout,
      first: range.first,
      last: range.last,
      mode: this.layoutMode,
      current: this.current,
      coverAlone: this.options.spreadCoverAlone,
    };
    this.emit();
  }

  /** 스냅샷 구독자에게 알립니다. */
  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** 현재 쪽·배율·모드가 바뀌었으면 공개 상태를 새로 만들어 알립니다. */
  private updatePublicState(): void {
    let page = this.publicState.page;
    if (this.paged) {
      const focus = this.unitFocus;
      page = focus !== null && this.currentUnitPages().includes(focus) ? focus : this.current;
    } else if (this.pinnedPage !== null) page = this.pinnedPage;
    else if (this.viewApplied && this.viewportHeight > 0 && this.layout.count > 0) {
      page = Math.max(0, findPageAt(this.layout, this.currentScroll().top + this.viewportHeight / 2));
    }
    const previous = this.publicState;
    const pageCount = this.layout.count;
    // 쪽 편집으로 쪽 수가 줄었는데 아직 화면에 붙기 전이면 이전 쪽 번호가 남을 수 있어 범위로 자릅니다.
    page = clamp(page, 0, Math.max(0, pageCount - 1));
    if (
      previous.page === page &&
      previous.pageCount === pageCount &&
      previous.zoom === this.zoom &&
      previous.zoomMode === this.zoomMode &&
      previous.layoutMode === this.layoutMode
    ) {
      return;
    }
    this.publicState = { page, pageCount, zoom: this.zoom, zoomMode: this.zoomMode, layoutMode: this.layoutMode };
    for (const listener of [...this.stateListeners]) listener();
  }

  /** 저장된 보기 상태(또는 기본: 첫 쪽·폭 맞춤)를 처음 한 번 적용합니다. */
  private applyRestoreView(): void {
    const view = this.restoreView;
    this.viewApplied = true;
    if (view) {
      this.applyView(view, this.restoreAnchor);
      this.restoreAnchor = null;
    } else {
      if (this.zoomMode !== 'custom') this.zoom = this.fitZoomFor(this.zoomMode);
      this.relayout();
      this.requestScroll(this.centeredScrollLeft(), 0);
    }
    const navigation = this.pendingNavigation;
    this.pendingNavigation = null;
    if (navigation) this.goToPage(navigation.page, navigation.rect);
    this.updatePublicState();
  }

  /**
   * 보기 상태(쪽·쪽 안 위치·배율)를 화면에 붙은 뒤에 적용합니다. 처음 열 때의 복원과 `restoreView` 가 함께 씁니다.
   * 맞춤 모드면 그 쪽(단위) 기준으로 배율을 다시 계산하고, 분할 기준점이 없으면 가로를 가운데에 둡니다.
   */
  private applyView(view: SavedView, anchor: LayoutAnchor | null = null): void {
    this.zoomMode = view.zoomMode;
    if (view.zoomMode === 'custom') this.zoom = clampZoom(view.zoom);
    this.current = this.unitStartFor(Math.trunc(view.page));
    if (!anchor) this.unitFocus = null;
    if (this.zoomMode !== 'custom') this.zoom = this.fitZoomFor(this.zoomMode);
    this.relayout();
    if (anchor) this.scrollToAnchor(anchor, this.viewportWidth / 2, 0);
    else this.requestScroll(this.centeredScrollLeft(), this.scrollTopForView(view));
  }

  /**
   * 저장된 보기 상태가 가리키는 세로 스크롤 위치입니다. 쪽 안 비율은 쪽 전체(잘리기 전) 높이 기준입니다.
   * 비율이 0 이면 보이는 쪽 상자의 위 끝(연속 배치는 간격 절반 위)입니다.
   */
  private scrollTopForView(view: SavedView): number {
    const count = this.layout.count;
    if (count === 0) return 0;
    // 쪽을 넘기는 배치는 지금 단위의 첫 쪽(applyView 가 맞춰 둠) 기준으로 비율을 되살립니다.
    const page = this.paged ? this.current : clamp(Math.trunc(view.page), 0, count - 1);
    const offset = Number.isFinite(view.pageOffset) ? clamp(view.pageOffset, 0, 1) : 0;
    if (offset <= 0) return this.paged ? 0 : this.layout.tops[page]! - this.layout.gap / 2;
    const sheet = sheetBox(this.layout, page);
    return sheet.top + offset * sheet.height;
  }

  /**
   * `rect` 가 보이도록 스크롤합니다. 이미 여백 안쪽에 보이면 그대로 둡니다.
   * `info` 는 파일 값이며, 보기 회전을 더해 쪽 전체 상자 기준으로 바꿉니다(잘라 보기의 오프셋 반영).
   */
  private revealRect(page: number, rect: PdfRect, info: PageInfo): void {
    const view = createPageTransform(withViewRotation(info, this.options.viewRotation), this.layout.zoom).rectToView(rect);
    const box = sheetBox(this.layout, page);
    const x0 = box.left + view.x;
    const y0 = box.top + view.y;
    const x1 = x0 + view.width;
    const y1 = y0 + view.height;
    const { left, top } = this.currentScroll();
    const margin = REVEAL_MARGIN_PX;
    const fitsX = x0 >= left + margin && x1 <= left + this.viewportWidth - margin;
    const fitsY = y0 >= top + margin && y1 <= top + this.viewportHeight - margin;
    if (fitsX && fitsY) return;
    this.requestScroll(
      fitsX ? left : (x0 + x1) / 2 - this.viewportWidth / 2,
      fitsY ? top : (y0 + y1) / 2 - this.viewportHeight / 2,
    );
  }

  // ───────────── 확대·축소 ─────────────

  /**
   * 배율을 바꿉니다. 컨테이너 좌표 `anchor` 아래의 내용 지점이 확대 뒤에도 같은 자리에 오게 합니다.
   * `continuous` 면(핀치·Ctrl+휠·창 크기 변경) 멈출 때까지 새 배율 타일 요청을 미룹니다.
   */
  private zoomTo(zoom: number, mode: ZoomMode, anchor: { x: number; y: number }, continuous = false): void {
    const next = clampZoom(zoom);
    if (!this.viewApplied || !this.el) {
      this.zoom = next;
      this.zoomMode = mode;
      this.restoreView = { ...this.getSavedView(), zoom: next, zoomMode: mode };
      this.updatePublicState();
      return;
    }
    if (next === this.zoom && mode === this.zoomMode) return;
    const layoutAnchor = this.anchorAtViewport(anchor.x, anchor.y);
    this.zoom = next;
    this.zoomMode = mode;
    this.pinnedPage = null;
    this.relayout();
    if (continuous) {
      // 사용자 확대는 멈췄을 때 맞춤 배율 근처면 붙입니다(창 크기 변경은 markZooming 만 부름).
      this.snapPending = true;
      this.lastZoomAnchor = anchor;
      this.markZooming();
    }
    this.scrollToAnchor(layoutAnchor, anchor.x, anchor.y);
    this.updatePublicState();
  }

  /** 연속 확대 중임을 표시하고, 멈추면 새 배율 타일을 요청합니다. */
  private markZooming(): void {
    this.zooming = true;
    if (this.zoomSettleTimer) clearTimeout(this.zoomSettleTimer);
    this.zoomSettleTimer = window.setTimeout(() => {
      this.zoomSettleTimer = 0;
      this.zooming = false;
      if (this.snapPending && this.gestureStartZoom === null) this.snapZoomToFit();
      this.snapPending = false;
      this.scheduleUpdate();
    }, ZOOM_SETTLE_MS);
  }

  /** 확대가 멈췄을 때 쪽 맞춤·폭 맞춤 값의 ±4% 안이면 그 맞춤 모드로 붙입니다(계속 확대 중에는 부르지 않음). */
  private snapZoomToFit(): void {
    if (!this.options.snapToFit || this.zoomMode !== 'custom' || !this.el || !this.viewApplied) return;
    const snapped = snapToFit(this.zoom, {
      'fit-page': this.fitZoomFor('fit-page'),
      'fit-width': this.fitZoomFor('fit-width'),
    });
    if (!snapped) return;
    this.zoomTo(snapped.zoom, snapped.mode, this.lastZoomAnchor ?? this.viewportCenter());
  }

  /** 화면 좌표를 컨테이너 기준 좌표로 바꿉니다. */
  private viewportPoint(clientX: number, clientY: number): { x: number; y: number } {
    const el = this.el;
    if (!el) return this.viewportCenter();
    const rect = el.getBoundingClientRect();
    return {
      x: clamp(clientX - rect.left - el.clientLeft, 0, this.viewportWidth),
      y: clamp(clientY - rect.top - el.clientTop, 0, this.viewportHeight),
    };
  }

  /**
   * 컨테이너 크기가 바뀌면 맞춤 배율을 다시 계산하고, 화면 위쪽 내용이 그대로 보이게 합니다.
   * 크기가 0 이 되면(비활성 탭 숨김) 멈추고, 다시 보이면 기억한 위치로 돌아옵니다.
   */
  private handleResize(): void {
    const el = this.el;
    if (!el) return;
    const width = el.clientWidth;
    const height = el.clientHeight;
    if (width <= 0 || height <= 0) {
      this.suspend();
      return;
    }
    if (!this.viewApplied) {
      this.viewportWidth = width;
      this.viewportHeight = height;
      this.applyRestoreView();
      return;
    }
    const resumed = this.suspendedScroll;
    if (!resumed && width === this.viewportWidth && height === this.viewportHeight) return;
    const anchor = this.anchorAtViewport(this.viewportWidth / 2, 0);
    this.suspendedScroll = null;
    if (resumed && width === this.viewportWidth && height === this.viewportHeight) {
      this.requestScroll(resumed.left, resumed.top);
      return;
    }
    this.viewportWidth = width;
    this.viewportHeight = height;
    if (this.zoomMode !== 'custom') {
      this.zoom = this.fitZoomFor(this.zoomMode);
      this.markZooming();
    }
    this.relayout();
    this.scrollToAnchor(anchor, width / 2, 0);
    this.updatePublicState();
  }

  /**
   * 컨테이너가 숨겨졌을 때 멈춥니다. 요청을 모두 취소하고, 숨은 탭이 메모리를 붙잡지 않도록
   * 선명한 타일은 모두, 미리보기는 DOM 에 올린 쪽 것만 남깁니다(다시 보이면 미리보기부터 바로 보임).
   */
  private suspend(): void {
    if (!this.viewApplied || this.suspendedScroll) return;
    this.suspendedScroll = this.pendingScroll
      ? { left: this.pendingScroll.left, top: this.pendingScroll.top }
      : { left: this.lastScrollLeft, top: this.lastScrollTop };
    this.pendingScroll = null;
    this.scheduler.reset();
    this.clearSettleTimers();
    this.fastScrolling = false;
    this.zooming = false;
    this.gestureStartZoom = null;
    const { first, last } = this.snapshot;
    for (const page of this.cache.pages()) {
      if (page < first || page > last) this.cache.deleteWhere(page, () => true);
      else this.cache.deleteWhere(page, (entry) => entry.kind === 'tile');
    }
  }

  /** 장치 픽셀 비율 변경(다른 모니터로 이동 등)을 감시합니다. */
  private watchDpr(): void {
    this.dprTeardown?.();
    this.dprTeardown = null;
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(`(resolution: ${this.dpr}dppx)`);
    const onChange = () => this.handleDprChange();
    query.addEventListener('change', onChange);
    this.dprTeardown = () => query.removeEventListener('change', onChange);
  }

  /** 장치 픽셀 비율이 바뀌면 배치(장치 픽셀 격자)와 타일 배율을 새로 맞춥니다. */
  private handleDprChange(): void {
    if (!this.el) return;
    const next = currentDpr();
    const changed = next !== this.dpr;
    const anchor = changed ? this.anchorAtViewport(this.viewportWidth / 2, 0) : null;
    this.dpr = next;
    this.watchDpr();
    if (!changed) return;
    if (this.zoomMode !== 'custom') this.zoom = this.fitZoomFor(this.zoomMode);
    this.relayout();
    this.scrollToAnchor(anchor, this.viewportWidth / 2, 0);
    this.updatePublicState();
  }

  // ───────────── 이벤트 ─────────────

  /** 사용자 스크롤의 속도를 재고 쪽 범위·현재 쪽을 갱신합니다. */
  private readonly onScroll = (): void => {
    const el = this.el;
    if (!el || this.pendingScroll || this.suspendedScroll) return;
    const now = performance.now();
    const top = el.scrollTop;
    const left = el.scrollLeft;
    const expected = this.expectedScroll;
    this.expectedScroll = null;
    const programmatic =
      expected !== null && Math.abs(expected.top - top) < 1 && Math.abs(expected.left - left) < 1;
    if (!programmatic) {
      this.pinnedPage = null;
      this.trackVelocity(now, top, left);
    }
    this.lastScrollTime = now;
    this.lastScrollTop = top;
    this.lastScrollLeft = left;
    this.onPositionChanged();
  };

  /**
   * 스크롤 속도로 빠른 넘김 여부를 정합니다(들어갈 때·나올 때 값을 달리함).
   * 빠른 동안에는 선명한 타일을 요청하지 않고, 멈추거나 느려지면 요청합니다.
   */
  private trackVelocity(now: number, top: number, left: number): void {
    const elapsed = now - this.lastScrollTime;
    const distance = Math.hypot(top - this.lastScrollTop, left - this.lastScrollLeft);
    // 한동안 멈췄다가 온 첫 이벤트(쪽 이동·PageDown 한 번)는 빠른 넘김으로 보지 않습니다.
    const velocity = elapsed > 100 ? 0 : distance / Math.max(elapsed, 4);
    if (velocity > FAST_SCROLL_ENTER) this.fastScrolling = true;
    else if (velocity < FAST_SCROLL_EXIT) this.fastScrolling = false;

    if (this.scrollSettleTimer) clearTimeout(this.scrollSettleTimer);
    this.scrollSettleTimer = 0;
    if (this.fastScrolling) {
      this.scrollSettleTimer = window.setTimeout(() => {
        this.scrollSettleTimer = 0;
        this.fastScrolling = false;
        this.scheduleUpdate();
      }, SCROLL_SETTLE_MS);
    }
  }

  /** Ctrl/Cmd+휠과 트랙패드 핀치(ctrlKey 가 붙은 wheel)를 포인터 기준 확대로 처리합니다. */
  private readonly onWheel = (event: WheelEvent): void => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      if (this.gestureStartZoom !== null) return;
      const next = zoomFromWheel(this.zoom, event.deltaY, event.deltaMode, this.viewportHeight);
      this.zoomTo(next, 'custom', this.viewportPoint(event.clientX, event.clientY), true);
      return;
    }
    if (!this.paged || this.pendingScroll) return;
    // 한 쪽씩·두 쪽 보기: 가로 쓸기·끝에서 더 밀기로 넘깁니다(임계값은 넘김 민감도 설정). 그 밖에는 쪽 안의 기본 스크롤입니다.
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewportHeight : 1;
    const decision = this.turnTracker.feed(event.deltaX * unit, event.deltaY * unit, event.timeStamp, this.scrollEdges());
    if (decision.consume) event.preventDefault();
    if (decision.turn) {
      const landing = decision.turn < 0 && decision.axis === 'y' ? 'bottom' : 'top';
      this.showUnit(this.unitOf(this.current) + decision.turn, landing, true);
    }
  };

  /** WebKit 핀치 시작입니다. 브라우저 확대를 막고 시작 배율을 기억합니다. */
  private readonly onGestureStart = (event: Event): void => {
    event.preventDefault();
    this.gestureStartZoom = this.zoom;
  };

  /** WebKit 핀치 진행입니다. `scale` 은 시작 대비 누적 배수입니다. */
  private readonly onGestureChange = (event: Event): void => {
    event.preventDefault();
    if (this.gestureStartZoom === null) return;
    const gesture = event as WebKitGestureEvent;
    this.zoomTo(
      this.gestureStartZoom * gesture.scale,
      'custom',
      this.viewportPoint(gesture.clientX, gesture.clientY),
      true,
    );
  };

  /** WebKit 핀치 끝입니다. */
  private readonly onGestureEnd = (event: Event): void => {
    event.preventDefault();
    this.gestureStartZoom = null;
    // 핀치가 끝났으니 멈춤 타이머를 다시 걸어 맞춤 붙기를 판단하게 합니다.
    if (this.snapPending) this.markZooming();
  };

  /**
   * 문서 영역에 포커스가 있을 때의 탐색 키입니다. 보조키가 붙은 전역 단축키와, 안쪽 요소(주석 이동 등)가
   * 이미 처리한 키는 건드리지 않습니다. 처리하면 기본 동작을 막아, 창(window)에서 듣는 전역 단축키 관리자가
   * `defaultPrevented` 를 보고 같은 키를 다시 처리하지 않게 합니다(요소 리스너가 window 버블보다 먼저 받음).
   */
  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const el = this.el;
    if (!el || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    // 포인터 조작이 포커스 이동을 막아 이전 화면에 남은 키는 전역 탐색기가 활성 화면에서 처리합니다.
    if (getActivePane(this.tab.id) !== this.pane) return;
    if (event.target !== el && isInteractiveTarget(event.target)) return;
    if (this.navigateByKey(event.key, event.shiftKey)) event.preventDefault();
  };

  /**
   * 한 쪽씩·두 쪽 보기의 키입니다. ←/→ 는 넘김(두 쪽 보기는 펼침 단위)입니다.
   * ↑/↓ 는 한 줄씩, PageUp/PageDown·스페이스는 한 화면씩 쪽 안에서 움직이다 그 방향 끝에서 넘깁니다
   * (위로 넘기면 이전 쪽 아래 끝에서 시작). 쪽 맞춤처럼 쪽이 화면에 다 들어오면 곧바로 넘깁니다.
   * Home/End 는 첫·마지막 쪽(펼침)입니다. 탐색 키는 모두 처리하므로 true 입니다.
   */
  private handlePagedKey(key: NavKey, shift: boolean): boolean {
    const screen = Math.max(SCROLL_LINE_PX, this.viewportHeight - SCROLL_LINE_PX);
    const unit = this.unitOf(this.current);
    switch (key) {
      case 'ArrowRight':
        this.showUnit(unit + 1, 'top', true);
        break;
      case 'ArrowLeft':
        this.showUnit(unit - 1, 'top', true);
        break;
      case 'ArrowDown':
        this.scrollWithinOrTurn(1, SCROLL_LINE_PX);
        break;
      case 'ArrowUp':
        this.scrollWithinOrTurn(-1, SCROLL_LINE_PX);
        break;
      case 'PageDown':
        this.scrollWithinOrTurn(1, screen);
        break;
      case 'PageUp':
        this.scrollWithinOrTurn(-1, screen);
        break;
      case ' ':
        this.scrollWithinOrTurn(shift ? -1 : 1, screen);
        break;
      case 'Home':
        this.showUnit(0, 'top', false);
        break;
      case 'End':
        this.showUnit(this.unitTotal() - 1, 'top', false);
        break;
    }
    return true;
  }

  /**
   * 한 쪽씩·두 쪽 보기에서 쪽 안을 세로로 `distance` 만큼 움직입니다.
   * 그 방향 끝에 이미 닿아 있으면 움직이는 대신 이웃 단위로 넘깁니다(위로 넘기면 아래 끝에서 시작).
   */
  private scrollWithinOrTurn(direction: 1 | -1, distance: number): void {
    const el = this.el;
    if (!el) return;
    const edges = this.scrollEdges();
    const unit = this.unitOf(this.current);
    if (direction > 0) {
      if (edges.bottom) this.showUnit(unit + 1, 'top', true);
      else el.scrollTop += distance;
    } else if (edges.top) {
      this.showUnit(unit - 1, 'bottom', true);
    } else {
      el.scrollTop -= distance;
    }
  }

  /**
   * 연속 보기의 키입니다. ↑/↓ 한 줄, PageUp/PageDown·스페이스 한 화면(쪽 맞춤이면 한 쪽), Home/End 맨 위·맨 아래입니다.
   * ←/→ 는 가로로 스크롤할 것이 있으면(확대해 쪽이 화면보다 넓음) 가로로 한 줄, 없으면 이전·다음 쪽으로 옮깁니다
   * (`prevPage`·`nextPage` 와 같음). 탐색 키는 모두 처리하므로 true 입니다.
   */
  private handleContinuousKey(key: NavKey, shift: boolean): boolean {
    const el = this.el;
    if (!el) return false;
    switch (key) {
      case 'ArrowDown':
        el.scrollTop += SCROLL_LINE_PX;
        break;
      case 'ArrowUp':
        el.scrollTop -= SCROLL_LINE_PX;
        break;
      case 'ArrowRight':
      case 'ArrowLeft': {
        const direction = key === 'ArrowRight' ? 1 : -1;
        if (this.canScrollX()) el.scrollLeft += direction * SCROLL_LINE_PX;
        else this.stepPage(direction);
        break;
      }
      case 'PageDown':
        this.pageStep(1);
        break;
      case 'PageUp':
        this.pageStep(-1);
        break;
      case ' ':
        this.pageStep(shift ? -1 : 1);
        break;
      case 'Home':
        el.scrollTop = 0;
        break;
      case 'End':
        el.scrollTop = el.scrollHeight;
        break;
    }
    return true;
  }

  /**
   * 내용이 화면보다 넓어 가로로 스크롤할 것이 있는지 여부입니다(DOM 의 scrollWidth > clientWidth 와 같은 판정).
   * 장치 픽셀 반올림으로 생기는 1px 이하 차이는 없는 것으로 봅니다.
   */
  private canScrollX(): boolean {
    return this.layout.contentWidth - this.viewportWidth > 1;
  }

  /** 한 화면(쪽 맞춤이면 한 쪽)씩 넘깁니다. 화면 단위면 한 줄만큼 겹쳐 남깁니다. */
  private pageStep(direction: 1 | -1): void {
    const el = this.el;
    if (!el) return;
    if (this.zoomMode === 'fit-page') {
      this.goToPage(this.publicState.page + direction);
      return;
    }
    el.scrollTop += direction * Math.max(SCROLL_LINE_PX, this.viewportHeight - SCROLL_LINE_PX);
  }

  // ───────────── 손 도구(끌어서 화면 이동)·포커스 테두리 ─────────────

  /**
   * 누름을 기록합니다. 손 도구가 켜져 있고 마우스·펜의 왼쪽 버튼이면 끌기 후보로 둡니다(터치는 기본 스크롤에 맡김).
   * 기본 동작은 막지 않으므로 단순 클릭은 문서 영역에 포커스를 줍니다. 스크롤 막대와 편집 중인 조작 요소 위는 제외합니다.
   * 포인터 조작이므로 키보드로 들어와 그린 포커스 테두리도 걷습니다(옵션과 무관).
   * 두 쪽 보기에서는 도구와 무관하게 왼쪽 버튼으로 누른 쪽이 현재 쪽이 됩니다.
   */
  private readonly onPointerDown = (event: PointerEvent): void => {
    const el = this.el;
    if (!el) return;
    el.removeAttribute('data-keyboard-focus');
    this.suppressClick = false;
    if (this.layoutMode === 'spread' && event.button === 0) this.focusPageAt(event.clientX, event.clientY);
    if (!this.options.dragToPan || this.pan) return;
    // macOS 의 Ctrl+클릭은 보조 클릭(맥락 메뉴)이므로 끌기로 보지 않습니다.
    if (event.button !== 0 || event.pointerType === 'touch' || event.ctrlKey) return;
    if (isInsideControl(event.target, el) || this.isOnScrollbar(event.clientX, event.clientY)) return;
    this.pan = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      panning: false,
    };
  };

  /** 화면 좌표에 놓인 지금 펼침의 쪽을 현재 쪽으로 둡니다. 쪽 밖이면 그대로 둡니다(도착 표시는 켜지 않음). */
  private focusPageAt(clientX: number, clientY: number): void {
    const hit = this.locatePoint(clientX, clientY);
    if (!hit) return;
    this.unitFocus = hit.page;
    this.updatePublicState();
  }

  /**
   * 끌기입니다. 누른 자리에서 임계값을 넘게 움직이면 포인터를 잡고(영역 밖으로 나가도 계속 받음) 커서를 grabbing 으로 바꿉니다.
   * 그 뒤로는 포인터가 움직인 만큼 스크롤을 반대로 옮겨 내용이 포인터를 따라오게 합니다.
   * 스크롤만 바꾸므로 사용자 스크롤과 똑같이 `onScroll` 이 속도 판정(빠르면 선명한 타일 미룸)을 하고,
   * 휠 넘김 판정(`PageTurnTracker`)은 거치지 않아 끝에 닿아도 쪽을 넘기지 않습니다.
   */
  private readonly onPointerMove = (event: PointerEvent): void => {
    const pan = this.pan;
    const el = this.el;
    if (!pan || !el || event.pointerId !== pan.pointerId) return;
    // 임계값 전(캡처 전)에 영역 밖에서 버튼을 떼어 pointerup 을 받지 못했으면 여기서 끝냅니다.
    if ((event.buttons & 1) === 0) {
      this.endPan();
      return;
    }
    if (!pan.panning) {
      if (Math.hypot(event.clientX - pan.startX, event.clientY - pan.startY) < PAN_START_THRESHOLD_PX) return;
      pan.panning = true;
      try {
        el.setPointerCapture(pan.pointerId);
      } catch {
        // 이미 떼어진 포인터면 캡처가 실패합니다. 영역 안에서는 캡처 없이도 계속 받으므로 그대로 둡니다.
      }
      el.setAttribute('data-panning', '');
    }
    const dx = event.clientX - pan.lastX;
    const dy = event.clientY - pan.lastY;
    pan.lastX = event.clientX;
    pan.lastY = event.clientY;
    // 새 배치가 화면에 반영되기 전·숨은 동안에는 곧 덮어쓸 위치이므로 움직이지 않습니다.
    if (this.pendingScroll || this.suspendedScroll) return;
    if (dx !== 0) el.scrollLeft -= dx;
    if (dy !== 0) el.scrollTop -= dy;
  };

  /** 떼기·취소·캡처 잃음입니다. 실제로 끌었다가 뗐으면 뒤따르는 click 한 번을 먹습니다. */
  private readonly onPointerEnd = (event: PointerEvent): void => {
    const pan = this.pan;
    if (!pan || event.pointerId !== pan.pointerId) return;
    if (pan.panning && event.type === 'pointerup') this.suppressClick = true;
    this.endPan();
  };

  /** 끌기 직후의 click 을 캡처 단계에서 막아, 뗀 자리의 쪽·주석 처리기가 클릭으로 받지 않게 합니다. */
  private readonly onClickCapture = (event: Event): void => {
    if (!this.suppressClick) return;
    this.suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  };

  /** 진행 중인 누름·끌기를 끝냅니다(캡처 해제, grabbing 커서 걷기). 옵션을 끌 때와 떼어낼 때도 부릅니다. */
  private endPan(): void {
    const pan = this.pan;
    const el = this.el;
    this.pan = null;
    if (!pan || !el) return;
    el.removeAttribute('data-panning');
    if (pan.panning && el.hasPointerCapture(pan.pointerId)) el.releasePointerCapture(pan.pointerId);
  }

  /** 손 도구 옵션에 맞춰 grab 커서 표시(`data-pan`)를 붙이거나 뗍니다. 끄는 중 표시는 `data-panning` 이 맡습니다. */
  private syncPanCursor(): void {
    const el = this.el;
    if (!el) return;
    if (this.options.dragToPan) el.setAttribute('data-pan', '');
    else el.removeAttribute('data-pan');
  }

  /** 화면 좌표가 스크롤 컨테이너의 스크롤 막대 위인지 확인합니다(내용 영역 = clientWidth·clientHeight 밖). */
  private isOnScrollbar(clientX: number, clientY: number): boolean {
    const el = this.el;
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left - el.clientLeft;
    const y = clientY - rect.top - el.clientTop;
    return x >= el.clientWidth || y >= el.clientHeight;
  }

  /**
   * 문서 영역이 포커스를 받으면 Tab(Shift+Tab)으로 들어왔을 때만 테두리 표시(`data-keyboard-focus`)를 붙입니다.
   * 마우스 클릭·코드(`focus()`)로 온 포커스는 직전 키가 무엇이든 테두리를 그리지 않습니다.
   */
  private readonly onFocus = (): void => {
    const el = this.el;
    if (!el) return;
    if (isTabNavigation()) el.setAttribute('data-keyboard-focus', '');
    else el.removeAttribute('data-keyboard-focus');
  };

  /** 포커스를 잃으면 테두리 표시를 걷습니다. */
  private readonly onBlur = (): void => {
    this.el?.removeAttribute('data-keyboard-focus');
  };

  /** 웹뷰가 가려졌다 돌아오면 밀린 요청을 버리고 지금 보이는 범위만 다시 요청합니다. */
  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      this.scheduler.reset();
      return;
    }
    this.resume();
  };

  /** 화면 복귀 처리입니다. 요청·스크롤 상태를 초기화하고 크기·위치를 다시 재서 바로 갱신합니다. */
  private resume(): void {
    const el = this.el;
    if (!el) return;
    this.scheduler.reset();
    this.clearSettleTimers();
    this.fastScrolling = false;
    this.zooming = false;
    this.gestureStartZoom = null;
    this.lastScrollTime = 0;
    this.handleResize();
    if (this.suspendedScroll) return;
    if (!this.pendingScroll) {
      this.lastScrollTop = el.scrollTop;
      this.lastScrollLeft = el.scrollLeft;
      this.publishRange(el.scrollTop);
      this.updatePublicState();
    }
    this.update();
  }

  /** 스크롤·확대 멈춤 타이머를 지웁니다. */
  private clearSettleTimers(): void {
    if (this.scrollSettleTimer) clearTimeout(this.scrollSettleTimer);
    if (this.zoomSettleTimer) clearTimeout(this.zoomSettleTimer);
    this.scrollSettleTimer = 0;
    this.zoomSettleTimer = 0;
  }

  // ───────────── 타일 ─────────────

  /** 다음 화면 갱신 때 타일 요청을 다시 짭니다. 예약이 너무 늦게 실행되면 화면 복귀로 처리합니다. */
  private scheduleUpdate(): void {
    if (this.frame || !this.el) return;
    this.frameRequestedAt = performance.now();
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (performance.now() - this.frameRequestedAt > RESUME_GAP_MS) this.resume();
      else this.update();
    });
  }

  /** 쪽의 현재 세대(무효화 번호)입니다. */
  private generationOf(page: number): string {
    return `${this.epoch}.${this.pageGenerations.get(page) ?? 0}`;
  }

  /**
   * 지금 화면에 필요한 그림을 계산해 스케줄러에 넘기고, 캔버스 층·메모리를 정리합니다.
   * 1) DOM 에 올린 쪽마다 미리보기를 원하고, 2) 화면 ± 여유 영역에 걸친 선명한 타일을 원합니다(빠른 스크롤·확대 중 제외).
   * 3) 화면 안 타일이 모두 준비된 쪽은 이전 배율·세대 그림을 지우고, 4) 먼 쪽 타일과 상한 초과분을 해제합니다.
   */
  private update(): void {
    const el = this.el;
    if (!el || !this.viewApplied || this.pendingScroll || this.suspendedScroll || this.viewportHeight <= 0) return;
    if (document.visibilityState === 'hidden') return;
    const { first, last } = this.snapshot;
    const layout = this.layout;
    if (this.snapshot.layout !== layout) return;
    if (first < 0) {
      this.scheduler.sync([]);
      return;
    }

    const top = el.scrollTop;
    const left = el.scrollLeft;
    const bottom = top + this.viewportHeight;
    const right = left + this.viewportWidth;
    const centerX = (left + right) / 2;
    const centerY = (top + bottom) / 2;
    const prefetch = this.viewportHeight * SHARP_PREFETCH_VIEWPORTS;
    const sharpAllowed = !this.fastScrolling && !this.zooming && !this.turningFast;
    const dpr = layout.dpr;
    const deviceScale = layout.zoom * dpr;
    const currentScaleKey = scaleKey(deviceScale);
    const docId = this.tab.doc.docId;
    // 보기 회전을 반영한 쪽 크기이고, 요청 영역은 돌아간 그림 기준입니다(회전 0 이면 요청에 넣지 않음).
    const sizes = this.geometry.sizes;
    const rotation = this.options.viewRotation;

    const jobs: RenderJob<TileMeta>[] = [];
    const pinnedTiles = new Set<string>();
    const pinnedPreviews = new Set<string>();

    for (let page = first; page <= last; page += 1) {
      const host = this.hosts.get(page);
      const size = sizes[page];
      if (!host || !size) continue;
      // box 는 보이는 쪽 상자(잘린 바깥 제외), sheet 는 타일 격자의 기준인 쪽 전체입니다(자르지 않으면 같음).
      const box = pageBox(layout, page);
      const sheet = sheetBox(layout, page);
      const generation = this.generationOf(page);
      // 한 쪽씩·두 쪽 보기의 이웃 단위는 화면 밖(가로로 밀림)이므로 '근처' 우선순위로 미리 받고, 넘겼을 때 보일 위쪽 영역을 받습니다.
      const slot = this.paged ? this.unitOf(page) - this.unitOf(this.current) : 0;
      const pageVisible =
        slot === 0 &&
        box.top < bottom &&
        box.top + box.height > top &&
        box.left < right &&
        box.left + box.width > left;
      const pageDistance = distanceToBox(centerX, centerY, box) + Math.abs(slot) * this.viewportWidth;
      const viewTop = slot === 0 ? top : 0;
      const viewLeft = slot === 0 ? left : this.centeredScrollLeft();
      const viewBottom = viewTop + this.viewportHeight;
      const viewRight = viewLeft + this.viewportWidth;

      // 1) 미리보기: 배율과 무관하게 쪽마다 한 장
      const previewScaleValue = previewScale(size, PREVIEW_LONG_EDGE);
      const previewKey = `p|${page}|${generation}`;
      pinnedPreviews.add(previewKey);
      const previewReady = this.cache.has(previewKey);
      if (previewReady) {
        this.cache.touch(previewKey);
      } else {
        const device = pageDeviceSize(size, previewScaleValue);
        const params: RenderParams = {
          docId,
          page,
          scale: previewScaleValue,
          x: 0,
          y: 0,
          width: device.width,
          height: device.height,
          withAnnotations: true,
        };
        if (rotation !== 0) params.rotate = rotation;
        jobs.push({
          key: previewKey,
          priority: composePriority(pageVisible ? BAND_PREVIEW_VISIBLE : BAND_PREVIEW_NEAR, pageDistance),
          params,
          meta: { kind: 'preview', page, generation, scaleKey: PREVIEW_SCALE_KEY, fraction: FULL_FRACTION },
        });
      }

      // 2) 선명한 타일: 미리보기보다 확실히 큰 배율이고 화면 ± 여유 영역에 걸친 쪽만
      let complete = previewReady;
      const needsSharp = deviceScale > previewScaleValue * PREVIEW_SUFFICIENT_RATIO;
      const pageSharpTop = viewTop - prefetch;
      const pageSharpBottom = viewBottom + prefetch;
      if (needsSharp && box.top < pageSharpBottom && box.top + box.height > pageSharpTop) {
        const width = layout.deviceWidths[page]!;
        const height = layout.deviceHeights[page]!;
        // 쪽 전체 기준 장치 픽셀로 잰 보이는 부분입니다. 잘린 바깥의 타일은 요청하지 않습니다.
        const clipLeft = Math.round(layout.clipLefts[page]! * dpr);
        const clipTop = Math.round(layout.clipTops[page]! * dpr);
        const clipRight = clipLeft + Math.round(box.width * dpr);
        const clipBottom = clipTop + Math.round(box.height * dpr);
        const region = {
          left: Math.max(clipLeft, (viewLeft - sheet.left) * dpr),
          right: Math.min(clipRight, (viewRight - sheet.left) * dpr),
          top: Math.max(clipTop, (pageSharpTop - sheet.top) * dpr),
          bottom: Math.min(clipBottom, (pageSharpBottom - sheet.top) * dpr),
        };
        for (const coord of tilesInRegion(width, height, TILE_SIZE, region)) {
          const rect = tileRect(coord, width, height, TILE_SIZE);
          const key = `t|${page}|${generation}|${currentScaleKey}|${coord.col}|${coord.row}`;
          pinnedTiles.add(key);
          if (this.cache.has(key)) {
            this.cache.touch(key);
            continue;
          }
          // 화면 안 판정과 우선순위는 타일 중 보이는 부분(잘린 바깥 제외)으로 합니다.
          const tileTop = sheet.top + Math.max(rect.y, clipTop) / dpr;
          const tileLeft = sheet.left + Math.max(rect.x, clipLeft) / dpr;
          const tileBottom = sheet.top + Math.min(rect.y + rect.height, clipBottom) / dpr;
          const tileRight = sheet.left + Math.min(rect.x + rect.width, clipRight) / dpr;
          const tileVisible =
            slot === 0 && tileTop < bottom && tileBottom > top && tileLeft < right && tileRight > left;
          if (tileVisible) complete = false;
          if (!sharpAllowed) continue;
          const params: RenderParams = {
            docId,
            page,
            scale: deviceScale,
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            withAnnotations: true,
          };
          if (rotation !== 0) params.rotate = rotation;
          jobs.push({
            key,
            priority: composePriority(
              tileVisible ? BAND_TILE_VISIBLE : BAND_TILE_NEAR,
              pageDistance,
              Math.hypot((tileLeft + tileRight) / 2 - centerX, (tileTop + tileBottom) / 2 - centerY),
            ),
            params,
            meta: {
              kind: 'tile',
              page,
              generation,
              scaleKey: currentScaleKey,
              fraction: {
                left: rect.x / width,
                top: rect.y / height,
                width: rect.width / width,
                height: rect.height / height,
              },
            },
          });
        }
      }

      // 3) 화면 안 그림이 모두 새것이면 이전 배율·세대 그림을 지웁니다(확대 중에는 늘려 보여 주려고 남김).
      if (sharpAllowed && complete) this.dropStale(page, generation, currentScaleKey);
      this.syncLayers(page, host, generation, currentScaleKey);
    }

    this.scheduler.sync(jobs);

    // 4) 메모리: 먼 쪽의 선명한 타일 해제, 종류별 상한 유지
    for (const page of this.cache.pages()) {
      // 쪽을 넘기는 배치는 DOM 범위(지금 ± 이웃)에 이미 미리 받기가 들어 있으므로 그 밖은 바로 해제합니다.
      const keep = this.paged ? 0 : SHARP_KEEP_PAGES;
      if (page < first - keep || page > last + keep) {
        this.cache.deleteWhere(page, (entry) => entry.kind === 'tile');
      }
    }
    this.cache.evictToBudget('tile', TILE_CACHE_MAX_PIXELS, pinnedTiles);
    this.cache.evictToBudget('preview', PREVIEW_CACHE_MAX_PIXELS, pinnedPreviews);

    this.ensurePageInfos(first, last);
  }

  /** 이전 배율·세대의 그림을 지웁니다. 미리보기는 현재 세대 미리보기가 있을 때만 부릅니다. */
  private dropStale(page: number, generation: string, currentScaleKey: string): void {
    this.cache.deleteWhere(page, (entry) =>
      entry.kind === 'tile'
        ? entry.generation !== generation || entry.scaleKey !== currentScaleKey
        : entry.generation !== generation,
    );
  }

  /** 쪽 안 캔버스의 층(미리보기 < 이전 그림 < 현재 그림)과 부모를 맞춥니다. */
  private syncLayers(page: number, host: HTMLElement, generation: string, currentScaleKey: string): void {
    for (const entry of this.cache.forPage(page)) {
      const canvas = entry.surface;
      const layer =
        entry.kind === 'preview'
          ? 'preview'
          : entry.generation === generation && entry.scaleKey === currentScaleKey
            ? 'current'
            : 'stale';
      if (canvas.dataset['layer'] !== layer) canvas.dataset['layer'] = layer;
      if (canvas.parentNode !== host) host.appendChild(canvas);
    }
  }

  /**
   * 렌더 결과를 캔버스로 만들어 보관하고, 쪽이 DOM 에 있으면 바로 붙입니다.
   * 그사이 무효화됐거나(세대가 다름) 배율이 바뀐 타일은 버립니다. 취소가 늦어 온 결과라도 쓸 수 있으면 씁니다.
   */
  private handleRenderResult(job: RenderJob<TileMeta>, bitmap: Bitmap): void {
    const meta = job.meta;
    // 숨은 탭은 메모리를 다시 잡지 않도록 늦게 온 결과도 버립니다.
    if (!this.el || this.suspendedScroll || meta.generation !== this.generationOf(meta.page)) return;
    if (meta.kind === 'tile' && meta.scaleKey !== scaleKey(this.layout.zoom * this.layout.dpr)) return;
    if (this.cache.has(job.key)) return;
    const canvas = bitmapToCanvas(bitmap);
    if (!canvas) return;
    placeCanvas(canvas, meta.fraction);
    canvas.dataset['layer'] = meta.kind === 'preview' ? 'preview' : 'current';
    this.cache.add({
      key: job.key,
      kind: meta.kind,
      page: meta.page,
      generation: meta.generation,
      scaleKey: meta.scaleKey,
      pixels: bitmap.width * bitmap.height,
      surface: canvas,
      fraction: meta.fraction,
    });
    if (meta.kind === 'preview') {
      this.cache.deleteWhere(meta.page, (entry) => entry.kind === 'preview' && entry.generation !== meta.generation);
    }
    this.hosts.get(meta.page)?.appendChild(canvas);
    this.scheduleUpdate();
  }

  // ───────────── 쪽 정보 ─────────────

  /** 오버레이·링크 층을 그리거나 검색 강조가 있는 쪽의 정보를 받아 둡니다. */
  private ensurePageInfos(first: number, last: number): void {
    const everyPage = this.overlayEnabled || this.linksEnabled;
    if (!everyPage && this.hitsByPage.size === 0) return;
    for (let page = first; page <= last; page += 1) {
      if (everyPage || this.hitsByPage.has(page)) void this.loadPageInfo(page);
    }
  }

  /** 쪽 정보를 한 번만 받아 캐시합니다. 실패한 쪽은 다시 묻지 않습니다. */
  private loadPageInfo(page: number): Promise<PageInfo | null> {
    const cached = this.pageInfos.get(page);
    if (cached) return Promise.resolve(cached);
    const existing = this.pageInfoRequests.get(page);
    if (existing) return existing;
    if (this.pageInfoFailed.has(page)) return Promise.resolve(null);

    const sizes = this.tab.pageSizes;
    const request = this.backend.pageInfo(this.tab.doc.docId, page).then(
      (info) => {
        if (this.tab.pageSizes !== sizes) return null;
        this.pageInfos.set(page, info);
        this.viewInfos.set(page, withViewRotation(info, this.options.viewRotation));
        this.queuePageInfoFlush();
        return info;
      },
      (error: unknown) => {
        if (this.tab.pageSizes === sizes) this.pageInfoFailed.add(page);
        console.warn(`[viewer] ${page + 1}쪽 정보를 받지 못했습니다`, error);
        return null;
      },
    );
    this.pageInfoRequests.set(page, request);
    void request.finally(() => {
      if (this.pageInfoRequests.get(page) === request) this.pageInfoRequests.delete(page);
    });
    return request;
  }

  /** 여러 쪽 정보가 한꺼번에 와도 스냅샷은 한 번만 새로 만듭니다. 스냅샷에는 유효 쪽 정보(보기 회전 반영)를 넣습니다. */
  private queuePageInfoFlush(): void {
    if (this.pageInfoFlushQueued) return;
    this.pageInfoFlushQueued = true;
    queueMicrotask(() => {
      this.pageInfoFlushQueued = false;
      this.snapshot = { ...this.snapshot, pageInfos: new Map(this.viewInfos) };
      this.emit();
    });
  }
}
