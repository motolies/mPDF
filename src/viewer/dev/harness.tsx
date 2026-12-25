// 뷰어 확인용 개발 하니스입니다(`pnpm dev` 후 /src/viewer/dev/harness.html). 제품 빌드에는 들어가지 않습니다.
// 목 백엔드를 감싸 쪽 크기를 섞고, 렌더 요청을 기록해 자동 점검(헤드리스 브라우저)에서 읽을 수 있게 합니다.
import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

// 하니스는 토큰·기본 요소만 씁니다. @import 묶음은 개발 서버가 다시 만들지 않는 경우가 있어 파일을 직접 가져옵니다.
import '../../styles/tokens.css';
import '../../styles/global.css';
// 종이색(night)에서 형광펜 혼합을 확인하려고 주석 오버레이의 곱하기 층 스타일을 가져옵니다(읽기만 함).
import '../../annot/annot.css';
import {
  setBackend,
  type Backend,
  type PageInfo,
  type PageInsets,
  type PageLink,
  type PageSize,
  type SavedView,
  type SearchHit,
  type TileRequest,
  type ViewRotation,
} from '../../ipc';
import { createMockBackend } from '../../ipc/mock';
import { createPageTransform } from '../../lib/coords';
import type { DocTab } from '../../store/contract';
import type { PageLayoutMode, PageOverlayContext, ViewerOptions } from '../contract';
import { getViewer, useViewerState, Viewer } from '../index';
import { viewerDebugStats } from '../registry';

// `?pages=1000` 처럼 쪽 수를 바꿔 큰 문서를 흉내 낼 수 있습니다(기본 40쪽, 목 백엔드와 같음).
const PARAMS = new URLSearchParams(location.search);
const PAGE_COUNT = Math.max(1, Number(PARAMS.get('pages')) || 40);
const TAB_ID = 'harness-tab';
const LAYOUTS: readonly PageLayoutMode[] = ['continuous', 'single', 'spread'];

/** URL 의 `?rotate=` 값입니다(90·180·270 이 아니면 0). */
function initialRotation(): ViewRotation {
  const value = Number(PARAMS.get('rotate'));
  return value === 90 || value === 180 || value === 270 ? value : 0;
}

/** 모든 쪽의 네 변을 `fraction` 만큼 자르는 여백 잘라 보기 배열입니다(0 이하·수가 아니면 null). */
function cropArray(fraction: number | null): PageInsets[] | null {
  if (fraction === null || !Number.isFinite(fraction) || fraction <= 0) return null;
  const value = Math.min(fraction, 0.25);
  const insets: PageInsets = { left: value, top: value, right: value, bottom: value };
  return Array.from({ length: Math.max(PAGE_COUNT, harnessSizes.length) }, () => insets);
}

/**
 * URL 의 `?paper=night&sensitivity=high&anim=0&snap=0&cover=0&pan=1&rotate=90&crop=0.1&magnifier=1` 로 처음 옵션을 정합니다.
 * `crop` 은 모든 쪽의 네 변에 같은 비율(0~0.25)을 씁니다.
 */
function initialOptions(): ViewerOptions {
  const paper = PARAMS.get('paper');
  const sensitivity = PARAMS.get('sensitivity');
  const crop = PARAMS.get('crop');
  return {
    paperTone: paper === 'sepia' || paper === 'night' ? paper : 'none',
    turnSensitivity: sensitivity === 'low' || sensitivity === 'high' ? sensitivity : 'normal',
    pageTurnAnimation: PARAMS.get('anim') !== '0',
    snapToFit: PARAMS.get('snap') !== '0',
    spreadCoverAlone: PARAMS.get('cover') !== '0',
    dragToPan: PARAMS.get('pan') === '1',
    viewRotation: initialRotation(),
    cropInsets: cropArray(crop === null ? null : Number(crop)),
    magnifier: PARAMS.get('magnifier') === '1',
  };
}

/** 하니스 문서의 쪽 크기입니다. 쪽 편집(삭제·회전·순서 변경) 흉내로 바뀝니다. 목 백엔드의 쪽 정보도 이 값을 씁니다. */
let harnessSizes: PageSize[] = Array.from({ length: PAGE_COUNT }, (_, page) => sizeOf(page));

