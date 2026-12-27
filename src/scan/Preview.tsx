import { cached, loadPreview, previewKey } from './preview-cache';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { Box, Edit, Row, Source } from './model';

/** 이동 방향이 바뀌면 대기 중인 사전 로딩을 버립니다. */
export function usePrefetch(project: string, rows: Row[], index: number) {
  const previous = useRef(index);
  useEffect(() => {
    const direction = index < previous.current ? -1 : 1;
    previous.current = index;
    let cancelled = false;
    const timer = setTimeout(async () => {
      for (const offset of [1, 2, 3, -1]) {
        if (cancelled) return;
        const source = rows[index + direction * offset]?.page.source;
        if (source?.path && !source.error) await loadPreview(project, source, 1600).catch(() => undefined);
      }
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [project, rows, index]);
}

export function Picture({
  source,
  small = false,
  large = false,
  project,
}: {
  source: Source;
  small?: boolean;
  large?: boolean;
  project: string;
}) {
  const size = small ? 160 : large ? 3200 : 1600;
  const key = previewKey(project, source, size);
  const [state, set] = useState<{ key: string; url?: string; error?: string }>();
  useEffect(() => {
    if (!source.path || source.error) return;
    let alive = true;
    const timer = setTimeout(
      () => {
        void loadPreview(project, source, size)
          .then((url) => {
            if (alive) set({ key, url });
          })
          .catch((e) => {
            if (alive) set({ key, error: String(e) });
          });
      },
      small ? 80 : 16,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [source, key, size, small, project]);
  const error = source.error || (state?.key === key && state.error);
  if (error) return <span title={error}>{small ? '⚠' : error}</span>;
  if (!source.path) return small ? <span className="blank-paper">빈 쪽</span> : null;
  const url =
    (state?.key === key && state.url) ||
    cached(key) ||
    (!small && (cached(previewKey(project, source, 1600)) || cached(previewKey(project, source, 160))));
  return url ? <img draggable={false} src={url} alt={source.path.split('/').pop()} /> : null;
}

interface Props {
  project: string;
  row: Row;
  width: number;
  height: number;
  zoom: number;
  mode: string;
  original: boolean;
  highlight?: Box;
  resizeImage?: boolean;
  apply: (edit: Partial<Edit>) => void;
  region: (b: Box) => void;
}
export function Preview({
  project,
  row: r,
  width,
  height,
  zoom,
  mode,
  original,
  apply,
  region,
  highlight,
  resizeImage,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const corner = useRef<number | null>(null);
  const [drag, set] = useState<[number, number, number, number]>();
  const [size, resize] = useState<[number, number]>([400, 600]);
  useEffect(() => {
    const el = ref.current!;
    const observer = new ResizeObserver(([rect]) => {
      if (rect) resize([rect.contentRect.width, rect.contentRect.height]);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const unit = (Math.min(((size[0] ?? 400) - 48) / width, ((size[1] ?? 600) - 48) / height) * zoom) / 100;
  const { x, y, cx, cy, cw, ch, k, iw, ih, angle, edit, page } = r;
  const point = (e: PointerEvent<HTMLDivElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    return [(e.clientX - b.left) / unit, (e.clientY - b.top) / unit] as const;
  };
  const rect = (a: number, b: number, c: number, d: number) => ({
    left: Math.min(a, c) * unit,
    top: Math.min(b, d) * unit,
    width: Math.abs(c - a) * unit,
    height: Math.abs(d - b) * unit,
  });
  function finish(e: PointerEvent<HTMLDivElement>) {
    if (!drag) return;
    set(undefined);
    const [a, b] = drag,
      [c, d] = point(e);
    const dx = c - a,
      dy = d - b;
    if (corner.current !== null) {
      const ratio = Math.hypot(c - x - (cw * k) / 2, d - y - (ch * k) / 2) / corner.current;
      corner.current = null;
      if (Number.isFinite(ratio)) apply({ scale: Math.min(999, Math.max(0.1, +(edit.scale * ratio).toFixed(1))) });
      return;
    }
    if (Math.hypot(dx, dy) * unit < 4) return;
    const clamp = (x: number) => Math.max(0, Math.min(1, x));
    if (mode === '이동') apply({ x: +(edit.x + dx).toFixed(1), y: +(edit.y + dy).toFixed(1) });
    if (mode === '기준선' && dx) apply({ angle: +(edit.angle - (Math.atan(dy / dx) * 180) / Math.PI).toFixed(1) });
    if (mode === 'OCR 영역')
      region([
        clamp(Math.min(a, c) / width),
        clamp(Math.min(b, d) / height),
        clamp(Math.max(a, c) / width),
        clamp(Math.max(b, d) / height),
      ]);
    if (mode === '자르기') {
      const crop: Box = [
        clamp((Math.min(a, c) - cx) / (r.w * k) + 0.5),
        clamp((Math.min(b, d) - cy) / (r.h * k) + 0.5),
        clamp((Math.max(a, c) - cx) / (r.w * k) + 0.5),
        clamp((Math.max(b, d) - cy) / (r.h * k) + 0.5),
      ];
      if (crop[0] < crop[2] && crop[1] < crop[3]) apply({ crop });
    }
  }
  // 원본은 회전 전 상태이므로 결과의 자르기 영역을 원본 중심에서 역회전합니다.
  const originalScale = Math.min(width / iw, height / ih);
  const image = (
    <div
      className="scan-image"
      style={{
        left: (cx - iw / 2) * unit,
        top: (cy - ih / 2) * unit,
        width: iw * unit,
        height: ih * unit,
        transform: `rotate(${angle}deg)`,
      }}
    >
      <Picture large={zoom > 125} project={project} source={page.source} />
    </div>
  );
  return (
    <div className="scan-canvas" ref={ref}>
      <div
        className="scan-paper"
        data-adjust={resizeImage || undefined}
        style={{ width: width * unit, height: height * unit, cursor: mode === '이동' ? 'move' : 'crosshair' }}
        onPointerDown={(e) => {
          if (original || highlight || !page.source.path) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const [a, b] = point(e);
          corner.current = (e.target as HTMLElement).classList.contains('scale-handle')
            ? Math.hypot(a - x - (cw * k) / 2, b - y - (ch * k) / 2)
            : null;
          set([a, b, a, b]);
        }}
        onPointerMove={(e) => {
          if (drag) set([drag[0], drag[1], ...point(e)]);
        }}
        onPointerUp={finish}
        onPointerCancel={() => set(undefined)}
      >
        {original ? (
          <>
            <Picture large={zoom > 125} project={project} source={page.source} />
            {mode === '자르기' && page.source.path && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  transform: 'rotate(' + -angle + 'deg)',
                  pointerEvents: 'none',
                }}
              >
                <div
                  className="scan-box"
                  style={rect(
                    width / 2 + (x - cx) * originalScale,
                    height / 2 + (y - cy) * originalScale,
                    width / 2 + (x + cw * k - cx) * originalScale,
                    height / 2 + (y + ch * k - cy) * originalScale,
                  )}
                />
              </div>
            )}
          </>
        ) : (
          <>
            {resizeImage && r.clipped && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  opacity: 0.3,
                  clipPath: `polygon(evenodd, -500% -500%,600% -500%,600% 600%,-500% 600%,-500% -500%,0 0,0 100%,100% 100%,100% 0,0 0)`,
                }}
              >
                {image}
              </div>
            )}
            <div
              style={{
                position: 'absolute',
                inset: 0,
                clipPath: `inset(${Math.max(0, y) * unit}px ${Math.max(0, width - x - cw * k) * unit}px ${Math.max(0, height - y - ch * k) * unit}px ${Math.max(0, x) * unit}px)`,
              }}
            >
              {image}
            </div>
            {mode === '자르기' && <div className="scan-box" style={rect(x, y, x + cw * k, y + ch * k)} />}
            {page.region && mode === 'OCR 영역' && (
              <div
                className="scan-box"
                style={rect(
                  page.region[0] * width,
                  page.region[1] * height,
                  page.region[2] * width,
                  page.region[3] * height,
                )}
              />
            )}
            {drag &&
              (mode === '기준선' ? (
                <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}>
                  <line
                    x1={drag[0] * unit}
                    y1={drag[1] * unit}
                    x2={drag[2] * unit}
                    y2={drag[3] * unit}
                    stroke="red"
                    strokeWidth="2"
                  />
                </svg>
              ) : (
                <div className="scan-box" style={rect(...drag)} />
              ))}
            {highlight && (
              <div
                className="scan-box line-highlight"
                style={rect(highlight[0] * width, highlight[1] * height, highlight[2] * width, highlight[3] * height)}
              />
            )}
            {resizeImage &&
              [
                [x, y],
                [x + cw * k, y],
                [x, y + ch * k],
                [x + cw * k, y + ch * k],
              ].map(([a, b], i) => (
                <span
                  key={i}
                  className="scale-handle"
                  title="끌어서 이미지 배율 조절"
                  style={{ left: a! * unit, top: b! * unit }}
                />
              ))}
            {r.clipped && <div className="scan-overflow">용지 밖 잘림</div>}
          </>
        )}
      </div>
    </div>
  );
}
