// 탭 끌기입니다. 자기 탭 줄에 놓으면 순서를 바꾸고, 다른 창 위에 놓으면 그 창으로 옮기고, 창 밖에 놓으면 새 창으로 분리합니다.
// - macOS 에서만 켭니다. Windows 는 셸의 파일 끌기 처리기 때문에 HTML5 끌기 자체가 막힙니다.
// - 보내는 쪽 이벤트 가운데 `dragstart`·`dragend` 만 믿습니다. WebKit 은 `drag` 를 받는 쪽 갱신 때 함께 보내는데, 셸의 처리기가
//   그 경로를 가로채므로 오지 않습니다.
// - 놓은 자리는 끝난 순간 셸에 물은 포인터 위치(`Backend.pointerState`)로 정합니다. 자기 탭 줄 안인지는 뷰포트 좌표(`local`)로,
//   그 밖은 화면 좌표로 봅니다. 이벤트의 좌표는 기준이 제각각이라 쓰지 않습니다(실측: `dragend` 의 화면 좌표는 잡은 위치만큼
//   어긋나고, `outerHeight` 는 0). 뷰포트 좌표(`clientX`·`clientY`)만은 맞아서, 셸이 답하지 못할 때의 보조로 씁니다.
// - 끄는 동안의 세로선만 셸이 알려 주는 자리(`Backend.onDragOver`)로 그립니다. 여기가 틀려도 놓은 결과에는 영향이 없습니다.
// - 이 앱의 창 위에 놓으면 처리기가 받아들여 `dropEffect` 가 'copy' 입니다. Esc 로 취소한 것과 창 밖에 놓은 것은 모두 'none' 이라,
//   마우스 단추가 아직 눌려 있는지로 가릅니다.
import { useEffect, useRef, useState, type DragEvent, type RefObject } from 'react';

import { getBackend, type PointerState, type WindowAtPoint } from '../ipc';
import { useDocsStore } from '../store';
import { returnFocusToDocument } from './focus-document';
import { isMacPlatform } from './shortcuts';
import { detachTab, moveTabToWindow } from './tab-transfer';

/** 끌기 데이터의 형식입니다. 글자(`text/plain`)를 넣으면 Finder 가 글 조각 파일을 만들므로 이 앱만 아는 형식 하나만 넣습니다. */
export const TAB_DRAG_TYPE = 'application/x-mpdf-tab';

/** 놓은 점에서 새 창의 왼쪽 가장자리까지의 거리입니다. 새 창의 탭이 포인터 아래에 오게 합니다. */
const DETACH_OFFSET_X = 60;

/** 사각형의 네 변입니다(창 안 좌표). */
export type Box = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

/** 탭을 끌 수 있는 환경인지 봅니다. */
export function tabDragEnabled(supportsWindows: boolean = getBackend().supportsWindows(), isMac: boolean = isMacPlatform()): boolean {
  return supportsWindows && isMac;
}

/** 포인터가 탭 줄 안이면 놓일 틈(0 은 첫 탭 앞, 탭 수는 마지막 탭 뒤), 밖이면 null 입니다. 탭의 가운데를 넘으면 그 뒤입니다. */
export function dropGap(strip: Box, tabs: readonly Box[], x: number, y: number): number | null {
  if (x < strip.left || x > strip.right || y < strip.top || y > strip.bottom) return null;
  return tabs.filter((tab) => (tab.left + tab.right) / 2 < x).length;
}

/** 틈에 놓았을 때의 새 순번입니다. 끌던 탭이 빠지며 뒤의 탭이 하나씩 당겨집니다. */
export function indexForGap(from: number, gap: number): number {
  return gap > from ? gap - 1 : gap;
}

/** 탭 줄 밖에 놓았을 때 할 일입니다. `over` 는 놓은 자리의 창(없으면 null)입니다. */
export type OutsideDrop = { kind: 'move'; label: string } | { kind: 'detach' } | { kind: 'none' };

/** 탭 줄 밖에 놓았을 때 할 일을 정합니다. 자기 창이면 아무것도 하지 않고, 탭이 하나뿐인 창에서는 분리하지 않습니다. */
export function outsideDrop(over: WindowAtPoint | null, tabCount: number): OutsideDrop {
  if (over) return over.current ? { kind: 'none' } : { kind: 'move', label: over.label };
  return tabCount > 1 ? { kind: 'detach' } : { kind: 'none' };
}

