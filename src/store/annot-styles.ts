// 주석 모양의 기본값·색 프리셋·도구와 종류의 대응, 그리고 도구별 마지막 모양의 기억입니다.
import type { AnnotKind, AnnotStyle } from '../ipc';
import type { HighlightMode, Tool } from '../annot/contract';
import { readPref, writePref } from './prefs';

export const ANNOT_STYLES_PREF_KEY = 'mpdf.annot.styles';
export const ANNOT_STICKY_PREF_KEY = 'mpdf.annot.sticky';
export const ANNOT_HIGHLIGHT_MODE_PREF_KEY = 'mpdf.annot.highlightMode';

/** 색 프리셋 5개입니다(스펙 5.3). */
export const COLOR_PRESETS: readonly { value: string; label: string }[] = [
  { value: '#e03131', label: '빨강' },
  { value: '#ffd400', label: '노랑' },
  { value: '#2f9e44', label: '초록' },
  { value: '#1971c2', label: '파랑' },
  { value: '#1d1d1f', label: '검정' },
];

export const ALL_KINDS: readonly AnnotKind[] = [
  'highlight',
  'underline',
  'strikeout',
  'areaHighlight',
  'marker',
  'freeText',
  'square',
  'circle',
  'line',
  'arrow',
  'ink',
  'note',
];

/** 기본 모양 한 벌을 만듭니다. */
function style(color: string, overrides: Partial<AnnotStyle> = {}): AnnotStyle {
  return { color, fillColor: null, opacity: 1, strokeWidth: 2, fontSize: 14, ...overrides };
}

/** 종류별 기본 모양입니다. 형광펜은 노랑 반투명(자유 형광펜은 12pt), 도형·선은 빨강 2pt, 펜은 파랑, 글자는 검정입니다. */
export const DEFAULT_STYLES: Readonly<Record<AnnotKind, AnnotStyle>> = {
  highlight: style('#ffd400', { opacity: 0.4 }),
  areaHighlight: style('#ffd400', { opacity: 0.4 }),
  marker: style('#ffd400', { opacity: 0.4, strokeWidth: 12 }),
  underline: style('#1971c2', { strokeWidth: 1 }),
  strikeout: style('#e03131', { strokeWidth: 1 }),
  freeText: style('#1d1d1f', { fillColor: '#ffffff', strokeWidth: 0, fontSize: 14 }),
  square: style('#e03131'),
  circle: style('#e03131'),
  line: style('#e03131'),
  arrow: style('#e03131'),
  ink: style('#1971c2'),
  note: style('#ffd400'),
};

/** 모양 값의 허용 범위입니다(속성 팝오버의 입력 범위와 같음). 선 굵기는 종류별로 다르므로 `strokeWidthLimits` 로 읽습니다. */
export const STYLE_LIMITS = {
  opacity: { min: 0.1, max: 1 },
  strokeWidth: { min: 0.5, max: 12 },
  fontSize: { min: 6, max: 72 },
} as const;

/** 자유 형광펜의 선 굵기 범위(pt)입니다. */
const MARKER_STROKE_WIDTH = { min: 4, max: 30 } as const;

/** 자유 형광펜의 굵기 프리셋(pt)입니다. */
export const MARKER_WIDTH_PRESETS: readonly { value: number; label: string }[] = [
  { value: 6, label: '가늘게' },
  { value: 12, label: '보통' },
  { value: 20, label: '굵게' },
];

/** 수의 허용 범위입니다. */
export interface NumberRange {
  min: number;
  max: number;
}

/** 종류들에 함께 쓸 수 있는 선 굵기 입력 범위(교집합)입니다. 여러 종류를 한꺼번에 바꿔도 어느 종류의 범위도 벗어나지 않습니다. */
export function strokeWidthLimits(kinds: readonly AnnotKind[]): NumberRange {
  const ranges = kinds.map((kind): NumberRange => (kind === 'marker' ? MARKER_STROKE_WIDTH : STYLE_LIMITS.strokeWidth));
  if (ranges.length === 0) return STYLE_LIMITS.strokeWidth;
  return { min: Math.max(...ranges.map((range) => range.min)), max: Math.min(...ranges.map((range) => range.max)) };
}

/** 기억된 선 굵기를 검증하는 범위입니다. 선이 없는 종류(텍스트 상자)가 0 을 쓰므로 자유 형광펜 말고는 0 부터 받습니다. */
export function storedStrokeWidthLimits(kind: AnnotKind): NumberRange {
  const { min, max } = strokeWidthLimits([kind]);
  return { min: kind === 'marker' ? min : 0, max };
}