/** 하니스가 기록하는 렌더 통계와 눌린 링크입니다. */
interface HarnessLog {
  requests: TileRequest[];
  cancelled: number[];
  inFlight: number;
  peakInFlight: number;
  /** `?links=1` 에서 눌린 링크입니다. */
  links: Array<{ page: number; link: PageLink }>;
}

declare global {
  interface Window {
    __harness?: {
      log: HarnessLog;
      viewer: () => ReturnType<typeof getViewer>;
      stats: () => ReturnType<typeof viewerDebugStats>;
      reset: () => void;
      setHits: (on: boolean, active?: number) => void;
      setOverlay: (on: boolean) => void;
      remount: (view: SavedView | null) => void;
      setLayout: (mode: PageLayoutMode) => void;
      setOptions: (options: Partial<ViewerOptions>) => void;
      /** 모든 쪽의 네 변을 같은 비율로 잘라 봅니다. null·0 이면 자르지 않습니다. */
      setCrop: (fraction: number | null) => void;
      /** 쪽 편집 흉내입니다. 새 쪽 크기 배열로 같은 탭(docId 그대로)의 `pageSizes` 를 바꿉니다. */
      editPages: (sizes: PageSize[]) => void;
      sizes: () => PageSize[];
    };
  }
}

/** 쪽마다 크기가 다르게(0쪽 큰 표지, 7쪽마다 가로) 정합니다. */
function sizeOf(page: number): PageSize {
  if (page === 0) return { width: 700, height: 980 };
  if (page % 7 === 3) return { width: 842, height: 595 };
  return { width: 595, height: 842 };
}

/** 링크 예시입니다. 쪽마다 위쪽에 다음 쪽으로 가는 링크, 아래쪽에 바깥 주소 링크가 있습니다(PDF 좌표). */
function sampleLinks(page: number): PageLink[] {
  const size = harnessSizes[page] ?? sizeOf(page);
  const links: PageLink[] = [
    { rect: { left: 72, bottom: 40, right: 260, top: 60 }, target: { type: 'uri', uri: 'https://example.com/' } },
  ];
  if (page + 1 < harnessSizes.length) {
    links.push({
      rect: { left: 72, bottom: size.height - 60, right: 260, top: size.height - 40 },
      target: { type: 'page', page: page + 1, point: null },
    });
  }
  return links;
}

/** 목 백엔드를 감싸 쪽 크기를 섞고 요청을 기록합니다. */
function createHarnessBackend(log: HarnessLog): Backend {
  const base = createMockBackend();
  return {
    ...base,
    pageSizes: async () => harnessSizes.slice(),
    pageLinks: async (_docId, page) => sampleLinks(page),
    pageInfo: async (_docId, page): Promise<PageInfo> => {
      const size = harnessSizes[page] ?? sizeOf(page);
      const box = { left: 0, bottom: 0, right: size.width, top: size.height };
      return { index: page, size, rotation: 0, mediaBox: box, cropBox: box, hasText: true };
    },
    renderTile: async (request) => {
      log.requests.push(request);
      log.inFlight += 1;
      log.peakInFlight = Math.max(log.peakInFlight, log.inFlight);
      try {
        return await base.renderTile(request);
      } finally {
        log.inFlight -= 1;
      }
    },
    cancelRenders: async (docId, ids) => {
      log.cancelled.push(...ids);
      return base.cancelRenders(docId, ids);
    },
  };
}

/** 검색 결과 예시입니다(목 검색과 같은 자리, 5쪽마다). */
const SAMPLE_HITS: SearchHit[] = Array.from({ length: Math.ceil(PAGE_COUNT / 5) }, (_, i) => ({
  page: i * 5,
  snippet: `예시 ${i}`,
  rects: [
    { left: 72, bottom: 700, right: 200, top: 716 },
    { left: 72, bottom: 680, right: 150, top: 696 },
  ],
}));

