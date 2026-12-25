// 쪽 썸네일 패널입니다.
// - 가상화: 보이는 범위(+여유 몇 칸)만 DOM 에 그리고, 그 칸만 `renderThumbnail` 을 요청합니다.
// - 칸이 화면에서 사라지면 시작 전 요청을 취소합니다(빠른 스크롤에서 요청이 쌓이지 않도록).
// - 현재 쪽을 강조하고, 현재 쪽이 바뀌면 목록도 따라 스크롤합니다.
// - 키보드: 목록에 포커스를 두고 ↑/↓·PageUp/PageDown·Home/End 로 쪽을 옮깁니다(aria-activedescendant).
//   ←/→·Space 는 목록이 쓰지 않아 전역 쪽 넘김 키가 받습니다. 빈 곳·스크롤 막대를 눌러 포커스만 남았으면 화살표류도 넘깁니다.
// - 쪽 편집 뒤(docId 그대로, 새 쪽 크기 배열)에는 판 번호가 바뀌어 모든 칸을 새로 받습니다.
// - 칸을 눌러 이동하면 이동 기록(뒤로·앞으로)에 남깁니다. 방향키 이동은 쪽 넘김과 같아 남기지 않습니다.
// - 쪽 번호는 책 쪽 번호 맞춤을 따릅니다.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { getBackend, type Bitmap } from '../ipc';
import { jumpTo, useBookmarkStore, useDocView, type DocTab } from '../store';
import { useViewerState } from '../viewer';
import {
  computeThumbnailLayout,
  scrollTopToReveal,
  thumbnailRequestSize,
  visibleThumbnailRange,
  type ThumbnailMetrics,
} from './thumbnail-layout';
import { focusDocumentAfterPointer, listMayHandleKey } from './focus-document';
import { BookmarkIcon } from './icons';
import { pageLabel, pageLabelText } from './page-labels';
import { ThumbnailAbortError, pageSizesRevision, thumbnailKey, thumbnailLoader as loader } from './thumbnail-loader';

const PADDING = 12;
const LABEL_HEIGHT = 20;
const GAP = 10;
const MAX_THUMB_WIDTH = 180;
const MIN_THUMB_WIDTH = 60;
const OVERSCAN = 3;

/** 썸네일 칸의 DOM id 입니다. */
function optionId(tabId: string, page: number): string {
  return `thumb-${tabId}-${page}`;
}

/** 썸네일 패널입니다. */
export function ThumbnailPanel({ tab }: { tab: DocTab }) {
  const viewerState = useViewerState(tab.id);
  const bookmarkList = useBookmarkStore((state) => state.tabs.get(tab.id)?.list);
  const bookmarked = useMemo(() => new Set((bookmarkList ?? []).map((bookmark) => bookmark.page)), [bookmarkList]);
  const currentPage = viewerState?.page ?? 0;
  const bookPageStart = useDocView(tab.id).bookPageStart;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [scrollTop, setScrollTop] = useState(0);
  const frame = useRef(0);

  // 패널 크기(사이드바 너비 조절 포함)를 따라갑니다.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const thumbWidth = Math.round(Math.min(MAX_THUMB_WIDTH, Math.max(MIN_THUMB_WIDTH, viewport.width - PADDING * 2)));
  const layout = useMemo(() => {
    const metrics: ThumbnailMetrics = { thumbWidth, labelHeight: LABEL_HEIGHT, gap: GAP, padding: PADDING };
    return computeThumbnailLayout(tab.pageSizes, metrics);
  }, [tab.pageSizes, thumbWidth]);
  const range = visibleThumbnailRange(layout, scrollTop, viewport.height, OVERSCAN);

  // 현재 쪽이 바뀌면 그 칸이 보이도록 목록을 스크롤합니다(이미 보이면 그대로).
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || element.clientHeight === 0) return;
    const target = scrollTopToReveal(layout, currentPage, element.scrollTop, element.clientHeight);
    if (target !== null) {
      element.scrollTop = target;
      setScrollTop(element.scrollTop);
    }
  }, [currentPage, layout]);

  /** 스크롤 위치를 한 프레임에 한 번만 반영합니다. */
  const onScroll = () => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      if (scrollRef.current) setScrollTop(scrollRef.current.scrollTop);
    });
  };

  // memo 한 칸이 다시 그려지지 않도록 함수 정체성을 유지합니다.
  const pageCount = tab.doc.pageCount;
  const revision = pageSizesRevision(tab.pageSizes);
  /** 쪽으로 갑니다. `record` 가 true 면 이동 기록에 남깁니다(이웃 쪽이면 기록 쪽에서 뺌). */
  const goTo = useCallback(
    (page: number, record: boolean) => jumpTo(tab.id, Math.min(pageCount - 1, Math.max(0, page)), undefined, { record }),
    [tab.id, pageCount],
  );
  /** 칸을 눌러 그 쪽으로 갑니다. 포인터로 눌렀으면 포커스를 문서로 돌려줍니다(키보드로 목록을 다루는 중이면 목록에 둠). */
  const select = useCallback(
    (page: number, event: { detail: number }) => {
      goTo(page, true);
      focusDocumentAfterPointer(event, tab.id);
    },
    [goTo, tab.id],
  );

  /** 목록의 키보드 조작입니다. 포인터로 눌러 포커스만 남았으면 화살표류를 전역 쪽 넘김 키에 넘깁니다(`listMayHandleKey`). */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!listMayHandleKey(event)) return;
    const pageStep = Math.max(1, range.end - range.start - OVERSCAN * 2 - 1);
    const delta: Record<string, number> = {
      ArrowDown: 1,
      ArrowUp: -1,
      PageDown: pageStep,
      PageUp: -pageStep,
    };
    let target: number | null = event.key in delta ? currentPage + (delta[event.key] ?? 0) : null;
    if (event.key === 'Home') target = 0;
    if (event.key === 'End') target = tab.doc.pageCount - 1;
    if (target === null) return;
    event.preventDefault();
    goTo(target, false);
  };

  const items: number[] = [];
  for (let page = range.start; page < range.end; page += 1) items.push(page);
  const activeRendered = currentPage >= range.start && currentPage < range.end;
  const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;

  return (
    <div
      ref={scrollRef}
      className="thumbs"
      role="listbox"
      aria-label="쪽 썸네일"
      // 이 목록이 스스로 쓰는 키입니다(onKeyDown). 키보드로 들어온 동안 전역 쪽 넘김 키가 이 키를 받지 않습니다(`nav-keys.ts`).
      data-nav-keys="ArrowUp ArrowDown PageUp PageDown Home End"
      tabIndex={0}
      aria-activedescendant={activeRendered ? optionId(tab.id, currentPage) : undefined}
      onScroll={onScroll}
      onKeyDown={onKeyDown}
    >
      <div className="thumbs__canvas" style={{ height: layout.totalHeight }}>
        {items.map((page) => {
          const imageHeight = layout.imageHeights[page] ?? 0;
          return (
            <ThumbnailItem
              key={page}
              id={optionId(tab.id, page)}
              docId={tab.doc.docId}
              revision={revision}
              page={page}
              pageCount={tab.doc.pageCount}
              top={layout.tops[page] ?? 0}
              width={thumbWidth}
              imageHeight={imageHeight}
              requestSize={thumbnailRequestSize(Math.max(thumbWidth, imageHeight), dpr)}
              selected={page === currentPage}
              bookmarked={bookmarked.has(page)}
              bookPageStart={bookPageStart}
              onSelect={select}
            />
          );
        })}
      </div>
    </div>
  );
}

