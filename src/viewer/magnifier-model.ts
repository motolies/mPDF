// 돋보기의 계산(요청 배율, 확대 그림 크기, 받아 둘 영역, 창 위치)과 그림 요청 관리입니다. DOM 을 쓰지 않습니다.
// 파일 이름에 -model 을 붙인 것은 `Magnifier.tsx` 와 대소문자만 다른 이름이 되지 않게 하려는 것입니다
// (macOS 기본 파일 시스템은 대소문자를 가리지 않아 './Magnifier' 가 이 파일로 풀립니다).
//
// 좌표
// - 쪽 위치(loc.x, loc.y)는 쪽 전체 상자(보기 회전 적용 후) 좌상단 기준 CSS 픽셀입니다.
// - 요청 그림은 쪽을 `zoom × dpr × 배수` 로 그린 것이므로, 쪽 위치에 `dpr × 배수` 를 곱하면 그림의 장치 픽셀 위치입니다.
// - 창은 그림 1 장치 픽셀을 1/dpr CSS 픽셀로 보여 주므로, 창이 덮는 그림 영역은 `창 크기 × dpr` 입니다.
import type { Backend, Bitmap, DocId, PageSize, ViewRotation } from '../ipc';
import { isCancelledError } from './scheduler';

/** 돋보기 창의 크기(CSS 픽셀)입니다. */
export const MAGNIFIER_WIDTH = 360;
export const MAGNIFIER_HEIGHT = 220;
/** 현재 배율에 곱하는 확대 배수입니다. */
export const MAGNIFY = 2;
/** 창보다 이 배수만큼 넓게 받아 두고, 그 안에서는 그림만 옮깁니다(가로·세로 각각). */
export const FETCH_FACTOR = 2;
/** 포인터와 창 사이 간격(CSS 픽셀)입니다. */
const POINTER_GAP = 20;
/** 창이 화면 가장자리에서 떨어질 최소 거리(CSS 픽셀)입니다. */
const VIEWPORT_MARGIN = 8;

/** 확대 그림의 장치 픽셀 사각형입니다. */
export interface DeviceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 그림의 장치 픽셀 점입니다. */
export interface DevicePoint {
  x: number;
  y: number;
}

/** 확대 그림의 요청 배율입니다(현재 배율 × 화소 비율 × 확대 배수). */
export function magnifierScale(zoom: number, dpr: number): number {
  return zoom * dpr * MAGNIFY;
}

/** 쪽 위치(CSS 픽셀)를 확대 그림의 장치 픽셀 위치로 바꿉니다. */
export function toDevicePoint(x: number, y: number, dpr: number): DevicePoint {
  return { x: x * dpr * MAGNIFY, y: y * dpr * MAGNIFY };
}

/**
 * 확대 그림 전체의 크기(장치 픽셀)입니다. 코어(`render::full_size`)와 같이 반올림하고 최소 1 이며,
 * 보기 회전이 90·270 이면 폭과 높이가 바뀝니다.
 */
export function fullImageSize(pageSize: PageSize, rotation: ViewRotation, scale: number): { width: number; height: number } {
  const width = Math.max(1, Math.round(pageSize.width * scale));
  const height = Math.max(1, Math.round(pageSize.height * scale));
  return rotation === 90 || rotation === 270 ? { width: height, height: width } : { width, height };
}

/** 창이 보여 줄 그림 영역입니다(가운데가 포인터, 그림 범위 밖을 포함할 수 있음). */
export function viewRegion(center: DevicePoint, dpr: number): DeviceRect {
  const width = MAGNIFIER_WIDTH * dpr;
  const height = MAGNIFIER_HEIGHT * dpr;
  return { x: center.x - width / 2, y: center.y - height / 2, width, height };
}

