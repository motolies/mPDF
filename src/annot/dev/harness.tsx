// 주석 오버레이 확인용 개발 하니스입니다(`pnpm dev` 후 /src/annot/dev/harness.html). 제품 빌드에는 들어가지 않습니다.
// 목 백엔드를 감싸 회전된 쪽·CropBox 오프셋·가짜 글줄(textRects)을 만들고, 스토어 대역을 연결합니다.
// 꺼내기 도구의 백엔드 호출(regionText·recognizeText·copyText·copyImage)은 실제 클립보드에 쓰지 않고
// `window.__annot.extractCalls` 에 기록하며, 알림은 도구 막대 오른쪽에 보입니다.
import { StrictMode, useEffect, useMemo } from 'react';
import { createRoot } from 'react-dom/client';

// 하니스는 토큰·기본 요소만 씁니다. @import 묶음은 개발 서버가 다시 만들지 않는 경우가 있어 파일을 직접 가져옵니다.
import '../../styles/tokens.css';
import '../../styles/global.css';
import {
  setBackend,
  type AnnotOp,
  type Backend,
  type Bitmap,
  type PageInfo,
  type PdfPoint,
  type PdfRect,
  type TextSelection,
} from '../../ipc';
import { createMockBackend } from '../../ipc/mock';
import { pdfRectToView, type PageGeometry } from '../../lib/coords';
import type { DocTab } from '../../store/contract';
import { useDocsStore } from '../../store/docs';
import { getViewer, Viewer } from '../../viewer';
import type { Tool } from '../contract';
import { rectsIntersect } from '../geometry';
import { provideAnnotStore, renderAnnotationOverlay } from '../index';
import { useAnnot } from '../store';
import { createFakeAnnotStore } from '../testing/fake-store';

const PAGE_COUNT = 12;
const TAB_ID = 'annot-harness';
const A4 = { width: 595, height: 842 };

/** 쪽별 회전·CropBox 입니다. 1~3쪽은 회전, 4쪽은 CropBox 오프셋, 6쪽부터는 글자가 없는 스캔 쪽입니다. */
function geometryOf(page: number): { rotation: PageInfo['rotation']; cropBox: PdfRect; hasText: boolean } {
  const full = { left: 0, bottom: 0, right: A4.width, top: A4.height };
  const rotation = ([0, 90, 180, 270] as const)[page] ?? 0;
  const cropBox = page === 4 ? { left: 50, bottom: 30, right: 545, top: 812 } : full;
  return { rotation, cropBox, hasText: page < 6 };
}

/** 쪽 정보를 만듭니다(표시 크기는 회전을 반영). */
function pageInfoOf(page: number): PageInfo {
  const { rotation, cropBox, hasText } = geometryOf(page);
  const w = cropBox.right - cropBox.left;
  const h = cropBox.top - cropBox.bottom;
  const size = rotation === 90 || rotation === 270 ? { width: h, height: w } : { width: w, height: h };
  return { index: page, size, rotation, mediaBox: { left: 0, bottom: 0, right: A4.width, top: A4.height }, cropBox, hasText };
}

/** 가짜 글줄입니다(회전 전 PDF 공간, 위에서부터 20pt 간격, 높이 12pt). */
function textLinesOf(page: number): PdfRect[] {
  const { cropBox, hasText } = geometryOf(page);
  if (!hasText) return [];
  const lines: PdfRect[] = [];
  for (let top = cropBox.top - 72; top - 12 > cropBox.bottom + 72; top -= 20) {
    lines.push({ left: cropBox.left + 72, bottom: top - 12, right: cropBox.right - 72 - (lines.length % 3) * 40, top });
  }
  return lines;
}

/** 두 점 사이의 글자 영역을 읽는 순서로 돌려줍니다(PDFium textRects 흉내). */
function fakeTextRects(page: number, from: PdfPoint, to: PdfPoint): TextSelection {
  const lines = textLinesOf(page);
  const lineIndex = (p: PdfPoint) => {
    let best = -1;
    let bestDistance = Infinity;
    lines.forEach((line, i) => {
      // PDFium 의 글자 찾기처럼 글줄 가로 범위 밖(여백)이면 글자가 없는 것으로 봅니다.
      if (p.x < line.left - 4 || p.x > line.right + 4) return;
      const d = p.y > line.top ? p.y - line.top : p.y < line.bottom ? line.bottom - p.y : 0;
      if (d < bestDistance) {
        bestDistance = d;
        best = i;
      }
    });
    return bestDistance <= 4 ? best : -1;
  };
  let a = lineIndex(from);
  let b = lineIndex(to);
  if (a < 0 || b < 0) return { text: '', rects: [] };
  let start = from;
  let end = to;
  if (a > b || (a === b && from.x > to.x)) {
    [a, b] = [b, a];
    [start, end] = [end, start];
  }
  const rects: PdfRect[] = [];
  for (let i = a; i <= b; i += 1) {
    const line = lines[i]!;
    const left = i === a ? Math.max(line.left, start.x) : line.left;
    const right = i === b ? Math.min(line.right, end.x) : line.right;
    if (right - left > 0.5) rects.push({ ...line, left, right });
  }
  return { text: rects.map(() => '가나다 ABC').join('\n'), rects };
}

