// 포인터 주변을 현재 배율의 2배로 보여 주는 돋보기입니다. 뷰어 핵심(Viewer)이 `options.magnifier` 일 때 올립니다.
// - 스크롤 요소의 pointermove·scroll 을 듣고, 화면 한 프레임에 한 번만 다시 계산합니다.
// - 그림은 `renderTile` 로 직접 받습니다(쪽 그림만, mPDF 주석은 들어가지 않음). 요청 관리는 `MagnifierFetcher` 가 합니다.
// - 창은 body 에 붙는 고정 위치 요소이고 포인터 이벤트를 받지 않습니다. 쪽 밖이면 숨깁니다.
// - 종이색은 쪽과 같은 CSS 필터를 씌웁니다(`parts.css`, 값은 `viewer.css` 와 같음).
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { getBackend, type Bitmap, type ViewRotation } from '../ipc';
import type { DocTab } from '../store/contract';
import type { PaperTone } from './contract';
// 뷰어 타일과 같은 발급기를 써서 요청 번호가 겹치지 않게 합니다.
import { nextRequestId } from './controller';
import {
  MagnifierFetcher,
  fullImageSize,
  magnifierKey,
  magnifierScale,
  placeInWindow,
  placeMagnifier,
  toDevicePoint,
  type DeviceRect,
  type MagnifierImage,
  type MagnifierTarget,
} from './magnifier-model';
import './parts.css';

/** 돋보기가 뷰어에서 읽는 값입니다. */
export interface MagnifierSource {
  /** 포인터 이벤트를 들을 스크롤 요소입니다. */
  element: HTMLElement;
  /** 화면 좌표의 점이 놓인 쪽과, 그 쪽 전체 상자(잘리기 전, 보기 회전 적용 후) 좌상단 기준 CSS 픽셀 위치입니다. 쪽 밖이면 null. */
  locate(clientX: number, clientY: number): { page: number; x: number; y: number } | null;
  /** 현재 배율(1 = 1pt 가 1 CSS 픽셀)입니다. */
  zoom(): number;
  dpr(): number;
  viewRotation(): ViewRotation;
}

/** 돋보기 props 입니다. */
export interface MagnifierProps {
  tab: DocTab;
  source: MagnifierSource;
  paperTone: PaperTone;
}

/** 마지막으로 본 포인터 위치(화면 좌표)입니다. 돋보기를 켠 순간(Z 를 누름) 포인터가 멈춰 있어도 바로 보이게 합니다. */
let lastPointer: { x: number; y: number } | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointermove',
    (event) => {
      lastPointer = { x: event.clientX, y: event.clientY };
    },
    { capture: true, passive: true },
  );
}

/** 받은 RGBA 를 캔버스에 그립니다. 크기가 맞지 않으면 null 입니다. */
function bitmapToCanvas(bitmap: Bitmap): HTMLCanvasElement | null {
  const { width, height, rgba } = bitmap;
  const length = width * height * 4;
  if (width <= 0 || height <= 0 || rgba.length < length) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  // ImageData 는 ArrayBuffer 위의 정확한 길이 배열만 받으므로, 공유 버퍼·여분 길이면 복사합니다.
  const data =
    rgba.buffer instanceof ArrayBuffer && rgba.length === length
      ? (rgba as Uint8ClampedArray<ArrayBuffer>)
      : new Uint8ClampedArray(rgba.subarray(0, length));
  context.putImageData(new ImageData(data, width, height), 0, 0);
  canvas.className = 'mpdf-magnifier__image';
  return canvas;
}

/** 요소를 창 안의 사각형(CSS 픽셀) 자리에 놓습니다. */
function placeElement(element: HTMLElement, rect: DeviceRect): void {
  const style = element.style;
  style.left = `${rect.x}px`;
  style.top = `${rect.y}px`;
  style.width = `${rect.width}px`;
  style.height = `${rect.height}px`;
}

/** 창에 붙어 있는 확대 그림입니다. */
interface ShownImage {
  key: string;
  region: DeviceRect;
  canvas: HTMLCanvasElement;
}

/**
 * 돋보기 창의 동작을 붙입니다. 반환값을 부르면 듣기를 멈추고 받는 중인 요청을 취소합니다.
 * React 를 거치지 않고 DOM 을 직접 바꿉니다(포인터가 움직일 때마다 다시 그리지 않게).
 */
