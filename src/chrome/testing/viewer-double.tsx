// `src/viewer` 계약을 만족하는 시험용 대역입니다. 제품 코드는 이 파일을 가져오지 않습니다.
// - 단위 테스트: `vi.mock('../viewer', () => import('../chrome/testing/viewer-double'))` 로 끼웁니다.
// - 화면 확인: 실제 뷰어가 준비되기 전, 프로젝트 밖 Vite 설정에서 `src/viewer` 대신 연결해 씁니다.
// 계산만 하는 공개 함수(여백 잘라 보기의 상자 계획·회전)는 실제 구현을 그대로 내보냅니다. 내용 상자 계산기
// (`runCropDetection`)는 백엔드를 부르므로 내보내지 않고, 필요한 시험이 직접 끼웁니다.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { PdfRect, SavedView, SearchHit, ZoomMode } from '../../ipc';
import type { NavKey, ViewerHandle, ViewerProps, ViewerState } from '../../viewer/contract';
import { getActivePane, useActivePane, type ViewerPane } from '../../viewer/panes';

export { CROP_VERSION, boxForPage, cropsNothing, expandCropInsets, unifyCropBoxes, usableCrop } from '../../viewer/crop-plan';
export { rotateInsets } from '../../viewer/layout';

const handles = { primary: new Map<string, ViewerHandle>(), reference: new Map<string, ViewerHandle>() };
const states = { primary: new Map<string, ViewerState>(), reference: new Map<string, ViewerState>() };
const listeners = new Set<() => void>();

/** 상태 구독자에게 변경을 알립니다. */
function emit(): void {
  for (const listener of listeners) listener();
}

/** `useSyncExternalStore` 용 구독 함수입니다. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 계약: 명령 핸들을 돌려줍니다. */
export function getViewer(tabId: string, pane = getActivePane(tabId)): ViewerHandle | null {
  return handles[pane].get(tabId) ?? null;
}

/** 계약: 지금 뷰어 상태를 돌려줍니다. */
export function getViewerState(tabId: string, pane = getActivePane(tabId)): ViewerState | null {
  return states[pane].get(tabId) ?? null;
}

/** 계약: 뷰어 상태를 구독합니다. */
export function useViewerState(tabId: string, pane?: ViewerPane): ViewerState | null {
  const active = useActivePane(tabId);
  return useSyncExternalStore(subscribe, () => getViewerState(tabId, pane ?? active));
}

/** 테스트에서 탭의 핸들을 직접 등록합니다. */
export function installViewerHandle(tabId: string, handle: ViewerHandle, pane: ViewerPane = 'primary'): void {
  handles[pane].set(tabId, handle);
}

/** 테스트에서 탭의 상태를 직접 바꿉니다. */
export function setViewerStateForTest(tabId: string, state: ViewerState | null, pane: ViewerPane = 'primary'): void {
  if (state) states[pane].set(tabId, state);
  else states[pane].delete(tabId);
  emit();
}

/** 등록한 핸들·상태를 모두 지웁니다. */
export function resetViewerDouble(): void {
  for (const pane of ['primary', 'reference'] as const) {
    handles[pane].clear();
    states[pane].clear();
  }
  emit();
}

/** 호출 기록을 남기는 핸들입니다. */
export interface RecordingHandle extends ViewerHandle {
  calls: Array<{ method: keyof ViewerHandle; args: unknown[] }>;
  /** `getSavedView` 가 돌려줄 값입니다. */
  view: SavedView;
  /** `navigateByKey` 가 돌려줄 값입니다(처리했는지). 기본 true 입니다. */
  navigateResult: boolean;
}