/** 오버레이 예시입니다. 검색 강조와 같은 PDF 사각형을 coords 로 바꿔 테두리를 그립니다. */
function renderOverlay(context: PageOverlayContext): ReactNode {
  const { pageInfo, scale, widthPx, heightPx, page } = context;
  if (!pageInfo) return null;
  const transform = createPageTransform(pageInfo, scale);
  const rect = transform.rectToView({ left: 72, bottom: 700, right: 200, top: 716 });
  const highlight = transform.rectToView({ left: 72, bottom: 600, right: 400, top: 640 });
  return (
    <svg
      data-overlay-page={page}
      width={widthPx}
      height={heightPx}
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
    >
      <rect x={rect.x} y={rect.y} width={rect.width} height={rect.height} fill="none" stroke="red" strokeWidth={1} />
      <text x={8} y={16} fontSize={12} fill="red">
        {page + 1}
      </text>
      {/* 형광펜 예시(주석 오버레이와 같은 곱하기 층)입니다. 종이색별 혼합 확인용입니다. */}
      <g className="annot-svg--multiply" data-harness-highlight="">
        <rect
          x={highlight.x}
          y={highlight.y}
          width={highlight.width}
          height={highlight.height}
          fill="#ffd400"
          fillOpacity={0.5}
        />
      </g>
    </svg>
  );
}

/** `?links=1` 에서 눌린 링크를 기록하고, 쪽 링크면 그 쪽으로 옮깁니다(화면이 하는 일의 흉내). */
function onLinkActivate(link: PageLink, page: number): void {
  window.__harness?.log.links.push({ page, link });
  if (link.target.type === 'page') getViewer(TAB_ID)?.goToPage(link.target.page);
}

