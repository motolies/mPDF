import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import type { Annotation } from '../ipc';
import type { ViewRect } from '../lib/coords';
import type { OverlayGeometry } from './view-transform';

/** 문서를 바꿔도 이 창을 쓰는 동안만 마지막 크기를 기억합니다. */
let preferred = { width: 360, height: 240 };

/** 아이콘 오른쪽이나 왼쪽에 두고, 화면이 좁으면 보이는 영역에 맞춥니다. */
export function notePlacement(icon: ViewRect, pane: ViewRect, size: typeof preferred) {
  const width = Math.min(size.width, pane.width);
  const height = Math.min(size.height, pane.height);
  const right = icon.x + icon.width + 6;
  const left = icon.x - width - 6;
  const x = right + width > pane.x + pane.width && left >= pane.x ? left : right;
  return {
    left: Math.max(pane.x, Math.min(x, pane.x + pane.width - width)),
    top: Math.max(pane.y, Math.min(icon.y, pane.y + pane.height - height)),
    width, height,
  };
}

/** 뷰어의 스크롤 막대와 가장자리 여백을 제외한 영역입니다. */
function availablePane(viewer: HTMLElement): ViewRect {
  const bounds = viewer.getBoundingClientRect();
  return {
    x: bounds.x + 6,
    y: bounds.y + 6,
    width: Math.max(0, viewer.clientWidth - 12),
    height: Math.max(0, viewer.clientHeight - 12),
  };
}

/** 페이지의 잘림과 휠 넘김을 피하도록 창만 뷰어 밖에 띄웁니다. */
export function NoteWindow({ icon, children }: { icon: ViewRect; children: ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; rect: DOMRect } | null>(null);
  const paneRef = useRef<ViewRect | null>(null);

  useLayoutEffect(() => {
    const element = anchor.current!;
    const box = panel.current!;
    const viewer = element.closest<HTMLElement>('.mpdf-viewer') ?? element.parentElement!;
    const place = () => {
      const pane = availablePane(viewer);
      paneRef.current = pane;
      const rect = notePlacement(element.getBoundingClientRect(), pane, preferred);
      box.style.left = rect.left + 'px';
      box.style.top = rect.top + 'px';
      box.style.width = rect.width + 'px';
      box.style.height = rect.height + 'px';
      box.hidden = !pane.width || !pane.height;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(viewer);
    viewer.addEventListener('scroll', place);
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      viewer.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  }, [icon.x, icon.y, icon.width, icon.height]);

  return (
    <>
      <span
        ref={anchor}
        aria-hidden="true"
        style={{ position: 'absolute', pointerEvents: 'none', left: icon.x, top: icon.y, width: icon.width, height: icon.height }}
      />
      {createPortal(
        <div
          ref={panel}
          className="annot-note-window"
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onPointerMove={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
        >
          {children}
          <span
            aria-hidden="true"
            className="annot-note-grip"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { x: event.clientX, y: event.clientY, rect: panel.current!.getBoundingClientRect() };
            }}
            onPointerMove={(event) => {
              const start = drag.current;
              if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const box = panel.current!;
              const pane = paneRef.current;
              if (!pane?.width || !pane.height) return;
              const width = Math.min(pane.width, Math.max(180, start.rect.width + event.clientX - start.x));
              const height = Math.min(pane.height, Math.max(100, start.rect.height + event.clientY - start.y));
              box.style.width = width + 'px';
              box.style.height = height + 'px';
              // 조절 중 아이콘 반대편으로 튀지 않도록 처음 잡은 창의 위치를 기준으로 합니다.
              box.style.left = Math.min(start.rect.left, pane.x + pane.width - width) + 'px';
              box.style.top = Math.min(start.rect.top, pane.y + pane.height - height) + 'px';
              preferred = { width, height };
            }}
            onLostPointerCapture={() => { drag.current = null; }}
          />
        </div>,
        document.body,
      )}
    </>
  );
}

/** 손 도구에서 메모 아이콘만 더블클릭을 받습니다. 누르고 끌기는 뷰어에 그대로 전달합니다. */
export function NoteReaders({ annotations, geometry }: { annotations: readonly Annotation[]; geometry: OverlayGeometry }) {
  const [id, setId] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const notes = annotations.filter((item) => item.kind === 'note');
  const current = notes.find((item) => item.id === id);
  useLayoutEffect(() => {
    if (!current) {
      if (id) setId(null);
      return;
    }
    area.current?.focus({ preventScroll: true });
    area.current?.setSelectionRange(0, 0);
  }, [id, current]);
  return (
    <>
      {notes.map((note) => {
        const icon = geometry.rectToView(note.rect);
        return (
          <div
            key={note.id}
            className="annot-note-hit"
            style={{ left: icon.x, top: icon.y, width: icon.width, height: icon.height }}
            onDoubleClick={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              setId(note.id);
            }}
          />
        );
      })}
      {current && (
        <NoteWindow icon={geometry.rectToView(current.rect)}>
          <textarea
            ref={area}
            readOnly
            aria-label="메모 내용 (읽기 전용)"
            className="annot-note-editor"
            value={current.contents}
            onBlur={() => setId(null)}
            onKeyDown={(event) => {
              // WebKit은 읽기 전용 입력란의 Backspace를 뒤로 가기로 처리할 수 있습니다.
              if (event.key === 'Backspace' || event.key === 'Delete') {
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              setId(null);
            }}
          />
        </NoteWindow>
      )}
    </>
  );
}
