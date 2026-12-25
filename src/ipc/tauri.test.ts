import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Backend } from './backend';
import { IpcFailure, isCancelled, toIpcError } from './errors';
import {
  createCloseGuard,
  createOpenRequestHub,
  decodeBitmap,
  ensureExtension,
  isMenuCommand,
  pdfPathsOnly,
  respondToCloseRequest,
  saveFilterFor,
  createTauriBackend,
} from './tauri';
import { CANCELLED, type Bookmark, type DocSettings, type DocState, type RegionRequest, type UpdateInfo } from './types';

// 명령 배선 시험에서만 invoke 를 바꿔 끼웁니다. 나머지 내보내기는 원래 것을 씁니다.
vi.mock(import('@tauri-apps/api/core'), async (importOriginal) => ({
  ...(await importOriginal()),
  invoke: vi.fn(),
}));
vi.mock(import('@tauri-apps/api/event'), async (importOriginal) => ({
  ...(await importOriginal()),
  listen: vi.fn(),
}));
// 대화상자 플러그인은 node_modules 에서 그대로 실행돼 그 안의 invoke 목이 닿지 않으므로 직접 바꿉니다.
vi.mock(import('@tauri-apps/plugin-dialog'), async (importOriginal) => ({
  ...(await importOriginal()),
  open: vi.fn(),
  save: vi.fn(),
}));

/** Rust `Bitmap::into_wire` 와 같은 형식의 바이트열을 만듭니다. */
function wire(width: number, height: number, fill: (i: number) => number): ArrayBuffer {
  const buffer = new ArrayBuffer(8 + width * height * 4);
  const view = new DataView(buffer);
  view.setUint32(0, width, true);
  view.setUint32(4, height, true);
  const body = new Uint8Array(buffer, 8);
  body.forEach((_, i) => {
    body[i] = fill(i);
  });
  return buffer;
}

describe('decodeBitmap', () => {
  it('앞 8바이트의 너비·높이(LE)를 읽고 RGBA 를 복사 없이 가리킵니다', () => {
    // 300 = 0x012C 로 두 바이트 이상을 써서 엔디언을 확인합니다.
    const buffer = wire(300, 2, (i) => i % 251);
    const bitmap = decodeBitmap(buffer);

    expect(bitmap.width).toBe(300);
    expect(bitmap.height).toBe(2);
    expect(bitmap.rgba.length).toBe(300 * 2 * 4);
    expect(bitmap.rgba.buffer).toBe(buffer);
    expect(bitmap.rgba.byteOffset).toBe(8);
    expect(bitmap.rgba[0]).toBe(0);
    expect(bitmap.rgba[1000]).toBe(1000 % 251);
  });

  it('IPC 가 postMessage 로 대체돼 숫자 배열로 와도 풉니다', () => {
    const numbers = Array.from(new Uint8Array(wire(1, 1, (i) => 10 + i)));
    const bitmap = decodeBitmap(numbers);

    expect(bitmap.width).toBe(1);
    expect(Array.from(bitmap.rgba)).toEqual([10, 11, 12, 13]);
  });

  it('바이트 뷰로 와도 오프셋을 지켜 풉니다', () => {
    const padded = new Uint8Array(4 + 8 + 4);
    padded.set(new Uint8Array(wire(1, 1, () => 7)), 4);
    const bitmap = decodeBitmap(padded.subarray(4));

    expect(Array.from(bitmap.rgba)).toEqual([7, 7, 7, 7]);
  });

  it('빈 쪽(0×0)도 오류 없이 풉니다', () => {
    const bitmap = decodeBitmap(wire(0, 0, () => 0));
    expect(bitmap.rgba.length).toBe(0);
  });

  it('앞머리보다 짧거나 길이가 맞지 않으면 거부합니다', () => {
    expect(() => decodeBitmap(new ArrayBuffer(4))).toThrow(/너무 짧/);
    const truncated = wire(2, 2, () => 0).slice(0, 8 + 15);
    expect(() => decodeBitmap(truncated)).toThrow(/길이가 맞지/);
    expect(() => decodeBitmap('not bytes')).toThrow(/형식을 알 수 없/);
  });
});

