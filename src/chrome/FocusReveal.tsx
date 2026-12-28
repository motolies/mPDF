// 집중 모드에서 화면 위쪽 가장자리에 포인터를 대면 도구 막대를 잠깐 보이게 하는 감지 띠입니다.
// 도구 막대 자체는 앱 셸의 `data-reveal` 속성으로 보이고, 포인터가 도구 막대를 떠나면 잠시 뒤 다시 숨습니다.
// 키보드로는 Tab 으로 도구 막대에 들어가면(:focus-within) 보이고, 집중 모드 단축키를 다시 누르면 집중 모드를 종료합니다.
import { useEffect, useRef } from 'react';

/** 포인터가 도구 막대를 떠난 뒤 숨기기까지 기다리는 시간입니다. */
export const FOCUS_HIDE_DELAY_MS = 600;

export interface FocusRevealProps {
  /** 도구 막대를 보일지 알려 줍니다. */
  onRevealChange: (revealed: boolean) => void;
}

/** 위쪽 가장자리 감지 띠입니다. 집중 모드일 때만 그립니다. */
export function FocusReveal({ onRevealChange }: FocusRevealProps) {
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const cancelHide = () => {
      if (hideTimer.current !== null) clearTimeout(hideTimer.current);
      hideTimer.current = null;
    };
    // 도구 막대 위에 포인터가 있는 동안은 보이고, 떠나면 잠시 뒤 숨깁니다(메뉴가 열려 있으면 숨기지 않음).
    const onPointerOver = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('.toolbar, .focus-reveal, .tool-menu')) {
        cancelHide();
        return;
      }
      if (hideTimer.current !== null) return;
      hideTimer.current = setTimeout(() => {
        hideTimer.current = null;
        if (document.querySelector('.tool-menu:popover-open')) return;
        onRevealChange(false);
      }, FOCUS_HIDE_DELAY_MS);
    };
    document.addEventListener('pointerover', onPointerOver);
    return () => {
      cancelHide();
      document.removeEventListener('pointerover', onPointerOver);
      onRevealChange(false);
    };
  }, [onRevealChange]);

  return <div className="focus-reveal" aria-hidden="true" onPointerEnter={() => onRevealChange(true)} />;
}
