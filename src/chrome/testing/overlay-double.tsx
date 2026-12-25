// `src/annot` 오버레이의 확인용 대역입니다. 제품 코드는 이 파일을 가져오지 않습니다.
// 실제 오버레이가 준비되기 전, 프로젝트 밖 Vite 설정에서 `src/annot/index.ts` 대신 연결해 크롬 흐름(도구 → 주석 생성 →
// 속성 → 실행 취소 → 목록 → 저장 → 닫기 확인)을 확인하는 데만 씁니다. 회전 없는 쪽만 다룹니다.
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { useStore, type StoreApi } from 'zustand';

import type { AnnotStore, HighlightMode, NewAnnotationId } from '../../annot/contract';
import type { AnnotKind, Annotation, PdfPoint, PdfRect } from '../../ipc';
import type { PageOverlayContext } from '../../viewer/contract';

let storeApi: StoreApi<AnnotStore> | null = null;
let makeId: NewAnnotationId = () => crypto.randomUUID();

/** 실제 오버레이와 같은 모양의 연결 함수입니다. */
export function provideAnnotStore(store: StoreApi<AnnotStore>, newId?: NewAnnotationId): void {
  storeApi = store;
  if (newId) makeId = newId;
}

/** 뷰어의 renderPageOverlay 로 넘길 고정 함수입니다. */
export function renderAnnotationOverlay(context: PageOverlayContext): ReactNode {
  return <AnnotationOverlay {...context} />;
}

/** 도구가 만드는 종류입니다(대역은 글자 위치를 모르므로 글자를 따르는 형광펜·밑줄·취소선을 영역 사각형으로 만듭니다). */
function kindForTool(tool: string, highlightMode: HighlightMode): AnnotKind {
  if (tool === 'highlight') return highlightMode === 'free' ? 'marker' : 'areaHighlight';
  return tool as AnnotKind;
}

/** 두 점으로 사각형을 만듭니다. */
function rectOf(a: PdfPoint, b: PdfPoint): PdfRect {
  return { left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), bottom: Math.min(a.y, b.y), top: Math.max(a.y, b.y) };
}

/** 쪽 위 오버레이 대역입니다. */
export function AnnotationOverlay(context: PageOverlayContext) {
  const store = storeApi;
  if (!store) throw new Error('provideAnnotStore 를 먼저 부르세요');
  return <Surface store={store} context={context} />;
}

function Surface({ store, context }: { store: StoreApi<AnnotStore>; context: PageOverlayContext }) {
  const { tab, page, scale, widthPx, heightPx } = context;
  const list = useStore(store, (state) => state.tabs.get(tab.id)?.byPage.get(page));
  const selectedId = useStore(store, (state) => state.tabs.get(tab.id)?.selectedId ?? null);
  const tool = useStore(store, (state) => state.tool);
  const [draft, setDraft] = useState<PdfRect | null>(null);
  const start = useRef<PdfPoint | null>(null);

  useEffect(() => {
    store.getState().ensurePage(tab.id, page);
  }, [store, tab.id, page]);

  /** 화면 좌표를 쪽 좌표로 바꿉니다. */
  const toPdf = (event: PointerEvent<SVGSVGElement>): PdfPoint => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - box.left) / scale, y: (heightPx - (event.clientY - box.top)) / scale };
  };
  const toView = (rect: PdfRect) => ({
    x: rect.left * scale,
    y: heightPx - rect.top * scale,
    width: (rect.right - rect.left) * scale,
    height: (rect.top - rect.bottom) * scale,
  });

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    const point = toPdf(event);
    const state = store.getState();
    // 손 도구는 주석을 건드리지 않습니다(실제 오버레이는 포인터를 뷰어에 넘김).
    if (state.tool === 'hand') return;
    if (state.tool === 'select') {
      const hit = [...(list ?? [])].reverse().find((a) => point.x >= a.rect.left && point.x <= a.rect.right && point.y >= a.rect.bottom && point.y <= a.rect.top);
      state.select(tab.id, hit && !hit.foreign ? hit.id : null);
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = point;
    setDraft(rectOf(point, point));
  };

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    if (start.current) setDraft(rectOf(start.current, toPdf(event)));
  };

  const onPointerUp = (event: PointerEvent<SVGSVGElement>) => {
    const from = start.current;
    start.current = null;
    setDraft(null);
    if (!from) return;
    const to = toPdf(event);
    const state = store.getState();
    const kind = kindForTool(state.tool, state.highlightMode);
    let rect = rectOf(from, to);
    if (rect.right - rect.left < 4 || rect.top - rect.bottom < 4) rect = { left: from.x, bottom: from.y - 40, right: from.x + 120, top: from.y };
    if (kind === 'note') rect = { left: from.x, bottom: from.y - 20, right: from.x + 20, top: from.y };
    const annotation: Annotation = {
      id: makeId(),
      page,
      kind,
      rect,
      quads: ['areaHighlight', 'underline', 'strikeout', 'highlight'].includes(kind) ? [rect] : [],
      points: kind === 'line' || kind === 'arrow' || kind === 'ink' || kind === 'marker' ? [[from, to]] : [],
      style: state.styles[kind],
      contents: kind === 'freeText' ? '새 텍스트' : kind === 'note' ? '새 메모' : '',
      textLines: kind === 'freeText' ? ['새 텍스트'] : [],
      modified: '',
      foreign: false,
    };
    state.commit(tab.id, [{ type: 'create', annotation }]);
    state.select(tab.id, annotation.id);
  };

  return (
    <svg
      className="overlay-double"
      width={widthPx}
      height={heightPx}
      style={{
        position: 'absolute',
        inset: 0,
        cursor: tool === 'select' ? 'default' : 'crosshair',
        pointerEvents: tool === 'hand' ? 'none' : undefined,
      }}
      data-testid={`overlay-${page}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
    >
      {(list ?? []).filter((a) => !a.foreign).map((a) => {
        const box = toView(a.rect);
        const filled = a.kind === 'areaHighlight' || a.kind === 'highlight' || a.kind === 'note';
        return (
          <rect
            key={a.id}
            data-annotation-id={a.id}
            {...box}
            fill={filled ? a.style.color : a.style.fillColor ?? 'none'}
            fillOpacity={filled ? a.style.opacity : 1}
            stroke={a.id === selectedId ? '#0a66d8' : filled ? 'none' : a.style.color}
            strokeOpacity={a.style.opacity}
            strokeWidth={a.id === selectedId ? 2 : a.style.strokeWidth * scale}
            strokeDasharray={a.id === selectedId ? '4 3' : undefined}
          />
        );
      })}
      {draft ? <rect {...toView(draft)} fill="none" stroke="#0a66d8" strokeDasharray="3 3" /> : null}
    </svg>
  );
}
