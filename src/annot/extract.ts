// 꺼내기 도구의 선택과 복사입니다(DOM 없음). 오버레이(use-extract.ts)는 이 컨트롤러를 구독해 그리고,
// 포인터·키·클립보드 이벤트를 여기로 넘깁니다. 주석 스토어에는 아무것도 기록하지 않습니다.
//
// - 선택은 앱 전체에서 하나입니다. 다른 쪽에서 새로 고르면 앞의 쪽 선택은 지워집니다.
// - 글자 선택은 `textRects` 가 돌려준 사각형·글자, 영역 선택은 PDF 좌표 사각형으로 둡니다(배율이 바뀌어도 그대로).
// - 복사는 백엔드(`copyText`·`copyImage`)나 copy 이벤트(⌘C)로 하고, 결과는 알림으로 알립니다.
import type { Backend, DocId, PdfRect, RegionRequest, TextSelection, ViewRotation } from '../ipc';
import type { ViewRect } from '../lib/coords';
import type { AnnotStore } from './contract';
import { rectHeight, rectWidth } from './geometry';
import { isBlankText } from './text-layout';
import { toolAfterExtract } from './tool-mode';

/** '그림으로 복사'·글자 인식에 쓰는 해상도(dpi)입니다. 1pt 는 1/72 인치입니다. */
export const EXTRACT_DPI = 300;
/** 영역 요청의 한 변 최대 장치 픽셀입니다(`RegionRequest` 계약). */
export const REGION_MAX_SIDE = 4096;

/** 꺼내기 선택입니다. 글자 선택은 그 글자를, 영역 선택은 사각형(PDF 사용자 공간)을 담습니다. */
export type ExtractSelection =
  | { kind: 'text'; rects: readonly PdfRect[]; text: string }
  | { kind: 'area'; rect: PdfRect };

/** 진행 중인 복사입니다. 'recognize' 는 글자 인식 중(오래 걸릴 수 있음)입니다. */
export type ExtractJob = 'text' | 'image' | 'recognize';

/** 컨트롤러의 상태입니다. 바뀔 때마다 새 객체입니다(구독자가 같은지로 비교). */
export interface ExtractState {
  selection: ExtractSelection | null;
  job: ExtractJob | null;
}

/** 알림 문구입니다. 사용자에게 보이므로 내부 낱말을 쓰지 않습니다. */
export const EXTRACT_MESSAGES = {
  imageCopied: '그림을 복사했습니다.',
  noText: '이 영역에서 글자를 찾지 못했습니다.',
  textCopyFailed: '글자를 복사하지 못했습니다.',
  imageCopyFailed: '그림을 복사하지 못했습니다.',
  readFailed: '이 영역의 글자를 읽지 못했습니다.',
  recognizeFailed: '이 영역의 글자를 인식하지 못했습니다.',
} as const;

/** 글자 수입니다. 공백·줄바꿈은 세지 않고, 조합형 한글처럼 여러 부호로 된 글자도 한 자로 셉니다. */
export function countCharacters(text: string): number {
  const segmenter = new Intl.Segmenter('ko', { granularity: 'grapheme' });
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    if (segment.trim() !== '') count += 1;
  }
  return count;
}

/** 글자를 복사했다는 알림 문구입니다. */
export function copiedTextMessage(text: string): string {
  return `글자 ${countCharacters(text)}자를 복사했습니다.`;
}

/**
 * 오버레이의 CSS 픽셀 사각형을 영역 요청으로 바꿉니다.
 * 약 300dpi(`scale = 300/72`)로 그리되, 한 변이 4096 장치 픽셀을 넘으면 넘지 않을 만큼 배율을 낮춥니다.
 * 장치 픽셀 사각형은 CSS 사각형에 `scale / viewScale` 을 곱해 바깥쪽 정수로 맞춘 값입니다.
 */
export function regionRequest(
  docId: DocId,
  page: number,
  view: ViewRect,
  viewScale: number,
  rotate: ViewRotation,
): RegionRequest {
  /** 배율 `scale` 의 장치 픽셀 사각형입니다(바깥쪽으로 반올림). */
  const build = (scale: number): RegionRequest => {
    const factor = scale / viewScale;
    const x = Math.max(0, Math.floor(view.x * factor));
    const y = Math.max(0, Math.floor(view.y * factor));
    const right = Math.ceil((view.x + view.width) * factor);
    const bottom = Math.ceil((view.y + view.height) * factor);
    return { docId, page, scale, x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y), rotate };
  };
  const preferred = build(EXTRACT_DPI / 72);
  if (preferred.width <= REGION_MAX_SIDE && preferred.height <= REGION_MAX_SIDE) return preferred;
  // 바깥쪽 반올림은 한 변을 최대 2픽셀 늘리므로, 그만큼 남기고 긴 변이 상한에 들어오는 배율로 낮춥니다.
  const longestPt = Math.max(view.width, view.height) / viewScale;
  return build((REGION_MAX_SIDE - 2) / longestPt);
}