describe('pdfPathsOnly', () => {
  it('확장자가 .pdf 인 경로만 대소문자 없이 남깁니다', () => {
    expect(
      pdfPathsOnly(['/a/책.pdf', '/a/B.PDF', 'C:\\docs\\c.Pdf', '/a/d.pdf.txt', '/a/folder', '/a/e.png']),
    ).toEqual(['/a/책.pdf', '/a/B.PDF', 'C:\\docs\\c.Pdf']);
  });
});

describe('createOpenRequestHub', () => {
  it('구독자가 없을 때 온 요청은 모았다가 첫 구독자에게 순서대로 넘깁니다', () => {
    const hub = createOpenRequestHub();
    hub.publish(['/a.pdf']);
    hub.publish([]);
    hub.publish(['/b.pdf', '/c.pdf']);

    const received: string[][] = [];
    hub.subscribe((paths) => received.push(paths));
    expect(received).toEqual([['/a.pdf'], ['/b.pdf', '/c.pdf']]);

    // 모은 요청은 한 번만 넘깁니다.
    const late: string[][] = [];
    hub.subscribe((paths) => late.push(paths));
    expect(late).toEqual([]);
  });

  it('구독 중에는 바로 전달하고, 구독을 끊으면 더 받지 않습니다', () => {
    const hub = createOpenRequestHub();
    const received: string[][] = [];
    const unsubscribe = hub.subscribe((paths) => received.push(paths));

    hub.publish(['/a.pdf']);
    unsubscribe();
    hub.publish(['/b.pdf']);

    expect(received).toEqual([['/a.pdf']]);
  });
});