/** 사각형을 그림 범위 [0, full) 로 자르고 정수 픽셀로 넓혀 맞춥니다. 겹치는 곳이 없으면 null 입니다. */
function clipToImage(rect: DeviceRect, full: { width: number; height: number }): DeviceRect | null {
  const left = Math.max(0, Math.floor(rect.x));
  const top = Math.max(0, Math.floor(rect.y));
  const right = Math.min(full.width, Math.ceil(rect.x + rect.width));
  const bottom = Math.min(full.height, Math.ceil(rect.y + rect.height));
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/** 새로 받아 둘 영역입니다. 창의 FETCH_FACTOR 배 크기를 포인터 가운데로 잡고 그림 범위로 자릅니다. */
export function fetchRegion(center: DevicePoint, dpr: number, full: { width: number; height: number }): DeviceRect | null {
  const width = MAGNIFIER_WIDTH * dpr * FETCH_FACTOR;
  const height = MAGNIFIER_HEIGHT * dpr * FETCH_FACTOR;
  return clipToImage({ x: center.x - width / 2, y: center.y - height / 2, width, height }, full);
}

/** 받아 둔 영역이 창이 보여 줄 영역(그림 범위 안쪽)을 모두 덮는지 봅니다. 창이 그림 밖에 있으면 덮는 것으로 봅니다. */
export function regionCovers(fetched: DeviceRect, view: DeviceRect, full: { width: number; height: number }): boolean {
  const needed = clipToImage(view, full);
  if (!needed) return true;
  return (
    needed.x >= fetched.x &&
    needed.y >= fetched.y &&
    needed.x + needed.width <= fetched.x + fetched.width &&
    needed.y + needed.height <= fetched.y + fetched.height
  );
}

/**
 * 창의 화면 위치(CSS 픽셀, 좌상단)를 정합니다. 기본은 포인터 오른쪽 아래이고,
 * 화면 밖으로 나가면 반대쪽으로 옮긴 뒤 화면 안에 들도록 자릅니다.
 */
export function placeMagnifier(
  clientX: number,
  clientY: number,
  viewport: { width: number; height: number },
): { left: number; top: number } {
  let left = clientX + POINTER_GAP;
  if (left + MAGNIFIER_WIDTH > viewport.width - VIEWPORT_MARGIN) left = clientX - POINTER_GAP - MAGNIFIER_WIDTH;
  let top = clientY + POINTER_GAP;
  if (top + MAGNIFIER_HEIGHT > viewport.height - VIEWPORT_MARGIN) top = clientY - POINTER_GAP - MAGNIFIER_HEIGHT;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - VIEWPORT_MARGIN - MAGNIFIER_WIDTH);
  const maxTop = Math.max(VIEWPORT_MARGIN, viewport.height - VIEWPORT_MARGIN - MAGNIFIER_HEIGHT);
  return {
    left: Math.min(maxLeft, Math.max(VIEWPORT_MARGIN, left)),
    top: Math.min(maxTop, Math.max(VIEWPORT_MARGIN, top)),
  };
}

/**
 * 받아 둔 그림(또는 쪽 바탕)을 창 안 어디에 둘지(CSS 픽셀, 창 좌상단 기준)입니다.
 * 포인터 점이 창 가운데에 오도록 `rect` 의 좌상단을 옮깁니다.
 */
export function placeInWindow(rect: DeviceRect, center: DevicePoint, dpr: number): DeviceRect {
  return {
    x: MAGNIFIER_WIDTH / 2 - (center.x - rect.x) / dpr,
    y: MAGNIFIER_HEIGHT / 2 - (center.y - rect.y) / dpr,
    width: rect.width / dpr,
    height: rect.height / dpr,
  };
}

/** 돋보기가 지금 보여 줄 대상입니다. */
export interface MagnifierTarget {
  docId: DocId;
  page: number;
  /** 요청 배율입니다(`magnifierScale`). */
  scale: number;
  rotate: ViewRotation;
  dpr: number;
  /** 확대 그림 전체 크기(장치 픽셀)입니다. */
  full: { width: number; height: number };
  /** 포인터 점(확대 그림의 장치 픽셀)입니다. */
  center: DevicePoint;
}

