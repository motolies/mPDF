// Tauri 명령을 부르는 실제 백엔드입니다. 명령 정의는 `src-tauri/src/commands.rs` 에 있습니다.
import { Channel, type InvokeArgs, invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open, save as saveDialog } from '@tauri-apps/plugin-dialog';

import type { Backend } from './backend';
import { IpcFailure, toIpcError } from './errors';
import type { Bitmap, DocId, MenuCommand, SharedTopic, UpdateInfo } from './types';

/** Rust 가 실행 중에 "이 파일을 열어 달라"고 알릴 때 쓰는 이벤트 이름입니다. `open_requests.rs` 와 같아야 합니다. */
export const OPEN_FILES_EVENT = 'mpdf://open-files';

/** Rust 앱 메뉴가 명령을 보낼 때 쓰는 이벤트 이름입니다. `menu.rs` 의 `MENU_COMMAND_EVENT` 와 같아야 합니다. */
export const MENU_COMMAND_EVENT = 'mpdf://menu-command';

/** Rust 가 보이는 업데이트 상태의 변화를 알릴 때 쓰는 이벤트 이름입니다. `updater.rs` 의 `UPDATE_CHANGED_EVENT` 와 같아야 합니다. */
export const UPDATE_CHANGED_EVENT = 'mpdf://update-changed';

/** Rust 가 다른 창의 공유 값 변경을 알릴 때 쓰는 이벤트 이름입니다. 바꾼 창에는 오지 않습니다. */
export const SHARED_CHANGED_EVENT = 'mpdf://shared-changed';

/** Rust 가 이 창이 쥔 문서를 보여 달라고 할 때 쓰는 이벤트 이름입니다. */
export const ACTIVATE_DOC_EVENT = 'mpdf://activate-doc';

/** 탭 이동 이벤트 이름들입니다(받을 탭 생김, 확정, 실패, 탭을 모두 보내라). `windows.rs` 와 같아야 합니다. */
export const ADOPT_TAB_EVENT = 'mpdf://adopt-tab';
export const TAB_ADOPTED_EVENT = 'mpdf://tab-adopted';
export const TAB_TRANSFER_FAILED_EVENT = 'mpdf://tab-transfer-failed';
export const SEND_TABS_EVENT = 'mpdf://send-tabs';

/** 픽셀 응답 앞머리(너비·높이 u32 LE) 길이입니다. */
const WIRE_HEADER_BYTES = 8;

/**
 * 픽셀 응답 바이트열을 `Bitmap` 으로 풉니다.
 * 형식은 앞 8바이트가 너비·높이(u32 리틀 엔디언), 이어서 RGBA 입니다(`Bitmap::into_wire`).
 * 정상 경로(커스텀 프로토콜 IPC)는 `ArrayBuffer` 로 오며 복사 없이 그 위에 뷰만 만듭니다.
 * IPC 가 postMessage 로 대체된 경우에는 숫자 배열로 오므로 한 번 복사합니다.
 */
export function decodeBitmap(payload: unknown): Bitmap {
  const bytes = toBytes(payload);
  if (bytes.byteLength < WIRE_HEADER_BYTES) {
    throw new Error(`픽셀 응답이 너무 짧습니다: ${bytes.byteLength}바이트`);
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, WIRE_HEADER_BYTES);
  const width = header.getUint32(0, true);
  const height = header.getUint32(4, true);
  const expected = width * height * 4;
  const actual = bytes.byteLength - WIRE_HEADER_BYTES;
  if (actual !== expected) {
    throw new Error(`픽셀 응답 길이가 맞지 않습니다: ${width}×${height} 는 ${expected}바이트인데 ${actual}바이트입니다`);
  }
  const rgba = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + WIRE_HEADER_BYTES, expected);
  return { width, height, rgba };
}

/** IPC 응답을 바이트 뷰로 바꿉니다. `ArrayBuffer`·바이트 뷰는 복사하지 않습니다. */
function toBytes(payload: unknown): Uint8Array {
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (Array.isArray(payload)) return Uint8Array.from(payload as number[]);
  throw new Error(`픽셀 응답 형식을 알 수 없습니다: ${Object.prototype.toString.call(payload)}`);
}

/**
 * 알려진 메뉴 명령 표입니다. `MenuCommand` 에 값을 더하면 여기서 타입 오류가 나 함께 고치게 됩니다.
 * Rust `menu.rs` 의 `COMMANDS` 표는 이 값들 가운데 실제 메뉴 항목을 둔 것만 담습니다.
 */