/** 타일을 그립니다: 흰 종이 위에 가짜 글줄(회색 막대)을 coords 로 배치하고 좌상단 표시를 넣습니다. */
function paintTile(page: number, scale: number, x: number, y: number, width: number, height: number): Bitmap {
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  const geometry: PageGeometry = { rotation: geometryOf(page).rotation, cropBox: geometryOf(page).cropBox };
  const fill = (rect: { x: number; y: number; width: number; height: number }, color: [number, number, number]) => {
    const x0 = Math.max(0, Math.floor(rect.x - x));
    const y0 = Math.max(0, Math.floor(rect.y - y));
    const x1 = Math.min(width, Math.ceil(rect.x + rect.width - x));
    const y1 = Math.min(height, Math.ceil(rect.y + rect.height - y));
    for (let row = y0; row < y1; row += 1) {
      for (let col = x0; col < x1; col += 1) {
        const i = (row * width + col) * 4;
        rgba[i] = color[0];
        rgba[i + 1] = color[1];
        rgba[i + 2] = color[2];
      }
    }
  };
  for (const line of textLinesOf(page)) fill(pdfRectToView(geometry, scale, line), [150, 150, 160]);
  // 회전 전 쪽의 좌상단(글이 시작하는 곳)에 진한 표시를 둡니다.
  const box = geometry.cropBox;
  fill(pdfRectToView(geometry, scale, { left: box.left + 20, bottom: box.top - 50, right: box.left + 50, top: box.top - 20 }), [40, 40, 200]);
  return { width, height, rgba };
}

/** 꺼내기 도구가 부른 백엔드 호출 기록입니다(브라우저 확인용). */
const extractCalls: Array<{ method: 'regionText' | 'recognizeText' | 'copyText' | 'copyImage'; args: unknown[] }> = [];

/** 사각형과 겹치는 가짜 글줄의 글자입니다(글자층 흉내). 한 줄에 한 줄씩 잇습니다. */
function fakeRegionText(page: number, rect: PdfRect): string {
  return textLinesOf(page)
    .filter((line) => rectsIntersect(line, rect))
    .map(() => '가나다 ABC')
    .join('\n');
}

/** 목 백엔드를 하니스 쪽 규칙으로 감쌉니다. */
function createHarnessBackend(): Backend {
  const base = createMockBackend();
  return {
    ...base,
    openDocument: async (path) => ({ ...(await base.openDocument(path)), pageCount: PAGE_COUNT }),
    pageSizes: async () => Array.from({ length: PAGE_COUNT }, (_, page) => pageInfoOf(page).size),
    pageInfo: async (_docId, page) => pageInfoOf(page),
    renderTile: async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return paintTile(request.page, request.scale, request.x, request.y, request.width, request.height);
    },
    textRects: async (_docId, page, from, to) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return fakeTextRects(page, from, to);
    },
    regionText: async (docId, page, rect) => {
      extractCalls.push({ method: 'regionText', args: [docId, page, rect] });
      return fakeRegionText(page, rect);
    },
    // 인식은 오래 걸리는 것을 흉내 냅니다. 마지막 쪽은 글자를 찾지 못한 경우입니다.
    recognizeText: async (request) => {
      extractCalls.push({ method: 'recognizeText', args: [request] });
      await new Promise((resolve) => setTimeout(resolve, 800));
      return request.page === PAGE_COUNT - 1 ? '' : '인식한 글자';
    },
    copyText: async (text) => {
      extractCalls.push({ method: 'copyText', args: [text] });
    },
    copyImage: async (request) => {
      extractCalls.push({ method: 'copyImage', args: [request] });
    },
  };
}

const TOOLS: Array<[Tool, string]> = [
  ['hand', '손'],
  ['select', '선택'],
  ['highlight', '형광펜'],
  ['underline', '밑줄'],
  ['strikeout', '취소선'],
  ['freeText', '글상자'],
  ['square', '사각형'],
  ['circle', '타원'],
  ['line', '선'],
  ['arrow', '화살표'],
  ['ink', '펜'],
  ['note', '메모'],
  ['eraser', '지우개'],
  ['extract', '꺼내기'],
];

/** 선택한 주석을 모두 한 번에 지웁니다(실제 앱의 deleteSelected 흉내). */
function deleteSelection(): void {
  const api = window.__annot!.store.getState();
  const tab = api.tabs.get(TAB_ID);
  if (!tab || tab.editingId) return;
  const ops: AnnotOp[] = [];
  for (const [page, list] of tab.byPage) {
    for (const annotation of list) {
      if (tab.selectedIds.includes(annotation.id) && !annotation.foreign) ops.push({ type: 'delete', id: annotation.id, page });
    }
  }
  if (ops.length > 0) api.commit(TAB_ID, ops);
}

