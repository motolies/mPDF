// 주석 속성 막대입니다(스펙 5.1의 "도구 속성 팝오버"). 도구를 골랐거나 우리 주석을 선택했을 때만 문서 영역 왼쪽 위에 뜹니다.
// - 색 프리셋 5개와 종류에 맞는 항목(채움 색, 선 굵기, 불투명도, 글꼴 크기)만 보여 줍니다.
// - 선택한 주석이 하나면 그 주석을 commit(update)로 바꾸고, 같은 종류의 기본 모양도 함께 바꿉니다.
// - 여러 개를 골랐으면 고른 종류들이 모두 가진 항목만 보여 주고 `restyleSelection` 으로 한꺼번에 바꿉니다
//   (표시 값은 마지막에 고른 주석). 종류별 기본 모양도 함께 기억합니다.
// - 형광펜 도구면 맨 앞에 방식(펜형 / 사각형) 단추를, 자유 형광펜이면 굵기 옆에 프리셋 단추를 둡니다.
// - 슬라이더를 끄는 동안은 미리보기만 하고(코어 전송·실행 취소 기록 없음), 놓을 때 한 번 commit 합니다.
// - 주석을 골랐으면 끝에 삭제 단추('삭제', 여러 개면 'N개 삭제')를 둡니다. 확인한 뒤 지우며 실행 취소로 되돌릴 수 있습니다.
import { useEffect, useId, useRef, useState } from 'react';

import type { HighlightMode, Tool } from '../annot/contract';
import type { AnnotKind, AnnotStyle, Annotation } from '../ipc';
import {
  COLOR_PRESETS,
  MARKER_WIDTH_PRESETS,
  STYLE_LIMITS,
  kindsForTool,
  strokeWidthLimits,
  useAnnotStore,
  useDocsStore,
} from '../store';
import { useActivePane } from '../viewer/panes';
import { KIND_LABELS, TOOL_META, commonStyleFields, styleFieldsFor, type StyleFields } from './annot-meta';
import { confirmDeleteAnnotations } from './delete-confirm';
import { ChevronDownIcon, ChevronUpIcon, TrashIcon } from './icons';

/** 막대가 다루는 대상입니다. `key` 가 바뀌면 슬라이더 중간값을 버립니다. */
type Target = { kinds: AnnotKind[]; fields: StyleFields; style: AnnotStyle; label: string; key: string } & (
  | { mode: 'tool'; tool: Tool }
  | { mode: 'annotation'; tabId: string; annotation: Annotation }
  | { mode: 'selection'; tabId: string; annotations: Annotation[] }
);

/** 형광펜 도구의 방식 단추입니다. */
const HIGHLIGHT_MODES: readonly { value: HighlightMode; label: string; hint: string }[] = [
  { value: 'free', label: '펜형', hint: '끈 자취대로 긋기' },
  { value: 'text', label: '사각형', hint: '드래그한 사각 영역 전체 칠하기' },
];

const TEXT_BACKGROUNDS = [
  { value: '#ffffff', label: '흰색' },
  { value: '#fff3bf', label: '연노랑' },
  { value: '#ffe3e3', label: '연분홍' },
  { value: '#d3f9d8', label: '연초록' },
  { value: '#d0ebff', label: '연파랑' },
];

const FONT_SIZES = [8, 10, 12, 14, 16, 18, 24, 32, 48] as const;
/** 선택이 없을 때 구독 선택자가 돌려줄 빈 배열입니다(매번 새 배열이면 다시 그려짐). */
const EMPTY_SELECTION: readonly Annotation[] = [];

/**
 * 지금 막대가 다룰 대상을 고릅니다.
 * 선택 도구에서 우리 주석을 하나 골랐으면 그 주석, 여러 개면 선택 전체, 다른 도구면 그 도구의 기본 모양입니다.
 */
