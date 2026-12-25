// 백엔드가 준 비트맵을 캔버스에 그리는 공용 함수입니다(썸네일 패널과 시작 화면의 표지가 함께 씀).
import type { Bitmap } from '../ipc';

/** 비트맵을 캔버스에 그립니다. 캔버스 화소 크기는 비트맵에 맞추고, 화면 크기는 CSS 가 정합니다. */
export function drawBitmap(canvas: HTMLCanvasElement | null, bitmap: Bitmap): void {
  if (!canvas || bitmap.width === 0 || bitmap.height === 0) return;
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  // IPC 로 받은 버퍼는 일반 ArrayBuffer 입니다(SharedArrayBuffer 아님).
  const image = new ImageData(bitmap.rgba as Uint8ClampedArray<ArrayBuffer>, bitmap.width, bitmap.height);
  canvas.getContext('2d')?.putImageData(image, 0, 0);
}
