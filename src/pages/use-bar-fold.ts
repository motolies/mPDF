// 쪽 개요 위쪽 막대를 한 줄에 맞추는 훅입니다. 규칙(접는 순서·넘침 계산)은 `overview-bar.ts` 에 있습니다.
// 넘치면 한 단계씩 더 접고, 폭이 늘거나 내용이 줄면 처음부터 다시 맞춥니다. 레이아웃 효과 안에서
// 상태를 바꾸므로 화면에 그리기 전에 끝나 깜빡이지 않습니다.
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { MAX_BAR_FOLD, nextFoldLevel, rowOverflows } from './overview-bar';

/** 막대의 자식들이 한 줄에 들어가는지 잽니다. 화면 흐름에서 빠진 자식(숨김·절대 위치)은 셈하지 않습니다. */
function measureOverflow(bar: HTMLElement): boolean {
  const style = getComputedStyle(bar);
  const widths: number[] = [];
  for (const child of Array.from(bar.children)) {
    if (!(child instanceof HTMLElement)) continue;
    const childStyle = getComputedStyle(child);
    if (childStyle.display === 'none' || childStyle.position === 'absolute' || childStyle.position === 'fixed') continue;
    widths.push(child.getBoundingClientRect().width);
  }
  const border = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
  return rowOverflows({
    widths,
    gap: parseFloat(style.columnGap) || 0,
    padding: (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0),
    available: bar.getBoundingClientRect().width - border,
  });
}

/**
 * 막대의 접기 단계와 폭을 돌려줍니다.
 * `contentSize` 는 접지 않는 글자(쪽 수 표시 등)의 길이 지표입니다. 줄면 다시 펼쳐 보고, 늘면 넘칠 때 더 접습니다.
 */
export function useBarFold(ref: RefObject<HTMLElement | null>, contentSize: number): { level: number; width: number } {
  const [level, setLevel] = useState(0);
  const [width, setWidth] = useState(0);
  /** 마지막으로 맞춘 폭과 내용 길이입니다. */
  const fitted = useRef({ width: 0, size: contentSize });

  // 막대 폭을 따라갑니다(창 크기·사이드바).
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => setWidth(Math.round(element.getBoundingClientRect().width));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  // 폭·내용·단계가 바뀔 때마다 한 단계씩 맞춥니다(바뀌면 다시 그려져 이 효과가 또 돕니다).
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || width === 0) return;
    const previous = fitted.current;
    fitted.current = { width, size: contentSize };
    const reset = width > previous.width || contentSize < previous.size;
    const next = nextFoldLevel({ level, max: MAX_BAR_FOLD, reset, overflowing: () => measureOverflow(element) });
    if (next !== level) setLevel(next);
  }, [ref, level, width, contentSize]);

  return { level, width };
}

/**
 * 한 줄 글자가 잘리는지(말줄임) 잽니다. `key`(문구·폭 등)가 바뀌면 한 번 전체 문구로 그려 다시 잽니다.
 * 잘리는 동안 짧은 문구로 바꿔 그려도 `key` 가 그대로면 다시 재지 않아 둘 사이를 오가지 않습니다.
 */
export function useClippedText(ref: RefObject<HTMLElement | null>, key: string): boolean {
  const [fit, setFit] = useState<{ key: string; clipped: boolean } | null>(null);
  const measuring = fit?.key !== key;

  useLayoutEffect(() => {
    if (!measuring) return;
    const element = ref.current;
    setFit({ key, clipped: element ? element.scrollWidth - element.clientWidth > 1 : false });
  }, [ref, key, measuring]);

  return measuring ? false : (fit?.clipped ?? false);
}
