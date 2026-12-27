// Tauri 없이(브라우저 `pnpm dev`, Vitest) 화면을 개발·시험할 때 쓰는 목 백엔드입니다.
// 실제 PDF 대신 책 쪽을 흉내 낸 그림을 그려 줍니다(흰 여백, 가운데 내용 영역, 쪽 번호에 따라 다른 글줄 색).
// 오류는 실제 백엔드와 같은 모양(`IpcFailure`, `code`·`message`)으로 던집니다.
// 클립보드·주소 열기·창 제목처럼 눈에 보이지 않는 호출은 기록해 두고 `mockCallsOf(backend)`(시험)나
// `window.__mpdfMock`(브라우저 확인)으로 읽게 합니다.
import type { Backend } from './backend';
import { IpcFailure, isErrorCode } from './errors';
import {
  CANCELLED,
  EMPTY_DOC_SETTINGS,
  type Annotation,
  type AnnotOp,
  type Bitmap,
  type Bookmark,
  type DocSettings,
  type DocState,
  type DocumentInfo,
  type PageLink,
  type PageSize,
  type RecentFile,
  type RegionRequest,
  type SavedView,
  type TileRequest,
  type UpdateInfo,
  type ViewRotation,
} from './types';

const MOCK_PAGE_COUNT = 40;
const A4: PageSize = { width: 595, height: 842 };

/** 쪽 영역 그림 한 변의 최대 픽셀 수입니다. Rust `region::MAX_REGION_SIDE` 와 같습니다. */
const MAX_REGION_SIDE = 4096;

/** `regionText` 가 돌려주는 견본 글자입니다(글자층이 있는 쪽). */
export const MOCK_REGION_TEXT = '목 백엔드의 글자층 견본입니다.\nMock text layer sample.';
/** `recognizeText` 가 돌려주는 견본 글자입니다(글자 인식). */
export const MOCK_RECOGNIZED_TEXT = '목 백엔드가 인식한 견본 글자입니다.\nMock recognized text.';

/** 0쪽의 링크입니다(5쪽으로 가는 쪽 링크, 바깥 주소 링크). 그림에도 파란 띠로 그립니다. */
const MOCK_LINKS: readonly PageLink[] = [
  { rect: { left: 100, bottom: 420, right: 330, top: 440 }, target: { type: 'page', page: 5, point: null } },
  { rect: { left: 100, bottom: 380, right: 330, top: 400 }, target: { type: 'uri', uri: 'https://example.com/' } },
];

/** 목 백엔드가 기록한 마지막 호출입니다. 아직 부르지 않았으면 null 입니다. */
export interface MockCalls {
  copiedText: string | null;
  copiedImage: RegionRequest | null;
  recognized: RegionRequest | null;
  openedUrl: string | null;
  documentTitle: { name: string | null; dirty: boolean } | null;
  /** 마지막으로 Finder 에서 보여 달라고 한 경로입니다. */
  revealedPath: string | null;
  /** '새 창'을 부른 횟수입니다. 목은 창 하나짜리라 실제로 열지 않습니다. */
  newWindows: number;
}

declare global {
  interface Window {
    /** 가장 최근에 만든 목 백엔드의 호출 기록입니다(브라우저에서 기능 확인용). */
    __mpdfMock?: MockCalls;
  }
}

/** 목 백엔드별 호출 기록입니다. */
const callsByBackend = new WeakMap<Backend, MockCalls>();

/** 목 백엔드가 기록한 마지막 호출을 돌려줍니다. 목 백엔드가 아니면 undefined 입니다. */
export function mockCallsOf(backend: Backend): MockCalls | undefined {
  return callsByBackend.get(backend);
}

/** 쪽 번호로 정해지는 글줄 색(R, G, B)을 돌려줍니다. 잉크로 보일 만큼 어둡습니다. */
function pageInk(page: number): [number, number, number] {
  const hue = (page * 47) % 360;
  const c = (offset: number) => Math.round(110 + 50 * Math.sin(((hue + offset) * Math.PI) / 180));
  return [c(0), c(120), c(240)];
}

