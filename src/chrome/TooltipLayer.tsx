// 앱 툴팁의 DOM 층입니다. 문서 전체의 이벤트를 위임받아 `data-tooltip` 속성이 있는 요소에 툴팁을 띄웁니다.
// - 툴팁 요소는 하나이며 `popover="manual"` 로 최상위 층에 띄웁니다(모달 대화상자 위에서도 보이게).
// - 접근 가능한 이름은 각 요소의 aria-label 이 맡으므로 툴팁은 보조기기에서 숨깁니다(이름을 두 번 읽지 않게).
// - 설정의 툴팁 켜기·지연을 바로 따릅니다.
import { useEffect, useRef } from 'react';

import { useSettingsStore } from '../store';
import { createTooltipController, placeTooltip } from './tooltip';

/** 이벤트 대상에서 툴팁을 가진 가장 가까운 요소를 찾습니다. */
function tooltipTargetOf(node: EventTarget | null): HTMLElement | null {
  return node instanceof Element ? node.closest<HTMLElement>('[data-tooltip]') : null;
}

/** 툴팁 층입니다. 앱에 하나만 둡니다. */
export function TooltipLayer() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const tip = ref.current;
    if (!tip) return;
    const supportsPopover = typeof tip.showPopover === 'function';
    let frame = 0;
    let shownFor: HTMLElement | null = null;

    /** 대상 옆에 툴팁을 놓습니다. */
    const position = (target: HTMLElement) => {
      const placement = placeTooltip(target.getBoundingClientRect(), tip.getBoundingClientRect(), {
        width: window.innerWidth,
        height: window.innerHeight,
      });
      tip.style.left = `${placement.left}px`;
      tip.style.top = `${placement.top}px`;
      tip.dataset.side = placement.side;
    };

    /** 떠 있는 동안 대상이 사라지거나(다시 그려짐) 글자가 바뀌면 따라갑니다. */
    const watch = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const target = shownFor;
        if (!target) return;
        if (!target.isConnected) {
          controller.leave(target);
          return;
        }
        const text = target.dataset.tooltip ?? '';
        if (text !== tip.textContent) {
          tip.textContent = text;
          position(target);
        }
        watch();
      });
    };

    const controller = createTooltipController<HTMLElement>({
      enabled: () => useSettingsStore.getState().settings.appearance.tooltips,
      delayMs: () => useSettingsStore.getState().settings.appearance.tooltipDelayMs,
      renderer: {
        show: (target) => {
          const text = target.dataset.tooltip ?? '';
          if (!text) return;
          tip.textContent = text;
          if (supportsPopover) {
            if (!tip.matches(':popover-open')) tip.showPopover();
          } else {
            tip.hidden = false;
          }
          shownFor = target;
          position(target);
          watch();
        },
        hide: () => {
          shownFor = null;
          cancelAnimationFrame(frame);
          if (supportsPopover) {
            if (tip.matches(':popover-open')) tip.hidePopover();
          } else {
            tip.hidden = true;
          }
        },
      },
    });

    let hovered: HTMLElement | null = null;
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const target = tooltipTargetOf(event.target);
      if (target === hovered) return;
      if (hovered) controller.leave(hovered);
      hovered = target;
      if (target) controller.enter(target);
    };
    const onPointerOut = (event: PointerEvent) => {
      // 창 밖으로 나간 경우만 여기서 처리합니다(안에서의 이동은 pointerover 가 처리).
      if (event.relatedTarget === null && hovered) {
        controller.leave(hovered);
        hovered = null;
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = tooltipTargetOf(event.target);
      if (!target) return;
      const keyboard = event.target instanceof Element && event.target.matches(':focus-visible');
      controller.focus(target, keyboard);
    };
    const onFocusOut = (event: FocusEvent) => {
      const target = tooltipTargetOf(event.target);
      if (target) controller.blur(target);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // 떠 있는 툴팁만 닫고 다른 Esc 동작(선택 해제·대화상자 닫기)은 막습니다. 한 번 더 누르면 그 동작을 합니다.
      if (event.key === 'Escape' && controller.dismiss()) event.preventDefault();
    };
    const dismiss = () => void controller.dismiss();

    document.addEventListener('pointerover', onPointerOver);
    document.addEventListener('pointerout', onPointerOut);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('scroll', dismiss, { capture: true, passive: true });
    window.addEventListener('wheel', dismiss, { capture: true, passive: true });
    window.addEventListener('blur', dismiss);
    const offSettings = useSettingsStore.subscribe((state) => {
      if (!state.settings.appearance.tooltips) controller.dismiss();
    });

    return () => {
      cancelAnimationFrame(frame);
      controller.dismiss();
      document.removeEventListener('pointerover', onPointerOver);
      document.removeEventListener('pointerout', onPointerOut);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('wheel', dismiss, true);
      window.removeEventListener('blur', dismiss);
      offSettings();
    };
  }, []);

  return <div ref={ref} className="app-tooltip" popover="manual" aria-hidden="true" />;
}