/** 받은 확대 그림입니다. `key` 가 같은 그림끼리만 이어 쓸 수 있습니다. */
export interface MagnifierImage {
  key: string;
  region: DeviceRect;
  bitmap: Bitmap;
}

/** 같은 그림으로 이어 쓸 수 있는지 가르는 열쇠입니다(문서·쪽·배율·보기 회전). */
export function magnifierKey(target: Pick<MagnifierTarget, 'docId' | 'page' | 'scale' | 'rotate'>): string {
  return `${target.docId}:${target.page}:${target.scale}:${target.rotate}`;
}

/** 요청 중이거나 받은 영역입니다. */
interface HeldRegion {
  key: string;
  region: DeviceRect;
}

/** 받는 중인 요청입니다. */
interface PendingRegion extends HeldRegion {
  docId: DocId;
  requestId: number;
}

/**
 * 돋보기 그림 요청을 관리합니다.
 * - 받아 둔 영역(또는 받는 중인 영역)이 창을 덮으면 새로 요청하지 않습니다.
 * - 새로 요청할 때는 받는 중인 요청을 `cancelRenders` 로 취소하고, 늦게 온 결과는 버립니다.
 * - 실패한 영역은 창이 그 영역을 벗어날 때까지 다시 요청하지 않습니다(포인터가 움직일 때마다 실패를 되풀이하지 않게).
 */
export class MagnifierFetcher {
  private held: HeldRegion | null = null;
  private pending: PendingRegion | null = null;
  private failed: HeldRegion | null = null;

  constructor(
    private readonly options: {
      backend: Pick<Backend, 'renderTile' | 'cancelRenders'>;
      /** 렌더 요청 번호를 발급합니다. 뷰어의 타일 요청과 같은 발급기를 써야 겹치지 않습니다. */
      nextRequestId: () => number;
      onImage: (image: MagnifierImage) => void;
    },
  ) {}

  /** 대상에 맞춰 필요하면 새로 요청합니다. */
  update(target: MagnifierTarget): void {
    const key = magnifierKey(target);
    const view = viewRegion(target.center, target.dpr);
    if (this.held && this.held.key !== key) this.held = null;
    if (this.covers(this.held, key, view, target)) {
      this.cancel();
      return;
    }
    if (this.covers(this.pending, key, view, target) || this.covers(this.failed, key, view, target)) return;
    const region = fetchRegion(target.center, target.dpr, target.full);
    this.cancel();
    if (!region) return;

    const pending: PendingRegion = { key, region, docId: target.docId, requestId: this.options.nextRequestId() };
    this.pending = pending;
    this.failed = null;
    void Promise.resolve()
      .then(() =>
        this.options.backend.renderTile({
          docId: target.docId,
          page: target.page,
          scale: target.scale,
          x: region.x,
          y: region.y,
          width: region.width,
          height: region.height,
          requestId: pending.requestId,
          withAnnotations: true,
          rotate: target.rotate,
        }),
      )
      .then(
        (bitmap) => {
          if (this.pending !== pending) return;
          this.pending = null;
          this.held = { key, region };
          this.options.onImage({ key, region, bitmap });
        },
        (error: unknown) => {
          if (this.pending !== pending) return;
          this.pending = null;
          if (isCancelledError(error)) return;
          this.failed = { key, region };
          console.warn('[viewer] 돋보기 그림을 받지 못했습니다', error);
        },
      );
  }

  /** 받는 중인 요청을 취소합니다(창을 숨기거나 닫을 때). 받아 둔 영역은 그대로 둡니다. */
  cancel(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    void Promise.resolve()
      .then(() => this.options.backend.cancelRenders(pending.docId, [pending.requestId]))
      .catch(() => {});
  }

  /** 같은 그림의 영역이 창을 덮는지 봅니다. */
  private covers(held: HeldRegion | null, key: string, view: DeviceRect, target: MagnifierTarget): boolean {
    return held !== null && held.key === key && regionCovers(held.region, view, target.full);
  }
}