/** 쪽 여백(pt)입니다. 책처럼 홀·짝 쪽의 안쪽(제본 쪽) 여백을 넓게 두어 서로 다르게 합니다. */
function pageMargins(page: number): { left: number; top: number; right: number; bottom: number } {
  // 쪽 번호 0·2·4…가 1·3·5쪽(오른쪽 쪽)이라 왼쪽이 제본 쪽입니다.
  const odd = page % 2 === 0;
  return { left: odd ? 90 : 60, top: 72, right: odd ? 60 : 90, bottom: 84 };
}

/** 내용이 여백까지 나가는 쪽입니다(여백 잘라 보기의 예외 쪽을 시험할 수 있게). */
function bleedsIntoMargins(page: number): boolean {
  return page % 7 === 6;
}

/**
 * 쪽 그림을 그립니다(보기 회전 전, 좌상단 원점 pt 좌표). 흰 종이에
 * - 내용 영역 맨 위의 굵은 머리띠와 왼쪽 위 모서리의 빨간 표식(보기 회전 방향을 알 수 있게),
 * - 20pt 간격의 글줄(타일 경계가 어긋나는지 볼 수 있게, 다섯째 줄마다 짧은 줄),
 * - 0쪽의 링크 자리(파란 띠), 일부 쪽의 여백까지 나간 그림 띠
 * 를 그립니다. `rgba` 의 `offset` 자리에 한 픽셀을 씁니다.
 */
function paintPoint(page: number, px: number, py: number, rgba: Uint8ClampedArray, offset: number): void {
  const m = pageMargins(page);
  const right = A4.width - m.right;
  const bottom = A4.height - m.bottom;
  let color: readonly [number, number, number] = [255, 255, 255];
  const inContent = px >= m.left && px < right && py >= m.top && py < bottom;
  if (bleedsIntoMargins(page) && py >= 380 && py < 460 && px >= 12 && px < A4.width - 12) {
    color = [150, 180, 210];
  } else if (inContent) {
    if (px < m.left + 30 && py < m.top + 30) {
      color = [210, 40, 40];
    } else if (py < m.top + 18) {
      color = [60, 60, 70];
    } else if (page === 0 && MOCK_LINKS.some(({ rect }) => px >= rect.left && px < rect.right && py >= A4.height - rect.top && py < A4.height - rect.bottom)) {
      color = [40, 90, 220];
    } else if (py >= m.top + 30) {
      const line = Math.floor((py - m.top - 30) / 20);
      const inBar = (py - m.top - 30) % 20 < 9;
      const lineEnd = line % 5 === 4 ? m.left + (right - m.left) * 0.6 : right;
      if (inBar && px < lineEnd) color = pageInk(page);
    }
  }
  rgba[offset] = color[0];
  rgba[offset + 1] = color[1];
  rgba[offset + 2] = color[2];
  rgba[offset + 3] = 255;
}

/**
 * 타일 한 장을 그립니다. 쪽을 `scale` 배로 그린 뒤 시계 방향으로 `rotate` 만큼 돌린 그림에서
 * 좌상단 `(x, y)` 부터 `width × height` 픽셀을 잘라 낸 것입니다(실제 백엔드의 `TileRequest` 와 같은 뜻).
 */
function paintTile(
  page: number,
  scale: number,
  x: number,
  y: number,
  width: number,
  height: number,
  rotate: ViewRotation = 0,
): Bitmap {
  const rgba = new Uint8ClampedArray(width * height * 4);
  // 돌리기 전 그림의 크기(픽셀)입니다.
  const fullWidth = A4.width * scale;
  const fullHeight = A4.height * scale;
  for (let row = 0; row < height; row += 1) {
    const ry = y + row + 0.5;
    for (let col = 0; col < width; col += 1) {
      const rx = x + col + 0.5;
      // 돌린 그림의 점(rx, ry)을 돌리기 전 그림의 점(u, v)으로 되돌립니다.
      let u = rx;
      let v = ry;
      if (rotate === 90) {
        u = ry;
        v = fullHeight - rx;
      } else if (rotate === 180) {
        u = fullWidth - rx;
        v = fullHeight - ry;
      } else if (rotate === 270) {
        u = fullWidth - ry;
        v = rx;
      }
      paintPoint(page, u / scale, v / scale, rgba, (row * width + col) * 4);
    }
  }
  return { width, height, rgba };
}

