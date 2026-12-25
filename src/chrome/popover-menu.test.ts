import { describe, expect, it } from 'vitest';

import { menuPosition } from './popover-menu';

const VIEWPORT = { width: 1000, height: 600 };

describe('menuPosition (메뉴 자리)', () => {
  it('트리거 바로 아래에 두고 왼쪽을 살짝 당겨 맞춥니다', () => {
    expect(menuPosition({ top: 6, bottom: 34, left: 200 }, { width: 180, height: 200 }, VIEWPORT)).toEqual({ top: 38, left: 196 });
  });

  it('오른쪽 끝 단추의 메뉴는 화면 안으로 당깁니다', () => {
    expect(menuPosition({ top: 6, bottom: 34, left: 960 }, { width: 240, height: 200 }, VIEWPORT).left).toBe(756);
  });

  it('왼쪽으로 넘치면 화면 가장자리 여백에 붙입니다', () => {
    expect(menuPosition({ top: 6, bottom: 34, left: 2 }, { width: 180, height: 200 }, VIEWPORT).left).toBe(4);
    expect(menuPosition({ top: 6, bottom: 34, left: 500 }, { width: 1200, height: 200 }, VIEWPORT).left).toBe(4);
  });

  it('아래가 모자라면 트리거 위로 올리고, 위도 모자라면 화면 위 여백에 붙입니다', () => {
    expect(menuPosition({ top: 500, bottom: 528, left: 200 }, { width: 180, height: 200 }, VIEWPORT).top).toBe(296);
    expect(menuPosition({ top: 100, bottom: 128, left: 200 }, { width: 180, height: 580 }, VIEWPORT).top).toBe(4);
  });

  it('아래에 꼭 맞으면 아래에 둡니다', () => {
    expect(menuPosition({ top: 6, bottom: 34, left: 200 }, { width: 180, height: 562 }, VIEWPORT).top).toBe(38);
  });
});
