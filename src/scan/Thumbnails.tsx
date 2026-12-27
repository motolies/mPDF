import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { Row } from './model';
import { rangeIds } from './page-order';
import { Picture } from './Preview';

export const stride = 136;
interface Props {
  project: string;
  rows: Row[];
  start: number;
  index: number;
  labels: Record<Row['group'], string>;
  selected: string[];
  mark: (ids: string[]) => void;
  select: (index: number) => void;
  move?: (source: string, gap: number) => void;
}
interface Drag {
  id: string;
  pointer: number;
  x: number;
  y: number;
  active: boolean;
  frame?: number;
}

/** 가상 목록에서 썸네일이 화면 밖으로 나가도 목록 자체가 드래그를 이어받습니다. */
export function Thumbnails({ project, rows, start, index, labels, selected, mark, select, move }: Props) {
  const anchor = useRef<string | null>(null);
  const drag = useRef<Drag | null>(null);
  const [gap, indicate] = useState<number | null>(null);
  const canMove = !!move;

  function choose(row: Row, shift: boolean, toggle: boolean) {
    const id = row.page.id;
    if (shift) {
      const from = anchor.current ?? rows.find((item) => item.index === index)?.page.id ?? null;
      const range = rangeIds(
        rows.map((item) => item.page.id),
        from,
        id,
      );
      mark(toggle ? [...new Set([...selected, ...range])] : range);
      anchor.current = from && range.includes(from) ? from : id;
    } else {
      anchor.current = id;
      if (toggle) mark(selected.includes(id) ? selected.filter((v) => v !== id) : [...selected, id]);
    }
    select(row.index);
  }

  function cancel() {
    if (drag.current?.frame !== undefined) cancelAnimationFrame(drag.current.frame);
    drag.current = null;
    indicate(null);
  }

  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancel();
    };
    window.addEventListener('keydown', escape);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', escape);
      window.removeEventListener('blur', cancel);
      cancel();
    };
  }, [canMove, project]);

  function insertion(el: HTMLDivElement, x: number, y: number) {
    const b = el.getBoundingClientRect();
    if (x < b.left || x > b.right || y < b.top || y > b.bottom) return null;
    return Math.min(rows.length, Math.round((el.scrollTop + y - b.top) / stride));
  }

  /** 가장자리에서 포인터가 멈춰 있어도 스크롤과 삽입선을 함께 갱신합니다. */
  function track(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId || !move) return;
    const list = e.currentTarget;
    const el = list.parentElement as HTMLDivElement;
    if (!d.active) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
      list.setPointerCapture(d.pointer);
      d.active = true;
    }
    d.x = e.clientX;
    d.y = e.clientY;
    function tick() {
      if (!d || drag.current !== d) return;
      d.frame = undefined;
      const b = el.getBoundingClientRect();
      const at = insertion(el, d.x, d.y);
      indicate(at);
      if (at === null) return;
      const dy = Math.min(0, d.y - b.top - 36) + Math.max(0, d.y - b.bottom + 36);
      const before = el.scrollTop;
      el.scrollTop += dy * 0.5;
      if (before !== el.scrollTop) d.frame = requestAnimationFrame(tick);
    }
    if (d.frame === undefined) tick();
  }

  return (
    <div
      className="scan-thumbs"
      style={{ height: rows.length * stride }}
      data-movable={canMove}
      data-dragging={!!drag.current?.active}
      onPointerMove={track}
      onPointerCancel={cancel}
      onLostPointerCapture={(e) => {
        if (e.target === e.currentTarget) cancel();
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d || d.pointer !== e.pointerId) return;
        const at = insertion(e.currentTarget.parentElement as HTMLDivElement, e.clientX, e.clientY);
        cancel();
        if (d.active && at !== null) move?.(d.id, at);
      }}
    >
      {rows.slice(start, start + 24).map((row, j) => {
        const id = row.page.id;
        const checked = selected.includes(id);
        return (
          <div
            className="scan-thumb"
            key={id}
            style={{ top: (start + j) * stride }}
            data-active={row.index === index}
            data-checked={checked}
            data-out={!!row.page.excluded}
          >
            <button
              onPointerDown={(e) => {
                if (!move || e.button !== 0 || !e.isPrimary || e.shiftKey || e.ctrlKey || e.metaKey) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                drag.current = { id, pointer: e.pointerId, x: e.clientX, y: e.clientY, active: false };
              }}
              onClick={(e) => choose(row, e.shiftKey, e.metaKey || e.ctrlKey)}
            >
              <Picture project={project} small source={row.page.source} />
              <span className="scan-badges">
                {row.page.cover && <b>{labels[row.group]}</b>}
                {row.page.analysis?.blank && <b>빈 쪽</b>}
                {row.page.excluded && <b>제외</b>}
              </span>
              <span>
                {row.index + 1} · {labels[row.group]} {row.review ? '⚠' : ''}
                {row.needsOcr ? ' OCR' : ''}
              </span>
            </button>
            <input
              type="checkbox"
              aria-label={row.index + 1 + '쪽 선택'}
              checked={checked}
              onChange={(e) => {
                const event = e.nativeEvent as MouseEvent;
                choose(row, event.shiftKey, !event.shiftKey || event.metaKey || event.ctrlKey);
              }}
            />
          </div>
        );
      })}
      {gap !== null && <div className="scan-insertion" style={{ top: Math.max(0, gap * stride - 3) }} />}
    </div>
  );
}
