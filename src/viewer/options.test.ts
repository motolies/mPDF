import { describe, expect, it } from 'vitest';

import { EDGE_TURN_THRESHOLD_PX, SWIPE_TURN_THRESHOLD_PX } from './constants';
import { DEFAULT_VIEWER_OPTIONS, resolveViewerOptions, turnThresholds } from './options';

describe('resolveViewerOptions', () => {
  it('빠진 값은 계약의 기본값으로 채웁니다', () => {
    expect(resolveViewerOptions(undefined)).toEqual(DEFAULT_VIEWER_OPTIONS);
    expect(resolveViewerOptions({})).toEqual({
      paperTone: 'none',
      turnSensitivity: 'normal',
      pageTurnAnimation: true,
      snapToFit: true,
      spreadCoverAlone: true,
      dragToPan: false,
      viewRotation: 0,
      cropInsets: null,
      magnifier: false,
    });
  });

  it('준 값은 그대로 쓰고, 알 수 없는 값은 기본값으로 바꿉니다', () => {
    const crop = [null, { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1 }];
    expect(
      resolveViewerOptions({
        paperTone: 'night',
        turnSensitivity: 'high',
        pageTurnAnimation: false,
        snapToFit: false,
        spreadCoverAlone: false,
        dragToPan: true,
        viewRotation: 270,
        cropInsets: crop,
        magnifier: true,
      }),
    ).toEqual({
      paperTone: 'night',
      turnSensitivity: 'high',
      pageTurnAnimation: false,
      snapToFit: false,
      spreadCoverAlone: false,
      dragToPan: true,
      viewRotation: 270,
      cropInsets: crop,
      magnifier: true,
    });
    // 저장된 설정 파일이 손상돼 이상한 값이 와도 뷰어가 깨지지 않게 합니다.
    const broken = {
      paperTone: 'blue',
      turnSensitivity: 'max',
      dragToPan: 'yes',
      viewRotation: 45,
      cropInsets: 'all',
      magnifier: 1,
    } as unknown as Parameters<typeof resolveViewerOptions>[0];
    expect(resolveViewerOptions(broken)).toMatchObject({
      paperTone: 'none',
      turnSensitivity: 'normal',
      dragToPan: false,
      viewRotation: 0,
      cropInsets: null,
      magnifier: false,
    });
  });
});

describe('turnThresholds', () => {
  it('보통은 기본 임계값, 높음은 더 작게, 낮음은 더 크게 잡습니다', () => {
    expect(turnThresholds('normal')).toEqual({ swipe: SWIPE_TURN_THRESHOLD_PX, edge: EDGE_TURN_THRESHOLD_PX });
    const high = turnThresholds('high');
    const low = turnThresholds('low');
    expect(high.swipe).toBeLessThan(SWIPE_TURN_THRESHOLD_PX);
    expect(high.edge).toBeLessThan(EDGE_TURN_THRESHOLD_PX);
    expect(low.swipe).toBeGreaterThan(SWIPE_TURN_THRESHOLD_PX);
    expect(low.edge).toBeGreaterThan(EDGE_TURN_THRESHOLD_PX);
  });
});
