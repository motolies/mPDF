// 쪽 위 주석 오버레이입니다. 뷰어의 `renderPageOverlay` 에 그대로 꽂혀 쪽 상자를 꽉 채웁니다.
//
// - 그리기: 스토어의 그 쪽 주석(mPDF 가 만든 것)을 SVG 로 그립니다. 형광펜은 곱하기 혼합 층에 따로 그립니다.
// - 도구: 포인터 끌기로 새 주석을 만들고, 선택 도구로 고르고 옮기고 크기를 바꿉니다.
//   끄는 동안은 이 컴포넌트 안의 미리보기만 바꾸고, 놓을 때 한 번만 `commit` 합니다(실행 취소 한 단계).
// - 여러 선택: 선택 도구로 빈 곳을 끌면 영역 선택, Shift+클릭으로 더하고 뺍니다(한 쪽 안에서만).
//   여러 개를 고르면 묶음 테두리 하나만 그리고(조절점 없음) 끌기·방향키로 함께 옮깁니다.
// - 펜·자유 형광펜: 끈 자취를 획으로 만듭니다. Shift 를 누르거나 긋다가 멈추면 직선이 됩니다(판정은 straighten.ts).
// - 지우개: 끄는 동안 닿은 주석을 흐리게 보여 주고, 손을 뗄 때 한 번에 지웁니다(펜·자유 형광펜은 획 단위).
// - 손 도구: 포인터를 받지 않아(annot.css) 끌기는 뷰어가 화면 이동으로 받습니다. 선택이 없는 것으로 그리고,
//   메모를 더블클릭하면 읽기 전용으로 엽니다.
// - 꺼내기 도구: 포인터는 받지만 주석은 손 도구처럼 건드리지 않습니다. 끌어서 글자(형광펜과 같은 방식)나
//   영역(Alt 또는 글자 없는 쪽)을 고르고, 옆의 막대·⌘C 로 복사합니다(선택과 복사는 extract.ts·use-extract.ts).
// - 좌표: 모든 변환은 coords.ts 에서 나온 행렬·함수(view-transform.ts)로만 합니다.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';

import {
  getBackend,
  type AnnotOp,
  type Annotation,
  type PageInfo,
  type PdfPoint,
  type PdfRect,
  type TextSelection,
} from '../ipc';
import type { ViewPoint, ViewRect } from '../lib/coords';
import type { PageOverlayContext } from '../viewer/contract';
import { getActivePane, useActivePane } from '../viewer/panes';
import type { Tool } from './contract';
import { editCapabilities, handlePosition, moveAnnotations, resizeAnnotation, touchModified, type HandleId } from './edit';
import { ERASER_RADIUS_PX, eraseAlong, eraseOps, erasePreview, NO_ERASE_MARKS, type EraseMarks } from './eraser';
import { selectionAfterDrag, type ExtractSelection } from './extract';
import { NoteReaders, NoteWindow } from './NoteWindow';
import { ExtractBar } from './ExtractBar';
import {
  boundsOfPoints,
  buildBox,
  buildFreeText,
  buildInk,
  buildLine,
  buildMarkup,
  buildNote,
  constrain45,
  constrainSquare,
  MIN_DRAG_PX,
  pageBounds,
  rectFromCorners,
  rectHeight,
  rectWidth,
  selectionBounds,
  TEXT_BOX_DEFAULT_WIDTH,
  unionRects,
  visualBounds,
  type DraftContext,
} from './geometry';
import { annotationsInRect, hitTest, rectContains } from './hit-test';
import { finishStroke, strokeOptionsForScale } from './ink';
import { AnnotationShape, isHighlightKind, type TextRenderInfo } from './render';
import { annotStore, hasAnnotStore, newAnnotationId, useAnnot } from './store';
import { canStraighten, finishStraight, HOLD_DELAY_MS, leavesHold, straightEnd } from './straighten';
import { cssFontFamily, layoutTextBox, TEXT_BOX_PADDING, textBoxHeight } from './text-box';
import { useTextRenderInfo } from './text-box-info';
import { isBlankText } from './text-layout';
import { isReadOnlyTool, toolAfterCreate, toolCursor, toolMode } from './tool-mode';
import { useExtract } from './use-extract';
import { createOverlayGeometry, matrixToSvg, type OverlayGeometry } from './view-transform';
import './annot.css';

/** 히트 테스트 허용 폭(CSS 픽셀)입니다. */
const HIT_TOLERANCE_PX = 4;
/** 조절점 크기·잡는 범위(CSS 픽셀)입니다. */
const HANDLE_SIZE_PX = 8;
const HANDLE_HIT_PX = 7;
/** 이만큼(CSS 픽셀) 움직여야 끌어 옮기기로 봅니다(클릭으로 선택만 할 때 흔들림 방지). */
const MOVE_THRESHOLD_PX = 3;
/** 텍스트 선택 중 `textRects` 를 다시 묻는 최소 간격(ms)입니다. */
const TEXT_RECTS_INTERVAL_MS = 50;
/** 펜·자유 형광펜: 앞 획을 끝낸 뒤 이 시간(ms) 안에, 그 획 근처(pt)에서 시작한 획은 같은 주석에 덧붙입니다(도구 유지 모드). */
const INK_GROUP_MS = 700;
const INK_GROUP_REACH_PT = 30;
/** 방향키로 옮기는 거리(pt)입니다. */
const NUDGE_PT = 1;
const NUDGE_BIG_PT = 10;
const EMPTY: readonly Annotation[] = [];
const EMPTY_IDS: readonly string[] = [];
const EMPTY_RECTS: readonly PdfRect[] = [];

/** 종류별 이름표입니다(접근성 이름·커서 설명). */
const KIND_LABEL: Record<Annotation['kind'], string> = {
  highlight: '형광펜',
  underline: '밑줄',
  strikeout: '취소선',
  areaHighlight: '영역 형광펜',
  marker: '자유 형광펜',
  freeText: '텍스트 상자',
  square: '사각형',
  circle: '타원',
  line: '선',
  arrow: '화살표',
  ink: '펜',
  note: '메모',
};

/** 끌기 중인 동작입니다. 미리보기는 여기서만 바꾸고 놓을 때 한 번 기록합니다. */
type Interaction =
  | { type: 'box'; tool: 'square' | 'circle' | 'freeText'; pointerId: number; start: PdfPoint; current: PdfPoint; startView: ViewPoint; currentView: ViewPoint }
  | { type: 'line'; tool: 'line' | 'arrow'; pointerId: number; start: PdfPoint; current: PdfPoint; startView: ViewPoint; currentView: ViewPoint }
  | {
      /** 펜·자유 형광펜의 한 획입니다. 직선으로 보이는 동안에도 `points` 에 자취를 모두 모아, Shift 를 떼면 자유 획으로 돌아갑니다. */
      type: 'ink';
      kind: 'ink' | 'marker';
      pointerId: number;
      points: PdfPoint[];
      startView: ViewPoint;
      currentView: ViewPoint;
      /** 멈춤 판정의 기준 위치입니다. 여기서 벗어나면 다시 기다립니다. */
      holdAnchor: ViewPoint;
      /** Shift 를 누르고 있으면 true 입니다(45도 단위 직선). */
      shift: boolean;
      /** 긋다가 멈춰 직선이 됐으면 true 입니다. 놓을 때까지 유지합니다. */
      held: boolean;
    }
  | {
      type: 'text';
      tool: 'highlight' | 'underline' | 'strikeout';
      pointerId: number;
      mode: 'text' | 'area';
      start: PdfPoint;
      current: PdfPoint;
      startView: ViewPoint;
      currentView: ViewPoint;
      quads: PdfRect[];
    }
  | { type: 'note'; pointerId: number; at: PdfPoint }
  | {
      type: 'move';
      pointerId: number;
      /** 함께 옮기는 주석들입니다(하나만 골랐으면 하나). `previews` 는 같은 순서의 옮긴 모습입니다. */
      originals: readonly Annotation[];
      previews: readonly Annotation[];
      startPdf: PdfPoint;
      startView: ViewPoint;
      active: boolean;
    }
  | { type: 'resize'; pointerId: number; original: Annotation; preview: Annotation; handle: HandleId }
  | {
      type: 'marquee';
      pointerId: number;
      start: PdfPoint;
      current: PdfPoint;
      startView: ViewPoint;
      currentView: ViewPoint;
      /** Shift 로 시작했을 때 원래 선택(여기에 더함)입니다. 아니면 빈 배열입니다. */
      base: readonly string[];
    }
  | { type: 'erase'; pointerId: number; /** 지우개 반지름(pt)입니다. */ radius: number; last: PdfPoint; marks: EraseMarks }
  | {
      /** 꺼내기 도구의 끌기입니다. 'text' 는 글자 선택(형광펜과 같은 `textRects` 질의), 'area' 는 사각 영역입니다. */
      type: 'extract';
      pointerId: number;
      mode: 'text' | 'area';
      start: PdfPoint;
      current: PdfPoint;
      startView: ViewPoint;
      currentView: ViewPoint;
      quads: PdfRect[];
      /** `quads` 와 함께 받은 글자입니다. */
      text: string;
    };

/** 펜·자유 형광펜의 긋는 중 상태입니다. */
type InkInteraction = Extract<Interaction, { type: 'ink' }>;

/** 함께 바꾸는 주석들의 원래 모습과 바뀐 모습입니다(같은 순서). */
interface GroupPreview {
  originals: readonly Annotation[];
  previews: readonly Annotation[];
}

/** 묶음 미리보기에서 주석의 바뀐 모습을 찾습니다. 묶음에 없으면 null 입니다. */
function previewIn(group: GroupPreview, id: string): Annotation | null {
  const index = group.originals.findIndex((original) => original.id === id);
  return index >= 0 ? (group.previews[index] ?? null) : null;
}