const MENU_COMMANDS: Record<MenuCommand, true> = {
  scan: true,
  'close-tab': true,
  save: true,
  'save-as': true,
  undo: true,
  redo: true,
  settings: true,
  print: true,
  overview: true,
  'focus-mode': true,
  'reading-fullscreen': true,
  'layout-continuous': true,
  'layout-single': true,
  'layout-spread': true,
  'crop-margins': true,
  'check-update': true,
  'new-window': true,
  'detach-tab': true,
  'merge-windows': true,
};

/** 이벤트로 받은 값이 알려진 메뉴 명령인지 확인합니다. */
export function isMenuCommand(value: unknown): value is MenuCommand {
  return typeof value === 'string' && Object.hasOwn(MENU_COMMANDS, value);
}

/** 알려진 공유 값 표입니다. `SharedTopic` 에 값을 더하면 여기서 타입 오류가 나 함께 고치게 됩니다. */
const SHARED_TOPICS: Record<SharedTopic, true> = { settings: true, recents: true, 'annot-styles': true };

/** 이벤트로 받은 값이 알려진 공유 값의 이름인지 확인합니다. */
export function isSharedTopic(value: unknown): value is SharedTopic {
  return typeof value === 'string' && Object.hasOwn(SHARED_TOPICS, value);
}

/** 확장자가 `.pdf`(대소문자 무시)인 경로만 남깁니다. */
export function pdfPathsOnly(paths: readonly string[]): string[] {
  return paths.filter((path) => /\.pdf$/i.test(path));
}

/** 열기 요청 중계기입니다. 구독자가 없을 때 온 요청은 모았다가 첫 구독자에게 넘깁니다. */
export interface OpenRequestHub {
  publish(paths: string[]): void;
  subscribe(handler: (paths: string[]) => void): () => void;
}

/**
 * 열기 요청 중계기를 만듭니다.
 * `takePendingFiles` 와 `onOpenRequest` 사이에 들어온 요청도 잃지 않게 하려는 장치입니다.
 */
export function createOpenRequestHub(): OpenRequestHub {
  const handlers = new Set<(paths: string[]) => void>();
  let backlog: string[][] = [];

  return {
    publish(paths) {
      if (paths.length === 0) return;
      if (handlers.size === 0) {
        backlog.push(paths);
        return;
      }
      handlers.forEach((handler) => handler(paths));
    },
    subscribe(handler) {
      handlers.add(handler);
      const queued = backlog;
      backlog = [];
      queued.forEach((paths) => handler(paths));
      return () => {
        handlers.delete(handler);
      };
    },
  };
}

/** 창 닫기 결정기입니다. 처리기 하나를 보관하고, 닫기 요청마다 닫아도 되는지 결정합니다. */
export interface CloseGuard {
  /** 처리기를 등록합니다. 이미 있으면 교체합니다. 반환 함수는 이 처리기가 아직 등록돼 있을 때만 지웁니다. */
  setHandler(handler: () => Promise<boolean>): () => void;
  /** 이번 닫기 요청에서 창을 닫아도 되면 `true` 를 돌려줍니다. */
  decide(): Promise<boolean>;
  /** 앞선 닫기 요청을 아직 결정하는 중인지(사용자에게 묻는 중 등)입니다. */
  isDeciding(): boolean;
}

/**
 * 창 닫기 결정기를 만듭니다.
 * - 처리기가 없으면 바로 닫습니다.
 * - 처리기가 `false` 를 돌려주면 닫기를 취소하고, 그 밖의 값이면 닫습니다.
 * - 처리기가 예외를 던지면 닫습니다. 저장 실패 때문에 앱을 끌 수 없게 되면 안 되기 때문입니다.
 * - 처리기에는 시간 상한이 없습니다. "저장 / 저장 안 함 / 취소" 를 고르는 동안 얼마든지 기다립니다.
 *   프런트가 멈춘 경우는 JS 타이머로 잡을 수 없으므로, 셸(`close_watch.rs`)이 수신 확인
 *   ({@link respondToCloseRequest})이 오지 않을 때 창을 닫습니다.
 * - 결정 중에 또 닫기 요청이 오면(대화상자가 떠 있는 동안 닫기 버튼·Cmd+Q 를 다시 누름) 그 요청은
 *   취소하고 먼저 온 요청의 결정을 따릅니다.
 */