function useTarget(): Target | null {
  const activeTabId = useDocsStore((state) => state.activeTabId);
  const tool = useAnnotStore((state) => state.tool);
  const styles = useAnnotStore((state) => state.styles);
  const highlightMode = useAnnotStore((state) => state.highlightMode);
  // 탭 상태가 그대로면 같은 배열을 돌려주므로 얕은 비교 없이 구독합니다.
  const selection = useAnnotStore((state) => (activeTabId ? state.selectedAnnotations(activeTabId) : EMPTY_SELECTION));
  const latest = useAnnotStore((state) => (activeTabId ? state.selectedAnnotation(activeTabId) : null));
  const pane = useActivePane(activeTabId);
  if (!activeTabId || pane === 'reference') return null;
  if (tool === 'select') {
    const own = selection.filter((annotation) => !annotation.foreign);
    const only = own.length === 1 ? own[0] : undefined;
    if (only) {
      return {
        mode: 'annotation',
        tabId: activeTabId,
        annotation: only,
        kinds: [only.kind],
        fields: styleFieldsFor(only.kind),
        style: only.style,
        label: `선택한 ${KIND_LABELS[only.kind]}`,
        key: only.id,
      };
    }
    if (own.length < 2) return null;
    const kinds = [...new Set(own.map((annotation) => annotation.kind))];
    const representative = (latest && own.find((annotation) => annotation.id === latest.id)) ?? own[own.length - 1];
    if (!representative) return null;
    return {
      mode: 'selection',
      tabId: activeTabId,
      annotations: own,
      kinds,
      fields: commonStyleFields(kinds),
      style: representative.style,
      label: `선택한 주석 ${own.length}개`,
      key: own.map((annotation) => annotation.id).join(','),
    };
  }
  const kinds = kindsForTool(tool, highlightMode);
  const primary = kinds[0];
  if (!primary) return null;
  return { mode: 'tool', tool, kinds, fields: styleFieldsFor(primary), style: styles[primary], label: TOOL_META[tool].label, key: `tool:${tool}` };
}

/** 속성 막대입니다. */
export function PropertiesBar() {
  const target = useTarget();
  if (!target) return null;
  return <PropertiesBarBody key={target.key} target={target} fields={target.fields} />;
}

