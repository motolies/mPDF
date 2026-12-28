// 주석 하나를 SVG 로 그립니다. 좌표는 PDF 공간 그대로이고, 바깥 <g> 가 PDF → 화면 행렬을 겁니다.
// 선 굵기도 pt 단위라 확대하면 저장 결과(PDF 렌더)처럼 함께 굵어지고 벡터로 선명합니다.
import type { ReactNode } from 'react';

import type { Annotation, PdfPoint, PdfRect, TextBoxFont } from '../ipc';
import {
  arrowWings,
  markupLine,
  MARKUP_LINE_WIDTH,
  NOTE_SIZE,
  PDF_MITER_LIMIT,
  shapeStrokeRect,
} from './geometry';
import { cssFontFamily, firstBaselineOffset, TEXT_BOX_PADDING, type FontMetrics } from './text-box';

/**
 * 메모 아이콘 경로입니다(아이콘 좌하단 기준 pt, y 위쪽). 말풍선 몸통 + 꼬리, 안에 글줄 3개입니다.
 * 코어 외형(crates/mpdf-core/src/annot/appearance.rs 의 NOTE_BODY·NOTE_LINES)과 같은 좌표입니다.
 * 코어 대조 테스트(crates/mpdf-core/src/annot/geometry.rs)가 아래 값을 글자 그대로 읽으므로, 바꿀 때는 코어도 함께 바꿉니다.
 */
export const NOTE_ICON = {
  body: 'M0.5 4.5 L0.5 19.5 L19.5 19.5 L19.5 4.5 L8.5 4.5 L6.5 0.5 L4.5 4.5 Z',
  lines: 'M3.5 15.5 L16.5 15.5 M3.5 12.5 L16.5 12.5 M3.5 9.5 L12.5 9.5',
  strokeColor: '#000000',
  strokeWidth: 1,
} as const;

/** 꺾은선을 SVG 경로로 바꿉니다. */
function polylinePath(points: readonly PdfPoint[]): string {
  return points.map((point, i) => `${i === 0 ? 'M' : 'L'}${point.x} ${point.y}`).join(' ');
}

/** 사각형을 닫힌 SVG 경로로 바꿉니다. */
function rectPath(rect: PdfRect): string {
  return `M${rect.left} ${rect.bottom} L${rect.right} ${rect.bottom} L${rect.right} ${rect.top} L${rect.left} ${rect.top} Z`;
}

/** PDF 기본(butt 끝, miter 이음, miter 한계 10) 선 속성입니다. PDFium 생성 외형과 같습니다. */
function strokeProps(annotation: Annotation, width = annotation.style.strokeWidth) {
  return {
    fill: 'none',
    stroke: annotation.style.color,
    strokeWidth: width,
    strokeOpacity: annotation.style.opacity,
    strokeLinecap: 'butt' as const,
    strokeLinejoin: 'miter' as const,
    strokeMiterlimit: PDF_MITER_LIMIT,
  };
}

/** 텍스트 박스 그리기에 필요한 글꼴 값입니다. */
export interface TextRenderInfo {
  font: TextBoxFont;
  metrics: FontMetrics;
}

/** 형광펜(텍스트·영역·자유)인지 확인합니다. 곱하기 혼합 층에 따로 그립니다. */
export function isHighlightKind(annotation: Annotation): boolean {
  return annotation.kind === 'highlight' || annotation.kind === 'areaHighlight' || annotation.kind === 'marker';
}

/**
 * 주석 하나의 SVG 요소입니다. 남의 주석은 타일에 이미 그려져 있으므로 그리지 않습니다.
 * `hideText` 면 텍스트 박스의 글자를 숨깁니다(편집기가 그 자리에 떠 있을 때).
 */