/** 텍스트 편집 상태입니다. 새 주석은 아직 스토어에 없고, 끝낼 때 내용이 있으면 만듭니다. */
interface EditorState {
  annotation: Annotation;
  isNew: boolean;
  /** 텍스트 박스의 최소 높이(pt)입니다(끌어 만든 상자·기존 상자의 높이). */
  minHeight: number;
}

/** 마지막 펜·자유 형광펜 획 정보입니다(쪽을 넘나들지 않도록 모듈 전체에서 하나). */
let lastInk: { tabId: string; page: number; id: string; endedAt: number; bounds: PdfRect } | null = null;

/** 지금 시각(ISO 8601)입니다. */
function nowIso(): string {
  return new Date().toISOString();
}

/** 두 화면 점 사이 거리(CSS 픽셀)입니다. */
function viewDistance(a: ViewPoint, b: ViewPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** 끄는 동안 `textRects` 로 글자 영역을 물어야 하는 끌기인지 확인합니다(형광펜류·꺼내기의 글자 선택). */
function queriesText(interaction: Interaction | null): interaction is Extract<Interaction, { type: 'text' | 'extract' }> {
  return interaction?.type === 'text' || (interaction?.type === 'extract' && interaction.mode === 'text');
}

/**
 * 쪽 오버레이입니다. 쪽 정보가 오기 전에는 아무것도 그리지 않지만, 쪽 주석은 바로 읽기 시작합니다.
 */
export function AnnotationOverlay(context: PageOverlayContext): ReactNode {
  if (!hasAnnotStore()) {
    warnMissingStore();
    return null;
  }
  return <ConnectedOverlay {...context} />;
}

/**
 * 스토어가 연결된 오버레이입니다. 쪽 주석을 읽게 하고, 쪽 정보가 오면 본체를 그립니다.
 * "이 쪽을 읽었는지"를 구독하므로, 쪽 편집 뒤 스토어가 쪽 주석을 버리면(`reloadTab`) 다시 읽게 합니다.
 * 읽기가 실패해 계속 비어 있을 때는 다시 부르지 않습니다(값이 그대로라 효과가 다시 돌지 않음).
 */
function ConnectedOverlay(context: PageOverlayContext): ReactNode {
  const { tab, page, pageInfo } = context;
  const loaded = useAnnot((state) => state.tabs.get(tab.id)?.byPage.has(page) ?? false);
  useEffect(() => {
    if (!loaded) annotStore().getState().ensurePage(tab.id, page);
  }, [loaded, tab.id, page]);
  if (!pageInfo) return null;
  if (context.pane === 'reference') return <ReferenceOverlay {...context} pageInfo={pageInfo} />;
  return <OverlaySurface {...context} pageInfo={pageInfo} />;
}

let warnedMissingStore = false;

/** 스토어를 연결하지 않고 오버레이를 꽂았을 때 한 번만 알립니다(뷰어 전체가 멈추지 않게 오류 대신 경고). */
function warnMissingStore(): void {
  if (warnedMissingStore) return;
  warnedMissingStore = true;
  console.warn('[annot] 주석 스토어가 연결되지 않아 오버레이를 그리지 않습니다. 앱 시작 때 provideAnnotStore 를 부르세요.');
}

/** 뷰어의 `renderPageOverlay` 로 그대로 넘길 수 있는 고정 함수입니다(같은 함수라 쪽이 다시 그려지지 않음). */
export function renderAnnotationOverlay(context: PageOverlayContext): ReactNode {
  return <AnnotationOverlay {...context} />;
}

/** 참고 화면은 같은 쪽을 그리고 메모 열람만 허용합니다. */
function ReferenceOverlay({
  tab, page, pageInfo, scale, widthPx, heightPx,
}: PageOverlayContext & { pageInfo: PageInfo }) {
  const annotations = useAnnot((state) => state.tabs.get(tab.id)?.byPage.get(page)) ?? EMPTY;
  const text = useTextRenderInfo();
  const geometry = useMemo(() => createOverlayGeometry(pageInfo, scale), [pageInfo, scale]);
  if (!annotations.length) return null;
  return (
    <div className="annot-overlay" data-tool="hand">
      <NoteReaders annotations={annotations} geometry={geometry} />
      <AnnotationLayers annotations={annotations} text={text} geometry={geometry} widthPx={widthPx} heightPx={heightPx} />
    </div>
  );
}

/** 두 화면이 공유하는 주석 그림입니다. 형광펜만 종이에 곱하기로 섞습니다. */
function AnnotationLayers({
  annotations, erasing = EMPTY, editingId, text, geometry, widthPx, heightPx, children,
}: {
  annotations: readonly Annotation[];
  erasing?: readonly Annotation[];
  editingId?: string | null;
  text: TextRenderInfo;
  geometry: OverlayGeometry;
  widthPx: number;
  heightPx: number;
  children?: ReactNode;
}) {
  const highlights = annotations.filter(isHighlightKind);
  const others = annotations.filter((annotation) => !isHighlightKind(annotation));
  const erasingHighlights = erasing.filter(isHighlightKind);
  const erasingOthers = erasing.filter((annotation) => !isHighlightKind(annotation));
  const matrix = matrixToSvg(geometry.matrix);
  return (
    <>
      <svg className="annot-svg annot-svg--multiply" width={widthPx} height={heightPx} aria-hidden="true">
        <g transform={matrix}>
          {highlights.map((annotation) => (
            <AnnotationShape key={annotation.id} annotation={annotation} text={text} />
          ))}
          {erasingHighlights.length > 0 ? (
            <g className="annot-erasing">
              {erasingHighlights.map((annotation) => (
                <AnnotationShape key={annotation.id} annotation={annotation} text={text} />
              ))}
            </g>
          ) : null}
        </g>
      </svg>
      <svg className="annot-svg" width={widthPx} height={heightPx} aria-hidden="true">
        <g transform={matrix}>
          {others.map((annotation) => (
            <AnnotationShape key={annotation.id} annotation={annotation} text={text} hideText={annotation.id === editingId} />
          ))}
          {erasingOthers.length > 0 ? (
            <g className="annot-erasing">
              {erasingOthers.map((annotation) => (
                <AnnotationShape key={annotation.id} annotation={annotation} text={text} />
              ))}
            </g>
          ) : null}
          {children}
        </g>
      </svg>
    </>
  );
}

/** 쪽 정보가 있는 오버레이 본체입니다. */
function OverlaySurface({
  tab,
  page,
  pageInfo,
  scale,
  widthPx,
  heightPx,
  viewRotation,
}: PageOverlayContext & { pageInfo: PageInfo }): ReactNode {
  const tabId = tab.id;
  const annotations = useAnnot((state) => state.tabs.get(tabId)?.byPage.get(page)) ?? EMPTY;
  const target = useAnnot((state) => state.tabs.get(tabId)?.listTarget);
  // 쪽이 다시 마운트돼도 이전에 끝난 강조를 재생하지 않습니다.
  const cueDelay = useMemo(() => target ? Math.min(0, target.started - performance.now()) : 0, [target]);
  const located = target?.page === page && cueDelay > -1500 ? annotations.find((item) => item.id === target.id) : null;
  const storeSelectedId = useAnnot((state) => state.tabs.get(tabId)?.selectedId ?? null);
  const storeSelectedIds = useAnnot((state) => state.tabs.get(tabId)?.selectedIds) ?? EMPTY_IDS;
  const storeEditingId = useAnnot((state) => state.tabs.get(tabId)?.editingId ?? null);
  const tool = useAnnot((state) => state.tool);
  const highlightMode = useAnnot((state) => state.highlightMode);
  const behavior = toolMode(tool);
  const hand = behavior === 'hand';
  const extracting = behavior === 'extract';
  // 손·꺼내기 도구에는 주석 선택이 없습니다. 스토어가 선택을 풀기 전에 한 번 그려지더라도(대역 스토어 등)
  // 선택 테두리·포커스 자리·방향키 이동·Enter 편집이 생기지 않게 선택을 비운 것으로 봅니다.
  const readOnly = isReadOnlyTool(tool);
  const selectedId = readOnly ? null : storeSelectedId;
  const selectedIds = readOnly ? EMPTY_IDS : storeSelectedIds;
  const text = useTextRenderInfo();

  const geometry = useMemo(() => createOverlayGeometry(pageInfo, scale), [pageInfo, scale]);
  const bounds = useMemo(() => pageBounds(pageInfo), [pageInfo]);
  const rootRef = useRef<HTMLDivElement>(null);
  const docId = tab.doc.docId;
  const activePane = useActivePane(tabId);
  const { controller: extract, state: extractState } = useExtract(rootRef, extracting && activePane === 'primary', {
    docId,
    page,
    hasText: pageInfo.hasText,
    scale,
    viewRotation,
    toView: geometry.rectToView,
  });
  const focusRef = useRef<HTMLDivElement>(null);
  const interactionRef = useRef<Interaction | null>(null);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [editor, setEditorState] = useState<EditorState | null>(null);
  // 편집 상태는 이벤트 처리기에서 바로 읽어야 하므로(두 번 끝내기 방지) 참조에도 둡니다.
  const editorRef = useRef<EditorState | null>(null);
  const editorHandleRef = useRef<{ finish(): void } | null>(null);
  const setEditor = useCallback((next: EditorState | null) => {
    editorRef.current = next;
    setEditorState(next);
  }, []);
  // 방향키로 옮기는 중인 주석들입니다(키를 떼거나 포커스를 잃으면 한 번에 기록).
  const nudgeRef = useRef<GroupPreview | null>(null);
  const eraserCursorRef = useRef<HTMLDivElement>(null);
  const textQueryRef = useRef({ seq: 0, inFlight: false, pending: null as null | { from: PdfPoint; to: PdfPoint }, lastSent: 0 });
  // 놓을 때의 마지막 글자 영역 요청 번호입니다. 끄는 중 요청(seq)과 따로 두어 서로 무효화하지 않게 합니다.
  const finishTokenRef = useRef(0);
  const focusOnSelectRef = useRef(false);
  /** 긋다가 멈췄는지 기다리는 타이머입니다. 기다리는 중이 아니면 null 입니다. */
  const holdTimerRef = useRef<number | null>(null);

  const interaction = interactionRef.current;
  // 여러 선택은 한 쪽 안에서만 하므로, 이 쪽에 없는 선택은 이 쪽에서 그리지 않습니다.
  const multi = selectedIds.length > 1;
  /** 여러 선택일 때 이 쪽에 있는 선택한 주석들입니다(그리는 순서). 하나만 골랐으면 빈 배열입니다. */
  const group = useMemo(() => {
    if (!multi) return EMPTY;
    const ids = new Set(selectedIds);
    return annotations.filter((annotation) => ids.has(annotation.id));
  }, [multi, selectedIds, annotations]);
  /** 하나만 골랐을 때의 선택한 주석입니다. 여러 선택이면 null 입니다(조절점을 보이지 않음). */
  const selected = multi ? null : (annotations.find((annotation) => annotation.id === selectedId) ?? null);

  /** 지금 화면에 보일 모습(끌기·방향키 미리보기 반영)입니다. */
  const previewOf = useCallback(
    (annotation: Annotation): Annotation => {
      const current = interactionRef.current;
      if (current?.type === 'resize' && current.original.id === annotation.id) return current.preview;
      if (current?.type === 'move') {
        const moved = previewIn(current, annotation.id);
        if (moved) return moved;
      }
      const nudged = nudgeRef.current ? previewIn(nudgeRef.current, annotation.id) : null;
      return nudged ?? annotation;
    },
    [],
  );

  /** 포인터 이벤트 위치를 쪽 상자 기준 CSS 픽셀로 바꿉니다. */
  const viewPointOf = useCallback((event: { clientX: number; clientY: number }): ViewPoint => {
    const rect = rootRef.current?.getBoundingClientRect();
    return rect ? { x: event.clientX - rect.left, y: event.clientY - rect.top } : { x: 0, y: 0 };
  }, []);

  /** 새 주석의 공통 값입니다(현재 도구 종류의 기본 모양). */
  const draftContext = useCallback(
    (kind: Annotation['kind']): DraftContext => ({
      id: newAnnotationId(),
      page,
      style: annotStore().getState().styles[kind],
      now: nowIso(),
    }),
    [page],
  );

  /**
   * 새 주석을 기록합니다. 도구 유지 모드가 아니면 쉬는 도구(`restTool`)로 돌아갑니다(스토어의 commit 도 같은 규칙).
   * 돌아간 도구가 손 도구가 아니면 새 주석을 고르고 키보드 포커스를 줍니다. 손 도구에는 선택이 없으므로 고르지 않습니다
   * (고르면 스토어가 선택 도구로 바꿔 버림).
   */
  const commitCreated = useCallback(
    (annotation: Annotation) => {
      const before = annotStore().getState().tool;
      annotStore().getState().commit(tabId, [{ type: 'create', annotation }]);
      const store = annotStore().getState();
      const next = toolAfterCreate(before, store.toolSticky, store.restTool);
      if (store.tool !== next) store.setTool(next);
      if (toolMode(next) === 'hand' || getActivePane(tabId) === 'reference') return;
      store.select(tabId, annotation.id);
      // 새 주석에 바로 키보드 포커스를 줘 방향키·Enter·Delete 를 곧장 쓰게 합니다.
      focusOnSelectRef.current = true;
    },
    [tabId],
  );

  /**
   * 기존 주석들을 바꾼 값으로 한 번에 기록합니다(실행 취소 한 단계). `afters` 는 `befores` 와 같은 순서입니다.
   * 바뀌지 않은 주석은 빼고, 하나도 바뀌지 않았으면 기록하지 않습니다.
   */
  const commitUpdatedMany = useCallback(
    (befores: readonly Annotation[], afters: readonly Annotation[]) => {
      const now = nowIso();
      const ops: AnnotOp[] = [];
      afters.forEach((after, index) => {
        if (after !== befores[index]) ops.push({ type: 'update', annotation: touchModified(after, now) });
      });
      if (ops.length > 0) annotStore().getState().commit(tabId, ops);
    },
    [tabId],
  );

  /** 기존 주석 하나를 바꾼 값으로 기록합니다. 실제로 바뀌지 않았으면 기록하지 않습니다. */
  const commitUpdated = useCallback(
    (before: Annotation, after: Annotation) => commitUpdatedMany([before], [after]),
    [commitUpdatedMany],
  );

  // ───────────── 텍스트 선택(형광펜·밑줄·취소선·꺼내기) ─────────────

  /** `textRects` 를 부릅니다. 한 번에 하나만 보내고, 그사이 들어온 요청은 마지막 것만 이어서 보냅니다. */
  const queryTextRects = useCallback(
    (from: PdfPoint, to: PdfPoint) => {
      const query = textQueryRef.current;
      // 끌기가 끝났으면 미뤄 둔 요청도 보내지 않습니다.
      if (!queriesText(interactionRef.current)) {
        query.pending = null;
        return;
      }
      if (query.inFlight) {
        query.pending = { from, to };
        return;
      }
      const now = performance.now();
      if (now - query.lastSent < TEXT_RECTS_INTERVAL_MS) {
        query.pending = { from, to };
        window.setTimeout(() => {
          const pending = textQueryRef.current.pending;
          if (pending && !textQueryRef.current.inFlight) {
            textQueryRef.current.pending = null;
            queryTextRects(pending.from, pending.to);
          }
        }, TEXT_RECTS_INTERVAL_MS);
        return;
      }
      const seq = ++query.seq;
      query.inFlight = true;
      query.lastSent = now;
      getBackend()
        .textRects(docId, page, from, to)
        .then(
          (selection) => {
            const current = interactionRef.current;
            // 늦게 온 응답(그사이 새로 보낸 요청이 있거나 끌기가 끝남)은 버립니다.
            if (seq === textQueryRef.current.seq && queriesText(current)) {
              current.quads = selection.rects;
              // 꺼내기는 사각형과 함께 글자도 둡니다(형광펜은 사각형만 씀).
              if (current.type === 'extract') current.text = selection.text;
              rerender();
            }
          },
          (error: unknown) => console.warn('[annot] 글자 영역을 받지 못했습니다', error),
        )
        .finally(() => {
          const q = textQueryRef.current;
          q.inFlight = false;
          if (q.pending) {
            const next = q.pending;
            q.pending = null;
            queryTextRects(next.from, next.to);
          }
        });
    },
    [docId, page],
  );

  // ───────────── 편집기 ─────────────

  /**
   * 텍스트 박스·메모 편집을 시작합니다. 아직 스토어에 없는 새 주석도 스토어의 편집 대상(editingId)을 그 id 로 둡니다.
   * 그래야 크롬이 편집 중임을 알고(Esc 순서·Mod+S), 바깥에서 편집을 끝내면 오버레이가 내용을 확정합니다.
   */
  const startEditing = useCallback(
    (annotation: Annotation, isNew: boolean, minHeight = rectHeight(annotation.rect)) => {
      setEditor({ annotation, isNew, minHeight });
      const store = annotStore().getState();
      if (store.tabs.get(tabId)?.editingId !== annotation.id) store.setEditing(tabId, annotation.id);
    },
    [tabId, setEditor],
  );

  /**
   * 편집을 끝냅니다. 내용이 비면 새 주석은 만들지 않고 기존 주석은 지웁니다.
   * 텍스트 박스는 상자 너비로 줄을 나눠 `textLines` 와 높이를 정합니다.
   */
  const finishEditing = useCallback(
    (value: string) => {
      const current = editorRef.current;
      if (!current) return;
      setEditor(null);
      const store = annotStore().getState();
      const original = current.annotation;
      // 다른 주석 편집이 이미 시작됐으면 그 상태를 지우지 않습니다.
      if (store.tabs.get(tabId)?.editingId === original.id) store.setEditing(tabId, null);
      // 편집하던 기존 주석이 그사이 지워졌으면(목록에서 삭제·실행 취소 등) 기록하지 않고 닫기만 합니다.
      if (!current.isNew && !store.tabs.get(tabId)?.byPage.get(original.page)?.some((a) => a.id === original.id)) return;
      if (isBlankText(value)) {
        if (!current.isNew) store.commit(tabId, [{ type: 'delete', id: original.id, page: original.page }]);
        return;
      }
      let next: Annotation = { ...original, contents: value };
      if (original.kind === 'freeText') {
        const layout = layoutTextBox(value, rectWidth(original.rect), original.style.fontSize, text.font);
        const height = Math.max(layout.height, current.minHeight);
        let top = original.rect.top;
        let bottom = top - height;
        if (bottom < bounds.bottom) {
          const lift = Math.min(bounds.bottom - bottom, bounds.top - top);
          top += lift;
          bottom += lift;
        }
        next = { ...next, textLines: layout.lines, rect: { ...original.rect, top, bottom } };
      }
      if (current.isNew) commitCreated({ ...next, modified: nowIso() });
      else if (next.contents !== original.contents || next.rect !== original.rect) commitUpdated(original, next);
    },
    [setEditor, tabId, text.font, bounds, commitCreated, commitUpdated],
  );

  // ───────────── 긋는 중의 직선(펜·자유 형광펜) ─────────────

  /** 멈춤 타이머를 지웁니다. */
  const clearHold = useCallback(() => {
    if (holdTimerRef.current !== null) window.clearTimeout(holdTimerRef.current);
    holdTimerRef.current = null;
  }, []);

  /** 지금 위치에서 멈춤을 기다리기 시작합니다. 그대로 머물면 획을 직선으로 바꿉니다(너무 짧은 획은 그대로). */
  const waitForHold = useCallback(
    (stroke: InkInteraction) => {
      clearHold();
      stroke.holdAnchor = stroke.currentView;
      holdTimerRef.current = window.setTimeout(() => {
        holdTimerRef.current = null;
        if (interactionRef.current !== stroke || !canStraighten(stroke.startView, stroke.currentView)) return;
        stroke.held = true;
        rerender();
      }, HOLD_DELAY_MS);
    },
    [clearHold],
  );

  /**
   * 획의 Shift 상태를 맞춥니다. Shift 직선인 동안은 멈춤을 재지 않고(떼면 자유 획으로 돌아가야 함),
   * 떼면 그 자리에서 다시 기다립니다. 바뀌었으면 true 입니다.
   */
  const setStrokeShift = useCallback(
    (stroke: InkInteraction, shift: boolean): boolean => {
      if (stroke.shift === shift) return false;
      stroke.shift = shift;
      if (shift) clearHold();
      else if (!stroke.held) waitForHold(stroke);
      return true;
    },
    [clearHold, waitForHold],
  );

  // ───────────── 포인터 ─────────────

  /** 선택한 주석의 조절점 중 화면 점에 맞는 것을 찾습니다. */
  const handleAt = useCallback(
    (annotation: Annotation, view: ViewPoint): HandleId | null => {
      for (const handle of editCapabilities(annotation).handles) {
        const p = geometry.pdfToView(handlePosition(annotation, handle));
        if (Math.max(Math.abs(p.x - view.x), Math.abs(p.y - view.y)) <= HANDLE_HIT_PX) return handle;
      }
      return null;
    },
    [geometry],
  );

  /**
   * 지우개 커서(원)를 포인터 위치로 옮깁니다. null 이면 숨깁니다.
   * 포인터가 움직일 때마다 오버레이를 다시 그리지 않도록 React 를 거치지 않고 스타일만 바꿉니다.
   */
  const moveEraserCursor = useCallback((view: ViewPoint | null) => {
    const cursor = eraserCursorRef.current;
    if (!cursor) return;
    if (!view) {
      delete cursor.dataset.visible;
      return;
    }
    cursor.dataset.visible = '';
    cursor.style.transform = `translate(${view.x - ERASER_RADIUS_PX}px, ${view.y - ERASER_RADIUS_PX}px)`;
  }, []);

  /** 여러 선택의 묶음 테두리 안(허용 폭 포함)인지 확인합니다. */
  const insideGroup = useCallback(
    (point: PdfPoint, tolerance: number) => group.length > 0 && rectContains(selectionBounds(group.map(previewOf)), point, tolerance),
    [group, previewOf],
  );

  /**
   * 포인터를 누르면 도구에 따라 선택·이동·크기 조절·그리기·지우기를 시작합니다.
   * 선택 도구의 순서: 단일 선택의 조절점 → Shift+클릭(더하기·빼기) → 여러 선택 묶음 이동 → 단일 선택·이동 → 빈 곳 영역 선택.
   * 손 도구는 아무것도 하지 않습니다(평소에는 CSS 로 포인터가 오지 않으며, 이 확인은 그 방어입니다).
   */
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (hand || event.button !== 0 || interactionRef.current) return;
    // 편집 중에 바깥을 누르면 편집만 끝냅니다(그 클릭으로 다른 일을 시작하지 않음).
    if (editorRef.current) {
      event.preventDefault();
      editorHandleRef.current?.finish();
      return;
    }
    const view = viewPointOf(event);
    const pdf = geometry.viewToPdf(view);
    const store = annotStore().getState();
    const pointerId = event.pointerId;
    const capture = () => event.currentTarget.setPointerCapture(pointerId);
    /** 펜·자유 형광펜의 획을 시작합니다. */
    const startStroke = (kind: InkInteraction['kind']) => {
      const stroke: InkInteraction = {
        type: 'ink',
        kind,
        pointerId,
        points: [pdf],
        startView: view,
        currentView: view,
        holdAnchor: view,
        shift: event.shiftKey,
        held: false,
      };
      interactionRef.current = stroke;
      if (!stroke.shift) waitForHold(stroke);
    };
    /** 주석들을 함께 끌어 옮기기 시작합니다(조금 움직인 뒤부터 실제로 옮김). */
    const startMove = (targets: readonly Annotation[]) => {
      interactionRef.current = { type: 'move', pointerId, originals: targets, previews: targets, startPdf: pdf, startView: view, active: false };
      capture();
    };

    if (behavior === 'select') {
      const current = selected ? previewOf(selected) : null;
      // 조절점이 가장 먼저입니다. Shift 를 누른 채 잡아도 비율 유지 조절이 되게 합니다.
      const handle = current && !current.foreign ? handleAt(current, view) : null;
      if (current && handle) {
        interactionRef.current = { type: 'resize', pointerId, original: current, preview: current, handle };
        focusOnSelectRef.current = true;
        capture();
        event.preventDefault();
        rerender();
        return;
      }
      const tolerance = HIT_TOLERANCE_PX * geometry.ptPerPx;
      const hit = hitTest(annotations, pdf, tolerance, selectedId);
      /** 이 쪽에 있는 선택한 우리 주석 id 들입니다(선택 순서). */
      const pageSelection = () =>
        selectedIds.filter((id) => annotations.some((annotation) => annotation.id === id && !annotation.foreign));
      /** 빈 곳에서 영역 선택을 시작합니다. 기본 동작(뷰어 포커스)은 막지 않습니다. */
      const startMarquee = (base: readonly string[]) => {
        interactionRef.current = { type: 'marquee', pointerId, start: pdf, current: pdf, startView: view, currentView: view, base };
        capture();
        rerender();
      };

      if (event.shiftKey) {
        if (!hit) {
          startMarquee(pageSelection());
          return;
        }
        // Shift+클릭: 이 쪽의 선택에 더하거나 뺍니다(다른 쪽의 선택은 버림).
        const base = pageSelection();
        const next = base.includes(hit.id) ? base.filter((id) => id !== hit.id) : [...base, hit.id];
        store.selectMany(tabId, next);
        focusOnSelectRef.current = next.length > 0;
        event.preventDefault();
        rerender();
        return;
      }

      // 여러 선택: 고른 주석이나 묶음 테두리 안을 잡으면 모두 함께 옮깁니다.
      if (group.length > 0 && (hit ? group.some((annotation) => annotation.id === hit.id) : insideGroup(pdf, tolerance))) {
        focusOnSelectRef.current = true;
        startMove(group);
        event.preventDefault();
        rerender();
        return;
      }

      let target = hit;
      // 이미 선택한 빈 도형은 안쪽을 잡아도 옮길 수 있게 합니다.
      if (!target && current && !current.foreign && rectContains(visualBounds(current), pdf, tolerance)) target = current;
      if (!target) {
        // 빈 곳: 이 쪽의 선택을 풀고 영역 선택을 시작합니다(놓았을 때 상자와 겹친 주석을 고름).
        if (selected || group.length > 0) store.select(tabId, null);
        startMarquee(EMPTY_IDS);
        return;
      }
      if (multi || target.id !== selectedId) store.select(tabId, target.id);
      focusOnSelectRef.current = true;
      if (editCapabilities(target).move) startMove([target]);
      event.preventDefault();
      rerender();
      return;
    }

    // 그리기 도구: 끌기가 스크롤·글자 선택이 되지 않게 막고 포인터를 붙잡습니다.
    event.preventDefault();
    switch (tool) {
      case 'square':
      case 'circle':
      case 'freeText':
        interactionRef.current = { type: 'box', tool, pointerId, start: pdf, current: pdf, startView: view, currentView: view };
        break;
      case 'line':
      case 'arrow':
        interactionRef.current = { type: 'line', tool, pointerId, start: pdf, current: pdf, startView: view, currentView: view };
        break;
      case 'ink':
        startStroke('ink');
        break;
      case 'note':
        interactionRef.current = { type: 'note', pointerId, at: pdf };
        break;
      case 'highlight':
      case 'underline':
      case 'strikeout': {
        if (tool === 'highlight' && highlightMode === 'free') {
          startStroke('marker');
          break;
        }
        const mode = pageInfo.hasText ? 'text' : 'area';
        // 글자가 없는 쪽에서 밑줄·취소선은 만들 수 없습니다.
        if (mode === 'area' && tool !== 'highlight') return;
        interactionRef.current = { type: 'text', tool, pointerId, mode, start: pdf, current: pdf, startView: view, currentView: view, quads: [] };
        break;
      }
      case 'eraser': {
        // 반지름은 화면 픽셀 기준이라 배율로 pt 로 바꿔 판정합니다. 누른 자리도 바로 지울 대상에 넣습니다(클릭 지우기).
        const radius = ERASER_RADIUS_PX * geometry.ptPerPx;
        interactionRef.current = { type: 'erase', pointerId, radius, last: pdf, marks: eraseAlong(annotations, NO_ERASE_MARKS, pdf, pdf, radius) };
        moveEraserCursor(view);
        break;
      }
      case 'extract': {
        // 새로 끌면 지금 선택은 지웁니다(제자리 클릭이면 선택 없이 끝남). 글자가 없는 쪽이나 Alt 를 누르면 사각 영역입니다.
        extract.clear();
        const mode = pageInfo.hasText && !event.altKey ? 'text' : 'area';
        interactionRef.current = { type: 'extract', pointerId, mode, start: pdf, current: pdf, startView: view, currentView: view, quads: [], text: '' };
        break;
      }
    }
    capture();
    rerender();
  };

  /** 포인터를 움직이면 미리보기를 갱신합니다. 끌기 중이 아니면 커서 모양만 바꿉니다. */
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = interactionRef.current;
    const view = viewPointOf(event);
    if (tool === 'eraser') moveEraserCursor(view);
    if (!current) {
      updateHoverCursor(view);
      return;
    }
    if (current.pointerId !== event.pointerId) return;
    const pdf = geometry.viewToPdf(view);
    const shift = event.shiftKey;
    switch (current.type) {
      case 'box':
        current.currentView = view;
        current.current = shift && current.tool !== 'freeText' ? constrainSquare(current.start, pdf, bounds) : pdf;
        break;
      case 'line':
        current.currentView = view;
        current.current = shift ? constrain45(current.start, pdf, bounds) : pdf;
        break;
      case 'ink': {
        // 빠르게 그릴 때 브라우저가 합친 중간 점까지 씁니다(지원하는 경우).
        const coalesced = event.nativeEvent.getCoalescedEvents?.() ?? [];
        const samples = coalesced.length > 0 ? coalesced : [event.nativeEvent];
        for (const sample of samples) current.points.push(geometry.viewToPdf(viewPointOf(sample)));
        current.currentView = view;
        setStrokeShift(current, shift);
        if (!current.shift && !current.held && leavesHold(current.holdAnchor, view)) waitForHold(current);
        break;
      }
      case 'text':
      case 'extract':
        current.currentView = view;
        current.current = pdf;
        if (current.mode === 'text') queryTextRects(current.start, pdf);
        break;
      case 'note':
        current.at = pdf;
        break;
      case 'move': {
        if (!current.active && viewDistance(current.startView, view) < MOVE_THRESHOLD_PX) return;
        current.active = true;
        current.previews = moveAnnotations(current.originals, pdf.x - current.startPdf.x, pdf.y - current.startPdf.y, bounds);
        break;
      }
      case 'marquee':
        current.currentView = view;
        current.current = pdf;
        break;
      case 'erase': {
        // 빠르게 끌 때 브라우저가 합친 중간 점까지 이어 판정해 사이에 있는 주석을 놓치지 않습니다.
        const coalesced = event.nativeEvent.getCoalescedEvents?.() ?? [];
        const samples = coalesced.length > 0 ? coalesced : [event.nativeEvent];
        let marks = current.marks;
        for (const sample of samples) {
          const point = geometry.viewToPdf(viewPointOf(sample));
          marks = eraseAlong(annotations, marks, current.last, point, current.radius);
          current.last = point;
        }
        // 새로 닿은 것이 없으면 다시 그리지 않습니다(커서는 위에서 따로 옮김).
        if (marks === current.marks) return;
        current.marks = marks;
        break;
      }
      case 'resize':
        current.preview = resizeAnnotation(current.original, current.handle, pdf, {
          bounds,
          constrain: shift,
          relayout: (contents, width, fontSize) => layoutTextBox(contents, width, fontSize, text.font),
        });
        break;
    }
    rerender();
  };

  /** 포인터를 놓으면 결과를 한 번 기록합니다. */
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = interactionRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    interactionRef.current = null;
    clearHold();
    finishInteraction(current, viewPointOf(event));
    rerender();
  };

  /** 끌기를 취소합니다(포인터 잃음·Esc). 기록하지 않습니다. */
  const cancelInteraction = useCallback(() => {
    if (!interactionRef.current) return;
    interactionRef.current = null;
    clearHold();
    textQueryRef.current.seq += 1;
    rerender();
  }, [clearHold]);

  /** 끌기 종류별 마무리입니다. */
  const finishInteraction = (current: Interaction, endView: ViewPoint) => {
    switch (current.type) {
      case 'box': {
        const dragged = viewDistance(current.startView, endView) >= MIN_DRAG_PX;
        if (current.tool === 'freeText') {
          startNewTextBox(current.start, dragged ? current.current : null);
          return;
        }
        if (!dragged) return;
        commitCreated(buildBox(current.tool, draftContext(current.tool), current.start, current.current));
        return;
      }
      case 'line':
        if (viewDistance(current.startView, endView) < MIN_DRAG_PX) return;
        commitCreated(buildLine(current.tool, draftContext(current.tool), current.start, current.current));
        return;
      case 'ink':
        finishInk(current);
        return;
      case 'note': {
        const note = buildNote(draftContext('note'), current.at, bounds);
        startEditing(note, true);
        return;
      }
      case 'text':
        void finishTextMarkup(current);
        return;
      case 'move':
        if (current.active) commitUpdatedMany(current.originals, current.previews);
        return;
      case 'resize':
        commitUpdated(current.original, current.preview);
        return;
      case 'marquee':
        finishMarquee(current, endView);
        return;
      case 'erase': {
        // 끌기 한 번에 지운 것을 한 번에 기록합니다(실행 취소 한 단계).
        const ops = eraseOps(annotations, current.marks);
        if (ops.length > 0) annotStore().getState().commit(tabId, ops);
        return;
      }
      case 'extract':
        void finishExtractDrag(current);
        return;
    }
  };

  /**
   * 꺼내기 끌기를 마무리해 선택을 정합니다(주석은 기록하지 않음).
   * 글자 끌기는 놓은 위치로 글자 영역을 한 번 더 받아 쓰고, 그동안은 끄는 중 받은 글자를 임시 선택으로 보여 줍니다.
   * 글자를 못 찾았으면 끈 사각형의 영역 선택입니다. 기다리는 사이 선택이 바뀌었거나(Esc·새 끌기) 도구를 바꿨으면 버립니다.
   */
  const finishExtractDrag = async (current: Extract<Interaction, { type: 'extract' }>) => {
    const dragged = viewDistance(current.startView, current.currentView) >= MIN_DRAG_PX;
    const rect = rectFromCorners(current.start, current.current);
    textQueryRef.current.pending = null;
    let found: TextSelection | null = null;
    if (dragged && current.mode === 'text') {
      if (current.quads.length > 0) extract.select({ kind: 'text', rects: current.quads, text: current.text });
      const shown = extract.getState().selection;
      const token = ++finishTokenRef.current;
      try {
        found = await getBackend().textRects(docId, page, current.start, current.current);
      } catch (error) {
        console.warn('[annot] 글자 영역을 받지 못했습니다', error);
        // 다시 묻지 못했으면 끄는 중 받은 글자를 그대로 씁니다.
        found = { rects: current.quads, text: current.text };
      }
      if (token !== finishTokenRef.current || extract.getState().selection !== shown) return;
      if (interactionRef.current || annotStore().getState().tool !== 'extract') return;
    }
    extract.select(selectionAfterDrag({ mode: current.mode, dragged, found, rect }));
  };

  /**
   * 영역 선택을 마무리합니다. 상자와 겹친 우리 주석을 고르고, Shift 로 시작했으면 원래 선택에 더합니다.
   * 제자리 클릭(조금만 움직임)이면 고르지 않습니다(누를 때 이미 선택을 풀었음).
   */
  const finishMarquee = (current: Extract<Interaction, { type: 'marquee' }>, endView: ViewPoint) => {
    if (viewDistance(current.startView, endView) < MOVE_THRESHOLD_PX) return;
    const hits = annotationsInRect(annotations, rectFromCorners(current.start, current.current)).map((annotation) => annotation.id);
    const ids = [...current.base, ...hits.filter((id) => !current.base.includes(id))];
    if (ids.length === 0) return;
    annotStore().getState().selectMany(tabId, ids);
    // 고른 묶음에 키보드 포커스를 줘 방향키·Delete 를 바로 쓰게 합니다.
    focusOnSelectRef.current = true;
  };

  /** 새 텍스트 박스를 만들고 바로 편집합니다. 클릭이면 기본 너비, 끌었으면 그 상자입니다. */
  const startNewTextBox = (start: PdfPoint, end: PdfPoint | null) => {
    const draft = draftContext('freeText');
    const lineBox = textBoxHeight(1, draft.style.fontSize, text.font.lineHeight);
    let rect: PdfRect;
    if (end) {
      rect = rectFromCorners(start, end);
      if (rectWidth(rect) < draft.style.fontSize * 2) rect = { ...rect, right: Math.min(bounds.right, rect.left + draft.style.fontSize * 2) };
    } else {
      const width = Math.min(TEXT_BOX_DEFAULT_WIDTH, rectWidth(bounds));
      const left = Math.min(start.x, bounds.right - width);
      const top = Math.max(start.y, bounds.bottom + lineBox);
      rect = { left, right: left + width, top, bottom: top - lineBox };
    }
    const minHeight = Math.max(lineBox, rectHeight(rect));
    rect = { ...rect, bottom: rect.top - minHeight };
    startEditing(buildFreeText(draft, rect, '', []), true, end ? minHeight : lineBox);
  };

  /**
   * 펜·자유 형광펜 획을 마무리합니다. 직선이 된 획은 솎기·곡선 메우기 없이 두 점으로 저장합니다.
   * 도구 유지 모드에서 방금 그린 같은 종류의 획 근처면 같은 주석에 덧붙입니다.
   */
  const finishInk = (current: InkInteraction) => {
    const end = straightEnd(current, bounds);
    const stroke = end
      ? finishStraight(current.points[0]!, end, MIN_DRAG_PX * geometry.ptPerPx)
      : finishStroke(current.points, strokeOptionsForScale(scale));
    if (stroke.length < 2) return;
    const store = annotStore().getState();
    const now = performance.now();
    const previous = lastInk;
    if (
      store.toolSticky &&
      previous &&
      previous.tabId === tabId &&
      previous.page === page &&
      now - previous.endedAt <= INK_GROUP_MS &&
      rectContains(previous.bounds, stroke[0]!, INK_GROUP_REACH_PT)
    ) {
      const existing = annotations.find((annotation) => annotation.id === previous.id);
      if (existing && existing.kind === current.kind && !existing.foreign) {
        const points2 = [...existing.points, stroke];
        const next: Annotation = { ...existing, points: points2, rect: boundsOfPoints(points2.flat()) };
        commitUpdated(existing, next);
        lastInk = { ...previous, endedAt: now, bounds: next.rect };
        return;
      }
    }
    const ink = buildInk(draftContext(current.kind), [stroke], current.kind);
    commitCreated(ink);
    lastInk = { tabId, page, id: ink.id, endedAt: now, bounds: ink.rect };
  };

  /**
   * 텍스트 형광펜·밑줄·취소선을 마무리합니다. 놓은 위치로 글자 영역을 한 번 더 받아 씁니다.
   * 형광펜은 글자가 없으면(쪽에 글자가 없거나 결과가 빔) 끈 사각형으로 영역 형광펜을 만듭니다.
   */
  const finishTextMarkup = async (current: Extract<Interaction, { type: 'text' }>) => {
    const dragged = viewDistance(current.startView, current.currentView) >= MIN_DRAG_PX;
    let quads: PdfRect[] = [];
    textQueryRef.current.pending = null;
    if (current.mode === 'text') {
      const token = ++finishTokenRef.current;
      try {
        quads = (await getBackend().textRects(tab.doc.docId, page, current.start, current.current)).rects;
      } catch (error) {
        console.warn('[annot] 글자 영역을 받지 못했습니다', error);
      }
      // 그사이 새 텍스트 끌기를 끝냈다면 이 결과는 버립니다.
      if (token !== finishTokenRef.current) return;
    }
    if (quads.length > 0) {
      commitCreated(buildMarkup(current.tool, draftContext(current.tool), quads));
    } else if (current.tool === 'highlight' && dragged) {
      commitCreated(buildBox('areaHighlight', draftContext('areaHighlight'), current.start, current.current));
    }
  };

  /** 선택 도구에서 포인터 아래 대상에 맞춰 커서를 바꿉니다(다시 그리지 않고 스타일만). 손·그리기 도구는 바꾸지 않습니다. */
  const updateHoverCursor = (view: ViewPoint) => {
    const root = rootRef.current;
    if (!root || behavior !== 'select') return;
    const current = selected ? previewOf(selected) : null;
    const handle = current && !current.foreign ? handleAt(current, view) : null;
    let cursor = '';
    if (current && handle) cursor = resizeCursor(current, handle, geometry);
    else {
      const point = geometry.viewToPdf(view);
      const tolerance = HIT_TOLERANCE_PX * geometry.ptPerPx;
      const hit = hitTest(annotations, point, tolerance, selectedId);
      // 여러 선택에서는 고른 주석·묶음 테두리 안을 잡으면 함께 옮깁니다.
      const groupMovable = group.some((annotation) => editCapabilities(annotation).move);
      const overGroup = hit ? group.some((annotation) => annotation.id === hit.id) : insideGroup(point, tolerance);
      if (groupMovable && overGroup) cursor = 'move';
      else if (hit) cursor = editCapabilities(hit).move ? 'move' : 'pointer';
    }
    if (root.style.cursor !== cursor) root.style.cursor = cursor;
  };

  /** 선택 도구에서 더블클릭한 텍스트 박스·메모를 다시 편집합니다. 손·그리기 도구에서는 하지 않습니다. */
  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (behavior !== 'select' || editor) return;
    const pdf = geometry.viewToPdf(viewPointOf(event));
    const hit = hitTest(annotations, pdf, HIT_TOLERANCE_PX * geometry.ptPerPx, selectedId);
    if (hit && (hit.kind === 'freeText' || hit.kind === 'note') && !hit.foreign) {
      event.preventDefault();
      startEditing(hit, false);
    }
  };

  // 스토어의 편집 대상이 바깥에서 바뀌면 맞춥니다.
  // - 편집 중인데 다른 값(null 포함)이 되면: Mod+S·크롬의 Esc·손 도구로 바꾸기 등으로 편집이 끝난 것이므로 지금 내용을 확정합니다.
  // - 편집 중이 아닌데 이 쪽의 텍스트 박스·메모를 가리키면: 그 주석 편집을 엽니다. 손 도구에서는 열지 않습니다.
  useEffect(() => {
    const current = editorRef.current;
    if (current) {
      if (storeEditingId !== current.annotation.id) editorHandleRef.current?.finish();
      return;
    }
    if (!storeEditingId || readOnly) return;
    const target = annotations.find((annotation) => annotation.id === storeEditingId);
    if (target && !target.foreign && (target.kind === 'freeText' || target.kind === 'note')) startEditing(target, false);
  }, [storeEditingId, annotations, startEditing, readOnly]);

  // 끌기 도중 키보드로 참고 화면에 들어가면 기본 화면의 임시 선택을 남기지 않습니다.
  useLayoutEffect(() => {
    if (activePane !== 'reference') return;
    focusOnSelectRef.current = false;
    nudgeRef.current = null;
    cancelInteraction();
  }, [activePane, cancelInteraction]);

  // 손·꺼내기 도구로 바뀌면 진행 중인 끌기·방향키 이동을 기록하지 않고 취소합니다(Esc 로 끌기를 취소할 때와 같음).
  useEffect(() => {
    if (!readOnly) return;
    if (nudgeRef.current) {
      nudgeRef.current = null;
      rerender();
    }
    cancelInteraction();
  }, [readOnly, cancelInteraction]);

  // 손 도구로 바뀌면 선택 도구에서 포인터 위치에 맞춰 바꿔 둔 커서를 지워 뷰어의 커서가 보이게 합니다.
  // 꺼내기 도구는 자기 커서(style 의 cursor)가 바뀌며 덮어쓰므로 지우지 않습니다.
  useEffect(() => {
    if (hand && rootRef.current) rootRef.current.style.cursor = '';
  }, [hand]);

  // 꺼내기 도구에서 다른 도구로 바뀌면 끄던 꺼내기를 취소합니다(선택은 useExtract 가 지움).
  useEffect(() => {
    if (!extracting && interactionRef.current?.type === 'extract') cancelInteraction();
  }, [extracting, cancelInteraction]);

  // 끌기 중 Esc 는 끌기를 취소합니다. 전역 단축키(선택 해제)보다 먼저 받아 막습니다.
  const dragging = interaction !== null;
  useEffect(() => {
    if (!dragging) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancelInteraction();
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [dragging, cancelInteraction]);

  // 긋는 동안에만 Shift 를 듣습니다. 포인터를 움직이지 않고 누르거나 떼도 바로 직선·자유 획으로 바뀝니다.
  // 획은 끝날 때까지 같은 객체이므로 획마다 한 번 붙이고, 끝나면 뗍니다.
  const inkStroke = interaction?.type === 'ink' ? interaction : null;
  useEffect(() => {
    if (!inkStroke) return;
    const onShift = (event: KeyboardEvent) => {
      if (event.key === 'Shift' && setStrokeShift(inkStroke, event.shiftKey)) rerender();
    };
    window.addEventListener('keydown', onShift, { capture: true });
    window.addEventListener('keyup', onShift, { capture: true });
    return () => {
      window.removeEventListener('keydown', onShift, { capture: true });
      window.removeEventListener('keyup', onShift, { capture: true });
    };
  }, [inkStroke, setStrokeShift]);

  // 긋는 중에 오버레이가 사라지면(탭 닫기·쪽이 화면에서 멀어짐) 멈춤 타이머를 지웁니다.
  useEffect(() => clearHold, [clearHold]);

  // 포인터로 고른 주석(여러 선택이면 묶음)에 키보드 포커스를 줍니다(방향키 이동·Enter 편집·Delete 를 바로 쓰게).
  useLayoutEffect(() => {
    if (focusOnSelectRef.current && (selected || group.length > 0) && focusRef.current) {
      focusOnSelectRef.current = false;
      focusRef.current.focus({ preventScroll: true });
    }
  });

  // 방향키로 옮길 대상입니다. 하나만 골랐으면 그 주석, 여러 개면 그중 옮길 수 있는 것 모두입니다(함께 옮김).
  const nudgeTargets = useMemo(() => {
    if (multi) return group.filter((annotation) => editCapabilities(annotation).move);
    return selected && !selected.foreign && editCapabilities(selected).move ? [selected] : EMPTY;
  }, [multi, group, selected]);

  // 방향키 이동은 뷰어의 스크롤 키보다 먼저 받아야 하므로(React 이벤트는 뷰어보다 늦게 받음) 직접 붙입니다.
  // 키를 누르는 동안은 미리보기만 바꾸고, 키를 떼거나 포커스를 잃을 때 한 번에 기록합니다(실행 취소 한 단계).
  useEffect(() => {
    const element = focusRef.current;
    if (!element || nudgeTargets.length === 0) return;
    const single = multi ? null : (nudgeTargets[0] ?? null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Enter' && single && (single.kind === 'freeText' || single.kind === 'note')) {
        event.preventDefault();
        startEditing(single, false);
        return;
      }
      const direction = arrowDirection(event.key);
      if (!direction) return;
      event.preventDefault();
      const amount = event.shiftKey ? NUDGE_BIG_PT : NUDGE_PT;
      const delta = screenDirectionToPdf(geometry, direction, amount);
      const nudge = nudgeRef.current;
      nudgeRef.current = {
        originals: nudge?.originals ?? nudgeTargets,
        previews: moveAnnotations(nudge?.previews ?? nudgeTargets, delta.x, delta.y, bounds),
      };
      rerender();
    };
    const flush = () => {
      const nudge = nudgeRef.current;
      if (!nudge) return;
      nudgeRef.current = null;
      commitUpdatedMany(nudge.originals, nudge.previews);
      rerender();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (arrowDirection(event.key)) flush();
    };
    element.addEventListener('keydown', onKeyDown);
    element.addEventListener('keyup', onKeyUp);
    element.addEventListener('blur', flush);
    return () => {
      element.removeEventListener('keydown', onKeyDown);
      element.removeEventListener('keyup', onKeyUp);
      element.removeEventListener('blur', flush);
    };
  }, [nudgeTargets, multi, geometry, bounds, commitUpdatedMany, startEditing]);

  // ───────────── 그리기 ─────────────

  const editingId = editor && !editor.isNew ? editor.annotation.id : null;
  // 지우는 중이면 지울 주석(펜은 지울 획)을 흐린 층으로 옮겨 그립니다.
  const eraseMarks = interaction?.type === 'erase' ? interaction.marks : null;
  const shown: Annotation[] = [];
  const erasing: Annotation[] = [];
  for (const annotation of annotations) {
    const current = previewOf(annotation);
    if (!eraseMarks) {
      shown.push(current);
      continue;
    }
    const { kept, erased } = erasePreview(current, eraseMarks);
    if (kept) shown.push(kept);
    if (erased) erasing.push(erased);
  }
  const draft = interaction ? draftPreview(interaction, draftContextPreview(page, tool), bounds) : null;
  if (draft) shown.push(draft);
  if (editor?.isNew && editor.annotation.kind === 'note') shown.push(editor.annotation);
  const selectedShown = selected ? previewOf(selected) : null;
  const groupShown = group.map(previewOf);
  const drawing = behavior === 'draw';
  const marquee =
    interaction?.type === 'marquee' && viewDistance(interaction.startView, interaction.currentView) >= MOVE_THRESHOLD_PX
      ? rectFromCorners(interaction.start, interaction.current)
      : null;
  // 꺼내기: 끄는 중이면 그 미리보기, 아니면 고른 선택입니다. 글자를 찾았으면 글자 사각형, 못 찾았으면 영역 사각형을 보여 줍니다.
  const extractDrag = interaction?.type === 'extract' ? interaction : null;
  const extractSelection = extractDrag ? null : extractState.selection;
  const extractQuads = extractDrag?.quads ?? (extractSelection?.kind === 'text' ? extractSelection.rects : EMPTY_RECTS);
  const extractArea = extractDrag
    ? extractDrag.quads.length === 0 && viewDistance(extractDrag.startView, extractDrag.currentView) >= MIN_DRAG_PX
      ? rectFromCorners(extractDrag.start, extractDrag.current)
      : null
    : extractSelection?.kind === 'area'
      ? extractSelection.rect
      : null;
  // 키보드 포커스 자리입니다. 하나만 골랐으면 그 주석, 여러 개면 묶음 테두리입니다.
  const focusBox = selectedShown ? visualBounds(selectedShown) : groupShown.length > 0 ? selectionBounds(groupShown) : null;
  const focusLabel = selectedShown
    ? `${KIND_LABEL[selectedShown.kind]} 주석${selectedShown.contents ? `: ${selectedShown.contents}` : ''}`
    : groupLabel(groupShown);

  return (
    <div
      ref={rootRef}
      className="annot-overlay"
      data-tool={tool}
      data-drawing={drawing || extracting || undefined}
      data-marquee={interaction?.type === 'marquee' || undefined}
      style={{ cursor: extractDrag?.mode === 'area' ? 'crosshair' : toolCursor(tool, pageInfo.hasText, highlightMode) }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={cancelInteraction}
      onPointerLeave={() => moveEraserCursor(null)}
      onLostPointerCapture={(event) => {
        if (interactionRef.current?.pointerId === event.pointerId) cancelInteraction();
      }}
      onDoubleClick={onDoubleClick}
    >
      <AnnotationLayers
        annotations={shown}
        erasing={erasing}
        editingId={editingId}
        text={text}
        geometry={geometry}
        widthPx={widthPx}
        heightPx={heightPx}
      >
        {interaction?.type === 'text' && interaction.mode === 'text' && interaction.quads.length === 0 ? (
          <TextSelectionHint interaction={interaction} />
        ) : null}
        {extractQuads.map((quad, index) => (
          <rect
            key={index}
            className="annot-text-hint"
            x={quad.left}
            y={quad.bottom}
            width={quad.right - quad.left}
            height={quad.top - quad.bottom}
          />
        ))}
      </AnnotationLayers>
      {hand && <NoteReaders annotations={annotations} geometry={geometry} />}
      {located && target && (
        <div
          key={target.started}
          className="annot-location"
          aria-hidden="true"
          style={{ ...viewBoxStyle(geometry, visualBounds(located)), animationDelay: `${cueDelay}ms` }}
        />
      )}
      {selectedShown ? <SelectionChrome annotation={selectedShown} geometry={geometry} width={widthPx} height={heightPx} /> : null}
      {groupShown.length > 0 ? (
        <GroupSelectionChrome annotations={groupShown} geometry={geometry} width={widthPx} height={heightPx} />
      ) : null}
      {marquee ? (
        <MarqueeChrome rect={marquee} candidates={annotationsInRect(annotations, marquee)} geometry={geometry} width={widthPx} height={heightPx} />
      ) : null}
      {extractArea ? <MarqueeChrome rect={extractArea} candidates={EMPTY} geometry={geometry} width={widthPx} height={heightPx} /> : null}
      {extractSelection ? (
        <ExtractBar
          selection={extractSelection}
          job={extractState.job}
          anchor={extractAnchor(geometry, extractSelection)}
          pageWidth={widthPx}
          pageHeight={heightPx}
          controller={extract}
        />
      ) : null}
      {focusBox && !editor ? (
        <div
          ref={focusRef}
          className="annot-focus"
          tabIndex={0}
          role="button"
          aria-label={focusLabel}
          style={viewBoxStyle(geometry, focusBox)}
        />
      ) : null}
      {tool === 'eraser' ? (
        <div
          ref={eraserCursorRef}
          className="annot-eraser-cursor"
          aria-hidden="true"
          style={{ width: ERASER_RADIUS_PX * 2, height: ERASER_RADIUS_PX * 2 }}
        />
      ) : null}
      {editor ? (
        <TextEditor
          key={editor.annotation.id}
          editor={editor}
          geometry={geometry}
          pageInfo={pageInfo}
          text={text}
          scale={scale}
          onFinish={finishEditing}
          handleRef={editorHandleRef}
        />
      ) : null}
    </div>
  );
}

