import { describe, expect, it } from 'vitest';

import { TOOLTIP_WARM_MS, createTooltipController, placeTooltip, tooltipText } from './tooltip';

/** 시계와 타이머를 손으로 돌리는 툴팁 상태 기계를 만듭니다. */
function setup(options: { enabled?: boolean; delayMs?: number } = {}) {
  let clock = 0;
  let enabled = options.enabled ?? true;
  let delayMs = options.delayMs ?? 500;
  const timers = new Map<number, { at: number; callback: () => void }>();
  let nextHandle = 1;
  const log: string[] = [];
  const controller = createTooltipController<string>({
    renderer: {
      show: (target) => void log.push(`show:${target}`),
      hide: () => void log.push('hide'),
    },
    enabled: () => enabled,
    delayMs: () => delayMs,
    now: () => clock,
    setTimer: (callback, ms) => {
      const handle = nextHandle++;
      timers.set(handle, { at: clock + ms, callback });
      return handle;
    },
    clearTimer: (handle) => void timers.delete(handle as number),
  });
  /** 시간을 흘려 만료된 타이머를 실행합니다. */
  const advance = (ms: number) => {
    clock += ms;
    for (const [handle, timer] of [...timers]) {
      if (timer.at <= clock) {
        timers.delete(handle);
        timer.callback();
      }
    }
  };
  return {
    controller,
    log,
    advance,
    pendingTimers: () => timers.size,
    setEnabled: (value: boolean) => void (enabled = value),
    setDelay: (value: number) => void (delayMs = value),
  };
}

describe('툴팁 지연', () => {
  it('포인터를 올리고 설정한 지연(기본 0.5초)이 지나야 뜹니다', () => {
    const { controller, log, advance } = setup();
    controller.enter('열기');
    advance(499);
    expect(log).toEqual([]);
    advance(1);
    expect(log).toEqual(['show:열기']);
    expect(controller.visibleTarget).toBe('열기');
  });

  it('지연 전에 떠나면 뜨지 않습니다', () => {
    const { controller, log, advance, pendingTimers } = setup();
    controller.enter('열기');
    advance(300);
    controller.leave('열기');
    expect(pendingTimers()).toBe(0);
    advance(1000);
    expect(log).toEqual([]);
  });

  it('지연을 바꾸면 다음 툴팁부터 따르고, 0 이면 바로 뜹니다', () => {
    const { controller, log, advance, setDelay } = setup();
    setDelay(1200);
    controller.enter('a');
    advance(1199);
    expect(log).toEqual([]);
    advance(1);
    expect(log).toEqual(['show:a']);

    controller.leave('a');
    advance(TOOLTIP_WARM_MS + 1);
    setDelay(0);
    controller.enter('b');
    expect(log.at(-1)).toBe('show:b');
  });

  it('설정에서 끄면 뜨지 않습니다', () => {
    const { controller, log, advance } = setup({ enabled: false });
    controller.enter('열기');
    controller.focus('열기', true);
    advance(5000);
    expect(log).toEqual([]);
  });
});

describe('이웃 단추로 옮기기', () => {
  it('하나가 떠 있는 동안 옆 단추로 옮기면 지연 없이 바로 바꿔 띄웁니다', () => {
    const { controller, log, advance } = setup();
    controller.enter('확대');
    advance(500);
    controller.leave('확대');
    controller.enter('축소');
    expect(log).toEqual(['show:확대', 'hide', 'show:축소']);
  });

  it('닫힌 직후 잠깐(따뜻한 시간) 안에도 바로 뜨고, 그 뒤에는 다시 지연을 둡니다', () => {
    const { controller, log, advance } = setup();
    controller.enter('a');
    advance(500);
    controller.leave('a');
    advance(TOOLTIP_WARM_MS - 1);
    controller.enter('b');
    expect(log.at(-1)).toBe('show:b');

    controller.leave('b');
    advance(TOOLTIP_WARM_MS + 1);
    controller.enter('c');
    expect(log.at(-1)).toBe('hide');
    advance(500);
    expect(log.at(-1)).toBe('show:c');
  });
});

describe('키보드 포커스', () => {
  it('키보드 포커스면 지연 뒤 뜨고, 마우스로 누른 포커스면 띄우지 않습니다', () => {
    const { controller, log, advance } = setup();
    controller.focus('저장', false);
    advance(1000);
    expect(log).toEqual([]);

    controller.focus('저장', true);
    advance(500);
    expect(log).toEqual(['show:저장']);
    controller.blur('저장');
    expect(log.at(-1)).toBe('hide');
  });
});

describe('닫기', () => {
  it('Esc·누름·스크롤(dismiss)로 닫고, 그 단추에서는 떠났다 돌아올 때까지 다시 뜨지 않습니다', () => {
    const { controller, log, advance } = setup();
    controller.enter('열기');
    advance(500);
    expect(controller.dismiss()).toBe(true);
    expect(log).toEqual(['show:열기', 'hide']);

    // 같은 단추 위에서 다시 들어와도(포인터 이벤트 반복) 뜨지 않습니다.
    controller.enter('열기');
    advance(1000);
    expect(log).toHaveLength(2);

    // 떠났다 돌아오면 다시 지연 뒤 뜹니다(닫은 직후라 따뜻하지 않음).
    controller.leave('열기');
    controller.enter('열기');
    advance(499);
    expect(log).toHaveLength(2);
    advance(1);
    expect(log.at(-1)).toBe('show:열기');
  });

  it('떠 있는 것이 없으면 false 이고, 기다리던 툴팁도 취소합니다', () => {
    const { controller, log, advance } = setup();
    expect(controller.dismiss()).toBe(false);
    controller.enter('a');
    advance(200);
    expect(controller.dismiss()).toBe(false);
    advance(1000);
    expect(log).toEqual([]);
  });
});

describe('툴팁 배치', () => {
  const viewport = { width: 800, height: 600 };
  const tip = { width: 120, height: 24 };

  it('기본은 대상 아래 가운데입니다', () => {
    const placement = placeTooltip({ left: 100, top: 8, width: 28, height: 28 }, tip, viewport);
    expect(placement).toEqual({ left: 54, top: 42, side: 'below' });
  });

  it('아래가 모자라면 위로 올립니다', () => {
    const placement = placeTooltip({ left: 300, top: 570, width: 28, height: 28 }, tip, viewport);
    expect(placement.side).toBe('above');
    expect(placement.top).toBe(570 - 6 - 24);
  });

  it('왼쪽·오른쪽 가장자리를 넘지 않게 잘라 넣습니다', () => {
    expect(placeTooltip({ left: 0, top: 8, width: 28, height: 28 }, tip, viewport).left).toBe(4);
    expect(placeTooltip({ left: 790, top: 8, width: 28, height: 28 }, tip, viewport).left).toBe(800 - 4 - 120);
  });

  it('위아래 모두 모자라면 아래에 두되 화면 안으로 넣습니다', () => {
    const tall = { width: 120, height: 590 };
    const placement = placeTooltip({ left: 100, top: 100, width: 28, height: 28 }, tall, viewport);
    expect(placement.side).toBe('below');
    expect(placement.top).toBeGreaterThanOrEqual(4);
  });
});

describe('툴팁 글자', () => {
  it('이름 뒤에 단축키와 설명을 붙입니다', () => {
    expect(tooltipText('검색')).toBe('검색');
    expect(tooltipText('저장', undefined, '변경 없음')).toBe('저장 변경 없음');
    expect(tooltipText('지우개', 'E')).toBe('지우개 (E)');
  });
});