/**
 * 실제 앱 크롬의 Esc·Delete 단축키를 흉내 냅니다(하니스에는 크롬이 없음).
 * Esc 는 편집 종료 → 선택 해제 → 쉬는 도구로 순서대로 풀고, 손 도구에서는 Delete 로 지우지 않습니다.
 */
function useHarnessShortcuts(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
      const api = window.__annot!.store.getState();
      const tab = api.tabs.get(TAB_ID);
      if (event.key === 'Escape') {
        if (tab?.editingId) api.setEditing(TAB_ID, null);
        else if (tab?.selectedId) api.select(TAB_ID, null);
        else if (api.tool !== api.restTool) api.setTool(api.restTool);
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && api.tool !== 'hand') {
        event.preventDefault();
        deleteSelection();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** 도구 막대와 뷰어입니다. 손 도구일 때는 뷰어의 끌어서 화면 이동(dragToPan)을 켭니다. */
function Harness({ tab }: { tab: DocTab }) {
  const tool = useAnnot((state) => state.tool);
  const sticky = useAnnot((state) => state.toolSticky);
  const restTool = useAnnot((state) => state.restTool);
  const highlightMode = useAnnot((state) => state.highlightMode);
  const tabState = useAnnot((state) => state.tabs.get(TAB_ID));
  const notice = useDocsStore((state) => state.notices.at(-1));
  const api = window.__annot!.store.getState;
  const hand = tool === 'hand';
  const viewerOptions = useMemo(() => ({ dragToPan: hand }), [hand]);
  useHarnessShortcuts();
  return (
    <div style={{ display: 'grid', gridTemplateRows: 'auto minmax(0, 1fr)', height: '100%' }}>
      <div style={{ display: 'flex', gap: 4, padding: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        {TOOLS.map(([id, label]) => (
          <button key={id} aria-pressed={tool === id} data-tool={id} onClick={() => api().setTool(id)}>
            {tool === id ? `[${label}]` : label}
          </button>
        ))}
        <label>
          <input type="checkbox" checked={sticky} onChange={(event) => api().setToolSticky(event.target.checked)} /> 유지
        </label>
        <label>
          형광펜 방식{' '}
          <select
            data-testid="highlight-mode"
            value={highlightMode}
            onChange={(event) => api().setHighlightMode(event.target.value === 'text' ? 'text' : 'free')}
          >
            <option value="free">자유롭게</option>
            <option value="text">글자 따라</option>
          </select>
        </label>
        <label>
          쉬는 도구{' '}
          <select
            data-testid="rest-tool"
            value={restTool}
            onChange={(event) => api().setRestTool(event.target.value === 'select' ? 'select' : 'hand')}
          >
            <option value="hand">손</option>
            <option value="select">선택</option>
          </select>
        </label>
        <button onClick={() => api().undo(TAB_ID)} disabled={!tabState?.canUndo}>
          취소
        </button>
        <button onClick={() => api().redo(TAB_ID)} disabled={!tabState?.canRedo}>
          다시
        </button>
        <button onClick={deleteSelection}>삭제</button>
        <button onClick={() => getViewer(TAB_ID)?.zoomOut()}>−</button>
        <button onClick={() => getViewer(TAB_ID)?.zoomIn()}>+</button>
        <output data-testid="annot-state">
          선택 {tabState?.selectedId ?? '없음'} ({tabState?.selectedIds.length ?? 0}개) · 편집 {tabState?.editingId ?? '없음'}
        </output>
        <output data-testid="notice">
          {notice ? `알림: ${notice.message}${notice.code ? ` (${notice.code})` : ''}` : ''}
          {notice ? (
            <button onClick={() => useDocsStore.getState().dismissNotice(notice.id)} aria-label="알림 닫기">
              ×
            </button>
          ) : null}
        </output>
      </div>
      <Viewer tab={tab} options={viewerOptions} renderPageOverlay={renderAnnotationOverlay} />
    </div>
  );
}

declare global {
  interface Window {
    __annot?: {
      store: ReturnType<typeof createFakeAnnotStore>['store'];
      log: ReturnType<typeof createFakeAnnotStore>['log'];
      backend: Backend;
      tabId: string;
      docId: number;
      extractCalls: typeof extractCalls;
    };
  }
}

/** 목 문서를 열고 스토어 대역을 연결한 뒤 하니스를 띄웁니다. */
async function start(): Promise<void> {
  const backend = createHarnessBackend();
  setBackend(backend);
  const doc = await backend.openDocument('/mock/주석.pdf');
  const tab: DocTab = { id: TAB_ID, doc, title: '주석.pdf', pageSizes: await backend.pageSizes(doc.docId), dirty: false };
  const { store, log } = createFakeAnnotStore(backend, (tabId) => (tabId === TAB_ID ? doc.docId : undefined));
  provideAnnotStore(store);
  window.__annot = { store, log, backend, tabId: TAB_ID, docId: doc.docId, extractCalls };
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Harness tab={tab} />
    </StrictMode>,
  );
}

void start();
