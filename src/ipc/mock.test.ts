import { describe, expect, it } from 'vitest';

import { CROP_VERSION } from '../viewer/crop-plan';
import type { Backend } from './backend';
import { toIpcError } from './errors';
import { MOCK_RECOGNIZED_TEXT, MOCK_REGION_TEXT, createMockBackend, mockCallsOf } from './mock';
import { EMPTY_DOC_SETTINGS, type Bitmap, type DocSettings, type DocState, type RegionRequest, type TileRequest } from './types';

/** 약속의 거부값을 잡아 돌려줍니다. 거부되지 않으면 시험을 실패시킵니다. */
async function rejection(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error('거부돼야 하는데 성공했습니다');
}

/** 그림의 한 픽셀(R, G, B)입니다. */
function pixel(bitmap: Bitmap, x: number, y: number): [number, number, number] {
  const i = (y * bitmap.width + x) * 4;
  return [bitmap.rgba[i]!, bitmap.rgba[i + 1]!, bitmap.rgba[i + 2]!];
}

/** 왼쪽 위 모서리 표식의 색입니다. */
const MARKER: [number, number, number] = [210, 40, 40];
const WHITE: [number, number, number] = [255, 255, 255];

/** 문서를 하나 연 목 백엔드입니다. */
async function opened(): Promise<{ backend: Backend; docId: number }> {
  const backend = createMockBackend();
  const { docId } = await backend.openDocument('/mock/책.pdf');
  return { backend, docId };
}

/** 쪽 전체를 1배로 그리는 타일 요청입니다(보기 회전에 따라 폭·높이가 바뀜). */
function wholePage(docId: number, page: number, rotate: TileRequest['rotate']): TileRequest {
  const turned = rotate === 90 || rotate === 270;
  return {
    docId,
    page,
    scale: 1,
    x: 0,
    y: 0,
    width: turned ? 842 : 595,
    height: turned ? 595 : 842,
    requestId: 1,
    withAnnotations: true,
    rotate,
  };
}

describe('목 백엔드의 쪽 그림', () => {
  it('흰 여백 안쪽 왼쪽 위에 표식이 있고, 보기 회전을 따라 그 표식이 돌아갑니다', async () => {
    const { backend, docId } = await opened();
    // 0쪽(1쪽)의 여백은 왼쪽 90pt, 위 72pt 입니다. 표식은 내용 영역 왼쪽 위 30pt 정사각형입니다.
    const upright = await backend.renderTile(wholePage(docId, 0, 0));
    expect(pixel(upright, 5, 5)).toEqual(WHITE);
    expect(pixel(upright, 100, 80)).toEqual(MARKER);

    // 시계 방향 90°: 왼쪽 위가 오른쪽 위로 갑니다.
    const right = await backend.renderTile(wholePage(docId, 0, 90));
    expect([right.width, right.height]).toEqual([842, 595]);
    expect(pixel(right, 842 - 80, 100)).toEqual(MARKER);

    // 180°: 오른쪽 아래로 갑니다.
    const flipped = await backend.renderTile(wholePage(docId, 0, 180));
    expect(pixel(flipped, 595 - 100, 842 - 80)).toEqual(MARKER);

    // 270°(반시계 90°): 왼쪽 아래로 갑니다.
    const left = await backend.renderTile(wholePage(docId, 0, 270));
    expect(pixel(left, 80, 595 - 100)).toEqual(MARKER);
  });

  it('타일을 잘라 그려도 쪽 전체 그림의 같은 자리와 같습니다', async () => {
    const { backend, docId } = await opened();
    const whole = await backend.renderTile(wholePage(docId, 3, 90));
    const part = await backend.renderTile({ ...wholePage(docId, 3, 90), x: 300, y: 200, width: 40, height: 30 });
    for (const [x, y] of [
      [0, 0],
      [39, 29],
      [17, 11],
    ] as const) {
      expect(pixel(part, x, y)).toEqual(pixel(whole, 300 + x, 200 + y));
    }
  });

  it('썸네일은 타일과 같은 모양이고 홀·짝 쪽의 여백이 서로 다릅니다', async () => {
    const { backend, docId } = await opened();
    // 긴 변 842 = 1배 그림입니다.
    const odd = await backend.renderThumbnail(docId, 0, 842);
    const even = await backend.renderThumbnail(docId, 1, 842);
    expect([odd.width, odd.height]).toEqual([595, 842]);
    // 1쪽은 왼쪽 여백 90pt, 2쪽은 60pt 입니다(제본 쪽이 넓음).
    expect(pixel(odd, 75, 80)).toEqual(WHITE);
    expect(pixel(even, 75, 80)).toEqual(MARKER);
    const tile = await backend.renderTile(wholePage(docId, 0, 0));
    expect(pixel(odd, 300, 400)).toEqual(pixel(tile, 300, 400));
  });

  it('몇 쪽은 내용이 여백까지 나갑니다(여백 잘라 보기의 예외 쪽)', async () => {
    const { backend, docId } = await opened();
    const plain = await backend.renderThumbnail(docId, 5, 842);
    const bleed = await backend.renderThumbnail(docId, 6, 842);
    expect(pixel(plain, 20, 420)).toEqual(WHITE);
    expect(pixel(bleed, 20, 420)).not.toEqual(WHITE);
  });
});

