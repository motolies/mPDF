// 텍스트 박스 글꼴·배치 규칙입니다. 저장 결과(코어가 그리는 Stamp)와 같은 줄바꿈·기준선이 되도록 맞춥니다.
// 글꼴 정보는 `backend.textBoxFont()` 로 한 번 받아 두고, 폭 측정은 캔버스 `measureText` 로 합니다(1pt = 1px).
import { getBackend, type TextBoxFont } from '../ipc';
import { wrapText, type MeasureText } from './text-layout';

/**
 * 글자 안쪽 여백(pt)입니다. 상자 네 변에서 이만큼 떨어져 씁니다.
 * 이 값과 대체 글꼴의 줄 높이는 코어 대조 테스트(crates/mpdf-core/src/annot/geometry.rs)가 글자 그대로 읽어 비교합니다.
 */
export const TEXT_BOX_PADDING = 4;

/** 글꼴 정보를 받기 전이나 받지 못했을 때 쓰는 값입니다. */
export const FALLBACK_TEXT_BOX_FONT: TextBoxFont = { family: 'sans-serif', lineHeight: 1.3 };

/** 글꼴 세로 지표(글꼴 크기에 대한 비율)입니다. */
export interface FontMetrics {
  ascent: number;
  descent: number;
}

/** 지표를 잴 수 없을 때의 값입니다(일반적인 고딕체 근처). */
const FALLBACK_METRICS: FontMetrics = { ascent: 0.88, descent: 0.12 };

let fontPromise: Promise<TextBoxFont> | null = null;
let resolvedFont: TextBoxFont | null = null;
let context2d: CanvasRenderingContext2D | null | undefined;

/** 텍스트 박스 글꼴을 한 번만 받아 둡니다. 실패하면 대체 글꼴을 씁니다. */
export function loadTextBoxFont(): Promise<TextBoxFont> {
  fontPromise ??= getBackend()
    .textBoxFont()
    .catch((error: unknown) => {
      console.warn('[annot] 텍스트 박스 글꼴 정보를 받지 못해 대체 글꼴을 씁니다', error);
      return FALLBACK_TEXT_BOX_FONT;
    })
    .then(async (font) => {
      // 웹 글꼴이면 측정 전에 내려받아 두어야 폭이 맞습니다. 시스템 글꼴이면 바로 끝납니다.
      if (typeof document !== 'undefined' && document.fonts) {
        await document.fonts.load(`16px ${cssFontFamily(font.family)}`).catch(() => undefined);
      }
      resolvedFont = font;
      return font;
    });
  return fontPromise;
}

/** 받아 둔 글꼴(아직이면 대체 글꼴)입니다. */
export function currentTextBoxFont(): TextBoxFont {
  return resolvedFont ?? FALLBACK_TEXT_BOX_FONT;
}

/** CSS `font-family` 값으로 씁니다. 공백이 있는 이름은 따옴표로 감쌉니다. */
export function cssFontFamily(family: string): string {
  if (/^(serif|sans-serif|monospace|cursive|fantasy|system-ui)$/.test(family)) return family;
  return `"${family.replace(/"/g, '\\"')}"`;
}

/** 측정용 캔버스 문맥입니다. DOM 이 없으면(노드 테스트) null 입니다. */
function measuringContext(): CanvasRenderingContext2D | null {
  if (context2d !== undefined) return context2d;
  context2d = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  return context2d;
}

/** 글꼴·크기(pt)에 맞춘 폭 측정 함수입니다. 캔버스가 없으면 글자 수 × 크기 × 0.6 으로 어림합니다. */
export function textMeasurer(font: TextBoxFont, fontSize: number): MeasureText {
  const ctx = measuringContext();
  if (!ctx) return (text) => Array.from(text).length * fontSize * 0.6;
  const spec = `${fontSize}px ${cssFontFamily(font.family)}`;
  return (text) => {
    ctx.font = spec;
    return ctx.measureText(text).width;
  };
}

/** 글꼴의 세로 지표를 잽니다(`fontBoundingBox*`). 잴 수 없으면 일반값입니다. */
export function fontMetrics(font: TextBoxFont): FontMetrics {
  const ctx = measuringContext();
  if (!ctx) return FALLBACK_METRICS;
  ctx.font = `100px ${cssFontFamily(font.family)}`;
  const metrics = ctx.measureText('가Ag');
  const ascent = metrics.fontBoundingBoxAscent;
  const descent = metrics.fontBoundingBoxDescent;
  if (!Number.isFinite(ascent) || !Number.isFinite(descent) || ascent <= 0) return FALLBACK_METRICS;
  return { ascent: ascent / 100, descent: descent / 100 };
}

/**
 * 첫 줄 기준선이 상자 위 변에서 떨어진 거리(pt)입니다. CSS 줄 상자와 같은 반행간 모델입니다:
 * 여백 + (줄 간격 - 글꼴 높이) / 2 + ascent. 편집용 textarea 의 글줄과 같은 자리에 오게 합니다.
 */
export function firstBaselineOffset(fontSize: number, lineHeight: number, metrics: FontMetrics): number {
  const lineGap = fontSize * lineHeight;
  const contentHeight = fontSize * (metrics.ascent + metrics.descent);
  return TEXT_BOX_PADDING + (lineGap - contentHeight) / 2 + fontSize * metrics.ascent;
}

/** 줄 수에 맞는 상자 높이(pt)입니다. 빈 상자도 한 줄 높이는 둡니다. */
export function textBoxHeight(lineCount: number, fontSize: number, lineHeight: number): number {
  return 2 * TEXT_BOX_PADDING + Math.max(1, lineCount) * fontSize * lineHeight;
}

/** 상자 너비(pt)에 맞춰 원문을 줄로 나누고 필요한 높이를 돌려줍니다. */
export function layoutTextBox(
  contents: string,
  boxWidth: number,
  fontSize: number,
  font: TextBoxFont = currentTextBoxFont(),
  measure: MeasureText = textMeasurer(font, fontSize),
): { lines: string[]; height: number } {
  const lines = wrapText(contents, boxWidth - 2 * TEXT_BOX_PADDING, measure);
  return { lines, height: textBoxHeight(lines.length, fontSize, font.lineHeight) };
}
