// 한 쪽씩 보기의 휠·트랙패드 넘김 판정입니다(DOM 없음).
//
// 규칙
// - 휠 이벤트 사이가 `gestureGapMs` 보다 벌어지면 새 동작입니다. 관성 구간도 이벤트가 이어지므로 한 동작으로 묶입니다.
// - 한 동작에서는 최대 한 번만 넘깁니다. 넘긴 뒤 남은 이벤트(관성)는 모두 먹어 새 쪽이 스크롤되지 않게 합니다.
// - 가로가 우세하면 쓸기입니다. 쪽이 가로로 넘치고 그 방향 끝이 아니면 쪽 안 스크롤로 두고(먹지 않음),
//   끝이면 deltaX 를 쌓아 `swipeThreshold` 를 넘을 때 넘깁니다.
// - 세로가 우세하면 쪽 안 스크롤입니다. 그 방향 끝에 닿아 있고, 동작이 처음부터 그 끝에서 시작했을 때만
//   deltaY 를 쌓아 `edgeThreshold` 를 넘을 때 넘깁니다(빠르게 내리다 관성으로 끝에 닿은 경우는 넘기지 않음).

/** 지금 스크롤이 닿아 있는 가장자리입니다. 쪽이 화면에 다 들어오면 네 방향 모두 true 입니다. */
export interface ScrollEdges {
  top: boolean;
  bottom: boolean;
  left: boolean;
  right: boolean;
}

/** 넘김 판정 결과입니다. `consume` 이면 호출자가 기본 스크롤을 막습니다(preventDefault). */
export interface TurnDecision {
  /** 1 이면 다음 쪽, -1 이면 이전 쪽, null 이면 넘기지 않음 */
  turn: 1 | -1 | null;
  /** 넘긴 축입니다(세로로 위로 넘기면 이전 쪽의 아래 끝에서 시작하게 하는 데 씀). */
  axis: 'x' | 'y' | null;
  consume: boolean;
}

/** 판정 기준값입니다. */
export interface PageTurnOptions {
  swipeThreshold: number;
  edgeThreshold: number;
  gestureGapMs: number;
}

const NONE: TurnDecision = { turn: null, axis: null, consume: false };

/** 휠 이벤트를 받아 넘김 여부를 정하는 상태 기계입니다. 동작(제스처) 단위로 상태를 묶습니다. */
export class PageTurnTracker {
  private lastTime = -Infinity;
  private accX = 0;
  private accY = 0;
  private turned = false;
  private startEdges: ScrollEdges = { top: false, bottom: false, left: false, right: false };

  constructor(private options: PageTurnOptions) {}

  /** 임계값을 바꿉니다(넘김 민감도 설정). 진행 중인 동작의 쌓인 값은 그대로 둡니다. */
  setThresholds(swipeThreshold: number, edgeThreshold: number): void {
    this.options = { ...this.options, swipeThreshold, edgeThreshold };
  }

  /** 상태를 비웁니다(쪽을 코드로 옮겼거나 배치가 바뀌었을 때). */
  reset(): void {
    this.lastTime = -Infinity;
    this.accX = 0;
    this.accY = 0;
    this.turned = false;
  }

  /**
   * 휠 이벤트 하나를 넣습니다. `deltaX`·`deltaY` 는 픽셀 단위(줄·쪽 단위는 호출자가 바꿈), `time` 은 ms 입니다.
   * 양수 delta 는 다음 쪽 방향(오른쪽·아래)입니다.
   */
  feed(deltaX: number, deltaY: number, time: number, edges: ScrollEdges): TurnDecision {
    if (time - this.lastTime > this.options.gestureGapMs) {
      this.accX = 0;
      this.accY = 0;
      this.turned = false;
      this.startEdges = { ...edges };
    }
    this.lastTime = time;
    if (this.turned) return { turn: null, axis: null, consume: true };
    if (deltaX === 0 && deltaY === 0) return NONE;

    if (Math.abs(deltaX) > Math.abs(deltaY)) {
      const atEdge = deltaX > 0 ? edges.right : edges.left;
      if (!atEdge) {
        this.accX = 0;
        return NONE;
      }
      this.accX += deltaX;
      if (Math.abs(this.accX) >= this.options.swipeThreshold) {
        this.turned = true;
        return { turn: this.accX > 0 ? 1 : -1, axis: 'x', consume: true };
      }
      return { turn: null, axis: null, consume: true };
    }

    const atEdge = deltaY > 0 ? edges.bottom : edges.top;
    if (!atEdge) {
      this.accY = 0;
      return NONE;
    }
    // 끝에 닿았지만 이번 동작이 끝에서 시작하지 않았다면(스크롤하다 닿음) 세지 않습니다. 더 스크롤할 곳이 없으니 먹기만 합니다.
    const startedAtEdge = deltaY > 0 ? this.startEdges.bottom : this.startEdges.top;
    if (!startedAtEdge) return { turn: null, axis: null, consume: true };
    this.accY += deltaY;
    if (Math.abs(this.accY) >= this.options.edgeThreshold) {
      this.turned = true;
      return { turn: this.accY > 0 ? 1 : -1, axis: 'y', consume: true };
    }
    return { turn: null, axis: null, consume: true };
  }
}