/** 미리보기용 새 주석의 공통 값입니다(id 는 고정, 기록하지 않음). */
function draftContextPreview(page: number, tool: Tool): (kind: Annotation['kind']) => DraftContext {
  return (kind) => ({ id: `draft-${tool}`, page, style: annotStore().getState().styles[kind], now: '' });
}

/** 끄는 중인 새 주석의 미리보기 모습입니다. */
function draftPreview(
  interaction: Interaction,
  context: (kind: Annotation['kind']) => DraftContext,
  bounds: PdfRect,
): Annotation | null {
  switch (interaction.type) {
    case 'box':
      if (interaction.tool === 'freeText') {
        // 텍스트 상자 끌기는 얇은 사각형으로 자리만 보여 줍니다.
        const base = context('freeText');
        return buildBox('square', { ...base, style: { ...base.style, strokeWidth: 0.75, opacity: 0.6 } }, interaction.start, interaction.current);
      }
      return buildBox(interaction.tool, context(interaction.tool), interaction.start, interaction.current);
    case 'line':
      return buildLine(interaction.tool, context(interaction.tool), interaction.start, interaction.current);
    case 'ink': {
      const end = straightEnd(interaction, bounds);
      const points = end ? [interaction.points[0]!, end] : interaction.points;
      return points.length > 1 ? buildInk(context(interaction.kind), [points], interaction.kind) : null;
    }
    case 'text':
      if (interaction.mode === 'text' && interaction.quads.length > 0) {
        return buildMarkup(interaction.tool, context(interaction.tool), interaction.quads);
      }
      if (interaction.tool === 'highlight') {
        return buildBox('areaHighlight', context('areaHighlight'), interaction.start, interaction.current);
      }
      return null;
    case 'note':
      return buildNote(context('note'), interaction.at, bounds);
    default:
      return null;
  }
}

