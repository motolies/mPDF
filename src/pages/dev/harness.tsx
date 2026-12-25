// 쪽 개요·쪽 작업 확인용 개발 하니스입니다(전용 포트로 띄운 뒤 /src/pages/dev/harness.html). 제품 빌드에는 들어가지 않습니다.
// 목 백엔드를 감싸 쪽 편집을 실제처럼 흉내 냅니다: 적용하면 쪽 순서·회전이 바뀌고, 썸네일에 원래 쪽 번호와 방향이 그려집니다.
// 끼운 빈 쪽은 적용 뒤 흰 쪽(원래 쪽 번호 -1)이 됩니다. 마지막 적용 요청(`applyPageEdits` 에 받은 값)은 위쪽 줄과
// `window.__pages.log.applied` 에 남습니다.
// `?pages=958` 로 큰 문서를, `?theme=dark` 로 어두운 테마를 볼 수 있습니다. 자동 점검은 `window.__pages` 를 읽습니다.
// `?width=400` 이나 위쪽의 '개요 폭' 막대로 문서 칸 폭을 줄여 좁은 창(최소 640px 창 + 사이드바)에서 위쪽 막대가 접히는 모습을 봅니다.
// 막대의 접기 단계는 `header[data-fold]` 로 읽을 수 있습니다. 앱 툴팁(`data-tooltip`)도 앱처럼 뜹니다.
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';

import '../../styles/tokens.css';
import '../../styles/global.css';
import '../../styles/app.css';
import '../../styles/chrome.css';
import { Notices } from '../../chrome/Notices';
import { TooltipLayer } from '../../chrome/TooltipLayer';
import { setBackend, type Backend, type Bitmap, type PageEdit, type PageInfo, type PageSize } from '../../ipc';
import { createMockBackend } from '../../ipc/mock';
import { DEFAULT_STYLES } from '../../store/annot-styles';
import { useAnnotStore } from '../../store/annots';
import { useBookmarkStore } from '../../store/bookmarks';
import { selectActiveTab, useDocsStore } from '../../store/docs';
import { Viewer } from '../../viewer';
import { PageOverview, PagesDialogHost, openMergeDialog, openSplitDialog, printDocument } from '../index';
import { usePagesDialogStore } from '../dialogs';
import { usePagesStore } from '../pages-store';

const params = new URLSearchParams(location.search);
const PAGE_COUNT = Math.max(1, Number(params.get('pages')) || 40);
/** 처음 문서 칸 폭(px)입니다. 0 이면 창 전체 폭입니다. */
const INITIAL_WIDTH = Math.max(0, Number(params.get('width')) || 0);
if (params.get('theme') === 'dark' || params.get('theme') === 'light') document.documentElement.dataset.theme = params.get('theme') ?? '';

/** 원래 쪽의 크기입니다(0쪽 큰 표지, 7쪽마다 가로). */
function sizeOf(page: number): PageSize {
  if (page === 0) return { width: 700, height: 980 };
  if (page % 7 === 3) return { width: 842, height: 595 };
  return { width: 595, height: 842 };
}

/** 하니스가 남기는 백엔드 호출 기록입니다. */
interface HarnessLog {
  thumbnails: number;
  applied: Array<{ edit: PageEdit; targetPath: string | undefined }>;
  printed: number;
  extracted: unknown[];
  merged: unknown[];
}

declare global {
  interface Window {
    __pages?: {
      log: HarnessLog;
      order: () => number[];
      pages: typeof usePagesStore;
      dialogs: typeof usePagesDialogStore;
      docs: typeof useDocsStore;
    };
  }
}

/** 문서 하나의 쪽 상태입니다(원래 쪽 번호와 누적 회전). 끼운 빈 쪽은 `orig` 가 -1 이고 크기를 따로 둡니다. */
interface MockPage {
  orig: number;
  rotation: number;
  blank?: PageSize;
}

/** 화면 크기의 흰 그림입니다(끼운 빈 쪽). */
function whiteBitmap(width: number, height: number): Bitmap {
  return { width, height, rgba: new Uint8ClampedArray(width * height * 4).fill(255) };
}