describe('createCloseGuard', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('처리기가 없으면 바로 닫습니다', async () => {
    await expect(createCloseGuard().decide()).resolves.toBe(true);
  });

  it('처리기 결과가 false 면 닫기를 취소하고 true 면 닫습니다', async () => {
    const guard = createCloseGuard();
    guard.setHandler(async () => false);
    await expect(guard.decide()).resolves.toBe(false);

    guard.setHandler(async () => true);
    await expect(guard.decide()).resolves.toBe(true);
  });

  it('다시 등록하면 앞 처리기를 교체하고, 앞 처리기의 해제 함수는 새 처리기를 지우지 않습니다', async () => {
    const guard = createCloseGuard();
    const first = vi.fn(async () => false);
    const second = vi.fn(async () => true);
    const removeFirst = guard.setHandler(first);
    const removeSecond = guard.setHandler(second);

    removeFirst();
    await expect(guard.decide()).resolves.toBe(true);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    removeSecond();
    await guard.decide();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('처리기가 예외를 던지면(비동기·동기 모두) 닫기를 막지 않습니다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const guard = createCloseGuard();
    guard.setHandler(async () => {
      throw new Error('저장 실패');
    });
    await expect(guard.decide()).resolves.toBe(true);

    guard.setHandler((() => {
      throw new Error('동기 예외');
    }) as () => Promise<boolean>);
    await expect(guard.decide()).resolves.toBe(true);
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it('처리기에는 시간 상한이 없어, 사용자가 대화상자에서 고르는 동안 몇 분이라도 기다립니다', async () => {
    vi.useFakeTimers();
    let answer: (value: boolean) => void = () => {};
    const guard = createCloseGuard();
    guard.setHandler(() => new Promise<boolean>((resolve) => (answer = resolve)));

    let settled = false;
    const decision = guard.decide().then((value) => {
      settled = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(settled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    answer(false);
    await expect(decision).resolves.toBe(false);
  });

  it('결정 중에 다시 닫기 요청이 오면 그 요청은 취소하고 처리기를 한 번만 부릅니다', async () => {
    let finish: (value: boolean) => void = () => {};
    const handler = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const guard = createCloseGuard();
    guard.setHandler(handler);

    const first = guard.decide();
    await expect(guard.decide()).resolves.toBe(false);
    finish(true);
    await expect(first).resolves.toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);

    // 결정이 끝나면 다음 요청은 다시 처리기를 부릅니다.
    const next = guard.decide();
    // 처리기는 다음 마이크로태스크에서 불리므로, 불린 뒤에 끝냅니다.
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    finish(false);
    await expect(next).resolves.toBe(false);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe('isMenuCommand', () => {
  it('알려진 명령만 통과시키고 모르는 값·문자열이 아닌 값은 거릅니다', () => {
    expect(isMenuCommand('close-tab')).toBe(true);
    expect(isMenuCommand('save-as')).toBe(true);
    for (const command of [
      'settings',
      'print',
      'overview',
      'focus-mode',
      'reading-fullscreen',
      'layout-continuous',
      'layout-single',
      'layout-spread',
      'check-update',
    ]) {
      expect(isMenuCommand(command)).toBe(true);
    }
    expect(isMenuCommand('format-disk')).toBe(false);
    expect(isMenuCommand('toString')).toBe(false);
    expect(isMenuCommand('')).toBe(false);
    expect(isMenuCommand(null)).toBe(false);
    expect(isMenuCommand(['close-tab'])).toBe(false);
  });
});

describe('respondToCloseRequest', () => {
  afterEach(() => vi.restoreAllMocks());

  it('처리기를 부르기 전에 셸에 수신 확인을 먼저 보냅니다', async () => {
    const order: string[] = [];
    const guard = createCloseGuard();
    guard.setHandler(async () => {
      order.push('handler');
      return true;
    });

    const allowClose = await respondToCloseRequest(guard, async () => {
      order.push('acknowledge');
    });
    expect(allowClose).toBe(true);
    expect(order).toEqual(['acknowledge', 'handler']);
  });

  it('처리기가 없어도 수신 확인을 보내고 닫습니다', async () => {
    const acknowledge = vi.fn(async () => {});
    await expect(respondToCloseRequest(createCloseGuard(), acknowledge)).resolves.toBe(true);
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  it('수신 확인을 보내지 못해도 처리기 결정을 따릅니다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const guard = createCloseGuard();
    guard.setHandler(async () => false);

    const allowClose = await respondToCloseRequest(guard, () => Promise.reject(new Error('ipc 끊김')));
    expect(allowClose).toBe(false);
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledTimes(1));
  });
});

describe('ensureExtension', () => {
  it('확장자가 없을 때만 주어진 확장자를 붙입니다', () => {
    expect(ensureExtension('/Users/me/보고서', 'pdf')).toBe('/Users/me/보고서.pdf');
    expect(ensureExtension('/Users/me/보고서.pdf', 'pdf')).toBe('/Users/me/보고서.pdf');
    expect(ensureExtension('/Users/me/REPORT.PDF', 'pdf')).toBe('/Users/me/REPORT.PDF');
    expect(ensureExtension('/Users/me/notes.txt', 'pdf')).toBe('/Users/me/notes.txt');
    expect(ensureExtension('/Users/me/문서-주석', 'md')).toBe('/Users/me/문서-주석.md');
  });

  it('폴더 이름의 점, 끝의 점, 맨 앞의 점을 확장자로 보지 않습니다', () => {
    expect(ensureExtension('/Users/me/v1.2/보고서', 'pdf')).toBe('/Users/me/v1.2/보고서.pdf');
    expect(ensureExtension('C:\\docs.old\\report', 'pdf')).toBe('C:\\docs.old\\report.pdf');
    expect(ensureExtension('/Users/me/report.', 'pdf')).toBe('/Users/me/report.pdf');
    expect(ensureExtension('/Users/me/.hidden', 'pdf')).toBe('/Users/me/.hidden.pdf');
  });
});

describe('saveFilterFor', () => {
  it('제안 이름의 확장자로 필터를 고르고, 모르는 확장자·확장자 없음은 PDF 입니다', () => {
    expect(saveFilterFor('문서-주석.md')).toEqual({ name: 'Markdown', extensions: ['md'] });
    expect(saveFilterFor('요약.TXT').extensions).toEqual(['txt']);
    expect(saveFilterFor('책 (주석).pdf').extensions).toEqual(['pdf']);
    expect(saveFilterFor('책')).toEqual({ name: 'PDF', extensions: ['pdf'] });
    expect(saveFilterFor('그림.png').extensions).toEqual(['pdf']);
    expect(saveFilterFor('.md').extensions).toEqual(['pdf']);
  });
});

describe('createTauriBackend 명령 배선', () => {
  const mark: Bookmark = { page: 3, label: '3장', createdAt: 1798080561916 };
  const view = { page: 1, pageOffset: 0.5, zoomMode: 'fit-width' as const, zoom: 1 };
  const point = { x: 1, y: 2 };
  const rect = { left: 10, bottom: 20, right: 110, top: 70 };
  const docState: DocState = { bookmarks: [mark], bookPageStart: 2, view: { page: 1, pageOffset: 0.5, savedAt: 1798080561916 } };
  const region: RegionRequest = { docId: 1, page: 2, scale: 4, x: 8, y: 16, width: 400, height: 200, rotate: 90 };
  const settings: DocSettings = {
    layoutMode: 'spread',
    coverAlone: false,
    cropMargins: true,
    crop: null,
    bookPageStart: 12,
  };

  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValue([]);
  });

  /** [메서드, 부르는 법, Rust 명령 이름, 인자(camelCase)] 입니다. Rust 인자 이름은 snake_case 로 받습니다. */
  const cases: Array<[string, (backend: Backend) => Promise<unknown>, string, Record<string, unknown> | undefined]> = [
    ['bookmarks', (b) => b.bookmarks('/docs/책.pdf'), 'bookmarks', { path: '/docs/책.pdf' }],
    ['setBookmarks', (b) => b.setBookmarks('/docs/책.pdf', [mark]), 'set_bookmarks', { path: '/docs/책.pdf', bookmarks: [mark] }],
    ['setBookmarks(빈 목록)', (b) => b.setBookmarks('/a.pdf', []), 'set_bookmarks', { path: '/a.pdf', bookmarks: [] }],
    ['pdfiumVersion', (b) => b.pdfiumVersion(), 'pdfium_version', undefined],
    ['openDocument', (b) => b.openDocument('/a.pdf'), 'open_document', { path: '/a.pdf' }],
    ['closeDocument', (b) => b.closeDocument(1), 'close_document', { docId: 1 }],
    ['pageSizes', (b) => b.pageSizes(1), 'page_sizes', { docId: 1 }],
    ['pageInfo', (b) => b.pageInfo(1, 2), 'page_info', { docId: 1, page: 2 }],
    ['cancelRenders', (b) => b.cancelRenders(1, [5, 6]), 'cancel_renders', { docId: 1, requestIds: [5, 6] }],
    ['outline', (b) => b.outline(1), 'outline', { docId: 1 }],
    [
      'search',
      (b) => b.search(1, '책', { matchCase: true, wholeWord: false }, 2, 3),
      'search',
      { docId: 1, query: '책', options: { matchCase: true, wholeWord: false }, fromPage: 2, pageCount: 3 },
    ],
    ['textRects', (b) => b.textRects(1, 2, point, point), 'text_rects', { docId: 1, page: 2, from: point, to: point }],
    ['recentFiles', (b) => b.recentFiles(), 'recent_files', undefined],
    ['touchRecent', (b) => b.touchRecent('/a.pdf'), 'touch_recent', { path: '/a.pdf' }],
    ['touchRecent(쪽 수와 함께)', (b) => b.touchRecent('/a.pdf', 300), 'touch_recent', { path: '/a.pdf', pageCount: 300 }],
    ['setRecentPinned', (b) => b.setRecentPinned('/a.pdf', true), 'set_recent_pinned', { path: '/a.pdf', pinned: true }],
    ['removeRecent', (b) => b.removeRecent('/a.pdf'), 'remove_recent', { path: '/a.pdf' }],
    ['revealRecent', (b) => b.revealRecent('/a.pdf'), 'reveal_recent', { path: '/a.pdf' }],
    ['saveView', (b) => b.saveView('/a.pdf', view), 'save_view', { path: '/a.pdf', view }],
    ['listAnnotations', (b) => b.listAnnotations(1, 2, 3), 'list_annotations', { docId: 1, fromPage: 2, pageCount: 3 }],
    ['applyAnnotationOps', (b) => b.applyAnnotationOps(1, []), 'apply_annotation_ops', { docId: 1, ops: [] }],
    ['takeRecoveredOps', (b) => b.takeRecoveredOps(1), 'take_recovered_ops', { docId: 1 }],
    ['discardRecoveredOps', (b) => b.discardRecoveredOps(1), 'discard_recovered_ops', { docId: 1 }],
    ['save', (b) => b.save(1), 'save', { docId: 1 }],
    ['saveAs', (b) => b.saveAs(1, '/b.pdf'), 'save_as', { docId: 1, path: '/b.pdf' }],
    ['textBoxFont', (b) => b.textBoxFont(), 'text_box_font', undefined],
    [
      'applyPageEdits(같은 파일)',
      (b) => b.applyPageEdits(1, { pages: [{ source: 2, rotateBy: 90 }] }),
      'apply_page_edits',
      { docId: 1, edit: { pages: [{ source: 2, rotateBy: 90 }] }, targetPath: null, docState: null },
    ],
    [
      'applyPageEdits(새 파일)',
      (b) => b.applyPageEdits(1, { pages: [{ source: 0, rotateBy: 0 }] }, '/out.pdf'),
      'apply_page_edits',
      { docId: 1, edit: { pages: [{ source: 0, rotateBy: 0 }] }, targetPath: '/out.pdf', docState: null },
    ],
    [
      'applyPageEdits(문서 상태 묶음과 함께)',
      (b) => b.applyPageEdits(1, { pages: [{ source: 0, rotateBy: 0 }] }, undefined, docState),
      'apply_page_edits',
      { docId: 1, edit: { pages: [{ source: 0, rotateBy: 0 }] }, targetPath: null, docState },
    ],
    ['setDocState', (b) => b.setDocState(1, docState), 'set_doc_state', { docId: 1, state: docState }],
    [
      'extractPages',
      (b) => b.extractPages(1, [{ first: 0, last: 2 }], '/part.pdf'),
      'extract_pages',
      { docId: 1, ranges: [{ first: 0, last: 2 }], targetPath: '/part.pdf' },
    ],
    [
      'splitEvery',
      (b) => b.splitEvery(1, 10, '/out', '책'),
      'split_every',
      { docId: 1, pagesPerFile: 10, targetDir: '/out', baseName: '책' },
    ],
    ['mergeFiles', (b) => b.mergeFiles(['/a.pdf', '/b.pdf'], '/ab.pdf'), 'merge_files', { paths: ['/a.pdf', '/b.pdf'], targetPath: '/ab.pdf' }],
    ['print', (b) => b.print(1), 'print', { docId: 1 }],
    ['writeTextFile', (b) => b.writeTextFile('/요약.txt', '내용'), 'write_text_file', { path: '/요약.txt', text: '내용' }],
    ['cacheInfo', (b) => b.cacheInfo(), 'cache_info', undefined],
    ['clearThumbnailCache', (b) => b.clearThumbnailCache(), 'clear_thumbnail_cache', undefined],
    ['clearRecent', (b) => b.clearRecent(), 'clear_recent', undefined],
    ['docSettings', (b) => b.docSettings('/docs/책.pdf'), 'doc_settings', { path: '/docs/책.pdf' }],
    [
      'setDocSettings',
      (b) => b.setDocSettings('/docs/책.pdf', settings),
      'set_doc_settings',
      { path: '/docs/책.pdf', settings },
    ],
    ['pageLinks', (b) => b.pageLinks(1, 2), 'page_links', { docId: 1, page: 2 }],
    ['regionText', (b) => b.regionText(1, 2, rect), 'region_text', { docId: 1, page: 2, rect }],
    ['recognizeText', (b) => b.recognizeText(region), 'recognize_text', { request: region }],
    ['copyText', (b) => b.copyText('가나다 ABC'), 'copy_text', { text: '가나다 ABC' }],
    ['copyImage', (b) => b.copyImage(region), 'copy_image', { request: region }],
    ['openExternal', (b) => b.openExternal('https://example.com/'), 'open_external', { url: 'https://example.com/' }],
    ['setFullscreen', (b) => b.setFullscreen(true), 'set_fullscreen', { on: true }],
    ['isFullscreen', (b) => b.isFullscreen(), 'is_fullscreen', undefined],
    [
      'setDocumentTitle',
      (b) => b.setDocumentTitle('책.pdf', true),
      'set_document_title',
      { name: '책.pdf', dirty: true },
    ],
    [
      'setDocumentTitle(기본 제목)',
      (b) => b.setDocumentTitle(null, false),
      'set_document_title',
      { name: null, dirty: false },
    ],
    ['updateStatus', (b) => b.updateStatus(), 'update_status', undefined],
    ['updateCheck', (b) => b.updateCheck(), 'update_check', undefined],
    ['updateAutoGet', (b) => b.updateAutoGet(), 'update_auto_get', undefined],
    ['updateAutoSet', (b) => b.updateAutoSet(false), 'update_auto_set', { enabled: false }],
    ['updateRestart', (b) => b.updateRestart(['/a.pdf', '/책.pdf']), 'update_restart', { reopen: ['/a.pdf', '/책.pdf'] }],
  ];

  it.each(cases)('%s 는 Rust 명령으로 이어집니다', async (_name, run, command, args) => {
    await run(createTauriBackend());
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(command, args);
  });

  it('coverThumbnail 은 cover_thumbnail 의 원시 바이트를 비트맵으로 풉니다', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(wire(2, 3, () => 9));
    const bitmap = await createTauriBackend().coverThumbnail('/a.pdf', 512);
    expect(invoke).toHaveBeenCalledWith('cover_thumbnail', { path: '/a.pdf', maxSize: 512 });
    expect([bitmap.width, bitmap.height, bitmap.rgba[0]]).toEqual([2, 3, 9]);
  });

  it('onUpdateChanged 는 Rust 이벤트의 내용을 그대로 넘기고, 구독 해제 함수를 돌려줍니다', async () => {
    const off = vi.fn();
    vi.mocked(listen).mockResolvedValueOnce(off);
    const received: UpdateInfo[] = [];
    const unsubscribe = await createTauriBackend().onUpdateChanged((info) => received.push(info));

    const [event, handler] = vi.mocked(listen).mock.lastCall!;
    expect(event).toBe('mpdf://update-changed');
    const payload: UpdateInfo = { currentVersion: '1.0.0', status: { type: 'ready', version: '1.1.0', notes: '' }, autoCheck: true };
    handler({ event, id: 1, payload });
    expect(received).toEqual([payload]);
    unsubscribe();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('pickSavePath 는 제안 이름의 확장자로 필터를 고르고, 빠진 확장자를 붙입니다', async () => {
    vi.mocked(save).mockResolvedValueOnce('/Users/me/문서-주석');
    await expect(createTauriBackend().pickSavePath('문서-주석.md')).resolves.toBe('/Users/me/문서-주석.md');
    expect(save).toHaveBeenLastCalledWith({
      defaultPath: '문서-주석.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });

    vi.mocked(save).mockResolvedValueOnce('/Users/me/책.pdf');
    await expect(createTauriBackend().pickSavePath('책 (주석).pdf')).resolves.toBe('/Users/me/책.pdf');
    expect(save).toHaveBeenLastCalledWith({
      defaultPath: '책 (주석).pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
  });

  it('pickSavePath·pickFolder 를 취소하면 null 입니다', async () => {
    vi.mocked(save).mockResolvedValueOnce(null);
    vi.mocked(open).mockResolvedValueOnce(null);
    await expect(createTauriBackend().pickSavePath('a.pdf')).resolves.toBeNull();
    await expect(createTauriBackend().pickFolder()).resolves.toBeNull();
  });

  it('pickFolder 는 폴더 하나를 고르는 열기 대화상자를 씁니다', async () => {
    vi.mocked(open).mockResolvedValueOnce('/Users/me/나눈 파일');
    await expect(createTauriBackend().pickFolder()).resolves.toBe('/Users/me/나눈 파일');
    expect(open).toHaveBeenLastCalledWith({ directory: true, multiple: false });
  });

  it('bookmarks 는 Rust 가 돌려준 목록을 그대로 넘깁니다', async () => {
    vi.mocked(invoke).mockResolvedValue([mark]);
    await expect(createTauriBackend().bookmarks('/docs/책.pdf')).resolves.toEqual([mark]);
  });

  /** 명령의 거부값을 잡아 돌려줍니다. 거부되지 않으면 시험을 실패시킵니다. */
  async function rejection(run: Promise<unknown>): Promise<unknown> {
    try {
      await run;
    } catch (error) {
      return error;
    }
    throw new Error('거부돼야 하는데 성공했습니다');
  }

  it('Rust 의 { code, message } 거부는 code 를 실은 IpcFailure 가 되고 message 는 원문입니다', async () => {
    vi.mocked(invoke).mockRejectedValue({ code: 'disk-full', message: '책갈피를 저장하지 못했습니다: 디스크 가득 참' });
    const error = await rejection(createTauriBackend().setBookmarks('/a.pdf', [mark]));
    expect(error).toBeInstanceOf(IpcFailure);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('책갈피를 저장하지 못했습니다: 디스크 가득 참');
    expect(toIpcError(error)).toEqual({ code: 'disk-full', message: '책갈피를 저장하지 못했습니다: 디스크 가득 참' });
  });

  it('열기 실패의 종류가 화면까지 살아 옵니다(암호·손상·없는 파일)', async () => {
    const cases = [
      { code: 'password-required', message: 'PDFium 오류: PdfiumLibraryInternalError(PasswordError)' },
      { code: 'invalid-document', message: 'PDFium 오류: PdfiumLibraryInternalError(FormatError)' },
      { code: 'not-found', message: '입출력 오류: No such file or directory (os error 2)' },
    ] as const;
    for (const rust of cases) {
      vi.mocked(invoke).mockRejectedValueOnce(rust);
      expect(toIpcError(await rejection(createTauriBackend().openDocument('/a.pdf')))).toEqual(rust);
    }
  });

  it('Rust 의 취소 거부는 message 가 CANCELLED 라 옛 비교와 isCancelled 모두 통과합니다', async () => {
    vi.mocked(invoke).mockRejectedValue({ code: 'cancelled', message: CANCELLED });
    const error = await rejection(
      createTauriBackend().renderTile({
        docId: 1,
        page: 0,
        scale: 1,
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        requestId: 9,
        withAnnotations: false,
      }),
    );
    expect((error as Error).message).toBe(CANCELLED);
    expect(isCancelled(error)).toBe(true);
    expect(toIpcError(error).code).toBe('cancelled');
  });

  it('문자열 거부(대화상자 플러그인 등)는 code other 인 IpcFailure 이고, 모르는 code 도 other 입니다', async () => {
    vi.mocked(invoke).mockRejectedValueOnce('권한이 없습니다');
    const text = await rejection(createTauriBackend().recentFiles());
    expect(text).toBeInstanceOf(IpcFailure);
    expect(toIpcError(text)).toEqual({ code: 'other', message: '권한이 없습니다' });

    vi.mocked(invoke).mockRejectedValueOnce({ code: 'ENOSPC', message: '디스크' });
    expect(toIpcError(await rejection(createTauriBackend().recentFiles()))).toEqual({ code: 'other', message: '디스크' });

    vi.mocked(save).mockRejectedValueOnce('대화상자를 열 수 없습니다');
    const dialog = await rejection(createTauriBackend().pickSavePath('a.pdf'));
    expect(toIpcError(dialog)).toEqual({ code: 'other', message: '대화상자를 열 수 없습니다' });
  });

  it('글자 인식을 지원하지 않는 OS 의 거부는 unsupported 로 화면까지 옵니다', async () => {
    const rust = { code: 'unsupported', message: '이 운영체제에서는 글자 인식을 지원하지 않습니다' } as const;
    vi.mocked(invoke).mockRejectedValueOnce(rust);
    const error = await rejection(createTauriBackend().recognizeText(region));
    expect(error).toBeInstanceOf(IpcFailure);
    expect(toIpcError(error)).toEqual(rust);
  });

  it('이미 Error 인 거부값은 그대로 다시 던집니다', async () => {
    const original = new TypeError('ipc 끊김');
    vi.mocked(invoke).mockRejectedValueOnce(original);
    await expect(createTauriBackend().cacheInfo()).rejects.toBe(original);
  });
});