/** 꺼내기 선택을 감싸는 화면 사각형(CSS 픽셀)입니다. 막대를 이 옆에 띄웁니다. */
function extractAnchor(geometry: OverlayGeometry, selection: ExtractSelection): ViewRect {
  return geometry.rectToView(selection.kind === 'text' ? unionRects(selection.rects) : selection.rect);
}

/** 글자를 아직 못 찾았을 때 끄는 범위를 옅게 보여 줍니다. */
function TextSelectionHint({ interaction }: { interaction: Extract<Interaction, { type: 'text' }> }) {
  const rect = rectFromCorners(interaction.start, interaction.current);
  return (
    <rect
      className="annot-text-hint"
      x={rect.left}
      y={rect.bottom}
      width={rect.right - rect.left}
      height={rect.top - rect.bottom}
    />
  );
}

/** 여러 선택의 접근성 이름입니다. 고른 개수와 종류를 알립니다(예: "선택한 주석 3개: 사각형, 펜"). */
function groupLabel(annotations: readonly Annotation[]): string {
  const kinds = [...new Set(annotations.map((annotation) => KIND_LABEL[annotation.kind]))];
  return `선택한 주석 ${annotations.length}개: ${kinds.join(', ')}`;
}

/** 조절점의 화면 방향에 맞는 크기 조절 커서입니다(회전된 쪽에서도 화면 기준). */
function resizeCursor(annotation: Annotation, handle: HandleId, geometry: OverlayGeometry): string {
  if (handle === 'start' || handle === 'end') return 'crosshair';
  const box = annotation.rect;
  const center = geometry.pdfToView({ x: (box.left + box.right) / 2, y: (box.bottom + box.top) / 2 });
  const p = geometry.pdfToView(handlePosition(annotation, handle));
  const angle = (Math.atan2(p.y - center.y, p.x - center.x) * 180) / Math.PI;
  const a = ((angle % 180) + 180) % 180;
  if (a < 22.5 || a >= 157.5) return 'ew-resize';
  if (a < 67.5) return 'nwse-resize';
  if (a < 112.5) return 'ns-resize';
  return 'nesw-resize';
}