describe('목 백엔드의 읽기 편의 기능', () => {
  const region: RegionRequest = { docId: 1, page: 0, scale: 4, x: 0, y: 0, width: 100, height: 50, rotate: 90 };

  it('0쪽에만 쪽 링크(5쪽)와 주소 링크가 하나씩 있습니다', async () => {
    const { backend, docId } = await opened();
    const links = await backend.pageLinks(docId, 0);
    expect(links.map((link) => link.target)).toEqual([
      { type: 'page', page: 5, point: null },
      { type: 'uri', uri: 'https://example.com/' },
    ]);
    // 돌려준 값을 고쳐도 다음 결과는 그대로입니다.
    links[0]!.rect.left = -1;
    expect((await backend.pageLinks(docId, 0))[0]!.rect.left).toBe(100);
    expect(await backend.pageLinks(docId, 1)).toEqual([]);
    expect(toIpcError(await rejection(backend.pageLinks(99, 0))).code).toBe('other');
  });

  it('글자층·글자 인식은 견본 글자를 돌려주고, 복사·주소 열기·창 제목은 기록만 합니다', async () => {
    const { backend, docId } = await opened();
    const calls = mockCallsOf(backend)!;
    expect(calls).toEqual({ copiedText: null, copiedImage: null, recognized: null, openedUrl: null, documentTitle: null, revealedPath: null, newWindows: 0 });

    const rect = { left: 0, bottom: 0, right: 10, top: 10 };
    expect(await backend.regionText(docId, 0, rect)).toBe(MOCK_REGION_TEXT);
    expect(await backend.recognizeText({ ...region, docId })).toBe(MOCK_RECOGNIZED_TEXT);
    await backend.copyText('가나다');
    await backend.copyImage({ ...region, docId });
    await backend.openExternal('  https://example.com/  ');
    await backend.setDocumentTitle('책.pdf', true);

    expect(calls).toEqual({
      copiedText: '가나다',
      copiedImage: { ...region, docId },
      recognized: { ...region, docId },
      openedUrl: 'https://example.com/',
      documentTitle: { name: '책.pdf', dirty: true },
      revealedPath: null,
      newWindows: 0,
    });
    expect(mockCallsOf(createMockBackend())).not.toBe(calls);
  });

  it('주소 열기는 Rust 처럼 http·https·mailto 만 받습니다', async () => {
    const { backend } = await opened();
    await backend.openExternal('MAILTO:a@b.c');
    expect(mockCallsOf(backend)!.openedUrl).toBe('MAILTO:a@b.c');
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'https://', 'example.com', 'https://a\nb']) {
      expect(toIpcError(await rejection(backend.openExternal(url))).code).toBe('other');
    }
    expect(mockCallsOf(backend)!.openedUrl).toBe('MAILTO:a@b.c');
  });

  it('영역의 한 변이 4096 을 넘으면 거절합니다', async () => {
    const { backend, docId } = await opened();
    const big = { ...region, docId, width: 4097 };
    expect(toIpcError(await rejection(backend.copyImage(big))).message).toMatch(/너무 큽니다/);
    expect(toIpcError(await rejection(backend.recognizeText(big))).message).toMatch(/너무 큽니다/);
  });

  it('책별 보기 설정은 경로별로 보관하고, 빈 설정을 쓰면 지우며, 값은 복사해 둡니다', async () => {
    const backend = createMockBackend();
    expect(await backend.docSettings('/a.pdf')).toEqual(EMPTY_DOC_SETTINGS);

    const settings: DocSettings = {
      ...EMPTY_DOC_SETTINGS,
      layoutMode: 'spread',
      crop: {
        pageCount: 40,
        oddPages: { left: 0.1, top: 0, right: 0, bottom: 0 },
        evenPages: { left: 0, top: 0, right: 0.1, bottom: 0 },
        exceptions: [6],
        complete: true,
        version: CROP_VERSION,
      },
    };
    await backend.setDocSettings('/a.pdf', settings);
    settings.crop!.exceptions.push(13);
    const stored = await backend.docSettings('/a.pdf');
    expect(stored.crop?.exceptions).toEqual([6]);
    expect(stored.crop?.version).toBe(CROP_VERSION);
    stored.layoutMode = 'single';
    expect((await backend.docSettings('/a.pdf')).layoutMode).toBe('spread');
    expect(await backend.docSettings('/b.pdf')).toEqual(EMPTY_DOC_SETTINGS);

    await backend.setDocSettings('/a.pdf', { ...EMPTY_DOC_SETTINGS });
    expect(await backend.docSettings('/a.pdf')).toEqual(EMPTY_DOC_SETTINGS);
  });

  it('여백 잘라 보기는 null(설정의 기본값을 따름)일 때만 빈 값이고, 책에 정한 끔(false)은 남깁니다', async () => {
    const backend = createMockBackend();
    expect((await backend.docSettings('/a.pdf')).cropMargins).toBeNull();

    await backend.setDocSettings('/a.pdf', { ...EMPTY_DOC_SETTINGS, cropMargins: false });
    expect(await backend.docSettings('/a.pdf')).toEqual({ ...EMPTY_DOC_SETTINGS, cropMargins: false });
    await backend.setDocSettings('/a.pdf', { ...EMPTY_DOC_SETTINGS, cropMargins: true });
    expect((await backend.docSettings('/a.pdf')).cropMargins).toBe(true);

    await backend.setDocSettings('/a.pdf', { ...EMPTY_DOC_SETTINGS, cropMargins: null });
    expect(await backend.docSettings('/a.pdf')).toEqual(EMPTY_DOC_SETTINGS);
  });

  it('전체 화면 상태를 기억합니다', async () => {
    const backend = createMockBackend();
    expect(await backend.isFullscreen()).toBe(false);
    await backend.setFullscreen(true);
    expect(await backend.isFullscreen()).toBe(true);
  });

  it('업데이트는 늘 꺼진 상태이고, 자동 확인 값은 기억하며, 다시 시작은 거부합니다', async () => {
    const backend = createMockBackend();
    expect(await backend.updateStatus()).toEqual({ currentVersion: '0.0.0', status: { type: 'disabled' }, autoCheck: false });
    await backend.updateAutoSet(true);
    expect(await backend.updateAutoGet()).toBe(true);
    expect(await backend.updateCheck()).toMatchObject({ status: { type: 'disabled' }, autoCheck: true });
    expect(toIpcError(await rejection(backend.updateRestart(['/a.pdf']))).code).toBe('other');
    expect(await backend.onUpdateChanged(() => {})).toBeTypeOf('function');
  });

  it('창 하나짜리로 흉내 냅니다(새 창은 기록만, 닫을 다른 창은 없음)', async () => {
    const backend = createMockBackend();
    await backend.setDocumentTitle('책.pdf', false);
    expect(await backend.listWindows()).toEqual([{ label: 'main', title: '책.pdf', document: '책.pdf', current: true }]);
    await backend.newWindow();
    expect(mockCallsOf(backend)?.newWindows).toBe(1);
    expect(await backend.listWindows()).toHaveLength(1);
    expect(await backend.closeOtherWindows()).toEqual([]);
    await expect(backend.notifyWindows('settings')).resolves.toBeUndefined();
    expect(await backend.onSharedChanged(() => {})).toBeTypeOf('function');
    expect(await backend.onActivateDoc(() => {})).toBeTypeOf('function');
    expect(backend.supportsWindows()).toBe(false);
    expect(await backend.pendingAdoptions()).toEqual([]);
    expect(await backend.mergeAllWindows()).toBe(0);
    expect(toIpcError(await rejection(backend.transferTabBegin(1, '{}', { kind: 'new' }))).code).toBe('unsupported');
  });

  it('쪽 편집 결과의 쪽 수에 끼운 빈 쪽을 더합니다', async () => {
    const { backend, docId } = await opened();
    const info = await backend.applyPageEdits(docId, {
      pages: [
        { source: 0, rotateBy: 0 },
        { source: 2, rotateBy: 90 },
      ],
      blanks: [
        { index: 0, width: 595, height: 842 },
        { index: 3, width: 595, height: 842 },
      ],
    });
    expect(info.pageCount).toBe(4);
    expect((await backend.applyPageEdits(docId, { pages: [{ source: 1, rotateBy: 0 }] })).pageCount).toBe(1);
  });
});

