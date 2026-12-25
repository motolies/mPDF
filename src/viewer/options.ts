// 뷰어 동작 옵션(설정 화면 값)을 기본값으로 채우고 넘김 임계값을 계산합니다(DOM 없음).
import type { PageInsets, ViewRotation } from '../ipc';
import { EDGE_TURN_THRESHOLD_PX, SWIPE_TURN_THRESHOLD_PX, TURN_SENSITIVITY_SCALE } from './constants';
import type { PaperTone, TurnSensitivity, ViewerOptions } from './contract';

/** 기본값을 채운 옵션입니다. */
export interface ResolvedViewerOptions {
  paperTone: PaperTone;
  turnSensitivity: TurnSensitivity;
  pageTurnAnimation: boolean;
  snapToFit: boolean;
  spreadCoverAlone: boolean;
  dragToPan: boolean;
  viewRotation: ViewRotation;
  /** 받은 배열 그대로입니다(정체성으로 변경을 판단). 자르지 않으면 null 입니다. */
  cropInsets: ReadonlyArray<PageInsets | null> | null;
  magnifier: boolean;
}

/** 옵션 기본값입니다(계약 주석과 같음). */
export const DEFAULT_VIEWER_OPTIONS: ResolvedViewerOptions = {
  paperTone: 'none',
  turnSensitivity: 'normal',
  pageTurnAnimation: true,
  snapToFit: true,
  spreadCoverAlone: true,
  dragToPan: false,
  viewRotation: 0,
  cropInsets: null,
  magnifier: false,
};

/** 보기 회전 값입니다. 0·90·180·270 이 아닌 값(손상된 값 포함)은 0 으로 봅니다. */
function resolveRotation(value: unknown): ViewRotation {
  return value === 90 || value === 180 || value === 270 ? value : 0;
}

/** 빠진 값을 기본값으로 채웁니다. 알 수 없는 값도 기본값으로 바꿉니다. */
export function resolveViewerOptions(options: ViewerOptions | undefined): ResolvedViewerOptions {
  const tone = options?.paperTone;
  const sensitivity = options?.turnSensitivity;
  const crop = options?.cropInsets;
  return {
    paperTone: tone === 'sepia' || tone === 'night' ? tone : 'none',
    turnSensitivity: sensitivity === 'low' || sensitivity === 'high' ? sensitivity : 'normal',
    pageTurnAnimation: options?.pageTurnAnimation ?? DEFAULT_VIEWER_OPTIONS.pageTurnAnimation,
    snapToFit: options?.snapToFit ?? DEFAULT_VIEWER_OPTIONS.snapToFit,
    spreadCoverAlone: options?.spreadCoverAlone ?? DEFAULT_VIEWER_OPTIONS.spreadCoverAlone,
    // 손 도구는 켰을 때만 동작합니다. true 가 아닌 값(손상된 설정 포함)은 꺼짐으로 봅니다.
    dragToPan: options?.dragToPan === true,
    viewRotation: resolveRotation(options?.viewRotation),
    cropInsets: Array.isArray(crop) ? crop : null,
    magnifier: options?.magnifier === true,
  };
}

/** 넘김 민감도에 맞춘 쓸기·끝 밀기 임계값(CSS 픽셀)입니다. */
export function turnThresholds(sensitivity: TurnSensitivity): { swipe: number; edge: number } {
  const scale = TURN_SENSITIVITY_SCALE[sensitivity];
  return { swipe: SWIPE_TURN_THRESHOLD_PX * scale, edge: EDGE_TURN_THRESHOLD_PX * scale };
}