/** 방향키를 화면 방향으로 바꿉니다. */
function arrowDirection(key: string): ViewPoint | null {
  switch (key) {
    case 'ArrowLeft':
      return { x: -1, y: 0 };
    case 'ArrowRight':
      return { x: 1, y: 0 };
    case 'ArrowUp':
      return { x: 0, y: -1 };
    case 'ArrowDown':
      return { x: 0, y: 1 };
    default:
      return null;
  }
}

/** 화면 방향(단위 벡터)을 PDF 공간의 `amount` pt 이동량으로 바꿉니다(회전된 쪽에서도 화면 방향대로). */
function screenDirectionToPdf(geometry: OverlayGeometry, direction: ViewPoint, amount: number): PdfPoint {
  const o = geometry.transform.toPdf({ x: 0, y: 0 });
  const d = geometry.transform.toPdf(direction);
  const dx = d.x - o.x;
  const dy = d.y - o.y;
  const length = Math.hypot(dx, dy) || 1;
  return { x: (dx / length) * amount, y: (dy / length) * amount };
}

/** PDF 사각형을 화면 위치 스타일로 바꿉니다. */
function viewBoxStyle(geometry: OverlayGeometry, rect: PdfRect) {
  const view = geometry.rectToView(rect);
  return { left: view.x, top: view.y, width: Math.max(1, view.width), height: Math.max(1, view.height) };
}