function attachMagnifier(root: HTMLDivElement, paper: HTMLDivElement, source: MagnifierSource, getTab: () => DocTab): () => void {
  const element = source.element;
  let pointer = lastPointer;
  let frame = 0;
  let shown: ShownImage | null = null;
  let current: MagnifierTarget | null = null;

  /** 지금 포인터가 가리키는 대상을 구합니다. 문서 영역이나 쪽 밖이면 null 입니다. */
  const resolve = (): MagnifierTarget | null => {
    if (!pointer) return null;
    const bounds = element.getBoundingClientRect();
    if (pointer.x < bounds.left || pointer.x >= bounds.right || pointer.y < bounds.top || pointer.y >= bounds.bottom) return null;
    const located = source.locate(pointer.x, pointer.y);
    if (!located) return null;
    const tab = getTab();
    const size = tab.pageSizes[located.page];
    const dpr = source.dpr();
    const scale = magnifierScale(source.zoom(), dpr);
    if (!size || !Number.isFinite(scale) || scale <= 0) return null;
    const rotate = source.viewRotation();
    return {
      docId: tab.doc.docId,
      page: located.page,
      scale,
      rotate,
      dpr,
      full: fullImageSize(size, rotate, scale),
      center: toDevicePoint(located.x, located.y, dpr),
    };
  };

  /** 받아 둔 그림을 지금 포인터 점이 창 가운데에 오도록 놓습니다. 다른 쪽·배율의 그림이면 뗍니다. */
  const placeImage = (target: MagnifierTarget) => {
    if (!shown) return;
    if (shown.key !== magnifierKey(target)) {
      shown.canvas.remove();
      shown = null;
      return;
    }
    placeElement(shown.canvas, placeInWindow(shown.region, target.center, target.dpr));
  };

  /** 한 프레임 분의 계산입니다: 창 위치, 쪽 바탕, 그림 위치를 맞추고 필요하면 새 그림을 요청합니다. */
  const render = () => {
    frame = 0;
    const target = resolve();
    current = target;
    if (!target) {
      delete root.dataset.visible;
      fetcher.cancel();
      return;
    }
    const placed = placeMagnifier(pointer!.x, pointer!.y, { width: window.innerWidth, height: window.innerHeight });
    root.style.transform = `translate(${placed.left}px, ${placed.top}px)`;
    placeElement(paper, placeInWindow({ x: 0, y: 0, ...target.full }, target.center, target.dpr));
    placeImage(target);
    root.dataset.visible = '';
    fetcher.update(target);
  };

  /** 다음 프레임에 한 번 다시 계산합니다. */
  const schedule = () => {
    if (frame === 0) frame = requestAnimationFrame(render);
  };

  /** 새 그림이 오면 이전 그림을 바꿔 끼우고 지금 위치에 놓습니다. */
  const onImage = (image: MagnifierImage) => {
    const canvas = bitmapToCanvas(image.bitmap);
    if (!canvas) return;
    shown?.canvas.remove();
    shown = { key: image.key, region: image.region, canvas };
    root.append(canvas);
    if (current) placeImage(current);
  };

  const fetcher = new MagnifierFetcher({ backend: getBackend(), nextRequestId, onImage });

  const onMove = (event: PointerEvent) => {
    pointer = { x: event.clientX, y: event.clientY };
    schedule();
  };
  const onLeave = () => {
    pointer = null;
    schedule();
  };
  element.addEventListener('pointermove', onMove, { passive: true });
  element.addEventListener('pointerleave', onLeave, { passive: true });
  element.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule, { passive: true });
  schedule();

  return () => {
    element.removeEventListener('pointermove', onMove);
    element.removeEventListener('pointerleave', onLeave);
    element.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
    cancelAnimationFrame(frame);
    fetcher.cancel();
    shown?.canvas.remove();
    shown = null;
    delete root.dataset.visible;
  };
}

/** 돋보기를 그립니다. 창은 body 에 붙고, 내용은 `attachMagnifier` 가 직접 바꿉니다. */
export function Magnifier({ tab, source, paperTone }: MagnifierProps): ReactNode {
  const rootRef = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);
  const tabRef = useRef(tab);
  useLayoutEffect(() => {
    tabRef.current = tab;
  }, [tab]);

  useEffect(() => {
    const root = rootRef.current;
    const paper = paperRef.current;
    if (!root || !paper) return;
    return attachMagnifier(root, paper, source, () => tabRef.current);
  }, [source]);

  return createPortal(
    <div ref={rootRef} className="mpdf-magnifier" data-paper={paperTone === 'none' ? undefined : paperTone} aria-hidden="true">
      <div ref={paperRef} className="mpdf-magnifier__paper" />
    </div>,
    document.body,
  );
}
