// 앱 툴팁의 동작(상태 기계)과 배치 계산입니다. DOM 연결은 `TooltipLayer.tsx` 가 맡습니다.
// `title` 속성은 뜨는 시간을 조절할 수 없어 자체 툴팁을 씁니다(사용자 요청: 0.5초).
// - 포인터를 올리면 지연(기본 500ms) 뒤에 뜨고, 키보드 포커스 때도 뜹니다.
// - 하나가 떠 있는 동안(또는 막 닫힌 직후) 옆 단추로 옮기면 지연 없이 바로 뜹니다.
// - Esc·누름·스크롤 때 닫히고, 누른 단추에서는 포인터가 떠날 때까지 다시 뜨지 않습니다.
import { formatCombo } from './shortcuts';

/** 툴팁 글자를 만듭니다: "이름 (단축키) 설명". */
export function tooltipText(label: string, shortcut?: string, hint?: string): string {
  return [label, shortcut ? `(${formatCombo(shortcut)})` : '', hint ?? ''].filter(Boolean).join(' ');
}

/** 툴팁을 보여 주고 숨기는 쪽(DOM 층)입니다. */
export interface TooltipRenderer<T> {
  show(target: T): void;
  hide(): void;
}

/** 상태 기계 설정입니다. */
export interface TooltipControllerOptions<T> {
  renderer: TooltipRenderer<T>;
  /** 지금 툴팁을 써도 되는지(설정의 툴팁 켜기)입니다. */
  enabled: () => boolean;
  /** 뜨기까지의 지연(밀리초)입니다. */
  delayMs: () => number;
  /** 닫힌 뒤 이 시간 안에 다른 단추로 옮기면 지연 없이 띄웁니다. */
  warmMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** 툴팁 상태 기계입니다. */
export interface TooltipController<T> {
  /** 포인터가 들어왔습니다. */
  enter(target: T): void;
  /** 포인터가 나갔습니다. */
  leave(target: T): void;
  /** 포커스가 들어왔습니다. 키보드 포커스(:focus-visible)일 때만 띄웁니다. */
  focus(target: T, keyboard: boolean): void;
  /** 포커스가 나갔습니다. */
  blur(target: T): void;
  /** Esc·누름·스크롤로 닫습니다. 닫은 것이 있으면 true 입니다. */
  dismiss(): boolean;
  /** 지금 떠 있는 대상입니다. */
  readonly visibleTarget: T | null;
}

/** 이웃 단추로 바로 옮겨 띄우는 시간 창 기본값입니다. */
export const TOOLTIP_WARM_MS = 400;

/** 툴팁 상태 기계를 만듭니다. */
export function createTooltipController<T>(options: TooltipControllerOptions<T>): TooltipController<T> {
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const warmMs = options.warmMs ?? TOOLTIP_WARM_MS;

  let visible: T | null = null;
  let pending: { target: T; handle: unknown } | null = null;
  let warmUntil = 0;
  /** 누른 단추입니다. 포인터·포커스가 떠날 때까지 다시 띄우지 않습니다. */
  let suppressed: T | null = null;

  const cancelPending = () => {
    if (pending) clearTimer(pending.handle);
    pending = null;
  };

  const showNow = (target: T) => {
    cancelPending();
    visible = target;
    options.renderer.show(target);
  };

  const hideNow = (warm: boolean) => {
    cancelPending();
    if (visible === null) return false;
    visible = null;
    options.renderer.hide();
    warmUntil = warm ? now() + warmMs : 0;
    return true;
  };

  /** 지연을 두거나(차가울 때) 바로(따뜻할 때) 띄웁니다. */
  const request = (target: T) => {
    if (!options.enabled() || target === suppressed) return;
    if (visible === target || pending?.target === target) return;
    const warm = visible !== null || now() < warmUntil;
    if (visible !== null) hideNow(false);
    const delay = Math.max(0, options.delayMs());
    if (warm || delay === 0) {
      showNow(target);
      return;
    }
    cancelPending();
    pending = { target, handle: setTimer(() => showNow(target), delay) };
  };

  /** 대상을 떠났을 때 닫습니다(따뜻하게 남겨 이웃 단추는 바로 뜨게). */
  const release = (target: T) => {
    if (suppressed === target) suppressed = null;
    if (pending?.target === target) cancelPending();
    if (visible === target) hideNow(true);
  };

  return {
    enter: request,
    leave: release,
    focus: (target, keyboard) => {
      if (keyboard) request(target);
    },
    blur: release,
    dismiss: () => {
      const target = visible ?? pending?.target ?? null;
      if (target !== null) suppressed = target;
      const hadVisible = visible !== null;
      hideNow(false);
      return hadVisible;
    },
    get visibleTarget() {
      return visible;
    },
  };
}

/** 사각형입니다(뷰포트 기준 CSS 픽셀). */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 배치 결과입니다. */
export interface TooltipPlacement {
  left: number;
  top: number;
  side: 'below' | 'above';
}

/** 대상과 툴팁 사이 간격입니다. */
const GAP = 6;
/** 화면 가장자리 여백입니다. */
const MARGIN = 4;

/**
 * 툴팁 위치를 계산합니다. 기본은 대상 아래 가운데이고, 아래가 모자라면 위로 올립니다.
 * 좌우는 화면 안으로 잘라 넣습니다.
 */
export function placeTooltip(target: Box, tip: { width: number; height: number }, viewport: { width: number; height: number }): TooltipPlacement {
  const belowTop = target.top + target.height + GAP;
  const aboveTop = target.top - GAP - tip.height;
  const fitsBelow = belowTop + tip.height <= viewport.height - MARGIN;
  const side: TooltipPlacement['side'] = fitsBelow || aboveTop < MARGIN ? 'below' : 'above';
  const top = side === 'below' ? Math.min(belowTop, viewport.height - MARGIN - tip.height) : aboveTop;
  const centered = target.left + target.width / 2 - tip.width / 2;
  const left = Math.max(MARGIN, Math.min(centered, viewport.width - MARGIN - tip.width));
  return { left: Math.round(left), top: Math.round(Math.max(MARGIN, top)), side };
}