/** 선택 테두리와 조절점입니다. 화면 좌표(CSS 픽셀)로 그려 확대해도 같은 크기입니다. */
function SelectionChrome({
  annotation,
  geometry,
  width,
  height,
}: {
  annotation: Annotation;
  geometry: OverlayGeometry;
  width: number;
  height: number;
}) {
  const view = geometry.rectToView(visualBounds(annotation));
  const handles = editCapabilities(annotation).handles;
  return (
    <svg className="annot-svg annot-chrome" width={width} height={height} aria-hidden="true">
      <rect
        className="annot-selection"
        data-foreign={annotation.foreign || undefined}
        x={view.x - 2}
        y={view.y - 2}
        width={view.width + 4}
        height={view.height + 4}
      />
      {handles.map((handle) => {
        const p = geometry.pdfToView(handlePosition(annotation, handle));
        return handle === 'start' || handle === 'end' ? (
          <circle key={handle} className="annot-handle" data-handle={handle} cx={p.x} cy={p.y} r={HANDLE_SIZE_PX / 2} />
        ) : (
          <rect
            key={handle}
            className="annot-handle"
            data-handle={handle}
            x={p.x - HANDLE_SIZE_PX / 2}
            y={p.y - HANDLE_SIZE_PX / 2}
            width={HANDLE_SIZE_PX}
            height={HANDLE_SIZE_PX}
          />
        );
      })}
    </svg>
  );
}