/** 놓은 점이 새 창의 탭 줄 자리에 오게 하는 새 창 바깥 왼쪽 위 좌표입니다. `strip` 은 이 창의 탭 줄(뷰포트 좌표)입니다. */
export function detachPosition(pointer: Pick<PointerState, 'x' | 'y' | 'inset'>, strip: Box): Point {
  return { x: pointer.x - DETACH_OFFSET_X, y: pointer.y - pointer.inset.y - (strip.top + strip.bottom) / 2 };
}

/** 셸이 알려 준 끌기 자리(창 왼쪽 위 기준)를 뷰포트 좌표로 바꿉니다. 창 밖이거나 거리를 아직 모르면 null 입니다. */
export function viewportPoint(point: Point | null, inset: Point | null): Point | null {
  return point && inset ? { x: point.x - inset.x, y: point.y - inset.y } : null;
}

/** 화면이나 창 안의 한 점입니다. */
export interface Point {
  x: number;
  y: number;
}

/** 끝난 끌기를 처리하는 데 쓰는 값입니다. */
export interface DragFinish {
  tabId: string;
  /** 이 앱의 창이 받아들였는지(`dropEffect` 가 'none' 이 아님)입니다. */
  accepted: boolean;
  /** 셸이 포인터를 알려 주지 못할 때 대신 쓸 뷰포트 좌표(`dragend` 의 `clientX`·`clientY`)입니다. */
  client: Point;
  /** 뷰포트의 한 점이 자기 탭 줄 안이면 그 자리의 순번, 아니면 null 입니다. */
  indexAt: (point: Point) => number | null;
  /** 놓은 포인터에 맞는 새 창의 자리입니다. */
  positionFor: (pointer: PointerState) => Point;
  /** 셸이 답한 직후(실패해도) 부릅니다. 끄는 동안의 화면 표시를 치웁니다. */
  onAnswered: () => void;
}

/**
 * 끝난 끌기를 처리합니다. 받아들여졌고 자기 탭 줄 안이면 순서를 바꾸고, 아니면 포인터가 있는 창에 따라 옮기거나 분리합니다.
 * 셸은 답하는 순간의 포인터를 읽으므로 가장 먼저 묻습니다. 포인터나 그 자리의 창을 알 수 없으면 옮기지 않습니다
 * (엉뚱하게 분리하지 않게). 순서 바꾸기는 이벤트의 뷰포트 좌표로 대신 판정합니다.
 */
export async function finishDrag({ tabId, accepted, client, indexAt, positionFor, onAnswered }: DragFinish): Promise<void> {
  const backend = getBackend();
  let pointer: PointerState | null = null;
  try {
    pointer = await backend.pointerState();
  } catch (error) {
    console.warn('탭을 놓은 자리를 셸에서 알 수 없습니다', error);
  }
  onAnswered();
  const index = accepted ? indexAt(pointer?.local ?? client) : null;
  if (index !== null) {
    useDocsStore.getState().moveTab(tabId, index);
    return;
  }
  if (!pointer || (!accepted && pointer.pressed)) return;

  let over: WindowAtPoint | null;
  try {
    over = await backend.windowAt(pointer.x, pointer.y);
  } catch (error) {
    console.warn('놓은 자리의 창을 알 수 없어 탭을 옮기지 않았습니다', error);
    return;
  }
  const action = outsideDrop(over, useDocsStore.getState().tabs.length);
  if (action.kind === 'move') await moveTabToWindow(tabId, action.label);
  else if (action.kind === 'detach') await detachTab(tabId, positionFor(pointer));
}

/** 끄는 동안의 화면 상태입니다. */
export interface TabDragState {
  tabId: string;
  /** 놓일 자리를 알리는 세로선의 위치(탭 줄 왼쪽부터)입니다. 탭 줄 밖이거나 순서가 바뀌지 않는 자리면 null 입니다. */
  markerX: number | null;
}