/**
 * 도구가 만드는 주석 종류입니다. 형광펜 도구는 자유롭게 긋는 방식이면 'marker', 글자를 따르는 방식이면
 * 글자 위에서 'highlight', 아니면 'areaHighlight' 를 만듭니다.
 * 손·선택·지우개 도구는 주석을 만들지 않으므로 빈 배열입니다(속성 막대도 뜨지 않음).
 */
export function kindsForTool(tool: Tool, highlightMode: HighlightMode): AnnotKind[] {
  switch (tool) {
    case 'hand':
    case 'select':
    case 'eraser':
    case 'extract':
      return [];
    case 'highlight':
      return highlightMode === 'free' ? ['marker'] : ['highlight', 'areaHighlight'];
    default:
      return [tool];
  }
}

const HEX = /^#[0-9a-f]{6}$/;

/** 수를 범위로 자릅니다. 수가 아니면 대신할 값을 씁니다. */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** 저장소에서 읽은 값을 검증해 모양으로 만듭니다. 틀린 필드는 기본값으로 대신하고, 굵기는 종류의 범위로 자릅니다. */
export function sanitizeStyle(kind: AnnotKind, raw: unknown, fallback: AnnotStyle): AnnotStyle {
  const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<Record<keyof AnnotStyle, unknown>>;
  const color = typeof value.color === 'string' && HEX.test(value.color.toLowerCase()) ? value.color.toLowerCase() : fallback.color;
  const fillColor =
    value.fillColor === null
      ? null
      : typeof value.fillColor === 'string' && HEX.test(value.fillColor.toLowerCase())
        ? value.fillColor.toLowerCase()
        : fallback.fillColor;
  const width = storedStrokeWidthLimits(kind);
  return {
    color,
    fillColor,
    opacity: clampNumber(value.opacity, STYLE_LIMITS.opacity.min, STYLE_LIMITS.opacity.max, fallback.opacity),
    strokeWidth: clampNumber(value.strokeWidth, width.min, width.max, fallback.strokeWidth),
    fontSize: clampNumber(value.fontSize, STYLE_LIMITS.fontSize.min, STYLE_LIMITS.fontSize.max, fallback.fontSize),
  };
}

/** 기억된 종류별 모양을 읽습니다. 없거나 틀린 값은 기본값으로 채웁니다. */
export function loadStyles(): Record<AnnotKind, AnnotStyle> {
  const raw = readPref(ANNOT_STYLES_PREF_KEY);
  const stored = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const result = {} as Record<AnnotKind, AnnotStyle>;
  for (const kind of ALL_KINDS) result[kind] = sanitizeStyle(kind, stored[kind], DEFAULT_STYLES[kind]);
  // 배경 선택이 없던 버전은 모든 도구에 null을 저장했습니다. 새 상자에만 흰색 기본값을 적용합니다.
  if (stored.version === undefined && result.freeText.fillColor === null) {
    result.freeText.fillColor = DEFAULT_STYLES.freeText.fillColor;
  }
  return result;
}

/** 종류별 모양을 기억합니다. */
export function saveStyles(styles: Readonly<Record<AnnotKind, AnnotStyle>>): void {
  writePref(ANNOT_STYLES_PREF_KEY, { ...styles, version: 2 });
}

/** 기억된 도구 유지 모드를 읽습니다. 기본은 꺼짐(한 번 쓰고 쉬는 도구로 복귀)입니다. */
export function loadSticky(): boolean {
  return readPref(ANNOT_STICKY_PREF_KEY) === true;
}

/** 도구 유지 모드를 기억합니다. */
export function saveSticky(sticky: boolean): void {
  writePref(ANNOT_STICKY_PREF_KEY, sticky);
}

/** 기억된 형광펜 방식을 읽습니다. 없거나 틀린 값이면 자유롭게 긋기입니다. */
export function loadHighlightMode(): HighlightMode {
  return readPref(ANNOT_HIGHLIGHT_MODE_PREF_KEY) === 'text' ? 'text' : 'free';
}

/** 형광펜 방식을 기억합니다. */
export function saveHighlightMode(mode: HighlightMode): void {
  writePref(ANNOT_HIGHLIGHT_MODE_PREF_KEY, mode);
}