/** 주석마다 얇은 윤곽을 그립니다(여러 선택에서 무엇을 골랐는지, 영역 선택에서 무엇이 걸리는지 보임). */
function ItemOutlines({ annotations, geometry }: { annotations: readonly Annotation[]; geometry: OverlayGeometry }) {
  return (
    <>
      {annotations.map((annotation) => {
        const view = geometry.rectToView(visualBounds(annotation));
        return (
          <rect
            key={annotation.id}
            className="annot-selection-item"
            x={view.x - 1}
            y={view.y - 1}
            width={view.width + 2}
            height={view.height + 2}
          />
        );
      })}
    </>
  );
}

/** 여러 선택의 묶음 테두리입니다. 전체를 감싸는 테두리 하나만 그리고 조절점은 없습니다. */
function GroupSelectionChrome({
  annotations,
  geometry,
  width,
  height,
}: {
  annotations: readonly Annotation[];
  geometry: OverlayGeometry;
  width: number;
  height: number;
}) {
  const view = geometry.rectToView(selectionBounds(annotations));
  return (
    <svg className="annot-svg annot-chrome" width={width} height={height} aria-hidden="true">
      <ItemOutlines annotations={annotations} geometry={geometry} />
      <rect className="annot-selection" x={view.x - 2} y={view.y - 2} width={view.width + 4} height={view.height + 4} />
    </svg>
  );
}