/** 속성 막대의 내용입니다. */
function PropertiesBarBody({ target, fields }: { target: Target; fields: StyleFields }) {
  const { style } = target;
  const [expanded, setExpanded] = useState(false);
  const widthLimits = strokeWidthLimits(target.kinds);
  const textOnly = target.kinds.every((kind) => kind === 'freeText');
  const markerOnly = target.kinds.every((kind) => kind === 'marker');

  /** 모양을 바꿉니다. final 이 false 면 미리보기만 합니다(슬라이더를 끄는 중). */
  const apply = (patch: Partial<AnnotStyle>, final: boolean) => {
    const store = useAnnotStore.getState();
    if (target.mode === 'annotation') {
      const next: Annotation = { ...target.annotation, style: { ...target.annotation.style, ...patch } };
      if (final) store.commit(target.tabId, [{ type: 'update', annotation: next }]);
      else store.previewAnnotation(target.tabId, next);
    } else if (target.mode === 'selection') {
      // 미리보기 뒤 확정하면 미리보기 전 모습으로 되돌리는 실행 취소 한 단계가 됩니다.
      store.restyleSelection(target.tabId, patch, !final);
    }
    if (final) for (const kind of target.kinds) store.setStyle(kind, patch);
  };

  return (
    <div className="props-bar" role="group" aria-label={`${target.label} 모양`} data-expanded={expanded || undefined}>
      <button
        type="button"
        className="tool-button props-bar__summary"
        aria-label={`${target.label} 속성 ${expanded ? '접기' : '펼치기'}`}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span>{target.label}</span>
        {fields.color ? <span className="swatch__chip" style={{ background: style.color }} /> : null}
        {fields.strokeWidth ? <span>{style.strokeWidth}pt</span> : null}
        {fields.fontSize ? <span>{style.fontSize}pt</span> : null}
        {expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
      </button>
      <span className="props-bar__title" aria-hidden="true">
        {target.label}
      </span>
      {target.mode === 'tool' && target.tool === 'highlight' ? <HighlightModeField /> : null}
      {fields.color ? (
        <ColorField legend={textOnly ? '글자색' : '색'} value={style.color} onChange={(color) => color !== null && apply({ color }, true)} />
      ) : null}
      {fields.fill ? (
        <ColorField
          legend={textOnly ? '배경' : '채움'}
          presets={textOnly ? TEXT_BACKGROUNDS : COLOR_PRESETS}
          value={style.fillColor}
          allowNone
          onChange={(fillColor) => apply({ fillColor }, true)}
        />
      ) : null}
      {fields.strokeWidth ? (
        <RangeField
          label="굵기"
          min={widthLimits.min}
          max={widthLimits.max}
          step={0.5}
          value={style.strokeWidth}
          format={(value) => `${value}pt`}
          onPreview={(strokeWidth) => apply({ strokeWidth }, false)}
          onCommit={(strokeWidth) => apply({ strokeWidth }, true)}
        />
      ) : null}
      {markerOnly ? <WidthPresetField value={style.strokeWidth} onChange={(strokeWidth) => apply({ strokeWidth }, true)} /> : null}
      {fields.opacity ? (
        <RangeField
          label="불투명도"
          min={Math.round(STYLE_LIMITS.opacity.min * 100)}
          max={100}
          step={5}
          value={Math.round(style.opacity * 100)}
          format={(value) => `${value}%`}
          onPreview={(value) => apply({ opacity: value / 100 }, false)}
          onCommit={(value) => apply({ opacity: value / 100 }, true)}
        />
      ) : null}
      {fields.fontSize ? <FontSizeField value={style.fontSize} onChange={(fontSize) => apply({ fontSize }, true)} /> : null}
      {target.mode === 'annotation' ? (
        <DeleteButton tabId={target.tabId} annotations={[target.annotation]} label={target.label} />
      ) : target.mode === 'selection' ? (
        <DeleteButton tabId={target.tabId} annotations={target.annotations} label={target.label} />
      ) : null}
    </div>
  );
}

/** 형광펜 방식을 고르는 단추 두 개입니다. 고른 방식은 스토어가 기억합니다. */
function HighlightModeField() {
  const mode = useAnnotStore((state) => state.highlightMode);
  return (
    <div className="props-choice" role="group" aria-label="형광펜 방식">
      {HIGHLIGHT_MODES.map(({ value, label, hint }) => (
        <button
          key={value}
          type="button"
          className="tool-button props-choice__button"
          aria-pressed={mode === value}
          data-tooltip={hint}
          onClick={() => useAnnotStore.getState().setHighlightMode(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** 자유 형광펜의 굵기 프리셋 단추입니다. 지금 굵기와 같은 단추가 눌린 모습입니다. */
function WidthPresetField({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  return (
    <div className="props-choice" role="group" aria-label="굵기 프리셋">
      {MARKER_WIDTH_PRESETS.map((preset) => (
        <button
          key={preset.value}
          type="button"
          className="tool-button props-choice__button"
          aria-pressed={value === preset.value}
          data-tooltip={`${preset.value}pt`}
          onClick={() => onChange(preset.value)}
        >
          {preset.label}
        </button>
      ))}
    </div>
  );
}

/** 고른 주석을 지우는 단추입니다. 무엇을 지우는지 확인한 뒤 지웁니다. */
function DeleteButton({ tabId, annotations, label }: { tabId: string; annotations: Annotation[]; label: string }) {
  const many = annotations.length > 1;
  return (
    <button
      type="button"
      className="tool-button props-bar__delete"
      aria-label={`${label} 삭제`}
      onClick={() => void confirmDeleteAnnotations(tabId, annotations)}
    >
      <TrashIcon width={14} height={14} />
      <span aria-hidden="true">{many ? `${annotations.length}개 삭제` : '삭제'}</span>
    </button>
  );
}

/**
 * 색 프리셋 고르기입니다. 기본 라디오 단추라 ←/→ 로 고를 수 있습니다.
 * fieldset·legend 는 WebKit 이 라벨을 색 단추 윗줄에 그리므로(테두리 위 legend) 쓰지 않고, 역할과 이름을 직접 붙입니다.
 */
function ColorField({
  legend,
  presets = COLOR_PRESETS,
  value,
  allowNone,
  onChange,
}: {
  legend: string;
  presets?: typeof COLOR_PRESETS;
  value: string | null;
  allowNone?: boolean;
  onChange: (value: string | null) => void;
}) {
  const name = useId();
  const legendId = useId();
  const custom = value !== null && !presets.some((preset) => preset.value === value);
  return (
    <div className="swatches" role="radiogroup" aria-labelledby={legendId}>
      <span id={legendId} className="swatches__legend">
        {legend}
      </span>
      {allowNone ? (
        <label className="swatch swatch--none" data-tooltip="없음">
          <input type="radio" name={name} checked={value === null} aria-label={`${legend} 없음`} onChange={() => onChange(null)} />
          <span className="swatch__chip" aria-hidden="true" />
        </label>
      ) : null}
      {presets.map((preset) => (
        <label key={preset.value} className="swatch" data-tooltip={preset.label}>
          <input
            type="radio"
            name={name}
            checked={value === preset.value}
            aria-label={`${legend} ${preset.label}`}
            onChange={() => onChange(preset.value)}
          />
          <span className="swatch__chip" aria-hidden="true" style={{ background: preset.value }} />
        </label>
      ))}
      {custom ? (
        <span className="swatch swatch--custom" data-tooltip={`지금 색 ${value}`}>
          <span className="swatch__chip" aria-hidden="true" style={{ background: value }} />
          <span className="visually-hidden">지금 색 {value}</span>
        </span>
      ) : null}
    </div>
  );
}

/**
 * 슬라이더입니다. 끄는 동안(input)은 미리보기를, 놓았을 때(change)는 commit 을 부릅니다.
 * React 의 onChange 는 input 이벤트라서, 놓는 순간은 기본 change 이벤트를 직접 듣습니다.
 */
function RangeField(props: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format: (value: number) => string;
  onPreview: (value: number) => void;
  onCommit: (value: number) => void;
}) {
  const { label, min, max, step, value, format } = props;
  const id = useId();
  const ref = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<number | null>(null);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    const onNativeChange = () => {
      const next = Number(input.value);
      setDraft(null);
      latest.current.onCommit(next);
    };
    input.addEventListener('change', onNativeChange);
    return () => input.removeEventListener('change', onNativeChange);
  }, []);

  const shown = draft ?? value;
  return (
    <div className="props-range">
      <label htmlFor={id} className="props-range__label">
        {label}
      </label>
      <input
        ref={ref}
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={shown}
        aria-valuetext={format(shown)}
        onChange={(event) => {
          const next = Number(event.currentTarget.value);
          setDraft(next);
          latest.current.onPreview(next);
        }}
      />
      <output htmlFor={id} className="props-range__value">
        {format(shown)}
      </output>
    </div>
  );
}

/** 글꼴 크기 고르기입니다. */
function FontSizeField({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const id = useId();
  const options = FONT_SIZES.includes(value as (typeof FONT_SIZES)[number]) ? FONT_SIZES : [...FONT_SIZES, value].sort((a, b) => a - b);
  return (
    <div className="props-range">
      <label htmlFor={id} className="props-range__label">
        글자 크기
      </label>
      <select id={id} className="props-select" value={value} onChange={(event) => onChange(Number(event.currentTarget.value))}>
        {options.map((size) => (
          <option key={size} value={size}>
            {size}pt
          </option>
        ))}
      </select>
    </div>
  );
}
