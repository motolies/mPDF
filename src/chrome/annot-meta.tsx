// 주석 도구·종류의 화면 이름, 아이콘, 단축키, 속성 항목 표입니다. 도구 막대·속성 막대·목록 패널이 함께 씁니다.
import type { ReactNode } from 'react';

import type { Tool } from '../annot/contract';
import type { AnnotKind } from '../ipc';
import {
  ArrowIcon,
  CircleIcon,
  EraserIcon,
  ExtractIcon,
  HandToolIcon,
  HighlightIcon,
  LineIcon,
  NoteIcon,
  PenIcon,
  SelectToolIcon,
  SquareIcon,
  StrikeoutIcon,
  TextBoxIcon,
  UnderlineIcon,
} from './icons';

/** 도구 하나의 표시 정보입니다. */
export interface ToolMeta {
  tool: Tool;
  label: string;
  /** 단축키(스펙 5.2)입니다. 없으면 undefined 입니다. */
  shortcut?: string;
  /** 툴팁에 덧붙일 설명입니다(이름만으로 동작을 알기 어려운 도구). 없으면 undefined 입니다. */
  hint?: string;
  icon: ReactNode;
}

export const TOOL_META: Readonly<Record<Tool, ToolMeta>> = {
  hand: {
    tool: 'hand',
    label: '손',
    shortcut: 'G',
    hint: '— 끌어서 화면 이동, 주석은 건드리지 않음',
    icon: <HandToolIcon />,
  },
  select: { tool: 'select', label: '선택', shortcut: 'V', icon: <SelectToolIcon /> },
  highlight: { tool: 'highlight', label: '형광펜', shortcut: 'H', icon: <HighlightIcon /> },
  underline: { tool: 'underline', label: '밑줄', icon: <UnderlineIcon /> },
  strikeout: { tool: 'strikeout', label: '취소선', icon: <StrikeoutIcon /> },
  freeText: { tool: 'freeText', label: '텍스트 상자', shortcut: 'T', icon: <TextBoxIcon /> },
  square: { tool: 'square', label: '사각형', shortcut: 'R', icon: <SquareIcon /> },
  circle: { tool: 'circle', label: '타원', shortcut: 'O', icon: <CircleIcon /> },
  line: { tool: 'line', label: '선', shortcut: 'L', icon: <LineIcon /> },
  arrow: { tool: 'arrow', label: '화살표', shortcut: 'A', icon: <ArrowIcon /> },
  ink: { tool: 'ink', label: '펜', shortcut: 'P', icon: <PenIcon /> },
  note: { tool: 'note', label: '메모', shortcut: 'N', icon: <NoteIcon /> },
  eraser: { tool: 'eraser', label: '지우개', shortcut: 'E', icon: <EraserIcon /> },
  extract: {
    tool: 'extract',
    label: '꺼내기',
    shortcut: 'C',
    hint: '— 끌어서 고른 글자나 영역을 복사',
    icon: <ExtractIcon />,
  },
};

/** 드롭다운으로 묶는 도구 무리입니다. 첫 항목이 처음 보이는 대표 도구입니다. */
export const MARKUP_TOOLS: readonly Tool[] = ['highlight', 'underline', 'strikeout'];
export const SHAPE_TOOLS: readonly Tool[] = ['square', 'circle', 'line', 'arrow'];

/** 종류의 화면 이름입니다. */
export const KIND_LABELS: Readonly<Record<AnnotKind, string>> = {
  highlight: '형광펜',
  areaHighlight: '사각형 형광펜',
  marker: '펜형 형광펜',
  underline: '밑줄',
  strikeout: '취소선',
  freeText: '텍스트 상자',
  square: '사각형',
  circle: '타원',
  line: '선',
  arrow: '화살표',
  ink: '펜',
  note: '메모',
};

/** 종류의 아이콘입니다. */
export function kindIcon(kind: AnnotKind): ReactNode {
  switch (kind) {
    case 'highlight':
    case 'areaHighlight':
    case 'marker':
      return <HighlightIcon />;
    case 'underline':
      return <UnderlineIcon />;
    case 'strikeout':
      return <StrikeoutIcon />;
    case 'freeText':
      return <TextBoxIcon />;
    case 'square':
      return <SquareIcon />;
    case 'circle':
      return <CircleIcon />;
    case 'line':
      return <LineIcon />;
    case 'arrow':
      return <ArrowIcon />;
    case 'ink':
      return <PenIcon />;
    case 'note':
      return <NoteIcon />;
  }
}

/** 속성 막대에 보일 항목입니다. */
export interface StyleFields {
  color: boolean;
  fill: boolean;
  strokeWidth: boolean;
  opacity: boolean;
  fontSize: boolean;
}

/**
 * 여러 종류에 함께 쓸 수 있는 모양 항목(교집합)입니다. 여러 주석을 한꺼번에 바꿀 때
 * 어떤 종류에는 없는 항목이 바뀌지 않도록 모든 종류가 가진 항목만 남깁니다. 종류가 없으면 색만 남깁니다.
 */
export function commonStyleFields(kinds: readonly AnnotKind[]): StyleFields {
  if (kinds.length === 0) return { color: true, fill: false, strokeWidth: false, opacity: false, fontSize: false };
  return kinds.map(styleFieldsFor).reduce((common, fields) => ({
    color: common.color && fields.color,
    fill: common.fill && fields.fill,
    strokeWidth: common.strokeWidth && fields.strokeWidth,
    opacity: common.opacity && fields.opacity,
    fontSize: common.fontSize && fields.fontSize,
  }));
}

/** 종류별로 바꿀 수 있는 모양 항목입니다. 쓰지 않는 값은 보이지 않습니다. */
export function styleFieldsFor(kind: AnnotKind): StyleFields {
  const base: StyleFields = { color: true, fill: false, strokeWidth: false, opacity: false, fontSize: false };
  switch (kind) {
    case 'highlight':
    case 'areaHighlight':
    case 'underline':
    case 'strikeout':
      return { ...base, opacity: true };
    case 'freeText':
      return { ...base, fill: true, fontSize: true };
    case 'square':
    case 'circle':
      return { ...base, fill: true, strokeWidth: true, opacity: true };
    case 'line':
    case 'arrow':
    case 'ink':
    case 'marker':
      return { ...base, strokeWidth: true, opacity: true };
    case 'note':
      return base;
  }
}