export function createCloseGuard(): CloseGuard {
  let current: (() => Promise<boolean>) | null = null;
  let deciding = false;

  return {
    setHandler(handler) {
      current = handler;
      return () => {
        if (current === handler) current = null;
      };
    },
    async decide() {
      const handler = current;
      if (!handler) return true;
      if (deciding) return false;
      deciding = true;
      try {
        return await settle(handler);
      } finally {
        deciding = false;
      }
    },
    isDeciding: () => deciding,
  };
}

/** 처리기를 실행해 닫아도 되는지로 바꿉니다. 예외는 기록하고 닫습니다. */
async function settle(handler: () => Promise<boolean>): Promise<boolean> {
  try {
    return (await handler()) !== false;
  } catch (error: unknown) {
    console.error('[mpdf] 닫기 처리기 오류로 저장 없이 창을 닫습니다', error);
    return true;
  }
}

/** 닫기 요청을 처리하면서 셸에 보내는 신호입니다. */
export interface CloseReports {
  /** 요청을 받았습니다(프런트가 멈추지 않았음). */
  acknowledge(): Promise<void>;
  /** 이 창이 닫기를 거절했습니다. 셸은 여러 창을 차례로 닫던 흐름을 멈춥니다. */
  declined(): Promise<void>;
  /** 곧 창이 사라집니다. 이 창의 탭 경로를 알립니다. */
  closing(): Promise<void>;
}

/**
 * 닫기 요청 하나에 응답합니다. 처리기를 부르기 전에 셸에 수신 확인을 먼저 보내, 처리기가 오래 걸려도
 * (대화상자 대기) 셸이 프런트가 멈춘 것으로 오해하지 않게 합니다.
 * 결정이 나면 거절을 알리거나, 창이 사라지기 전에 닫힘을 알리고 기다립니다. 신호 전송 실패는 기록만 하고 결정을 바꾸지 않습니다.
 * 앞선 요청을 결정하는 동안 겹쳐 온 요청은 취소하되 거절로 알리지 않습니다. 사용자가 아직 고르는 중이라 앞선 요청의 결정이 따로 갑니다.
 * 창을 닫아도 되면 `true` 입니다.
 */
export async function respondToCloseRequest(guard: CloseGuard, reports: CloseReports): Promise<boolean> {
  reports.acknowledge().catch((error: unknown) => {
    console.error('[mpdf] 닫기 요청 수신 확인을 보내지 못했습니다', error);
  });
  if (guard.isDeciding()) return false;
  const allowClose = await guard.decide();
  try {
    await (allowClose ? reports.closing() : reports.declined());
  } catch (error: unknown) {
    console.error('[mpdf] 닫기 결정을 셸에 알리지 못했습니다', error);
  }
  return allowClose;
}

/** 저장 대화상자의 파일 형식 필터입니다. */
export interface SaveFilter {
  name: string;
  /** 점 없는 소문자 확장자입니다. 첫 번째가 기본 확장자입니다. */
  extensions: string[];
}

/** 제안 이름의 확장자로 고르는 저장 필터 표입니다. 표에 없는 확장자·확장자 없음은 PDF 입니다. */
const SAVE_FILTERS: Record<string, SaveFilter> = {
  pdf: { name: 'PDF', extensions: ['pdf'] },
  md: { name: 'Markdown', extensions: ['md'] },
  txt: { name: '텍스트', extensions: ['txt'] },
};

/** 경로 마지막 이름의 확장자(소문자, 점 없음)입니다. 없으면 빈 문자열입니다. 맨 앞 점(".report")은 확장자가 아닙니다. */
function extensionOf(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * 저장 대화상자에 쓸 필터를 제안 이름의 확장자로 고릅니다(`문서-주석.md` → Markdown).
 * macOS 저장 대화상자는 허용 형식 밖의 확장자를 그대로 두지 않으므로, 텍스트 내보내기가 PDF 필터로
 * 열리면 안 되기 때문입니다.
 */
export function saveFilterFor(suggestedName: string): SaveFilter {
  return SAVE_FILTERS[extensionOf(suggestedName)] ?? SAVE_FILTERS.pdf!;
}

/**
 * 저장 경로의 마지막 이름에 확장자가 없으면 `.{extension}` 을 붙입니다. 끝이 점이면 점 뒤에 붙입니다.
 * 다른 확장자가 있으면 사용자가 고른 이름을 그대로 둡니다. 대개 OS 저장 대화상자가 필터 확장자를 이미
 * 붙이므로, 이 처리는 그러지 않은 경우를 위한 보완입니다.
 */
export function ensureExtension(path: string, extension: string): string {
  if (path.endsWith('.')) return `${path}${extension}`;
  return extensionOf(path) ? path : `${path}.${extension}`;
}

/**
 * Tauri 명령을 부릅니다. 거부값을 `IpcFailure` 로 감싸 목 백엔드와 같은 모양으로 맞춥니다.
 * Rust 는 `{ code, message }` 객체로 거부하므로(`src-tauri/src/error.rs`) `code` 는 오류 종류가 되고
 * `message`(취소면 `CANCELLED`)는 그대로 `Error.message` 가 됩니다.
 */
async function call<T>(command: string, args?: InvokeArgs): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw toError(error);
  }
}

