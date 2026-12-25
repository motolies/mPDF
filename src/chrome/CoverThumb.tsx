// 시작 화면의 표지(첫 쪽) 그림입니다. 문서를 열지 않고 받으며, 받는 동안은 종이색 자리, 받지 못하면 문서 아이콘을 보입니다.
import { useEffect, useRef, useState } from 'react';

import { getBackend, type RecentFile } from '../ipc';
import { drawBitmap } from './draw-bitmap';
import { DocumentIcon } from './icons';
import { ThumbnailAbortError, thumbnailLoader } from './thumbnail-loader';

/** 요청할 긴 변(픽셀)입니다. 격자·이어 읽기·목록이 캐시를 함께 쓰도록 하나로 둡니다. */
const COVER_SIZE = 512;

/** 표지 그림입니다. 사라지면 시작 전 요청을 취소합니다. 다시 연 문서는 `lastOpened` 가 바뀌어 새로 받습니다. */
export function CoverThumb({ file }: { file: RecentFile }) {
  const { path, lastOpened } = file;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    setState('loading');
    const controller = new AbortController();
    thumbnailLoader
      .get(`cover:${path}:${lastOpened}:${COVER_SIZE}`, () => getBackend().coverThumbnail(path, COVER_SIZE), controller.signal)
      .then((bitmap) => {
        if (controller.signal.aborted) return;
        drawBitmap(canvasRef.current, bitmap);
        setState('ready');
      })
      .catch((error: unknown) => {
        if (error instanceof ThumbnailAbortError || controller.signal.aborted) return;
        // 암호가 걸렸거나 손상된 파일은 흔하므로 알림 대신 아이콘 자리로 보입니다.
        console.warn('표지를 그리지 못했습니다', error);
        setState('error');
      });
    return () => controller.abort();
  }, [path, lastOpened]);

  return (
    <span className="cover" data-state={state} aria-hidden="true">
      <canvas ref={canvasRef} className="cover__image" />
      {state === 'error' ? <DocumentIcon className="cover__icon" width={24} height={24} /> : null}
    </span>
  );
}