export function AnnotationShape({
  annotation,
  text,
  hideText = false,
}: {
  annotation: Annotation;
  text: TextRenderInfo;
  hideText?: boolean;
}): ReactNode {
  if (annotation.foreign) return null;
  const { style } = annotation;
  switch (annotation.kind) {
    case 'highlight':
    case 'areaHighlight':
      // 모든 쿼드를 한 경로로 한 번에 칠합니다(코어 외형도 `re … re f` 한 번). 겹친 곳이 두 번 칠해지지 않습니다.
      return (
        <path
          data-annot-id={annotation.id}
          d={annotation.quads.map(rectPath).join(' ')}
          fill={style.color}
          fillOpacity={style.opacity}
        />
      );
    case 'underline':
    case 'strikeout':
      return (
        <g data-annot-id={annotation.id} {...strokeProps(annotation, MARKUP_LINE_WIDTH)}>
          {annotation.quads.map((quad, i) => {
            const [a, b] = markupLine(annotation.kind as 'underline' | 'strikeout', quad);
            return <path key={i} d={`M${a.x} ${a.y} L${b.x} ${b.y}`} />;
          })}
        </g>
      );
    case 'square': {
      const r = shapeStrokeRect(annotation.rect, style.strokeWidth);
      return (
        <rect
          data-annot-id={annotation.id}
          x={r.left}
          y={r.bottom}
          width={r.right - r.left}
          height={r.top - r.bottom}
          {...strokeProps(annotation)}
          fill={style.fillColor ?? 'none'}
          fillOpacity={style.opacity}
        />
      );
    }
    case 'circle': {
      const r = shapeStrokeRect(annotation.rect, style.strokeWidth);
      return (
        <ellipse
          data-annot-id={annotation.id}
          cx={(r.left + r.right) / 2}
          cy={(r.bottom + r.top) / 2}
          rx={(r.right - r.left) / 2}
          ry={(r.top - r.bottom) / 2}
          {...strokeProps(annotation)}
          fill={style.fillColor ?? 'none'}
          fillOpacity={style.opacity}
        />
      );
    }
    case 'line':
    case 'arrow':
    case 'ink': {
      // 획마다 따로 긋습니다(PDF 외형도 획마다 S). 화살표는 두 번째 획이 날개1-끝점-날개2 입니다.
      const strokes = annotation.points.map((stroke) => [...stroke]);
      if (annotation.kind === 'arrow') {
        const main = annotation.points[0];
        if (main && main.length >= 2) {
          const end = main[main.length - 1]!;
          const [w1, w2] = arrowWings(main[0]!, end, style.strokeWidth);
          strokes.push([w1, end, w2]);
        }
      }
      return (
        <g data-annot-id={annotation.id} {...strokeProps(annotation)}>
          {strokes.map((stroke, i) => (
            <path key={i} d={polylinePath(stroke)} />
          ))}
        </g>
      );
    }
    case 'marker':
      // 획마다 경로 하나를 둥근 끝·이음으로 긋습니다. 한 획 안에서 겹친 곳은 진해지지 않고, 획끼리 겹치면 진해집니다.
      return (
        <g data-annot-id={annotation.id} {...strokeProps(annotation)} strokeLinecap="round" strokeLinejoin="round">
          {annotation.points.map((stroke, i) => (
            <path key={i} d={polylinePath(stroke)} />
          ))}
        </g>
      );
    case 'freeText': {
      if (hideText) return <g data-annot-id={annotation.id} />;
      const { fontSize, fillColor } = style;
      const { left, bottom, right, top } = annotation.rect;
      const { font, metrics } = text;
      const baseline = annotation.rect.top - firstBaselineOffset(fontSize, font.lineHeight, metrics);
      const x = annotation.rect.left + TEXT_BOX_PADDING;
      return (
        <g
          data-annot-id={annotation.id}
          fill={style.color}
          fillOpacity={style.opacity}
          fontFamily={cssFontFamily(font.family)}
          fontSize={fontSize}
          className="annot-text"
        >
          {fillColor && <rect x={left} y={bottom} width={right - left} height={top - bottom} fill={fillColor} />}
          {annotation.textLines.map((line, i) => (
            // PDF 공간은 y 가 위로 커지므로 글자만 다시 뒤집어 바로 세웁니다.
            <text key={i} transform={`translate(${x} ${baseline - i * fontSize * font.lineHeight}) scale(1 -1)`}>
              {line}
            </text>
          ))}
        </g>
      );
    }
    case 'note': {
      const { left, bottom } = annotation.rect;
      const scale = (annotation.rect.right - left) / NOTE_SIZE;
      return (
        // 불투명도는 채움·선에 따로 겁니다(코어 외형의 /GS 가 채움·선 모두에 CA 를 적용하는 것과 같게).
        <g
          data-annot-id={annotation.id}
          transform={`translate(${left} ${bottom}) scale(${scale})`}
          fillOpacity={style.opacity}
          strokeOpacity={style.opacity}
          stroke={NOTE_ICON.strokeColor}
          strokeWidth={NOTE_ICON.strokeWidth}
          strokeLinecap="butt"
          strokeLinejoin="miter"
          strokeMiterlimit={PDF_MITER_LIMIT}
        >
          <path d={NOTE_ICON.body} fill={style.color} />
          <path d={NOTE_ICON.lines} fill="none" />
        </g>
      );
    }
  }
}
