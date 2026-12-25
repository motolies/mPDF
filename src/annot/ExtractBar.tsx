// 꺼내기 선택 옆에 뜨는 작은 막대입니다. 글자 선택에는 '복사', 영역 선택에는 '그림으로 복사'·'글자로 복사'가 있습니다.
// 쪽 상자 안에서 선택 아래(자리가 없으면 위)에 오른쪽을 맞춰 띄우고, 복사하는 동안은 단추를 비활성으로 둡니다.
import { useLayoutEffect, useRef, type ReactNode } from 'react';

import type { ViewRect } from '../lib/coords';
import type { ExtractController, ExtractJob, ExtractSelection } from './extract';

/** 선택과 막대 사이 간격(CSS 픽셀)입니다. */
const BAR_GAP_PX = 6;

/**
 * 막대의 위치(쪽 상자 좌상단 기준 CSS 픽셀)입니다.
 * 선택의 오른쪽 끝에 맞춰 아래에 두고, 아래에 자리가 없으면 위에 둡니다. 어느 쪽이든 쪽 상자 밖으로 나가지 않게 자릅니다.
 */
export function extractBarPosition(
  anchor: ViewRect,
  page: { width: number; height: number },
  bar: { width: number; height: number },
): { left: number; top: number } {
  const clamp = (value: number, max: number) => Math.min(Math.max(0, max), Math.max(0, value));
  const left = clamp(anchor.x + anchor.width - bar.width, page.width - bar.width);
  let top = anchor.y + anchor.height + BAR_GAP_PX;
  if (top + bar.height > page.height) top = anchor.y - BAR_GAP_PX - bar.height;
  return { left, top: clamp(top, page.height - bar.height) };
}

/** 막대의 단추 하나입니다. */
interface BarAction {
  label: string;
  run(): Promise<void>;
}

/** 선택 종류에 맞는 단추들입니다. */
function actionsFor(selection: ExtractSelection, controller: ExtractController): BarAction[] {
  if (selection.kind === 'text') return [{ label: '복사', run: () => controller.copySelectedText() }];
  return [
    { label: '그림으로 복사', run: () => controller.copyAreaImage() },
    { label: '글자로 복사', run: () => controller.copyAreaText() },
  ];
}

/**
 * 꺼내기 막대입니다. 단추 줄(`role="toolbar"`)과 진행 상태 알림 자리로 이뤄집니다.
 * 단추마다 Tab 에 멈추고(tabindex=0), 화살표로 단추 사이를 옮기지 않습니다. 막대에 포커스가 있어도 화살표는 쪽을 넘기고,
 * 키보드로 들어간 단추에서는 Space·Enter 가 그 단추를 누릅니다(스펙 5.3 화면 조작 원칙, `chrome/nav-keys.ts`).
 * 막대를 누르는 포인터는 오버레이로 넘기지 않습니다(새 끌기가 시작돼 선택이 지워지지 않게).
 */
export function ExtractBar({
  selection,
  job,
  anchor,
  pageWidth,
  pageHeight,
  controller,
}: {
  selection: ExtractSelection;
  job: ExtractJob | null;
  /** 선택을 감싸는 사각형(CSS 픽셀)입니다. */
  anchor: ViewRect;
  pageWidth: number;
  pageHeight: number;
  controller: ExtractController;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const actions = actionsFor(selection, controller);
  const busy = job !== null;

  // 막대 크기를 잰 뒤 그리기 전에 자리를 정합니다(배율이 바뀌어 선택이 움직여도 따라감).
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const { left, top } = extractBarPosition(
      anchor,
      { width: pageWidth, height: pageHeight },
      { width: element.offsetWidth, height: element.offsetHeight },
    );
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  });

  return (
    <div ref={ref} className="annot-extract-bar" onPointerDown={(event) => event.stopPropagation()}>
      <div role="toolbar" aria-label="꺼내기" className="annot-extract-bar__actions">
        {actions.map((action) => (
          <button
            key={action.label}
            type="button"
            className="annot-extract-bar__button"
            // WKWebView 는 tabindex 를 명시하지 않은 단추를 Tab 순서에 넣지 않으므로 0 을 명시합니다.
            tabIndex={0}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) void action.run();
            }}
          >
            {action.label}
          </button>
        ))}
      </div>
      <span role="status" className="annot-extract-bar__status">
        {job === 'recognize' ? '인식 중…' : ''}
      </span>
    </div>
  );
}
