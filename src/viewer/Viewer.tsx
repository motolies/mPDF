// 문서 뷰어 컴포넌트입니다(계약: `contract.ts` 의 `ViewerProps`).
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';

import type { ViewerProps } from './contract';
import { ViewerController } from './controller';
import { unitIndexOf } from './layout';
import { Magnifier } from './Magnifier';
import { resolveViewerOptions } from './options';
import { PageView } from './PageView';
import { getSplitStart, registerViewer } from './registry';
import './viewer.css';

/**
 * 탭 하나의 문서를 연속 스크롤 또는 한 쪽씩 보기로 보여 줍니다.
 * 탭이나 문서 세션이 바뀌면 상태를 새로 시작하도록 키를 달아 내부 컴포넌트를 다시 만듭니다.
 */
export function Viewer(props: ViewerProps): ReactElement {
  return <ViewerSurface key={`${props.tab.id}\u0000${props.tab.doc.docId}`} {...props} />;
}

/**
 * 컨트롤러를 만들고 스냅샷(배치·쪽 범위)대로 쪽 상자를 그립니다.
 * 스크롤 위치 적용은 DOM 반영 직후(`useLayoutEffect`)에 해야 새 배치 크기 기준으로 맞습니다.
 * 돋보기는 스크롤 요소가 붙은 뒤에만 올립니다(정보원이 실제 요소를 가리켜야 함).
 */
function ViewerSurface({
  pane = 'primary',
  tab,
  initialView = null,
  layoutMode = 'continuous',
  options,
  renderPageOverlay,
  onLinkActivate,
}: ViewerProps): ReactElement {
  const [controller] = useState(() => {
    // 분할 직전의 기본 화면을 한 번만 복사합니다. 이후에는 스크롤과 맞춤 배율이 서로 독립적입니다.
    const start = pane === 'reference' ? getSplitStart(tab.id) ?? initialView : initialView;
    return new ViewerController(tab, start, layoutMode, options, undefined, pane);
  });
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  useLayoutEffect(() => controller.setTab(tab), [controller, tab]);
  useLayoutEffect(() => controller.setLayoutMode(layoutMode), [controller, layoutMode]);
  // 옵션 객체가 매번 새로 와도 컨트롤러가 값을 비교해 바뀐 것만 반영합니다.
  useLayoutEffect(() => controller.setOptions(options), [controller, options]);
  const { paperTone, magnifier } = resolveViewerOptions(options);
  useLayoutEffect(() => controller.setOverlayEnabled(renderPageOverlay !== undefined), [controller, renderPageOverlay]);
  useLayoutEffect(() => controller.setLinksEnabled(onLinkActivate !== undefined), [controller, onLinkActivate]);
  useLayoutEffect(() => controller.afterCommit(snapshot), [controller, snapshot]);
  useLayoutEffect(() => registerViewer(tab.id, controller, pane), [controller, tab.id, pane]);

  const containerRef = useCallback(
    (node: HTMLDivElement) => {
      controller.mount(node);
      setElement(node);
      return () => {
        controller.unmount();
        setElement(null);
      };
    },
    [controller],
  );
  const magnifierSource = useMemo(
    () => (element ? controller.magnifierSource(element) : null),
    [controller, element],
  );

  const { layout, first, last, mode, current, turn, coverAlone, viewRotation } = snapshot;
  const currentUnit = unitIndexOf(current, mode, coverAlone);
  const pages: ReactElement[] = [];
  if (first >= 0) {
    for (let page = first; page <= last; page += 1) {
      // 한 쪽씩·두 쪽 보기에서 이웃 단위(쪽·펼침)는 내용 폭만큼 가로로 밀어 화면 밖(잘림)에 둡니다.
      // 넘기면 이 값이 바뀌며 미끄러집니다.
      const offsetX =
        mode === 'continuous' ? undefined : (unitIndexOf(page, mode, coverAlone) - currentUnit) * layout.contentWidth;
      pages.push(
        <PageView
          key={page}
          controller={controller}
          pane={pane}
          tab={tab}
          page={page}
          offsetX={offsetX}
          top={layout.tops[page]!}
          left={layout.lefts[page]!}
          width={layout.widths[page]!}
          height={layout.heights[page]!}
          sheetWidth={layout.deviceWidths[page]! / layout.dpr}
          sheetHeight={layout.deviceHeights[page]! / layout.dpr}
          clipLeft={layout.clipLefts[page]!}
          clipTop={layout.clipTops[page]!}
          zoom={layout.zoom}
          pageInfo={snapshot.pageInfos.get(page) ?? null}
          viewRotation={viewRotation}
          hits={snapshot.hits.get(page)}
          renderOverlay={renderPageOverlay}
          onLinkActivate={onLinkActivate}
          cue={snapshot.cue?.page === page ? snapshot.cue.token : undefined}
        />,
      );
    }
  }

  return (
    <div
      ref={containerRef}
      className="mpdf-viewer"
      tabIndex={0}
      role="region"
      aria-label={`${tab.title} ${pane === 'primary' ? '문서 보기' : '참고 화면, 읽기 전용'}`}
      data-pane={pane}
      data-layout={mode}
      data-paper={paperTone === 'none' ? undefined : paperTone}
      data-turn={turn !== 0 ? (turn > 0 ? 'next' : 'prev') : undefined}
    >
      <div className="mpdf-viewer__content" style={{ width: layout.contentWidth, height: layout.contentHeight }}>
        {pages}
      </div>
      {magnifier && magnifierSource ? <Magnifier tab={tab} source={magnifierSource} paperTone={paperTone} /> : null}
    </div>
  );
}