/** 경로 문자열로 정해지는 쪽 번호입니다. 가짜 표지가 문서마다 달라 보이게 합니다. */
function coverPageOf(path: string): number {
  let hash = 0;
  for (const char of path) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return hash % MOCK_PAGE_COUNT;
}

/** 쪽 하나를 긴 변(높이)이 `maxSize` 픽셀이 되게 그립니다. */
function paintThumbnail(page: number, maxSize: number): Bitmap {
  const scale = maxSize / A4.height;
  return paintTile(page, scale, 0, 0, Math.round(A4.width * scale), maxSize);
}

/** 쪽 영역 요청의 크기를 Rust 처럼 검사합니다. */
function checkRegion(request: RegionRequest): void {
  if (request.width > MAX_REGION_SIDE || request.height > MAX_REGION_SIDE) {
    throw new IpcFailure(
      'other',
      `영역이 너무 큽니다: ${request.width}×${request.height} (한 변 최대 ${MAX_REGION_SIDE} 픽셀)`,
    );
  }
}

/** 바깥 주소를 Rust(`external.rs`)처럼 검사합니다. http, https, mailto 만 받습니다. */
function checkExternalUrl(url: string): string {
  const trimmed = url.trim();
  const allowed = !/[\u0000-\u001f\u007f-\u009f]/.test(trimmed) && /^(?:https?:\/\/.|mailto:.)/i.test(trimmed);
  if (!allowed) throw new IpcFailure('other', `열 수 없는 주소입니다(http, https, mailto 만 엽니다): ${trimmed}`);
  return trimmed;
}

/**
 * 아무것도 정하지 않은 보기 설정인지 봅니다(Rust `DocSettings::is_empty`).
 * 여백 잘라 보기는 null(설정의 기본값을 따름)일 때만 정하지 않은 것입니다. false 는 책에 '끔'을 정한 값이라 남깁니다.
 */
function isEmptyDocSettings(settings: DocSettings): boolean {
  return (
    settings.layoutMode === null &&
    settings.coverAlone === null &&
    settings.cropMargins === null &&
    settings.crop === null &&
    settings.bookPageStart === null
  );
}

/** 저장된 주석 목록에 연산을 순서대로 적용한 결과를 돌려줍니다. */
function applyOps(base: Annotation[], ops: AnnotOp[]): Annotation[] {
  const byId = new Map(base.map((annotation) => [annotation.id, annotation]));
  for (const op of ops) {
    if (op.type === 'delete') byId.delete(op.id);
    else byId.set(op.annotation.id, op.annotation);
  }
  return [...byId.values()];
}

/** 새 문서에 미리 들어 있는 견본 주석입니다(우리 것 하나, 남의 것 하나). */
function sampleAnnotations(): Annotation[] {
  const style = { color: '#ffd400', fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 12 };
  const base = { quads: [], points: [], contents: '', textLines: [], modified: '2026-12-24T00:00:00Z' };
  return [
    {
      ...base,
      id: 'mock-square',
      page: 0,
      kind: 'square',
      rect: { left: 100, bottom: 600, right: 260, top: 700 },
      style: { ...style, color: '#e03131' },
      foreign: false,
    },
    {
      ...base,
      id: 'mock-foreign-note',
      page: 1,
      kind: 'note',
      rect: { left: 400, bottom: 700, right: 420, top: 720 },
      style,
      contents: '다른 프로그램이 남긴 메모',
      foreign: true,
    },
  ];
}

/**
 * 화면의 오류 문구를 시험할 수 있게, 파일 이름이 `mock-error-<종류>.pdf` 인 경로를 열면 그 종류의 오류를
 * 돌려줍니다(예: `/mock/mock-error-password-required.pdf`). 모르는 종류이거나 그 밖의 경로는 `null` 입니다.
 */