interface ThumbnailItemProps {
  id: string;
  docId: number;
  /** 쪽 크기 배열의 판 번호입니다(쪽 편집 뒤 바뀜). */
  revision: number;
  page: number;
  pageCount: number;
  top: number;
  width: number;
  imageHeight: number;
  requestSize: number;
  selected: boolean;
  /** 이 쪽에 책갈피가 있으면 true 입니다. */
  bookmarked: boolean;
  /** 책 쪽 번호 맞춤입니다(칸 아래 쪽 번호). */
  bookPageStart: number | null;
  /** 칸을 눌렀을 때입니다. `event.detail` 로 포인터·키보드를 구분합니다. */
  onSelect: (page: number, event: { detail: number }) => void;
}

/** 썸네일 칸 하나입니다. 스크롤로 칸이 바뀔 때 다른 칸은 다시 그리지 않도록 memo 합니다. */
const ThumbnailItem = memo(function ThumbnailItem(props: ThumbnailItemProps) {
  const { id, docId, revision, page, pageCount, top, width, imageHeight, requestSize, selected, bookmarked, bookPageStart, onSelect } =
    props;
  const label = pageLabelText(page, bookPageStart);
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      aria-setsize={pageCount}
      aria-posinset={page + 1}
      aria-label={bookmarked ? `${label}, 책갈피` : label}
      className="thumb"
      style={{ transform: `translateY(${top}px)`, width }}
      onClick={(event) => onSelect(page, event)}
    >
      <ThumbnailImage docId={docId} revision={revision} page={page} size={requestSize} width={width} height={imageHeight} />
      {bookmarked ? (
        <span className="thumb__bookmark" aria-hidden="true">
          <BookmarkIcon filled width={12} height={12} />
        </span>
      ) : null}
      <span className="thumb__label" aria-hidden="true">
        {pageLabel(page, bookPageStart)}
      </span>
    </div>
  );
});

/** 썸네일 그림입니다. 마운트되면 대기열에 요청하고, 사라지면 시작 전 요청을 취소합니다. */
function ThumbnailImage({
  docId,
  revision,
  page,
  size,
  width,
  height,
}: {
  docId: number;
  revision: number;
  page: number;
  size: number;
  width: number;
  height: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    const key = thumbnailKey(docId, revision, page, size);
    const cached = loader.peek(key);
    if (cached) {
      draw(canvasRef.current, cached);
      setState('ready');
      return;
    }
    setState('loading');
    const controller = new AbortController();
    loader
      .get(key, () => getBackend().renderThumbnail(docId, page, size), controller.signal)
      .then((bitmap) => {
        if (controller.signal.aborted) return;
        draw(canvasRef.current, bitmap);
        setState('ready');
      })
      .catch((error: unknown) => {
        if (error instanceof ThumbnailAbortError || controller.signal.aborted) return;
        console.warn(`썸네일을 그리지 못했습니다(${page + 1}쪽)`, error);
        setState('error');
      });
    return () => controller.abort();
  }, [docId, revision, page, size]);

  return (
    <div className="thumb__frame" data-state={state} style={{ width, height }}>
      <canvas ref={canvasRef} className="thumb__image" aria-hidden="true" />
    </div>
  );
}

/** 비트맵을 캔버스에 그립니다. 캔버스 화소 크기는 비트맵에 맞추고, 화면 크기는 CSS 가 정합니다. */
function draw(canvas: HTMLCanvasElement | null, bitmap: Bitmap): void {
  if (!canvas || bitmap.width === 0 || bitmap.height === 0) return;
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  // IPC 로 받은 버퍼는 일반 ArrayBuffer 입니다(SharedArrayBuffer 아님).
  const image = new ImageData(bitmap.rgba as Uint8ClampedArray<ArrayBuffer>, bitmap.width, bitmap.height);
  canvas.getContext('2d')?.putImageData(image, 0, 0);
}