/** 썸네일을 그립니다. 바탕색과 큰 번호는 원래 쪽, 위쪽 띠는 쪽의 윗변(회전 확인용)입니다. 빈 쪽은 흰 그림입니다. */
function paintThumbnail(page: MockPage, maxSize: number): Bitmap {
  if (page.blank) {
    const scale = maxSize / Math.max(page.blank.width, page.blank.height);
    return whiteBitmap(Math.max(1, Math.round(page.blank.width * scale)), Math.max(1, Math.round(page.blank.height * scale)));
  }
  const base = sizeOf(page.orig);
  const turned = page.rotation % 180 !== 0;
  const width = turned ? base.height : base.width;
  const height = turned ? base.width : base.height;
  const scale = maxSize / Math.max(width, height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const context = canvas.getContext('2d');
  if (!context) return { width: w, height: h, rgba: new Uint8ClampedArray(w * h * 4) };
  context.fillStyle = `hsl(${(page.orig * 47) % 360} 45% 88%)`;
  context.fillRect(0, 0, w, h);
  context.translate(w / 2, h / 2);
  context.rotate((page.rotation * Math.PI) / 180);
  const pw = base.width * scale;
  const ph = base.height * scale;
  context.fillStyle = '#3b5bdb';
  context.fillRect(-pw / 2, -ph / 2, pw, Math.max(4, ph * 0.06));
  context.fillStyle = '#222';
  context.font = `bold ${Math.round(Math.min(pw, ph) * 0.35)}px system-ui`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(String(page.orig + 1), 0, 0);
  const data = context.getImageData(0, 0, w, h);
  return { width: w, height: h, rgba: data.data };
}

/** 쪽 편집을 흉내 내는 백엔드입니다. */
function createHarnessBackend(log: HarnessLog): { backend: Backend; order: () => number[] } {
  const base = createMockBackend();
  const docs = new Map<number, MockPage[]>();
  /** 문서의 쪽 상태입니다. 처음이면 원래 순서로 만듭니다. */
  const pagesOf = (docId: number) => {
    let pages = docs.get(docId);
    if (!pages) {
      pages = Array.from({ length: PAGE_COUNT }, (_, orig) => ({ orig, rotation: 0 }));
      docs.set(docId, pages);
    }
    return pages;
  };
  /** 쪽의 표시 크기(회전 반영)입니다. 빈 쪽은 끼울 때의 크기입니다. */
  const displaySize = (page: MockPage | undefined): PageSize => {
    if (page?.blank) return page.blank;
    const size = sizeOf(page?.orig ?? 0);
    return page && page.rotation % 180 !== 0 ? { width: size.height, height: size.width } : size;
  };
  const backend: Backend = {
    ...base,
    openDocument: async (path) => {
      const info = await base.openDocument(path);
      pagesOf(info.docId);
      return { ...info, pageCount: PAGE_COUNT, fileSize: 526 * 1024 * 1024 };
    },
    pageSizes: async (docId) => pagesOf(docId).map(displaySize),
    pageInfo: async (docId, page): Promise<PageInfo> => {
      const size = displaySize(pagesOf(docId)[page]);
      const box = { left: 0, bottom: 0, right: size.width, top: size.height };
      return { index: page, size, rotation: 0, mediaBox: box, cropBox: box, hasText: false };
    },
    renderTile: async (request) => {
      const page = pagesOf(request.docId)[request.page];
      const bitmap = await base.renderTile({ ...request, page: page?.blank ? 0 : (page?.orig ?? request.page) });
      return page?.blank ? whiteBitmap(bitmap.width, bitmap.height) : bitmap;
    },
    renderThumbnail: async (docId, page, maxSize) => {
      log.thumbnails += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return paintThumbnail(pagesOf(docId)[page] ?? { orig: page, rotation: 0 }, maxSize);
    },
    applyPageEdits: async (docId, edit, targetPath, docState) => {
      log.applied.push({ edit, targetPath });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const info = await base.applyPageEdits(docId, edit, targetPath, docState);
      const pages = pagesOf(docId);
      const next: MockPage[] = edit.pages.map((entry) => {
        const page = pages[entry.source] ?? { orig: entry.source, rotation: 0 };
        return { ...page, rotation: (page.rotation + entry.rotateBy) % 360 };
      });
      // 계약대로 빈 쪽은 결과 문서에서의 쪽 번호(오름차순) 자리에 끼웁니다.
      for (const blank of [...(edit.blanks ?? [])].sort((a, b) => a.index - b.index)) {
        next.splice(blank.index, 0, { orig: -1, rotation: 0, blank: { width: blank.width, height: blank.height } });
      }
      docs.set(docId, next);
      return { ...info, pageCount: next.length };
    },
    extractPages: async (docId, ranges, target) => {
      log.extracted.push({ docId, ranges, target });
      await new Promise((resolve) => setTimeout(resolve, 400));
      return base.extractPages(docId, ranges, target);
    },
    splitEvery: async (docId, pagesPerFile, dir, name) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const count = Math.ceil(pagesOf(docId).length / pagesPerFile);
      return Array.from({ length: count }, (_, index) => `${dir}/${name}-${String(index + 1).padStart(3, '0')}.pdf`);
    },
    mergeFiles: async (paths, target) => {
      log.merged.push({ paths, target });
      await new Promise((resolve) => setTimeout(resolve, 400));
      return paths.length * PAGE_COUNT;
    },
    print: async () => {
      log.printed += 1;
    },
  };
  return { backend, order: () => [...docs.values()][0]?.map((page) => page.orig) ?? [] };
}