/**
 * 알 수 없는 거부값을 `Error` 로 바꿉니다. 이미 `Error` 면 그대로 두고(화면은 `toIpcError` 로 종류를 얻음),
 * 그 밖의 값은 `toIpcError` 규칙으로 종류·메시지를 정해 `IpcFailure` 로 감쌉니다. 대화상자 플러그인처럼
 * 문자열로 거부하는 곳은 `'other'` 가 됩니다.
 */
function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  const { code, message } = toIpcError(error);
  return new IpcFailure(code, message);
}

/**
 * 이 창으로 온 이벤트를 구독합니다. 대상 없는 `listen()` 은 Rust 가 다른 창 하나에만 보낸(`emit_to`) 이벤트도 받으므로
 * 쓰지 않습니다. 모든 창에 보낸(`emit`) 이벤트는 이 구독으로도 옵니다.
 */
async function listenHere<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  try {
    return await getCurrentWebviewWindow().listen<T>(event, ({ payload }) => handler(payload));
  } catch (error) {
    throw toError(error);
  }
}

/** Tauri `invoke` 로 동작하는 백엔드를 만듭니다. */
export function createTauriBackend(): Backend {
  const hub = createOpenRequestHub();
  const closeGuard = createCloseGuard();
  let listening: Promise<void> | null = null;
  let closeListening: Promise<void> | null = null;
  /** 닫히는 창의 탭 경로를 읽는 함수입니다(`onCloseRequested` 의 `openPaths`). */
  let readOpenPaths: () => string[] = () => [];

  /**
   * 창 닫기 요청을 한 번만 구독합니다. JS 리스너가 있으면 Rust 가 닫기를 보류하고 이벤트를 보내며,
   * `@tauri-apps/api` 가 리스너 종료 후 `preventDefault` 가 없으면 `destroy()` 로 닫습니다
   * (`core:window:allow-destroy` 권한 필요). 처리기 예외가 리스너 밖으로 새면 `destroy()` 가 불리지 않아
   * 창이 닫히지 않으므로, 결정기가 예외·시간 초과를 모두 "닫기"로 바꿉니다.
   */
  function ensureCloseListening(): Promise<void> {
    closeListening ??= getCurrentWindow()
      .onCloseRequested(async (event) => {
        const allowClose = await respondToCloseRequest(closeGuard, {
          acknowledge: () => call('acknowledge_close_request'),
          declined: () => call('close_request_declined'),
          closing: async () => call('window_closing', { paths: readOpenPaths() }),
        });
        if (!allowClose) event.preventDefault();
      })
      .then(
        () => undefined,
        (error: unknown) => {
          closeListening = null;
          throw toError(error);
        },
      );
    return closeListening;
  }

  /**
   * Rust 의 열기 요청 이벤트와 창에 끌어다 놓기 이벤트를 한 번만 구독해 중계기로 보냅니다.
   * 등록에 실패하면 다음 호출 때 다시 시도합니다.
   */
  function ensureListening(): Promise<void> {
    listening ??= Promise.all([
      listenHere<string[]>(OPEN_FILES_EVENT, (paths) => hub.publish(pdfPathsOnly(paths))),
      getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === 'drop') hub.publish(pdfPathsOnly(event.payload.paths));
      }),
    ]).then(
      () => undefined,
      (error: unknown) => {
        listening = null;
        throw toError(error);
      },
    );
    return listening;
  }

  return {
    pdfiumVersion: () => call('pdfium_version'),

    openDocument: (path) => call('open_document', { path }),
    closeDocument: (docId) => call('close_document', { docId }),

    pageSizes: (docId) => call('page_sizes', { docId }),
    pageInfo: (docId, page) => call('page_info', { docId, page }),

    renderTile: async (request) => decodeBitmap(await call<unknown>('render_tile', { request })),
    cancelRenders: (docId, requestIds) => call('cancel_renders', { docId, requestIds }),
    renderThumbnail: async (docId, page, maxSize) =>
      decodeBitmap(await call<unknown>('render_thumbnail', { docId, page, maxSize })),

    outline: (docId) => call('outline', { docId }),
    search: (docId, query, options, fromPage, pageCount) =>
      call('search', { docId, query, options, fromPage, pageCount }),
    textRects: (docId, page, from, to) => call('text_rects', { docId, page, from, to }),

    pickPdfFiles: async () => {
      try {
        const selected = await open({
          multiple: true,
          directory: false,
          filters: [{ name: 'PDF', extensions: ['pdf'] }],
        });
        return selected ?? [];
      } catch (error) {
        throw toError(error);
      }
    },
    recentFiles: () => call('recent_files'),
    touchRecent: (path, pageCount) => call('touch_recent', { path, pageCount }),
    setRecentPinned: (path, pinned) => call('set_recent_pinned', { path, pinned }),
    removeRecent: (path) => call('remove_recent', { path }),
    revealRecent: (path) => call('reveal_recent', { path }),
    coverThumbnail: async (path, maxSize) => decodeBitmap(await call<unknown>('cover_thumbnail', { path, maxSize })),
    saveView: (path, view) => call('save_view', { path, view }),
    bookmarks: (path) => call('bookmarks', { path }),
    setBookmarks: (path, bookmarks) => call('set_bookmarks', { path, bookmarks }),

    takePendingFiles: async () => {
      // 리스너를 먼저 등록해야 Rust 가 이벤트 모드로 바뀐 직후의 요청을 놓치지 않습니다.
      await ensureListening();
      return call<string[]>('take_pending_files');
    },
    onOpenRequest: async (handler) => {
      await ensureListening();
      return hub.subscribe(handler);
    },
    onCloseRequested: async (handler, openPaths = () => []) => {
      await ensureCloseListening();
      readOpenPaths = openPaths;
      return closeGuard.setHandler(handler);
    },
    listAnnotations: (docId, fromPage, pageCount) =>
      call('list_annotations', { docId, fromPage, pageCount }),
    applyAnnotationOps: (docId, ops) => call('apply_annotation_ops', { docId, ops }),
    setDocState: (docId, state) => call('set_doc_state', { docId, state }),
    takeRecoveredOps: (docId) => call('take_recovered_ops', { docId }),
    discardRecoveredOps: (docId) => call('discard_recovered_ops', { docId }),
    save: (docId) => call('save', { docId }),
    saveAs: (docId, path) => call('save_as', { docId, path }),
    pickSavePath: async (suggestedName, options) => {
      const filter = saveFilterFor(suggestedName);
      try {
        const picked = await saveDialog({ defaultPath: suggestedName, filters: [filter] });
        return picked === null || options?.exactPath ? picked : ensureExtension(picked, filter.extensions[0]!);
      } catch (error) {
        throw toError(error);
      }
    },
    textBoxFont: () => call('text_box_font'),

    applyPageEdits: (docId, edit, targetPath, docState) =>
      call('apply_page_edits', { docId, edit, targetPath: targetPath ?? null, docState: docState ?? null }),
    extractPages: (docId, ranges, targetPath) => call('extract_pages', { docId, ranges, targetPath }),
    exportAnnotatedPages: (docId, ranges, targetPath) => call('export_annotated_pages', { docId, ranges, targetPath }),
    splitEvery: (docId, pagesPerFile, targetDir, baseName) =>
      call('split_every', { docId, pagesPerFile, targetDir, baseName }),
    mergeFiles: (paths, targetPath) => call('merge_files', { paths, targetPath }),
    print: (docId) => call('print', { docId }),
    pickFolder: async () => {
      try {
        const picked = await open({ directory: true, multiple: false });
        return picked ?? null;
      } catch (error) {
        throw toError(error);
      }
    },
    writeTextFile: (path, text) => call('write_text_file', { path, text }),
    cacheInfo: () => call('cache_info'),
    clearThumbnailCache: () => call('clear_thumbnail_cache'),
    clearRecent: () => call('clear_recent'),

    // 읽기 편의. 명령 이름은 계약이며 Rust 쪽 구현은 셸 트랙이 맡습니다.
    docSettings: (path) => call('doc_settings', { path }),
    setDocSettings: (path, settings) => call('set_doc_settings', { path, settings }),
    pageLinks: (docId, page) => call('page_links', { docId, page }),
    regionText: (docId, page, rect) => call('region_text', { docId, page, rect }),
    startDocumentOcr: (docId, targetPath, ranges, jobId, onProgress) =>
      call('start_document_ocr', { docId, targetPath, ranges, jobId, onProgress: new Channel(onProgress) }),
    cancelDocumentOcr: (jobId) => call('cancel_document_ocr', { jobId }),
    recognizeText: (request) => call('recognize_text', { request }),
    copyText: (text) => call('copy_text', { text }),
    copyImage: (request) => call('copy_image', { request }),
    openExternal: (url) => call('open_external', { url }),
    setFullscreen: (on) => call('set_fullscreen', { on }),
    isFullscreen: () => call('is_fullscreen'),
    setDocumentTitle: (name, dirty) => call('set_document_title', { name, dirty }),

    updateStatus: () => call('update_status'),
    updateCheck: () => call('update_check'),
    updateAutoGet: () => call('update_auto_get'),
    updateAutoSet: (enabled) => call('update_auto_set', { enabled }),
    updateRestart: (paths) => call('update_restart', { reopen: paths }),
    onUpdateChanged: (handler) => listenHere<UpdateInfo>(UPDATE_CHANGED_EVENT, handler),

    // 메뉴 명령은 화면이 뜬 뒤 사용자가 누르는 것이라 구독 전 도착분은 보관하지 않습니다.
    onMenuCommand: (handler) =>
      listenHere<unknown>(MENU_COMMAND_EVENT, (command) => {
        if (isMenuCommand(command)) handler(command);
        else console.warn('[mpdf] 알 수 없는 메뉴 명령을 무시합니다', command);
      }),

    newWindow: () => call('new_window'),
    listWindows: () => call('list_windows'),
    closeOtherWindows: () => call('close_other_windows'),
    notifyWindows: (topic) => call('notify_windows', { topic }),
    onSharedChanged: (handler) =>
      listenHere<{ topic: unknown }>(SHARED_CHANGED_EVENT, ({ topic }) => {
        if (isSharedTopic(topic)) handler(topic);
        else console.warn('[mpdf] 알 수 없는 공유 값의 변경을 무시합니다', topic);
      }),
    onActivateDoc: (handler) => listenHere<{ docId: DocId }>(ACTIVATE_DOC_EVENT, ({ docId }) => handler(docId)),

    supportsWindows: () => true,
    bringToFront: () => call('bring_to_front'),
    windowAt: (x, y) => call('window_at', { x, y }),
    pointerState: () => call('pointer_state'),
    // 형식은 PhysicalPosition 이지만 macOS 의 값은 논리 좌표입니다(wry 가 draggingLocation 을 배율 없이 넣음). 바꾸지 않고 넘깁니다.
    onDragOver: async (handler) => {
      try {
        return await getCurrentWebview().onDragDropEvent(({ payload }) => {
          handler(payload.type === 'leave' ? null : { x: payload.position.x, y: payload.position.y });
        });
      } catch (error) {
        throw toError(error);
      }
    },
    destroyWindow: async () => {
      try {
        await getCurrentWindow().destroy();
      } catch (error) {
        throw toError(error);
      }
    },
    transferTabBegin: (docId, payload, target) => call('transfer_tab_begin', { docId, payload, target }),
    pendingAdoptions: () => call('pending_adoptions'),
    transferTabTake: (token) => call('transfer_tab_take', { token }),
    transferTabCommit: (token) => call('transfer_tab_commit', { token }),
    transferTabFail: (token, reason) => call('transfer_tab_fail', { token, reason }),
    mergeAllWindows: () => call('merge_all_windows'),
    onAdoptTab: (handler) => listenHere<{ token: string }>(ADOPT_TAB_EVENT, ({ token }) => handler(token)),
    onTabAdopted: (handler) => listenHere<{ token: string; docId: DocId }>(TAB_ADOPTED_EVENT, handler),
    onTabTransferFailed: (handler) => listenHere<{ token: string; reason: string }>(TAB_TRANSFER_FAILED_EVENT, handler),
    onSendTabs: (handler) => listenHere<{ to: string }>(SEND_TABS_EVENT, ({ to }) => handler(to)),
  };
}
