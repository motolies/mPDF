// 직전 입력이 Tab 키 이동이었는지 판정하는 모듈을 확인합니다(리스너 공유·해제 포함).
import { describe, expect, it } from 'vitest';

import { isTabNavigation, retainInputModality } from './input-modality';

/** 보조키 없는 키 이벤트입니다. */
function key(type: 'keydown' | 'keyup', value: string, props: Record<string, unknown> = {}): Event {
  return Object.assign(new Event(type), { key: value, ctrlKey: false, metaKey: false, altKey: false, ...props });
}

describe('retainInputModality / isTabNavigation', () => {
  it('Tab·Shift+Tab 은 이동, 보조키가 붙은 Tab·다른 키·포인터·Tab 떼기는 이동이 아닙니다', () => {
    const target = new EventTarget();
    const release = retainInputModality(target);
    target.dispatchEvent(key('keydown', 'Tab'));
    expect(isTabNavigation()).toBe(true);
    target.dispatchEvent(key('keyup', 'Tab'));
    expect(isTabNavigation()).toBe(false);
    target.dispatchEvent(key('keydown', 'Tab', { shiftKey: true }));
    expect(isTabNavigation()).toBe(true);
    target.dispatchEvent(key('keydown', 'Escape'));
    expect(isTabNavigation()).toBe(false);
    target.dispatchEvent(key('keydown', 'Tab', { ctrlKey: true }));
    expect(isTabNavigation()).toBe(false);
    target.dispatchEvent(key('keydown', 'Tab'));
    target.dispatchEvent(new Event('pointerdown'));
    expect(isTabNavigation()).toBe(false);
    release();
  });

  it('여럿이 붙어도 리스너는 한 벌이고, 마지막 해제 때 떼며 상태를 비웁니다(해제를 두 번 불러도 안전)', () => {
    const target = new EventTarget();
    const first = retainInputModality(target);
    const second = retainInputModality(target);
    target.dispatchEvent(key('keydown', 'Tab'));
    expect(isTabNavigation()).toBe(true);
    first();
    first();
    // 아직 하나가 남아 있어 계속 듣습니다.
    target.dispatchEvent(key('keydown', 'Escape'));
    target.dispatchEvent(key('keydown', 'Tab'));
    expect(isTabNavigation()).toBe(true);
    second();
    expect(isTabNavigation()).toBe(false);
    // 모두 해제한 뒤에는 듣지 않습니다.
    target.dispatchEvent(key('keydown', 'Tab'));
    expect(isTabNavigation()).toBe(false);
  });
});