describe('목 백엔드의 문서 상태 묶음', () => {
  const state: DocState = {
    bookmarks: [{ page: 3, label: '3장', createdAt: 1 }],
    bookPageStart: 2,
    view: { page: 5, pageOffset: 0.5, savedAt: 10 },
  };

  it('처음엔 없고, 미저장 묶음은 저장해야 파일에 남아 다시 열 때 보입니다', async () => {
    const { backend, docId } = await opened();
    await backend.setDocState(docId, state);
    expect((await backend.openDocument('/mock/책.pdf')).docState).toBeNull();
    await backend.save(docId);
    expect((await backend.openDocument('/mock/책.pdf')).docState).toEqual(state);
    expect(toIpcError(await rejection(backend.setDocState(docId, { ...state, bookPageStart: 40 }))).code).toBe('other');
  });

  it('다른 이름으로 저장하면 미저장 묶음을 새 파일에만 쓰고 응답에 싣습니다', async () => {
    const { backend, docId } = await opened();
    await backend.setDocState(docId, state);
    expect((await backend.saveAs(docId, '/mock/사본.pdf')).docState).toEqual(state);
    expect((await backend.openDocument('/mock/책.pdf')).docState).toBeNull();
  });

  it('쪽 편집은 미저장 묶음이 있으면 거절하고, 함께 받은 묶음을 저장본으로 삼아 돌려줍니다', async () => {
    const { backend, docId } = await opened();
    const edit = { pages: Array.from({ length: 10 }, (_, source) => ({ source, rotateBy: 0 as const })) };
    await backend.setDocState(docId, state);
    expect(toIpcError(await rejection(backend.applyPageEdits(docId, edit))).message).toMatch(/저장하지 않은 변경/);
    await backend.save(docId);
    expect((await backend.applyPageEdits(docId, edit)).docState).toEqual(state);
    const moved = { ...state, bookmarks: [] };
    expect((await backend.applyPageEdits(docId, edit, undefined, moved)).docState).toEqual(moved);
  });
});