function mockOpenFailure(path: string): IpcFailure | null {
  const code = /(?:^|[\\/])mock-error-([a-z-]+)\.pdf$/.exec(path)?.[1];
  if (!isErrorCode(code)) return null;
  return new IpcFailure(code, `목 백엔드가 흉내 낸 열기 오류입니다(${code}): ${path}`);
}

/** 열려 있지 않은 문서 번호의 오류입니다. Rust `CoreError::UnknownDocument` 와 같은 문구·종류입니다. */
function unknownDocument(docId: number): IpcFailure {
  return new IpcFailure('other', `열려 있지 않은 문서입니다: ${docId}`);
}

/**
 * 목 백엔드를 만듭니다. 상태(최근 파일, 보기 위치, 책별 보기 설정, 전체 화면)는 메모리에만 둡니다.
 * 눈에 보이지 않는 호출의 기록은 `mockCallsOf` 로 읽고, 브라우저에서는 `window.__mpdfMock` 에도 둡니다.
 */
export function createMockBackend(): Backend {
  let nextDocId = 1;
  const docs = new Map<number, DocumentInfo>();
  const cancelled = new Set<number>();
  const recents = new Map<string, RecentFile>();
  /** 파일 경로별 책갈피입니다. */
  const bookmarks = new Map<string, Bookmark[]>();
  /** 문서별로 "파일에 저장된" 주석과 미저장 연산입니다. */
  const saved = new Map<number, Annotation[]>();
  const pending = new Map<number, AnnotOp[]>();
  /** 파일 경로별로 "파일에 저장된" 문서 상태 묶음과, 문서별 미저장 묶음(마지막 것)입니다. */
  const savedStates = new Map<string, DocState>();
  const pendingStates = new Map<number, DocState>();
  /** 파일 경로별 보기 설정입니다. */
  const docSettings = new Map<string, DocSettings>();
  let fullscreen = false;
  let autoCheck = false;
  /** 목 환경의 업데이트 정보입니다(늘 꺼진 상태). */
  const updateInfo = (): UpdateInfo => ({ currentVersion: '0.0.0', status: { type: 'disabled' }, autoCheck });
  const calls: MockCalls = {
    copiedText: null,
    copiedImage: null,
    recognized: null,
    openedUrl: null,
    documentTitle: null,
    revealedPath: null,
    newWindows: 0,
  };

  /** 실제 렌더 지연을 흉내 내고, 그사이 취소된 요청이면 거부합니다. */
  async function renderAfterDelay(request: TileRequest): Promise<Bitmap> {
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (cancelled.delete(request.requestId)) throw new IpcFailure('cancelled', CANCELLED);
    const { page, scale, x, y, width, height, rotate } = request;
    return paintTile(page, scale, x, y, width, height, rotate);
  }

  /** 열린 문서인지 확인합니다. 아니면 Rust 와 같은 오류입니다. */
  function requireDoc(docId: number): DocumentInfo {
    const info = docs.get(docId);
    if (!info) throw unknownDocument(docId);
    return info;
  }

  /** 묶음에 쪽 수를 넘는 값이 있으면 Rust 처럼 거절합니다. */
  function checkState(state: DocState, pageCount: number): void {
    const pages = [...state.bookmarks.map((bookmark) => bookmark.page), state.bookPageStart ?? 0, state.view?.page ?? 0];
    if (pages.some((page) => page < 0 || page >= pageCount)) throw new IpcFailure('other', '문서에 없는 쪽이 들어 있습니다');
  }

  /** 미저장 묶음을 `path` 파일의 저장본으로 삼습니다. 없으면 그대로 둡니다. */
  function flushState(docId: number, path: string): void {
    const state = pendingStates.get(docId);
    if (state) savedStates.set(path, state);
    pendingStates.delete(docId);
  }

  /** 파일에 저장된 묶음의 사본입니다. 없으면 null 입니다. */
  const savedState = (path: string): DocState | null => structuredClone(savedStates.get(path) ?? null);

  const backend: Backend = {
    pdfiumVersion: async () => ({ apiVersion: 'mock', libraryPath: '(mock)' }),

    openDocument: async (path) => {
      const failure = mockOpenFailure(path);
      if (failure) throw failure;
      const info: DocumentInfo = {
        docId: nextDocId,
        path,
        pageCount: MOCK_PAGE_COUNT,
        fileSize: 0,
        recoverableOps: 0,
        encrypted: false,
        docState: savedState(path),
      };
      saved.set(info.docId, sampleAnnotations());
      pending.set(info.docId, []);
      nextDocId += 1;
      docs.set(info.docId, info);
      return info;
    },
    closeDocument: async (docId) => {
      docs.delete(docId);
      pendingStates.delete(docId);
    },

    pageSizes: async () => Array.from({ length: MOCK_PAGE_COUNT }, () => ({ ...A4 })),
    pageInfo: async (_docId, page) => ({
      index: page,
      size: { ...A4 },
      rotation: 0,
      mediaBox: { left: 0, bottom: 0, right: A4.width, top: A4.height },
      cropBox: { left: 0, bottom: 0, right: A4.width, top: A4.height },
      hasText: false,
    }),

    renderTile: renderAfterDelay,
    cancelRenders: async (_docId, requestIds) => {
      requestIds.forEach((id) => cancelled.add(id));
    },
    renderThumbnail: async (_docId, page, maxSize) => paintThumbnail(page, maxSize),
    coverThumbnail: async (path, maxSize) => {
      const failure = mockOpenFailure(path);
      if (failure) throw failure;
      return paintThumbnail(coverPageOf(path), maxSize);
    },

    outline: async () => [
      { title: '1장 시작', page: 0, children: [{ title: '1.1 절', page: 2, children: [] }] },
      { title: '2장 본문', page: 10, children: [] },
    ],
    search: async (_docId, query, _options, fromPage, pageCount) => {
      const end = Math.min(MOCK_PAGE_COUNT, fromPage + pageCount);
      const hits = [];
      for (let page = fromPage; page < end; page += 5) {
        hits.push({
          page,
          snippet: `…${query}… (목 결과, ${page + 1}쪽)`,
          rects: [{ left: 72, bottom: 700, right: 200, top: 716 }],
        });
      }
      return { hits, nextPage: end < MOCK_PAGE_COUNT ? end : null };
    },
    textRects: async () => ({ text: '', rects: [] }),

    pickPdfFiles: async () => [`/mock/문서-${nextDocId}.pdf`],
    recentFiles: async () => [...recents.values()].sort((a, b) => b.lastOpened - a.lastOpened),
    touchRecent: async (path, pageCount = recents.get(path)?.pageCount) => {
      const previous = recents.get(path);
      recents.set(path, {
        path,
        name: path.split('/').pop() ?? path,
        lastOpened: Date.now(),
        view: previous?.view ?? null,
        pinned: previous?.pinned ?? false,
        ...(pageCount === undefined ? {} : { pageCount }),
      });
    },
    setRecentPinned: async (path, pinned) => {
      const previous = recents.get(path);
      if (previous) recents.set(path, { ...previous, pinned });
    },
    removeRecent: async (path) => {
      recents.delete(path);
    },
    revealRecent: async (path) => {
      if (!recents.has(path)) throw new IpcFailure('other', `최근 파일 기록에 없는 경로입니다: ${path}`);
      calls.revealedPath = path;
    },
    saveView: async (path, view: SavedView) => {
      const previous = recents.get(path);
      if (previous) recents.set(path, { ...previous, view });
    },

    bookmarks: async (path) => [...(bookmarks.get(path) ?? [])],
    setBookmarks: async (path, list) => {
      const byPage = new Map(list.map((bookmark) => [bookmark.page, bookmark]));
      bookmarks.set(
        path,
        [...byPage.values()].sort((a, b) => a.page - b.page),
      );
    },

    takePendingFiles: async () => [],
    onOpenRequest: async () => () => {},
    onCloseRequested: async () => () => {},
    onMenuCommand: async () => () => {},

    // 창 하나짜리로 흉내 냅니다. 다른 창이 없으므로 닫을 창도, 알릴 곳도, 올 알림도 없습니다.
    newWindow: async () => {
      calls.newWindows += 1;
      return `doc-${calls.newWindows}`;
    },
    listWindows: async () => [{ label: 'main', title: calls.documentTitle?.name ?? 'mPDF', document: calls.documentTitle?.name ?? null, current: true }],
    closeOtherWindows: async () => [],
    notifyWindows: async () => {},
    onSharedChanged: async () => () => {},
    onActivateDoc: async () => () => {},
    supportsWindows: () => false,
    bringToFront: async () => {},
    windowAt: async () => null,
    pointerState: async () => ({ pressed: false, x: 0, y: 0, local: { x: 0, y: 0 }, inset: { x: 0, y: 0 } }),
    onDragOver: async () => () => {},
    destroyWindow: async () => {},
    transferTabBegin: async () => {
      throw new IpcFailure('unsupported', '목 백엔드는 창이 하나라 탭을 옮기지 않습니다');
    },
    pendingAdoptions: async () => [],
    transferTabTake: async (token) => {
      throw new IpcFailure('other', `받을 탭이 없습니다: ${token}`);
    },
    transferTabCommit: async () => {},
    transferTabFail: async () => {},
    mergeAllWindows: async () => 0,
    onAdoptTab: async () => () => {},
    onTabAdopted: async () => () => {},
    onTabTransferFailed: async () => () => {},
    onSendTabs: async () => () => {},

    // 브라우저에는 바꿀 앱이 없으므로 늘 꺼진 상태입니다. 자동 확인 값만 기억합니다.
    updateStatus: async () => updateInfo(),
    updateCheck: async () => updateInfo(),
    updateAutoGet: async () => autoCheck,
    updateAutoSet: async (enabled) => {
      autoCheck = enabled;
    },
    updateRestart: async () => {
      throw new IpcFailure('other', '다시 시작해서 적용할 업데이트가 없습니다');
    },
    onUpdateChanged: async () => () => {},

    listAnnotations: async (docId, fromPage, pageCount) => {
      const end = Math.min(MOCK_PAGE_COUNT, fromPage + pageCount);
      const annotations = (saved.get(docId) ?? []).filter((a) => a.page >= fromPage && a.page < end);
      return { annotations, nextPage: end < MOCK_PAGE_COUNT ? end : null };
    },
    applyAnnotationOps: async (docId, ops) => {
      pending.get(docId)?.push(...ops);
    },
    setDocState: async (docId, state) => {
      checkState(state, requireDoc(docId).pageCount);
      pendingStates.set(docId, structuredClone(state));
    },
    takeRecoveredOps: async () => ({ ops: [], docState: null }),
    discardRecoveredOps: async () => {},
    save: async (docId) => {
      const ops = pending.get(docId) ?? [];
      saved.set(docId, applyOps(saved.get(docId) ?? [], ops));
      pending.set(docId, []);
      const info = docs.get(docId);
      if (info) flushState(docId, info.path);
      return { fileSize: 0, mode: 'incremental', appliedOps: ops.length };
    },
    saveAs: async (docId, path) => {
      const info = docs.get(docId);
      if (!info) throw unknownDocument(docId);
      const ops = pending.get(docId) ?? [];
      saved.set(docId, applyOps(saved.get(docId) ?? [], ops));
      pending.set(docId, []);
      // 새 파일은 원본의 사본이므로 원본에 저장된 묶음도 따라가고, 미저장 묶음이 있으면 새 파일에만 씁니다.
      const original = savedState(info.path);
      if (original) savedStates.set(path, original);
      else savedStates.delete(path);
      flushState(docId, path);
      const next = { ...info, path, docState: savedState(path) };
      docs.set(docId, next);
      return next;
    },
    pickSavePath: async (suggestedName) => `/mock/${suggestedName}`,
    textBoxFont: async () => ({ family: 'sans-serif', lineHeight: 1.3 }),

    // 목은 쪽 그림·크기를 고정해 두므로 쪽 편집은 받은 값만 확인하고, 결과 쪽 수(남긴 쪽 + 끼운 빈 쪽)와
    // 경로, 함께 받은 문서 상태 묶음만 바꾼 문서 정보를 돌려줍니다.
    applyPageEdits: async (docId, edit, targetPath, docState) => {
      const info = docs.get(docId);
      if (!info) throw unknownDocument(docId);
      if (edit.pages.length === 0) throw new IpcFailure('other', '모든 쪽을 지울 수는 없습니다');
      if ((pending.get(docId) ?? []).length > 0 || pendingStates.has(docId)) {
        throw new IpcFailure('other', '저장하지 않은 변경이 있습니다');
      }
      const pageCount = edit.pages.length + (edit.blanks?.length ?? 0);
      if (docState) checkState(docState, pageCount);
      const path = targetPath ?? info.path;
      const written = docState ? structuredClone(docState) : savedState(info.path);
      if (written) savedStates.set(path, written);
      else savedStates.delete(path);
      const next = { ...info, path, pageCount, docState: savedState(path) };
      docs.set(docId, next);
      return next;
    },
    extractPages: async (_docId, ranges) => ranges.reduce((sum, range) => sum + (range.last - range.first + 1), 0),
    exportAnnotatedPages: async (docId, ranges, targetPath) => {
      requireDoc(docId);
      if ([...docs.values()].some((doc) => doc.path === targetPath)) throw new IpcFailure('other', '열린 문서입니다.');
      return ranges.reduce((sum, range) => sum + (range.last - range.first + 1), 0);
    },
    splitEvery: async (_docId, pagesPerFile, targetDir, baseName) =>
      Array.from(
        { length: Math.ceil(MOCK_PAGE_COUNT / Math.max(1, pagesPerFile)) },
        (_, index) => `${targetDir}/${baseName}-${String(index + 1).padStart(3, '0')}.pdf`,
      ),
    mergeFiles: async (paths) => paths.length * MOCK_PAGE_COUNT,
    print: async () => {},

    pickFolder: async () => '/mock/폴더',
    writeTextFile: async () => {},
    cacheInfo: async () => ({ thumbnailBytes: 0 }),
    clearThumbnailCache: async () => 0,
    clearRecent: async () => {
      for (const [path, file] of recents) if (!file.pinned) recents.delete(path);
    },

    // ----- 읽기 편의 -----

    // 책별 보기 설정은 Rust 처럼 경로 문자열 그대로를 키로 쓰고, 빈 설정을 쓰면 그 항목을 지웁니다.
    // 받은 값과 돌려주는 값이 서로 묶이지 않게 복사합니다.
    docSettings: async (path) => structuredClone(docSettings.get(path) ?? EMPTY_DOC_SETTINGS),
    setDocSettings: async (path, settings) => {
      if (isEmptyDocSettings(settings)) docSettings.delete(path);
      else docSettings.set(path, structuredClone(settings));
    },
    pageLinks: async (docId, page) => {
      requireDoc(docId);
      return page === 0 ? structuredClone([...MOCK_LINKS]) : [];
    },
    regionText: async (docId) => {
      requireDoc(docId);
      return MOCK_REGION_TEXT;
    },
    startDocumentOcr: async () => {
      throw new IpcFailure('unsupported', '브라우저에서는 문서 글자 인식을 지원하지 않습니다.');
    },
    cancelDocumentOcr: async () => {},
    recognizeText: async (request) => {
      requireDoc(request.docId);
      checkRegion(request);
      calls.recognized = { ...request };
      return MOCK_RECOGNIZED_TEXT;
    },
    copyText: async (text) => {
      calls.copiedText = text;
    },
    copyImage: async (request) => {
      requireDoc(request.docId);
      checkRegion(request);
      calls.copiedImage = { ...request };
    },
    openExternal: async (url) => {
      calls.openedUrl = checkExternalUrl(url);
    },
    setFullscreen: async (on) => {
      fullscreen = on;
    },
    isFullscreen: async () => fullscreen,
    setDocumentTitle: async (name, dirty) => {
      calls.documentTitle = { name, dirty };
    },
  };

  callsByBackend.set(backend, calls);
  if (typeof window !== 'undefined') window.__mpdfMock = calls;
  return backend;
}
