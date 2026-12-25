import { describe, expect, it, vi } from 'vitest';

import { IpcFailure, type Annotation, type PdfRect } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import type { ViewRect } from '../lib/coords';
import {
  applyToolAfterExtract,
  copiedTextMessage,
  countCharacters,
  createExtractController,
  EXTRACT_DPI,
  EXTRACT_MESSAGES,
  isTextEntry,
  REGION_MAX_SIDE,
  regionRequest,
  selectionAfterDrag,
  type ExtractEnv,
  type ExtractPlace,
  type ExtractSelection,
} from './extract';
import { createFakeAnnotStore } from './testing/fake-store';

const PREFERRED_SCALE = EXTRACT_DPI / 72;
const RECT: PdfRect = { left: 100, bottom: 200, right: 300, top: 260 };
const TEXT: ExtractSelection = { kind: 'text', rects: [RECT], text: '가나다 ABC' };
const AREA: ExtractSelection = { kind: 'area', rect: RECT };

/** 끝나지 않은 약속과 그 풀기·거절 함수입니다(진행 중 상태를 보려고 씀). */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 가짜 백엔드·알림·도구 규칙으로 컨트롤러를 만듭니다. 실제 클립보드에는 쓰지 않습니다. */
function setup(place: Partial<ExtractPlace> = {}, backend: Partial<ReturnType<ExtractEnv['backend']>> = {}) {
  const fake = {
    copyText: vi.fn(async (_text: string) => {}),
    copyImage: vi.fn(async () => {}),
    regionText: vi.fn(async () => '글자층 글자'),
    recognizeText: vi.fn(async () => '인식한 글자'),
    ...backend,
  };
  const notify = vi.fn();
  const afterCopied = vi.fn();
  const view: ViewRect = { x: 10, y: 20, width: 100, height: 40 };
  const where: ExtractPlace = { docId: 7, page: 3, hasText: true, scale: 1, viewRotation: 0, toView: () => view, ...place };
  const controller = createExtractController({ backend: () => fake, notify, afterCopied }, () => where);
  return { controller, backend: fake, notify, afterCopied, where, view };
}

/** copy 이벤트 대역입니다. */
function copyEvent() {
  const setData = vi.fn();
  return { event: { clipboardData: { setData }, preventDefault: vi.fn() }, setData };
}

describe('영역 요청(그림으로 복사·글자 인식)', () => {
  it('약 300dpi 로 CSS 픽셀 사각형에 scale / 화면 배율을 곱하고 바깥쪽 정수로 맞추며, 보기 회전을 넘깁니다', () => {
    const request = regionRequest(7, 3, { x: 10, y: 20, width: 100, height: 50 }, 1, 90);
    expect(request).toEqual({
      docId: 7,
      page: 3,
      scale: PREFERRED_SCALE,
      x: Math.floor(10 * PREFERRED_SCALE),
      y: Math.floor(20 * PREFERRED_SCALE),
      width: Math.ceil(110 * PREFERRED_SCALE) - Math.floor(10 * PREFERRED_SCALE),
      height: Math.ceil(70 * PREFERRED_SCALE) - Math.floor(20 * PREFERRED_SCALE),
      rotate: 90,
    });
  });

  it('화면 배율이 2배면 같은 CSS 사각형이 쪽의 절반 크기라 장치 픽셀도 절반입니다', () => {
    const at1 = regionRequest(1, 0, { x: 0, y: 0, width: 200, height: 100 }, 1, 0);
    const at2 = regionRequest(1, 0, { x: 0, y: 0, width: 400, height: 200 }, 2, 0);
    expect(at2).toEqual(at1);
  });

  it('한 변이 4096 장치 픽셀을 넘으면 넘지 않을 만큼 배율을 낮춥니다', () => {
    const request = regionRequest(1, 0, { x: 3.3, y: 7.7, width: 2000, height: 600 }, 1, 0);
    expect(request.scale).toBeLessThan(PREFERRED_SCALE);
    expect(request.width).toBeLessThanOrEqual(REGION_MAX_SIDE);
    expect(request.width).toBeGreaterThan(REGION_MAX_SIDE - 8);
    expect(request.height).toBeLessThanOrEqual(REGION_MAX_SIDE);
  });

  it('어떤 사각형이든 한 변이 1~4096 이고 CSS 사각형 전체를 덮습니다', () => {
    let seed = 1;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    for (let i = 0; i < 500; i += 1) {
      const viewScale = 0.25 + random() * 6;
      const view = { x: random() * 3000, y: random() * 3000, width: random() * 5000, height: random() * 5000 };
      const request = regionRequest(1, 0, view, viewScale, 0);
      const factor = request.scale / viewScale;
      expect(request.width).toBeGreaterThanOrEqual(1);
      expect(request.height).toBeGreaterThanOrEqual(1);
      expect(request.width).toBeLessThanOrEqual(REGION_MAX_SIDE);
      expect(request.height).toBeLessThanOrEqual(REGION_MAX_SIDE);
      expect(request.x).toBeLessThanOrEqual(view.x * factor + 1e-6);
      expect(request.x + request.width).toBeGreaterThanOrEqual((view.x + view.width) * factor - 1e-6);
      expect(request.y + request.height).toBeGreaterThanOrEqual((view.y + view.height) * factor - 1e-6);
    }
  });
});

