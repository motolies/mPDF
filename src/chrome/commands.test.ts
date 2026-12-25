import { describe, expect, it, vi } from 'vitest';

import { DUPLICATE_WINDOW_MS, createCommandBus } from './commands';

/** 테스트가 시간을 직접 옮기는 시계입니다. */
function fakeClock() {
  let time = 1000;
  return { now: () => time, advance: (ms: number) => void (time += ms) };
}

describe('createCommandBus', () => {
  it('명령 이름으로 처리기를 찾아 실행하고, 처리기가 없으면 false 입니다', () => {
    const bus = createCommandBus();
    const close = vi.fn();
    bus.register('close-tab', close);

    expect(bus.run('close-tab', 'menu')).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(createCommandBus().run('close-tab', 'menu')).toBe(false);
    warn.mockRestore();
  });

  it('나중에 등록한 처리기가 앞의 것을 가리고, 해제하면 앞의 처리기가 다시 쓰입니다', () => {
    const clock = fakeClock();
    const bus = createCommandBus(clock.now);
    const base = vi.fn();
    const override = vi.fn();
    bus.register('close-tab', base);
    const off = bus.register('close-tab', override);

    bus.run('close-tab', 'ui');
    off();
    clock.advance(DUPLICATE_WINDOW_MS);
    bus.run('close-tab', 'ui');

    expect(override).toHaveBeenCalledTimes(1);
    expect(base).toHaveBeenCalledTimes(1);
  });

  it('한 번의 키 입력이 메뉴와 화면 단축키 두 경로로 오면 한 번만 실행합니다(순서 무관)', () => {
    const clock = fakeClock();
    const bus = createCommandBus(clock.now);
    const close = vi.fn();
    bus.register('close-tab', close);

    expect(bus.run('close-tab', 'menu')).toBe(true);
    clock.advance(3);
    expect(bus.run('close-tab', 'shortcut')).toBe(false);

    clock.advance(1000);
    expect(bus.run('close-tab', 'shortcut')).toBe(true);
    clock.advance(3);
    expect(bus.run('close-tab', 'menu')).toBe(false);

    expect(close).toHaveBeenCalledTimes(2);
  });

  it('같은 경로로 빠르게 두 번 누른 것은 두 번 실행하고, 두 경로로 두 번 온 입력도 두 번만 실행합니다', () => {
    const clock = fakeClock();
    const bus = createCommandBus(clock.now);
    const close = vi.fn();
    bus.register('close-tab', close);

    // 메뉴만 오는 환경에서 Cmd+W 를 빠르게 두 번
    bus.run('close-tab', 'menu');
    clock.advance(40);
    bus.run('close-tab', 'menu');
    expect(close).toHaveBeenCalledTimes(2);

    // 두 경로가 모두 오는 환경에서 빠르게 두 번: 메뉴·단축키·메뉴·단축키
    clock.advance(1000);
    close.mockClear();
    bus.run('close-tab', 'menu');
    clock.advance(2);
    bus.run('close-tab', 'shortcut');
    clock.advance(40);
    bus.run('close-tab', 'menu');
    clock.advance(2);
    bus.run('close-tab', 'shortcut');
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('시간 창이 지나면 다른 경로에서 온 같은 명령도 새 입력으로 실행합니다', () => {
    const clock = fakeClock();
    const bus = createCommandBus(clock.now);
    const close = vi.fn();
    bus.register('close-tab', close);

    bus.run('close-tab', 'menu');
    clock.advance(DUPLICATE_WINDOW_MS);
    bus.run('close-tab', 'shortcut');

    expect(close).toHaveBeenCalledTimes(2);
  });
});