/** 호출을 기록만 하는 핸들을 만듭니다. */
export function createRecordingHandle(view: SavedView = defaultView()): RecordingHandle {
  const handle: RecordingHandle = {
    calls: [],
    view,
    navigateResult: true,
    goToPage: (...args) => void handle.calls.push({ method: 'goToPage', args }),
    setZoom: (...args) => void handle.calls.push({ method: 'setZoom', args }),
    setZoomMode: (...args) => void handle.calls.push({ method: 'setZoomMode', args }),
    zoomIn: () => void handle.calls.push({ method: 'zoomIn', args: [] }),
    zoomOut: () => void handle.calls.push({ method: 'zoomOut', args: [] }),
    nextPage: () => void handle.calls.push({ method: 'nextPage', args: [] }),
    prevPage: () => void handle.calls.push({ method: 'prevPage', args: [] }),
    navigateByKey: (...args) => {
      handle.calls.push({ method: 'navigateByKey', args });
      return handle.navigateResult;
    },
    focus: () => void handle.calls.push({ method: 'focus', args: [] }),
    getSavedView: () => {
      handle.calls.push({ method: 'getSavedView', args: [] });
      return handle.view;
    },
    restoreView: (...args) => void handle.calls.push({ method: 'restoreView', args }),
    setSearchHits: (...args) => void handle.calls.push({ method: 'setSearchHits', args }),
    invalidate: (...args) => void handle.calls.push({ method: 'invalidate', args }),
  };
  return handle;
}

/** 기본 보기 상태(첫 쪽, 폭 맞춤)입니다. */
function defaultView(): SavedView {
  return { page: 0, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 };
}

const PAGE_GAP = 12;
const SIDE_PADDING = 24;

/**
 * 화면 확인용 간이 뷰어입니다. 쪽을 단색 상자로 세로로 늘어놓고 스크롤 위치로 현재 쪽을 계산합니다.
 * 실제 렌더링은 하지 않습니다.
 */