/**
 * 끌기를 놓았을 때의 선택입니다.
 * 글자 끌기에서 글자를 찾았으면 글자 선택, 못 찾았거나 영역 끌기면 끈 사각형의 영역 선택입니다(형광펜과 같은 규칙).
 * 제자리 클릭(조금만 움직임)이나 넓이가 없는 사각형은 선택하지 않습니다.
 */
export function selectionAfterDrag(input: {
  mode: 'text' | 'area';
  dragged: boolean;
  found: TextSelection | null;
  rect: PdfRect;
}): ExtractSelection | null {
  if (!input.dragged) return null;
  const { found } = input;
  if (input.mode === 'text' && found && found.rects.length > 0 && !isBlankText(found.text)) {
    return { kind: 'text', rects: found.rects, text: found.text };
  }
  if (rectWidth(input.rect) <= 0 || rectHeight(input.rect) <= 0) return null;
  return { kind: 'area', rect: input.rect };
}

/** 글자를 입력하는 요소(입력란·편집 가능한 영역)인지 확인합니다. 그 안의 복사는 건드리지 않습니다. */
export function isTextEntry(element: unknown): boolean {
  const closest = (element as { closest?: unknown } | null)?.closest;
  if (typeof closest !== 'function') return false;
  return closest.call(element, 'input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null;
}

/** copy·beforecopy 이벤트에서 쓰는 부분입니다(시험에서 가짜로 대신). */
export interface ClipboardEventLike {
  clipboardData: Pick<DataTransfer, 'setData'> | null;
  preventDefault(): void;
}

/** 꺼낸 결과를 쓰는 곳입니다(오버레이는 실제 백엔드·알림·스토어, 시험은 가짜). */
export interface ExtractEnv {
  backend(): Pick<Backend, 'copyText' | 'copyImage' | 'regionText' | 'recognizeText'>;
  /** 알림을 띄웁니다. 실패면 원인(오류 값)을 함께 넘깁니다. */
  notify(message: string, cause?: unknown): void;
  /** 한 번 복사한 뒤에 부릅니다(도구 규칙 적용). */
  afterCopied(): void;
}

/** 복사할 때의 쪽 정보입니다. 배율·회전이 바뀌었을 수 있으므로 복사하는 순간에 읽습니다. */
export interface ExtractPlace {
  docId: DocId;
  page: number;
  /** 쪽에 글자층이 있는지입니다. */
  hasText: boolean;
  /** 현재 배율(1 = 1pt 가 1 CSS 픽셀)입니다. */
  scale: number;
  viewRotation: ViewRotation;
  /** PDF 사각형을 오버레이의 CSS 픽셀 사각형으로 바꿉니다. */
  toView(rect: PdfRect): ViewRect;
}

/** 꺼내기 컨트롤러입니다. 쪽 오버레이마다 하나입니다. */
export interface ExtractController {
  getState(): ExtractState;
  subscribe(listener: () => void): () => void;
  /** 선택을 바꿉니다. 선택이 생기면 다른 쪽의 선택을 지웁니다. 선택이 바뀌면 진행 중 복사의 결과는 버립니다. */
  select(selection: ExtractSelection | null): void;
  /** 선택을 지웁니다. */
  clear(): void;
  /** Esc 입니다. 선택이 있으면 지우고 true(이벤트를 먹음), 없으면 false 입니다. */
  escape(): boolean;
  /** beforecopy 입니다. 글자 선택이 있으면 막아 macOS 편집 메뉴의 '복사하기'(⌘C)를 켭니다. */
  beforeCopy(event: Pick<Event, 'preventDefault'>, focused: unknown): boolean;
  /** copy 이벤트(⌘C)입니다. 글자 선택이 있으면 그 글자를 넣고 true 입니다. 글 입력란에 포커스가 있으면 건드리지 않습니다. */
  copyEvent(event: ClipboardEventLike, focused: unknown): boolean;
  /** 글자 선택을 '복사' 단추로 복사합니다. */
  copySelectedText(): Promise<void>;
  /** 영역을 그림으로 복사합니다. */
  copyAreaImage(): Promise<void>;
  /** 영역의 글자를 복사합니다. 글자층이 있으면 그 글자, 없거나 비었으면 인식한 글자입니다. */
  copyAreaText(): Promise<void>;
}

/** 지금 선택을 가진 컨트롤러입니다(선택은 앱 전체에 하나). */
let owner: ExtractController | null = null;

/** 꺼내기 컨트롤러를 만듭니다. `place` 는 복사하는 순간의 쪽 정보를 돌려줍니다. */
export function createExtractController(env: ExtractEnv, place: () => ExtractPlace): ExtractController {
  let state: ExtractState = { selection: null, job: null };
  const listeners = new Set<() => void>();

  /** 상태를 바꾸고 구독자에게 알립니다. */
  const setState = (next: ExtractState) => {
    if (next.selection === state.selection && next.job === state.job) return;
    state = next;
    for (const listener of listeners) listener();
  };
  /** 선택이 그대로일 때만 진행 상태를 바꿉니다(그사이 선택이 바뀌었으면 새 선택의 상태를 건드리지 않음). */
  const setJob = (selection: ExtractSelection, job: ExtractJob | null) => {
    if (state.selection === selection) setState({ selection, job });
  };
  /** 복사를 시작할 수 있는 선택입니다. 다른 복사가 진행 중이면 null 입니다(단추를 여러 번 눌러도 한 번만). */
  const idleSelection = <K extends ExtractSelection['kind']>(kind: K) => {
    const { selection, job } = state;
    return selection?.kind === kind && job === null ? (selection as Extract<ExtractSelection, { kind: K }>) : null;
  };
  /** 복사를 끝냅니다. 알림을 띄우고 도구 규칙을 적용합니다. */
  const copied = (selection: ExtractSelection, message: string) => {
    setJob(selection, null);
    env.notify(message);
    env.afterCopied();
  };
  /** 복사에 실패했습니다. 원인과 함께 알리고 선택은 남겨 다시 해 볼 수 있게 합니다. */
  const failed = (selection: ExtractSelection, message: string, cause: unknown) => {
    setJob(selection, null);
    env.notify(message, cause);
  };

  const controller: ExtractController = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    select(selection) {
      if (selection && owner && owner !== controller) owner.clear();
      if (selection) owner = controller;
      else if (owner === controller) owner = null;
      setState({ selection, job: null });
    },
    clear() {
      controller.select(null);
    },
    escape() {
      if (!state.selection) return false;
      controller.clear();
      return true;
    },
    beforeCopy(event, focused) {
      if (state.selection?.kind !== 'text' || isTextEntry(focused)) return false;
      event.preventDefault();
      return true;
    },
    copyEvent(event, focused) {
      const selection = state.selection;
      if (selection?.kind !== 'text' || !event.clipboardData || isTextEntry(focused)) return false;
      event.clipboardData.setData('text/plain', selection.text);
      event.preventDefault();
      copied(selection, copiedTextMessage(selection.text));
      return true;
    },
    async copySelectedText() {
      const selection = idleSelection('text');
      if (!selection) return;
      setJob(selection, 'text');
      try {
        await env.backend().copyText(selection.text);
      } catch (error) {
        failed(selection, EXTRACT_MESSAGES.textCopyFailed, error);
        return;
      }
      copied(selection, copiedTextMessage(selection.text));
    },
    async copyAreaImage() {
      const selection = idleSelection('area');
      if (!selection) return;
      const where = place();
      const request = regionRequest(where.docId, where.page, where.toView(selection.rect), where.scale, where.viewRotation);
      setJob(selection, 'image');
      try {
        await env.backend().copyImage(request);
      } catch (error) {
        failed(selection, EXTRACT_MESSAGES.imageCopyFailed, error);
        return;
      }
      // 클립보드는 이미 바뀌었으므로 그사이 선택을 지웠더라도 알립니다.
      copied(selection, EXTRACT_MESSAGES.imageCopied);
    },
    async copyAreaText() {
      const selection = idleSelection('area');
      if (!selection) return;
      const where = place();
      const backend = env.backend();
      /** 그사이 선택이 지워졌거나 바뀌었는지입니다(Esc·다른 쪽 선택·도구 전환). 그러면 결과를 버립니다. */
      const stale = () => state.selection !== selection;
      setJob(selection, 'text');
      let text = '';
      let recognizing = false;
      try {
        if (where.hasText) text = await backend.regionText(where.docId, where.page, selection.rect);
        if (isBlankText(text)) {
          if (stale()) return;
          // 글자층이 없거나 그 영역에 글자가 없으면(그림 속 글자) 그 영역을 그려 인식합니다.
          recognizing = true;
          setJob(selection, 'recognize');
          const request = regionRequest(where.docId, where.page, where.toView(selection.rect), where.scale, where.viewRotation);
          text = await backend.recognizeText(request);
        }
      } catch (error) {
        if (!stale()) failed(selection, recognizing ? EXTRACT_MESSAGES.recognizeFailed : EXTRACT_MESSAGES.readFailed, error);
        return;
      }
      if (stale()) return;
      if (isBlankText(text)) {
        // 오류가 아니라 결과가 빈 것이므로 원인 없이 알립니다. 선택은 남겨 그림으로 복사할 수 있게 합니다.
        setJob(selection, null);
        env.notify(EXTRACT_MESSAGES.noText);
        return;
      }
      try {
        await backend.copyText(text);
      } catch (error) {
        failed(selection, EXTRACT_MESSAGES.textCopyFailed, error);
        return;
      }
      copied(selection, copiedTextMessage(text));
    },
  };
  return controller;
}

/**
 * 한 번 복사한 뒤의 도구 규칙을 적용합니다. 도구 유지가 꺼져 있으면 쉬는 도구로 돌아가고, 켜져 있으면 그대로입니다.
 * 그사이 사용자가 다른 도구로 바꿨으면 건드리지 않습니다.
 */
export function applyToolAfterExtract(store: Pick<AnnotStore, 'tool' | 'toolSticky' | 'restTool' | 'setTool'>): void {
  if (store.tool !== 'extract') return;
  const next = toolAfterExtract(store.toolSticky, store.restTool);
  if (next !== store.tool) store.setTool(next);
}