describe('목 백엔드의 최근 파일', () => {
  it('쪽 수와 즐겨찾기를 기억하고, 다시 열어도 남습니다', async () => {
    const backend = createMockBackend();
    await backend.touchRecent('/a.pdf', 40);
    await backend.setRecentPinned('/a.pdf', true);
    await backend.touchRecent('/a.pdf');
    expect(await backend.recentFiles()).toMatchObject([{ path: '/a.pdf', pinned: true, pageCount: 40 }]);
    // 기록에 없는 경로는 무시합니다.
    await backend.setRecentPinned('/없음.pdf', true);
    expect(await backend.recentFiles()).toHaveLength(1);
  });

  it('쪽 수를 모르면 키가 없습니다', async () => {
    const backend = createMockBackend();
    await backend.touchRecent('/a.pdf');
    expect((await backend.recentFiles())[0]).not.toHaveProperty('pageCount');
  });

  it('기록 지우기는 즐겨찾기를 남기고, 한 건 제거는 즐겨찾기도 지웁니다', async () => {
    const backend = createMockBackend();
    await backend.touchRecent('/a.pdf');
    await backend.touchRecent('/b.pdf');
    await backend.setRecentPinned('/b.pdf', true);
    await backend.clearRecent();
    expect((await backend.recentFiles()).map((file) => file.path)).toEqual(['/b.pdf']);
    await backend.removeRecent('/b.pdf');
    expect(await backend.recentFiles()).toEqual([]);
  });

  it('Finder 에서 보기는 기록에 있는 경로만 받습니다', async () => {
    const backend = createMockBackend();
    await backend.touchRecent('/a.pdf');
    await backend.revealRecent('/a.pdf');
    expect(mockCallsOf(backend)?.revealedPath).toBe('/a.pdf');
    expect(toIpcError(await rejection(backend.revealRecent('/b.pdf'))).code).toBe('other');
  });

  it('표지는 경로마다 다르고, 열 수 없는 파일은 오류입니다', async () => {
    const backend = createMockBackend();
    const a = await backend.coverThumbnail('/a.pdf', 128);
    const b = await backend.coverThumbnail('/b.pdf', 128);
    expect([a.width, a.height]).toEqual([90, 128]);
    expect(a.rgba).not.toEqual(b.rgba);
    expect(toIpcError(await rejection(backend.coverThumbnail('/mock-error-password-required.pdf', 128))).code).toBe('password-required');
  });
});