/** 하니스 화면입니다. 위쪽 단추 줄과 아래 뷰어로 이뤄집니다. */
function Harness({ initialTab }: { initialTab: DocTab }) {
  const state = useViewerState(TAB_ID);
  const [tab, setTab] = useState(initialTab);
  const [options, setOptions] = useState<ViewerOptions>(initialOptions);
  const [overlay, setOverlay] = useState(true);
  const links = PARAMS.get('links') === '1';
  const [pageInput, setPageInput] = useState('1');
  const [mount, setMount] = useState<{ key: number; view: SavedView | null }>({ key: 0, view: null });
  const [layoutMode, setLayoutMode] = useState<PageLayoutMode>(() => {
    const layout = PARAMS.get('layout');
    return layout === 'single' || layout === 'spread' ? layout : 'continuous';
  });

  useEffect(() => {
    window.__harness = {
      ...window.__harness!,
      setOverlay,
      setHits: (on, active = 0) => getViewer(TAB_ID)?.setSearchHits(on ? SAMPLE_HITS : [], on ? active : null),
      remount: (view) => setMount((previous) => ({ key: previous.key + 1, view })),
      setLayout: setLayoutMode,
      // 설정 화면처럼 매번 새 객체를 넘깁니다(값 비교로 바뀐 것만 반영되는지 확인).
      setOptions: (partial) => setOptions((previous) => ({ ...previous, ...partial })),
      setCrop: (fraction) => setOptions((previous) => ({ ...previous, cropInsets: cropArray(fraction) })),
      editPages: (sizes) => {
        harnessSizes = sizes.slice();
        setTab((previous) => ({ ...previous, pageSizes: harnessSizes.slice() }));
      },
      sizes: () => harnessSizes.slice(),
    };
  }, []);

  const viewer = () => getViewer(TAB_ID);
  return (
    <div style={{ display: 'grid', gridTemplateRows: 'auto minmax(0, 1fr)', height: '100%' }}>
      <div style={{ display: 'flex', gap: 8, padding: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button onClick={() => viewer()?.zoomOut()}>−</button>
        <button onClick={() => viewer()?.zoomIn()}>+</button>
        <button onClick={() => viewer()?.setZoomMode('fit-width')}>폭 맞춤</button>
        <button onClick={() => viewer()?.setZoomMode('fit-page')}>쪽 맞춤</button>
        <button onClick={() => viewer()?.setZoom(1)}>100%</button>
        <input
          aria-label="쪽 번호"
          value={pageInput}
          size={4}
          onChange={(event) => setPageInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') viewer()?.goToPage(Number(pageInput) - 1);
          }}
        />
        <button onClick={() => window.__harness?.setHits(true, 2)}>검색 강조</button>
        <button onClick={() => viewer()?.goToPage(SAMPLE_HITS[6]!.page, SAMPLE_HITS[6]!.rects[0])}>31쪽 결과로</button>
        <button onClick={() => setOverlay((on) => !on)}>오버레이 {overlay ? '끄기' : '켜기'}</button>
        <button onClick={() => viewer()?.invalidate()}>다시 그리기</button>
        <button
          onClick={() => setLayoutMode((mode) => LAYOUTS[(LAYOUTS.indexOf(mode) + 1) % LAYOUTS.length]!)}
        >
          배치: {layoutMode}
        </button>
        <button
          onClick={() =>
            setOptions((previous) => ({
              ...previous,
              paperTone: previous.paperTone === 'none' ? 'sepia' : previous.paperTone === 'sepia' ? 'night' : 'none',
            }))
          }
        >
          종이: {options.paperTone}
        </button>
        <button onClick={() => window.__harness?.editPages(harnessSizes.slice(0, Math.max(1, harnessSizes.length - 5)))}>
          끝 5쪽 삭제
        </button>
        <button onClick={() => viewer()?.prevPage()}>이전</button>
        <button onClick={() => viewer()?.nextPage()}>다음</button>
        <button onClick={() => setOptions((previous) => ({ ...previous, dragToPan: !previous.dragToPan }))}>
          손 도구: {options.dragToPan ? '켬' : '끔'}
        </button>
        <button
          onClick={() =>
            setOptions((previous) => ({
              ...previous,
              viewRotation: ((((previous.viewRotation ?? 0) + 90) % 360) as ViewRotation),
            }))
          }
        >
          회전: {options.viewRotation ?? 0}°
        </button>
        <button
          onClick={() =>
            setOptions((previous) => ({ ...previous, cropInsets: previous.cropInsets ? null : cropArray(0.1) }))
          }
        >
          잘라 보기: {options.cropInsets ? '켬' : '끔'}
        </button>
        <button onClick={() => setOptions((previous) => ({ ...previous, magnifier: !previous.magnifier }))}>
          돋보기: {options.magnifier ? '켬' : '끔'}
        </button>
        {/* 앱이 마우스 조작 뒤 문서로 포커스를 돌려주는 흉내입니다(테두리가 생기지 않아야 함). */}
        <button onClick={() => viewer()?.focus()}>문서로 포커스</button>
        <output data-testid="state">
          {state
            ? `${state.page + 1}/${state.pageCount}쪽 · ${Math.round(state.zoom * 100)}% · ${state.zoomMode} · ${state.layoutMode}`
            : '—'}
        </output>
      </div>
      <Viewer
        key={mount.key}
        tab={tab}
        initialView={mount.view}
        layoutMode={layoutMode}
        options={options}
        renderPageOverlay={overlay ? renderOverlay : undefined}
        onLinkActivate={links ? onLinkActivate : undefined}
      />
    </div>
  );
}

/** 목 문서를 열어 탭을 만든 뒤 하니스를 띄웁니다. */
async function start(): Promise<void> {
  const log: HarnessLog = { requests: [], cancelled: [], inFlight: 0, peakInFlight: 0, links: [] };
  const backend = createHarnessBackend(log);
  setBackend(backend);
  const doc = await backend.openDocument('/mock/하니스.pdf');
  const tab: DocTab = {
    id: TAB_ID,
    doc,
    title: '하니스.pdf',
    pageSizes: await backend.pageSizes(doc.docId),
    dirty: false,
  };
  window.__harness = {
    log,
    viewer: () => getViewer(TAB_ID),
    stats: () => viewerDebugStats(TAB_ID),
    reset: () => {
      log.requests.length = 0;
      log.cancelled.length = 0;
      log.links.length = 0;
      log.peakInFlight = log.inFlight;
    },
    setHits: () => {},
    setOverlay: () => {},
    remount: () => {},
    setLayout: () => {},
    setOptions: () => {},
    setCrop: () => {},
    editPages: () => {},
    sizes: () => harnessSizes.slice(),
  };
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Harness initialTab={tab} />
    </StrictMode>,
  );
}

void start();