/** 마지막 적용 요청을 한 줄로 보입니다(빈 쪽의 결과 쪽 번호는 1부터). */
function describeEdit(entry: HarnessLog['applied'][number] | undefined): string {
  if (!entry) return '아직 적용 안 함';
  const blanks = entry.edit.blanks ?? [];
  const where = blanks.length > 0 ? `빈 쪽 ${blanks.map((blank) => `${blank.index + 1}쪽(${blank.width}×${blank.height})`).join(', ')}` : '빈 쪽 없음';
  return `마지막 적용: 원래 쪽 ${entry.edit.pages.length}개 · ${where}`;
}

/** 하니스 화면입니다. 위쪽 단추 줄과 아래 문서 영역(뷰어 + 쪽 개요)으로 이뤄집니다. */
function Harness({ log }: { log: HarnessLog }) {
  const tab = useDocsStore(selectActiveTab);
  const [open, setOpen] = useState(true);
  const [width, setWidth] = useState(INITIAL_WIDTH);
  if (!tab) return <p>여는 중…</p>;

  /** 주석 하나를 만들어 미저장 상태로 만듭니다. */
  const makeDirty = () => {
    const store = useAnnotStore.getState();
    store.ensurePage(tab.id, 0);
    setTimeout(() => {
      store.commit(tab.id, [
        {
          type: 'create',
          annotation: {
            id: `harness-${Date.now()}`,
            page: 0,
            kind: 'square',
            rect: { left: 300, bottom: 300, right: 400, top: 400 },
            quads: [],
            points: [],
            style: { ...DEFAULT_STYLES.square },
            contents: '',
            textLines: [],
            modified: new Date().toISOString(),
            foreign: false,
          },
        },
      ]);
    }, 50);
  };

  return (
    <div style={{ display: 'grid', gridTemplateRows: 'auto minmax(0, 1fr)', height: '100%' }}>
      <div style={{ display: 'flex', gap: 8, padding: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button onClick={() => setOpen((value) => !value)}>개요 {open ? '닫기' : '열기'}</button>
        <button onClick={() => openSplitDialog(tab.id)}>나누기</button>
        <button onClick={() => openMergeDialog()}>합치기</button>
        <button onClick={() => void printDocument(tab.id)}>인쇄</button>
        <button onClick={makeDirty}>미저장 주석 만들기</button>
        <button onClick={() => void useBookmarkStore.getState().toggle(tab.id, 2)}>3쪽 책갈피</button>
        <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
          개요 폭
          <input
            type="range"
            min={160}
            max={1400}
            step={10}
            value={width || 1400}
            onChange={(event) => setWidth(Number(event.target.value))}
          />
          <output data-testid="width">{width ? `${width}px` : '창 전체'}</output>
        </label>
        <button onClick={() => setWidth(0)}>창 전체 폭</button>
        <output data-testid="doc">
          {tab.title} · {tab.doc.pageCount}쪽 · {tab.dirty ? '미저장' : '저장됨'}
        </output>
        {/* 적용하면 탭이 새로 고쳐져 다시 그려지므로 기록을 그때 읽습니다. */}
        <output data-testid="last-edit">{describeEdit(log.applied.at(-1))}</output>
      </div>
      <main
        className="document-area"
        aria-label="문서"
        style={width ? { width, justifySelf: 'start', borderInlineEnd: '1px dashed currentColor' } : undefined}
      >
        <section className="doc-pane">
          <Viewer tab={tab} />
        </section>
        {/* 앱의 `OverviewHost` 와 같은 자리(문서 칸을 덮는 격자 칸)에 둡니다. */}
        {open ? (
          <div className="overview-host">
            <PageOverview tab={tab} onClose={() => setOpen(false)} />
          </div>
        ) : null}
      </main>
      <Notices />
      <PagesDialogHost />
      <TooltipLayer />
    </div>
  );
}

/** 목 문서를 연 뒤 하니스를 띄웁니다. */
async function start(): Promise<void> {
  const log: HarnessLog = { thumbnails: 0, applied: [], printed: 0, extracted: [], merged: [] };
  const { backend, order } = createHarnessBackend(log);
  setBackend(backend);
  await useDocsStore.getState().openPath('/mock/스캔 책.pdf');
  window.__pages = { log, order, pages: usePagesStore, dialogs: usePagesDialogStore, docs: useDocsStore };
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Harness log={log} />
    </StrictMode>,
  );
}

void start();
