import { describe, expect, it } from 'vitest';

import { PageTurnTracker, type ScrollEdges } from './page-turn';

const FITS: ScrollEdges = { top: true, bottom: true, left: true, right: true };
const MIDDLE: ScrollEdges = { top: false, bottom: false, left: false, right: false };
const AT_BOTTOM: ScrollEdges = { top: false, bottom: true, left: true, right: true };

/** 기본 기준값(쓸기 60px, 끝 밀기 100px, 동작 간격 160ms)의 판정기입니다. */
function tracker() {
  return new PageTurnTracker({ swipeThreshold: 60, edgeThreshold: 100, gestureGapMs: 160 });
}

/** 같은 delta 를 16ms 간격으로 여러 번 넣고 넘긴 결과를 모읍니다. */
function feedMany(t: PageTurnTracker, count: number, dx: number, dy: number, start: number, edges: ScrollEdges) {
  const turns: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const decision = t.feed(dx, dy, start + i * 16, edges);
    if (decision.turn) turns.push(decision.turn);
  }
  return turns;
}

describe('PageTurnTracker 가로 쓸기', () => {
  it('deltaX 가 임계를 넘을 때 한 번 넘기고, 양수는 다음 쪽입니다', () => {
    const t = tracker();
    expect(t.feed(25, 2, 0, FITS)).toMatchObject({ turn: null, consume: true });
    expect(t.feed(25, 1, 16, FITS)).toMatchObject({ turn: null, consume: true });
    expect(t.feed(25, 0, 32, FITS)).toEqual({ turn: 1, axis: 'x', consume: true });
    expect(feedMany(tracker(), 5, -20, 0, 0, FITS)).toEqual([-1]);
  });

  it('한 번의 쓸기(관성 포함)에서는 여러 쪽을 넘기지 않고, 남은 이벤트는 먹습니다', () => {
    const t = tracker();
    // 쓸기 + 긴 관성 꼬리(점점 작아지는 delta, 이벤트 사이 16ms)
    const deltas = [30, 40, 50, 45, 40, 35, 30, 25, 20, 15, 10, 8, 6, 4, 2, 1];
    const turns = deltas.map((dx, i) => t.feed(dx, 0, i * 16, FITS)).filter((d) => d.turn);
    expect(turns).toHaveLength(1);
    expect(t.feed(3, 0, deltas.length * 16, FITS)).toMatchObject({ turn: null, consume: true });
  });

  it('이벤트가 끊기면(간격 > 160ms) 새 동작으로 보고 다시 넘길 수 있습니다', () => {
    const t = tracker();
    expect(feedMany(t, 4, 30, 0, 0, FITS)).toEqual([1]);
    expect(feedMany(t, 4, 30, 0, 1000, FITS)).toEqual([1]);
  });

  it('쪽이 가로로 넘치고 그 방향 끝이 아니면 쪽 안 스크롤로 둡니다(먹지 않음)', () => {
    const t = tracker();
    const decision = t.feed(80, 0, 0, MIDDLE);
    expect(decision).toEqual({ turn: null, axis: null, consume: false });
  });

  it('반대로 되돌리면 쌓인 값이 상쇄돼 넘기지 않습니다', () => {
    const t = tracker();
    t.feed(40, 0, 0, FITS);
    t.feed(-30, 0, 16, FITS);
    expect(t.feed(20, 0, 32, FITS).turn).toBeNull();
  });
});

describe('PageTurnTracker 세로 끝에서 밀기', () => {
  it('쪽이 화면에 다 들어오면(네 끝 모두) 세로로 임계만큼 밀어 넘깁니다', () => {
    expect(feedMany(tracker(), 3, 0, 40, 0, FITS)).toEqual([1]);
    const t = tracker();
    const decisions = [t.feed(0, -60, 0, FITS), t.feed(0, -60, 16, FITS)];
    expect(decisions[1]).toEqual({ turn: -1, axis: 'y', consume: true });
  });

  it('스크롤 중간이면 쪽 안 스크롤로 둡니다', () => {
    expect(tracker().feed(0, 50, 0, MIDDLE)).toEqual({ turn: null, axis: null, consume: false });
  });

  it('스크롤하다(관성 포함) 끝에 닿은 동작은 넘기지 않고, 끝에서 새로 시작한 동작만 넘깁니다', () => {
    const t = tracker();
    // 중간에서 시작해 끝에 닿은 뒤에도 같은 동작으로 계속 밀림
    t.feed(0, 80, 0, MIDDLE);
    const sameGesture = [t.feed(0, 80, 16, AT_BOTTOM), t.feed(0, 80, 32, AT_BOTTOM), t.feed(0, 80, 48, AT_BOTTOM)];
    expect(sameGesture.every((d) => d.turn === null && d.consume)).toBe(true);
    // 잠시 멈춘 뒤 끝에서 다시 밈 → 넘김
    expect(feedMany(t, 3, 0, 50, 500, AT_BOTTOM)).toEqual([1]);
  });

  it('아래 끝에서 위로 미는 것은 위 끝이 아니므로 쪽 안 스크롤입니다', () => {
    expect(tracker().feed(0, -50, 0, AT_BOTTOM)).toEqual({ turn: null, axis: null, consume: false });
  });

  it('reset 하면 넘긴 상태가 풀립니다(코드로 쪽을 옮긴 뒤)', () => {
    const t = tracker();
    expect(feedMany(t, 2, 0, 60, 0, FITS)).toEqual([1]);
    t.reset();
    expect(feedMany(t, 2, 0, 60, 40, FITS)).toEqual([1]);
  });
});

describe('PageTurnTracker 임계값 바꾸기(넘김 민감도)', () => {
  it('임계값을 줄이면 같은 쓸기로 더 빨리 넘기고, 늘리면 넘기지 않습니다', () => {
    // 20px × 2 = 40px: 기본(60px)으로는 넘기지 않습니다.
    expect(feedMany(tracker(), 2, 20, 0, 0, FITS)).toEqual([]);
    const sensitive = tracker();
    sensitive.setThresholds(36, 60);
    expect(feedMany(sensitive, 2, 20, 0, 0, FITS)).toEqual([1]);
    const dull = tracker();
    dull.setThresholds(96, 160);
    expect(feedMany(dull, 4, 20, 0, 0, FITS)).toEqual([]);
  });

  it('끝 밀기 임계값도 함께 바뀝니다', () => {
    const t = tracker();
    t.setThresholds(36, 60);
    // 끝에 닿은 상태에서 새로 시작한 세로 동작 70px: 기본(100px)이면 넘기지 않지만 60px 이면 넘깁니다.
    expect(feedMany(t, 2, 0, 35, 0, AT_BOTTOM)).toEqual([1]);
    expect(feedMany(tracker(), 2, 0, 35, 0, AT_BOTTOM)).toEqual([]);
  });
});