/** 탭 줄(`listRef`)의 끌기를 처리합니다. 돌려준 처리기를 탭 줄에 붙입니다(탭의 이벤트가 올라옴). */
export function useTabDrag(listRef: RefObject<HTMLElement | null>) {
  const [drag, setDrag] = useState<TabDragState | null>(null);
  /** 마지막으로 누른 요소입니다. 끌기의 대상은 언제나 탭 전체라, 닫기 단추에서 시작했는지는 이것으로 압니다. */
  const pressed = useRef<Element | null>(null);
  /** 끌고 있는 탭입니다. 셸의 알림을 받는 처리기가 지금 값을 읽습니다. */
  const dragged = useRef<string | null>(null);
  /** 창 왼쪽 위에서 웹뷰까지의 거리입니다. 끌기를 시작할 때 물으며, 답이 오기 전에는 null 이라 세로선을 그리지 않습니다. */
  const inset = useRef<Point | null>(null);
  /** 흐리게 하기를 미뤄 둔 타이머입니다. */
  const startTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const enabled = tabDragEnabled();

  /** 뷰포트의 한 점이 가리키는 새 순번과 세로선 자리를 구합니다. 탭 줄 밖이면 null 입니다. */
  const locate = (tabId: string, point: Point | null): { index: number; markerX: number | null } | null => {
    const list = listRef.current;
    if (!list || !point) return null;
    const strip = list.getBoundingClientRect();
    const boxes = [...list.querySelectorAll('.doc-tab')].map((tab) => tab.getBoundingClientRect());
    const gap = dropGap(strip, boxes, point.x, point.y);
    const from = useDocsStore.getState().tabs.findIndex((tab) => tab.id === tabId);
    if (gap === null || from < 0) return null;
    const index = indexForGap(from, gap);
    const edge = boxes[gap]?.left ?? boxes.at(-1)?.right ?? strip.left;
    // 스크롤로 가려진 자리면 탭 줄의 가장자리에 그립니다.
    const markerX = index === from ? null : Math.max(0, Math.min(strip.right - strip.left, edge - strip.left));
    return { index, markerX };
  };

  // 셸이 알려 주는 자리를 따라 세로선을 그립니다. 구독은 미리 해 두고, 탭을 끄는 동안의 것만 씁니다(파일을 끌어 올 때는 무시).
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let off: (() => void) | null = null;
    getBackend()
      .onDragOver((point) => {
        const tabId = dragged.current;
        if (disposed || tabId === null) return;
        const markerX = locate(tabId, viewportPoint(point, inset.current))?.markerX ?? null;
        setDrag((current) => (current && current.markerX !== markerX ? { ...current, markerX } : current));
      })
      .then(
        (unsubscribe) => {
          if (disposed) unsubscribe();
          else off = unsubscribe;
        },
        (error: unknown) => console.warn('탭을 놓을 자리를 표시할 수 없습니다', error),
      );
    return () => {
      disposed = true;
      off?.();
    };
    // locate 는 ref 와 스토어의 지금 값만 읽으므로 의존 목록에 넣지 않습니다.
  }, [enabled]);

  const onDragStart = (event: DragEvent<HTMLElement>) => {
    const tabId = (event.target as Element).closest?.('.doc-tab')?.querySelector<HTMLElement>('[data-tab-id]')?.dataset.tabId;
    if (!tabId || pressed.current?.closest('.doc-tab__close') || useDocsStore.getState().movingTabs.has(tabId)) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.setData(TAB_DRAG_TYPE, tabId);
    event.dataTransfer.effectAllowed = 'all';
    // 끌기 그림을 뜬 다음에 흐리게 합니다(같은 틱에 바꾸면 그림까지 흐려질 수 있음).
    startTimer.current = setTimeout(() => setDrag({ tabId, markerX: null }), 0);
    dragged.current = tabId;
    inset.current = null;
    getBackend()
      .pointerState()
      .then(
        (pointer) => void (inset.current = pointer.inset),
        // 세로선만 없을 뿐 놓기는 그대로 동작합니다.
        (error: unknown) => console.warn('탭을 놓을 자리를 표시할 수 없습니다', error),
      );
  };

  const onDragEnd = (event: DragEvent<HTMLElement>) => {
    const tabId = dragged.current;
    const strip = listRef.current?.getBoundingClientRect();
    clearTimeout(startTimer.current);
    returnFocusToDocument();
    if (!tabId || !strip) {
      dragged.current = null;
      setDrag(null);
      return;
    }
    void finishDrag({
      tabId,
      accepted: event.dataTransfer.dropEffect !== 'none',
      client: { x: event.clientX, y: event.clientY },
      indexAt: (point) => locate(tabId, point)?.index ?? null,
      positionFor: (pointer) => detachPosition(pointer, strip),
      onAnswered: () => {
        // 답을 기다리는 사이 다른 탭을 끌기 시작했으면 그 끌기의 표시를 건드리지 않습니다.
        if (dragged.current !== tabId) return;
        dragged.current = null;
        setDrag(null);
      },
    });
  };

  return {
    /** 탭을 끌 수 있는 환경인지입니다. */
    enabled,
    drag,
    handlers: {
      onPointerDownCapture: (event: { target: EventTarget }) => void (pressed.current = event.target as Element),
      onDragStart,
      onDragEnd,
    },
  };
}