describe('끌기를 놓았을 때의 선택', () => {
  const found = { text: '가나다', rects: [RECT] };

  it('글자 끌기에서 글자를 찾았으면 글자 선택입니다', () => {
    expect(selectionAfterDrag({ mode: 'text', dragged: true, found, rect: RECT })).toEqual({ kind: 'text', rects: [RECT], text: '가나다' });
  });

  it('글자를 못 찾았거나 공백뿐이거나 영역 끌기면 끈 사각형의 영역 선택입니다', () => {
    const area = { kind: 'area', rect: RECT };
    expect(selectionAfterDrag({ mode: 'text', dragged: true, found: { text: '', rects: [] }, rect: RECT })).toEqual(area);
    expect(selectionAfterDrag({ mode: 'text', dragged: true, found: { text: ' \n', rects: [RECT] }, rect: RECT })).toEqual(area);
    expect(selectionAfterDrag({ mode: 'text', dragged: true, found: null, rect: RECT })).toEqual(area);
    expect(selectionAfterDrag({ mode: 'area', dragged: true, found, rect: RECT })).toEqual(area);
  });

  it('제자리 클릭이나 넓이가 없는 사각형은 선택하지 않습니다', () => {
    expect(selectionAfterDrag({ mode: 'text', dragged: false, found, rect: RECT })).toBeNull();
    const flat = { left: 10, bottom: 50, right: 90, top: 50 };
    expect(selectionAfterDrag({ mode: 'area', dragged: true, found: null, rect: flat })).toBeNull();
  });
});

describe('글자 수와 입력란 판정', () => {
  it('공백·줄바꿈은 세지 않고, 조합형 한글은 한 글자로 셉니다', () => {
    expect(countCharacters('가나다 ABC\n라')).toBe(7);
    expect(countCharacters('\u1100\u1161\u11A8')).toBe(1);
    expect(copiedTextMessage('가 나')).toBe('글자 2자를 복사했습니다.');
  });

  it('입력란·편집 가능한 영역 안이면 글자 입력 중으로 봅니다', () => {
    expect(isTextEntry({ closest: () => ({}) })).toBe(true);
    expect(isTextEntry({ closest: () => null })).toBe(false);
    expect(isTextEntry(null)).toBe(false);
    expect(isTextEntry({})).toBe(false);
  });
});