/** 영역 선택 상자와 지금 상자에 걸리는 주석의 윤곽입니다. */
function MarqueeChrome({
  rect,
  candidates,
  geometry,
  width,
  height,
}: {
  rect: PdfRect;
  candidates: readonly Annotation[];
  geometry: OverlayGeometry;
  width: number;
  height: number;
}) {
  const view = geometry.rectToView(rect);
  return (
    <svg className="annot-svg annot-chrome" width={width} height={height} aria-hidden="true">
      <ItemOutlines annotations={candidates} geometry={geometry} />
      <rect className="annot-marquee" x={view.x} y={view.y} width={view.width} height={view.height} />
    </svg>
  );
}

/**
 * 텍스트 박스·메모 편집기입니다.
 * 텍스트 박스는 상자 자리에 같은 글꼴·크기·줄 간격·여백의 <textarea> 를 쪽 회전에 맞춰 돌려 겹칩니다.
 * 메모는 아이콘 옆에 크기 조절이 가능한 창을 띄웁니다.
 */
function TextEditor({
  editor,
  geometry,
  pageInfo,
  text,
  scale,
  onFinish,
  handleRef,
}: {
  editor: EditorState;
  geometry: OverlayGeometry;
  pageInfo: PageInfo;
  text: TextRenderInfo;
  scale: number;
  onFinish: (value: string) => void;
  handleRef: { current: { finish(): void } | null };
}) {
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const finishedRef = useRef(false);
  const { annotation } = editor;
  const isText = annotation.kind === 'freeText';

  /** 한 번만 끝냅니다(Esc 뒤 blur 가 다시 부르지 않게). */
  const finishWith = useCallback(
    (value: string) => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      onFinish(value);
    },
    [onFinish],
  );
  const finish = useCallback(() => {
    if (areaRef.current) finishWith(areaRef.current.value);
  }, [finishWith]);

  // 쪽이 화면에서 멀어져 편집기가 통째로 사라지면(blur 가 오지 않을 수 있음) 그때까지 쓴 내용을 확정합니다.
  // Strict Mode 의 시험용 해제는 요소가 DOM 에 그대로 있으므로 건너뜁니다.
  useEffect(() => {
    const area = areaRef.current;
    return () => {
      if (area && !area.isConnected) finishWith(area.value);
    };
  }, [finishWith]);

  // 바깥 클릭처럼 편집기 밖에서 끝낼 때도 같은 한 번 끝내기 경로를 쓰게 합니다.
  useEffect(() => {
    handleRef.current = { finish };
    return () => {
      if (handleRef.current?.finish === finish) handleRef.current = null;
    };
  }, [handleRef, finish]);

  /**
   * 글이 늘어나면 상자 높이를 늘립니다(텍스트 박스만). 저장할 때와 같은 줄바꿈 계산으로 높이를 정하므로
   * 편집 중 모습과 결과가 같고, 높이를 0 으로 줄였다 재는 방식처럼 캐럿 위치가 흔들려 뷰어가 스크롤되지 않습니다.
   */
  const autoGrow = useCallback(() => {
    const area = areaRef.current;
    if (!area || !isText) return;
    const { height } = layoutTextBox(area.value, rectWidth(annotation.rect), annotation.style.fontSize, text.font);
    area.style.height = `${Math.max(rectHeight(annotation.rect), height) * scale}px`;
  }, [annotation.rect, annotation.style.fontSize, isText, scale, text.font]);

  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    area.focus({ preventScroll: true });
    area.setSelectionRange(area.value.length, area.value.length);
    autoGrow();
  }, [autoGrow]);

  /** Esc·Mod+Enter 로 끝냅니다. 한글 조합 중인 키는 건드리지 않습니다. */
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' || (event.key === 'Enter' && (event.metaKey || event.ctrlKey))) {
      event.preventDefault();
      event.stopPropagation();
      finish();
    }
  };

  if (isText) {
    const origin = geometry.pdfToView({ x: annotation.rect.left, y: annotation.rect.top });
    const { style } = annotation;
    return (
      <textarea
        ref={areaRef}
        className="annot-editor"
        aria-label="텍스트 상자 내용"
        defaultValue={annotation.contents}
        spellCheck={false}
        onKeyDown={onKeyDown}
        onInput={autoGrow}
        onBlur={finish}
        onPointerDown={(event) => event.stopPropagation()}
        style={{
          left: 0,
          top: 0,
          transform: `translate(${origin.x}px, ${origin.y}px) rotate(${pageInfo.rotation}deg)`,
          width: rectWidth(annotation.rect) * scale,
          height: rectHeight(annotation.rect) * scale,
          padding: TEXT_BOX_PADDING * scale,
          fontFamily: cssFontFamily(text.font.family),
          fontSize: style.fontSize * scale,
          lineHeight: text.font.lineHeight,
          color: style.color,
          backgroundColor: style.fillColor ?? 'transparent',
        }}
      />
    );
  }

  return (
    <NoteWindow icon={geometry.rectToView(annotation.rect)}>
      <textarea
        ref={areaRef}
        className="annot-note-editor"
        aria-label="메모 내용"
        placeholder="메모"
        defaultValue={annotation.contents}
        onKeyDown={onKeyDown}
        onBlur={finish}
      />
    </NoteWindow>
  );
}