export function Viewer({ tab, initialView, layoutMode = 'continuous', pane = 'primary' }: ViewerProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [zoomMode, setZoomModeState] = useState<ZoomMode>(initialView?.zoomMode ?? 'fit-width');
  const [customZoom, setCustomZoom] = useState(initialView?.zoom ?? 1);
  const [search, setSearch] = useState<{ hits: SearchHit[]; active: number | null }>({ hits: [], active: null });
  const lastView = useRef<SavedView>(initialView ?? defaultView());

  const maxWidth = Math.max(1, ...tab.pageSizes.map((size) => size.width));
  const maxHeight = Math.max(1, ...tab.pageSizes.map((size) => size.height));
  const fitWidth = width > 0 ? (width - SIDE_PADDING * 2) / maxWidth : 1;
  const fitPage = width > 0 ? Math.min(fitWidth, ((scrollRef.current?.clientHeight ?? 600) - PAGE_GAP * 2) / maxHeight) : 1;
  const zoom = zoomMode === 'fit-width' ? fitWidth : zoomMode === 'fit-page' ? fitPage : customZoom;

  const offsets: number[] = [];
  let y = PAGE_GAP;
  for (const size of tab.pageSizes) {
    offsets.push(y);
    y += size.height * zoom + PAGE_GAP;
  }
  const latest = useRef({ offsets, zoom, zoomMode, layoutMode });
  latest.current = { offsets, zoom, zoomMode, layoutMode };

  /** 스크롤 위치에서 현재 쪽과 보기 상태를 계산해 알립니다. */
  const publish = () => {
    const element = scrollRef.current;
    if (!element || element.clientHeight === 0) return;
    const { offsets: tops, zoom: z, zoomMode: mode, layoutMode: layout } = latest.current;
    const center = element.scrollTop + element.clientHeight / 2;
    let page = 0;
    while (page + 1 < tops.length && (tops[page + 1] ?? Infinity) <= center) page += 1;
    const pageTop = tops[page] ?? 0;
    const pageHeight = (tab.pageSizes[page]?.height ?? 1) * z;
    lastView.current = {
      page,
      pageOffset: Math.min(1, Math.max(0, (element.scrollTop - pageTop) / pageHeight)),
      zoomMode: mode,
      zoom: z,
    };
    states[pane].set(tab.id, { page, pageCount: tab.doc.pageCount, zoom: z, zoomMode: mode, layoutMode: layout });
    emit();
  };

  /** 쪽(과 영역)이 보이도록 스크롤합니다. */
  const scrollToPage = (page: number, rect?: PdfRect) => {
    const element = scrollRef.current;
    if (!element) return;
    const { offsets: tops, zoom: z } = latest.current;
    const size = tab.pageSizes[page];
    const rectTop = rect && size ? (size.height - rect.top) * z - 40 : 0;
    element.scrollTop = (tops[page] ?? 0) + Math.max(0, rectTop) - PAGE_GAP;
    publish();
  };

  /** 간이 탐색 키입니다. 앞으로 가는 키는 다음 쪽, 뒤로 가는 키는 이전 쪽, Home/End 는 처음·끝 쪽입니다. */
  const navigateDouble = (key: NavKey, shift: boolean): boolean => {
    const last = tab.doc.pageCount - 1;
    const page = lastView.current.page;
    const forward = key === 'ArrowRight' || key === 'ArrowDown' || key === 'PageDown' || (key === ' ' && !shift);
    if (key === 'Home') scrollToPage(0);
    else if (key === 'End') scrollToPage(last);
    else if (forward) scrollToPage(Math.min(last, page + 1));
    else scrollToPage(Math.max(0, page - 1));
    return true;
  };

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      // 숨김(display:none) 중에는 0 이 되므로 마지막 크기를 유지합니다.
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 처음 크기를 알게 되면 저장된 위치로 이동합니다.
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (width === 0 || restored.current) return;
    restored.current = true;
    const view = lastView.current;
    const element = scrollRef.current;
    if (element) {
      const pageHeight = (tab.pageSizes[view.page]?.height ?? 0) * zoom;
      element.scrollTop = (offsets[view.page] ?? 0) + view.pageOffset * pageHeight;
    }
    publish();
  });

  useEffect(() => {
    const handle: ViewerHandle = {
      goToPage: (page, rect) => scrollToPage(Math.max(0, Math.min(tab.doc.pageCount - 1, page)), rect),
      setZoom: (value) => {
        setCustomZoom(value);
        setZoomModeState('custom');
      },
      setZoomMode: (mode) => setZoomModeState(mode),
      zoomIn: () => {
        setCustomZoom(Math.min(8, latest.current.zoom * 1.25));
        setZoomModeState('custom');
      },
      zoomOut: () => {
        setCustomZoom(Math.max(0.1, latest.current.zoom / 1.25));
        setZoomModeState('custom');
      },
      nextPage: () => scrollToPage(Math.min(tab.doc.pageCount - 1, lastView.current.page + 1)),
      prevPage: () => scrollToPage(Math.max(0, lastView.current.page - 1)),
      navigateByKey: (key, shift) => navigateDouble(key, shift ?? false),
      focus: () => scrollRef.current?.focus({ preventScroll: true }),
      getSavedView: () => lastView.current,
      restoreView: (view) => scrollToPage(Math.max(0, Math.min(tab.doc.pageCount - 1, view.page))),
      setSearchHits: (hits, active) => setSearch({ hits, active }),
      invalidate: () => {},
    };
    handles[pane].set(tab.id, handle);
    return () => {
      handles[pane].delete(tab.id);
      states[pane].delete(tab.id);
      emit();
    };
    // 핸들은 최신 값을 ref 로 읽으므로 탭이 바뀔 때만 다시 등록합니다.
  }, [tab.id, pane]);

  useEffect(publish, [zoom, zoomMode, layoutMode]);

  return (
    <div
      ref={scrollRef}
      tabIndex={0}
      onScroll={publish}
      data-testid="viewer-double"
      style={{ height: '100%', overflow: 'auto', position: 'relative' }}
    >
      <div style={{ height: y, position: 'relative' }}>
        {tab.pageSizes.map((size, page) => {
          const top = offsets[page] ?? 0;
          const pageHits = search.hits.filter((hit) => hit.page === page);
          return (
            <div
              key={page}
              aria-label={`${page + 1}쪽`}
              style={{
                position: 'absolute',
                top,
                left: '50%',
                width: size.width * zoom,
                height: size.height * zoom,
                transform: 'translateX(-50%)',
                background: `hsl(${(page * 47) % 360} 40% 92%)`,
                color: '#333',
                boxShadow: '0 1px 3px rgb(0 0 0 / 20%)',
                display: 'grid',
                placeItems: 'center',
                fontSize: 24 * zoom,
              }}
            >
              {page + 1}
              {pageHits.map((hit, index) =>
                hit.rects.map((rect, rectIndex) => (
                  <span
                    key={`${index}-${rectIndex}`}
                    style={{
                      position: 'absolute',
                      left: rect.left * zoom,
                      top: (size.height - rect.top) * zoom,
                      width: (rect.right - rect.left) * zoom,
                      height: (rect.top - rect.bottom) * zoom,
                      background:
                        search.active !== null && search.hits[search.active] === hit
                          ? 'rgb(255 140 0 / 60%)'
                          : 'rgb(255 220 0 / 50%)',
                    }}
                  />
                )),
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
