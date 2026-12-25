// 오버레이 여러 개(쪽마다 하나)가 함께 쓰는 텍스트 박스 글꼴 상태 훅입니다.
import { useEffect, useState } from 'react';

import type { TextRenderInfo } from './render';
import { currentTextBoxFont, fontMetrics, loadTextBoxFont } from './text-box';

let shared: TextRenderInfo | null = null;

/** 지금 쓸 글꼴·지표입니다. 글꼴을 다 받으면 한 번 바뀝니다. */
function snapshot(): TextRenderInfo {
  const font = currentTextBoxFont();
  if (!shared || shared.font !== font) shared = { font, metrics: fontMetrics(font) };
  return shared;
}

/** 텍스트 박스 글꼴·지표를 돌려줍니다. 처음 부를 때 백엔드에서 글꼴 정보를 받습니다. */
export function useTextRenderInfo(): TextRenderInfo {
  const [info, setInfo] = useState(snapshot);
  useEffect(() => {
    let alive = true;
    void loadTextBoxFont().then(() => {
      if (alive) setInfo(snapshot());
    });
    return () => {
      alive = false;
    };
  }, []);
  return info;
}