describe('꺼내기 컨트롤러: 글자 선택', () => {
  it('copy 이벤트(⌘C)에 고른 글자를 넣고, 알리고, 도구 규칙을 적용합니다', () => {
    const { controller, notify, afterCopied, backend } = setup();
    controller.select(TEXT);
    const { event, setData } = copyEvent();
    expect(controller.copyEvent(event, null)).toBe(true);
    expect(setData).toHaveBeenCalledWith('text/plain', '가나다 ABC');
    expect(event.preventDefault).toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('글자 6자를 복사했습니다.');
    expect(afterCopied).toHaveBeenCalledTimes(1);
    // copy 이벤트는 백엔드를 거치지 않습니다.
    expect(backend.copyText).not.toHaveBeenCalled();
  });

  it('글 입력란에 포커스가 있거나, 영역 선택이거나, 선택이 없으면 copy 이벤트를 건드리지 않습니다', () => {
    const { controller, notify } = setup();
    const input = { closest: () => ({}) };
    controller.select(TEXT);
    const first = copyEvent();
    expect(controller.copyEvent(first.event, input)).toBe(false);
    expect(first.setData).not.toHaveBeenCalled();
    expect(first.event.preventDefault).not.toHaveBeenCalled();

    controller.select(AREA);
    const second = copyEvent();
    expect(controller.copyEvent(second.event, null)).toBe(false);
    controller.clear();
    expect(controller.copyEvent(second.event, null)).toBe(false);
    expect(second.setData).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('beforecopy 는 글자 선택이 있을 때만 막아 편집 메뉴의 복사를 켭니다', () => {
    const { controller } = setup();
    const event = { preventDefault: vi.fn() };
    expect(controller.beforeCopy(event, null)).toBe(false);
    controller.select(AREA);
    expect(controller.beforeCopy(event, null)).toBe(false);
    controller.select(TEXT);
    expect(controller.beforeCopy(event, { closest: () => ({}) })).toBe(false);
    expect(controller.beforeCopy(event, null)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("'복사' 단추는 백엔드로 글자를 넣고, 진행 중에는 다시 누르지 않습니다", async () => {
    const gate = deferred<void>();
    const { controller, backend, notify, afterCopied } = setup({}, { copyText: vi.fn(() => gate.promise) });
    controller.select(TEXT);
    const running = controller.copySelectedText();
    expect(controller.getState().job).toBe('text');
    void controller.copySelectedText();
    gate.resolve();
    await running;
    expect(backend.copyText).toHaveBeenCalledTimes(1);
    expect(backend.copyText).toHaveBeenCalledWith('가나다 ABC');
    expect(notify).toHaveBeenCalledWith('글자 6자를 복사했습니다.');
    expect(afterCopied).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({ selection: TEXT, job: null });
  });

  it('복사에 실패하면 원인을 함께 알리고 선택을 남깁니다(도구는 그대로)', async () => {
    const error = new IpcFailure('other', 'clipboard busy');
    const { controller, notify, afterCopied } = setup({}, { copyText: vi.fn(async () => Promise.reject(error)) });
    controller.select(TEXT);
    await controller.copySelectedText();
    expect(notify).toHaveBeenCalledWith(EXTRACT_MESSAGES.textCopyFailed, error);
    expect(afterCopied).not.toHaveBeenCalled();
    expect(controller.getState()).toEqual({ selection: TEXT, job: null });
  });
});

describe('꺼내기 컨트롤러: 영역 선택', () => {
  it('그림으로 복사는 복사하는 순간의 화면 사각형·배율·보기 회전으로 영역 요청을 만듭니다', async () => {
    const view = { x: 40, y: 60, width: 300, height: 120 };
    const toView = vi.fn(() => view);
    const { controller, backend, notify, afterCopied } = setup({ scale: 2, viewRotation: 270, toView });
    controller.select(AREA);
    await controller.copyAreaImage();
    expect(toView).toHaveBeenCalledWith(RECT);
    expect(backend.copyImage).toHaveBeenCalledWith(regionRequest(7, 3, view, 2, 270));
    expect(notify).toHaveBeenCalledWith(EXTRACT_MESSAGES.imageCopied);
    expect(afterCopied).toHaveBeenCalledTimes(1);
  });

  it('글자층이 있는 쪽은 그 사각형의 글자를 복사하고 인식은 하지 않습니다', async () => {
    const { controller, backend, notify } = setup({ hasText: true });
    controller.select(AREA);
    await controller.copyAreaText();
    expect(backend.regionText).toHaveBeenCalledWith(7, 3, RECT);
    expect(backend.recognizeText).not.toHaveBeenCalled();
    expect(backend.copyText).toHaveBeenCalledWith('글자층 글자');
    expect(notify).toHaveBeenCalledWith('글자 5자를 복사했습니다.');
  });

  it('글자층에서 글자가 없으면 그 영역을 인식하고, 인식하는 동안 진행 상태를 알립니다', async () => {
    const gate = deferred<string>();
    const recognizeText = vi.fn(() => gate.promise);
    const { controller, backend, view } = setup({ hasText: true }, { regionText: vi.fn(async () => '  \n'), recognizeText });
    controller.select(AREA);
    const running = controller.copyAreaText();
    expect(controller.getState().job).toBe('text');
    await vi.waitFor(() => expect(recognizeText).toHaveBeenCalled());
    expect(controller.getState().job).toBe('recognize');
    expect(recognizeText).toHaveBeenCalledWith(regionRequest(7, 3, view, 1, 0));
    gate.resolve('스캔 글자');
    await running;
    expect(backend.copyText).toHaveBeenCalledWith('스캔 글자');
    expect(controller.getState().job).toBeNull();
  });

  it('글자층이 없는 쪽(스캔)은 바로 인식합니다', async () => {
    const { controller, backend } = setup({ hasText: false });
    controller.select(AREA);
    await controller.copyAreaText();
    expect(backend.regionText).not.toHaveBeenCalled();
    expect(backend.recognizeText).toHaveBeenCalledTimes(1);
    expect(backend.copyText).toHaveBeenCalledWith('인식한 글자');
  });

  it('글자를 찾지 못하면 그렇게 알리고 복사하지 않으며 도구도 그대로입니다', async () => {
    const { controller, backend, notify, afterCopied } = setup({ hasText: true }, { regionText: vi.fn(async () => ''), recognizeText: vi.fn(async () => '') });
    controller.select(AREA);
    await controller.copyAreaText();
    expect(notify).toHaveBeenCalledWith(EXTRACT_MESSAGES.noText);
    expect(backend.copyText).not.toHaveBeenCalled();
    expect(afterCopied).not.toHaveBeenCalled();
    expect(controller.getState()).toEqual({ selection: AREA, job: null });
  });

  it('인식을 지원하지 않거나 실패하면 원인을 함께 알립니다(화면이 종류별 문구를 고름)', async () => {
    const error = new IpcFailure('unsupported', 'ocr unsupported');
    const { controller, notify } = setup({ hasText: false }, { recognizeText: vi.fn(async () => Promise.reject(error)) });
    controller.select(AREA);
    await controller.copyAreaText();
    expect(notify).toHaveBeenCalledWith(EXTRACT_MESSAGES.recognizeFailed, error);

    const readError = new IpcFailure('other', 'bounded text failed');
    const second = setup({ hasText: true }, { regionText: vi.fn(async () => Promise.reject(readError)) });
    second.controller.select(AREA);
    await second.controller.copyAreaText();
    expect(second.notify).toHaveBeenCalledWith(EXTRACT_MESSAGES.readFailed, readError);
  });

  it('인식하는 사이 선택을 지우면(Esc) 결과를 버립니다', async () => {
    const gate = deferred<string>();
    const recognizeText = vi.fn(() => gate.promise);
    const { controller, backend, notify, afterCopied } = setup({ hasText: false }, { recognizeText });
    controller.select(AREA);
    const running = controller.copyAreaText();
    await vi.waitFor(() => expect(recognizeText).toHaveBeenCalled());
    expect(controller.escape()).toBe(true);
    gate.resolve('늦은 글자');
    await running;
    expect(backend.copyText).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(afterCopied).not.toHaveBeenCalled();
    expect(controller.getState()).toEqual({ selection: null, job: null });
  });

  it('글자 선택에서는 영역 단추가, 영역 선택에서는 글자 단추가 아무것도 하지 않습니다', async () => {
    const { controller, backend } = setup();
    controller.select(TEXT);
    await controller.copyAreaImage();
    await controller.copyAreaText();
    controller.select(AREA);
    await controller.copySelectedText();
    expect(backend.copyImage).not.toHaveBeenCalled();
    expect(backend.regionText).not.toHaveBeenCalled();
    expect(backend.copyText).not.toHaveBeenCalled();
  });
});

describe('꺼내기 선택의 수명', () => {
  it('Esc 는 선택이 있을 때만 지우고 이벤트를 먹습니다', () => {
    const { controller } = setup();
    expect(controller.escape()).toBe(false);
    controller.select(TEXT);
    expect(controller.escape()).toBe(true);
    expect(controller.getState().selection).toBeNull();
    expect(controller.escape()).toBe(false);
  });

  it('선택은 앱 전체에 하나라 다른 쪽에서 고르면 앞의 쪽 선택이 지워집니다', () => {
    const first = setup().controller;
    const second = setup().controller;
    const listener = vi.fn();
    first.subscribe(listener);
    first.select(TEXT);
    second.select(AREA);
    expect(first.getState().selection).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    // 다른 쪽이 선택을 지우는 것은 앞의 쪽에 영향이 없습니다.
    first.select(TEXT);
    expect(second.getState().selection).toBeNull();
    second.clear();
    expect(first.getState().selection).toBe(TEXT);
  });

  it('구독을 풀면 더는 알리지 않고, 같은 상태로 바꾸면 알리지 않습니다', () => {
    const { controller } = setup();
    const listener = vi.fn();
    const off = controller.subscribe(listener);
    controller.clear();
    expect(listener).not.toHaveBeenCalled();
    controller.select(TEXT);
    off();
    controller.clear();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('꺼낸 뒤의 도구와 주석', () => {
  /** 사각형 주석 하나를 고른 대역 스토어입니다. */
  function storeWithSelection() {
    const fake = createFakeAnnotStore(createMockBackend(), () => 1);
    const square: Annotation = {
      id: 'a',
      page: 0,
      kind: 'square',
      rect: { left: 10, bottom: 10, right: 60, top: 60 },
      quads: [],
      points: [],
      style: { color: '#000000', fillColor: null, opacity: 1, strokeWidth: 1, fontSize: 12 },
      contents: '',
      textLines: [],
      modified: '',
      foreign: false,
    };
    fake.store.getState().setTool('select');
    fake.store.getState().commit('t', [{ type: 'create', annotation: square }]);
    fake.store.getState().select('t', 'a');
    return { ...fake, square };
  }

  it('도구 유지가 꺼져 있으면 쉬는 도구로 돌아가고, 켜져 있으면 꺼내기 도구에 머뭅니다', () => {
    const { store } = createFakeAnnotStore(createMockBackend(), () => 1, 'select');
    store.getState().setTool('extract');
    applyToolAfterExtract(store.getState());
    expect(store.getState().tool).toBe('select');

    store.getState().setTool('extract');
    store.getState().setToolSticky(true);
    applyToolAfterExtract(store.getState());
    expect(store.getState().tool).toBe('extract');
  });

  it('그사이 다른 도구로 바꿨으면 건드리지 않습니다', () => {
    const { store } = createFakeAnnotStore(createMockBackend(), () => 1);
    store.getState().setTool('ink');
    applyToolAfterExtract(store.getState());
    expect(store.getState().tool).toBe('ink');
  });

  it('꺼내기 도구로 바꾸면 주석 선택이 풀리고, 꺼내도 주석은 그대로입니다', async () => {
    const { store, log, square } = storeWithSelection();
    store.getState().setTool('extract');
    expect(store.getState().tabs.get('t')).toMatchObject({ selectedId: null, selectedIds: [], editingId: null });

    const env: ExtractEnv = {
      backend: () => ({
        copyText: async () => {},
        copyImage: async () => {},
        regionText: async () => '글자',
        recognizeText: async () => '글자',
      }),
      notify: () => {},
      afterCopied: () => applyToolAfterExtract(store.getState()),
    };
    const place: ExtractPlace = { docId: 1, page: 0, hasText: true, scale: 1, viewRotation: 0, toView: () => ({ x: 0, y: 0, width: 50, height: 50 }) };
    const controller = createExtractController(env, () => place);
    controller.select({ kind: 'area', rect: square.rect });
    await controller.copyAreaImage();
    store.getState().setTool('extract');
    controller.select({ kind: 'area', rect: square.rect });
    await controller.copyAreaText();

    expect(log.commits).toHaveLength(1);
    expect(store.getState().tabs.get('t')?.byPage.get(0)).toEqual([square]);
  });

  it('꺼내기 도구에서 주석 목록 등으로 주석을 고르면 선택 도구로 바뀝니다', () => {
    const { store } = storeWithSelection();
    store.getState().setTool('extract');
    store.getState().select('t', 'a');
    expect(store.getState().tool).toBe('select');
    expect(store.getState().tabs.get('t')?.selectedId).toBe('a');
  });
});
