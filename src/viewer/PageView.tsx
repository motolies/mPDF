// 쪽 상자 하나입니다. 타일 캔버스는 컨트롤러가 직접 붙이고, 검색 강조·링크·오버레이는 React 가 그립니다.
import { memo, useCallback, type ReactNode } from 'react';

import type { PageInfo, PageLink, ViewRotation } from '../ipc';
import { createPageTransform } from '../lib/coords';
import type { DocTab } from '../store/contract';
import type { PageOverlayContext } from './contract';
import type { PageHit, ViewerController } from './controller';
import { LinkLayer } from './LinkLayer';

/** 쪽 상자 props 입니다. 위치·크기는 CSS 픽셀입니다. */
interface PageViewProps {
  controller: ViewerController;
  pane: PageOverlayContext['pane'];
  tab: DocTab;
  page: number;
  /** 한 쪽씩·두 쪽 보기에서 쪽을 가로로 밀어 둘 거리(CSS 픽셀)입니다. 연속 배치에서는 없습니다. */
  offsetX: number | undefined;
  /** 보이는 쪽 상자(여백 잘라 보기면 잘린 뒤)의 위치·크기입니다. */
  top: number;
  left: number;
  width: number;
  height: number;
  /** 쪽 전체(잘리기 전, 보기 회전 적용 후)의 크기와, 보이는 상자에서 잘라 낸 왼쪽·위 거리입니다. */
  sheetWidth: number;
  sheetHeight: number;
  clipLeft: number;
  clipTop: number;
  zoom: number;
  /** 유효 쪽 정보(보기 회전을 더한 값)입니다. */
  pageInfo: PageInfo | null;
  viewRotation: ViewRotation;
  hits: readonly PageHit[] | undefined;
  renderOverlay: ((context: PageOverlayContext) => ReactNode) | undefined;
  onLinkActivate: ((link: PageLink, page: number) => void) | undefined;
  /** 이동 직후 테두리를 강조하는 표시 번호입니다. 번호가 바뀌면 애니메이션을 다시 시작합니다. 없으면 그리지 않습니다. */
  cue: number | undefined;
}

/**
 * 쪽 상자를 그립니다. 바깥 상자(`.mpdf-page`)는 보이는 크기의 클립 상자이고, 그 안의 쪽 전체 크기 감싸개
 * (`.mpdf-page__sheet`, 잘라 낸 만큼 음수 오프셋)에 층을 둡니다. 그래서 잘라 보기를 켜도 층의 좌표가 그대로입니다.
 * 층 순서는 타일(미리보기 < 이전 그림 < 현재 그림) < 검색 강조 < 링크 < 오버레이입니다.
 * 도착 표시(`.mpdf-page__cue`)는 감싸개 밖에 두어, 잘라 보기에서도 보이는 상자를 두릅니다.
 * 타일 자리의 DOM 은 ref 로 컨트롤러에 넘겨, 스크롤마다 React 를 거치지 않고 캔버스를 붙였다 뗍니다.
 */
export const PageView = memo(function PageView({
  controller,
  pane,
  tab,
  page,
  offsetX,
  top,
  left,
  width,
  height,
  sheetWidth,
  sheetHeight,
  clipLeft,
  clipTop,
  zoom,
  pageInfo,
  viewRotation,
  hits,
  renderOverlay,
  onLinkActivate,
  cue,
}: PageViewProps) {
  const tileHostRef = useCallback(
    (element: HTMLDivElement) => {
      controller.attachHost(page, element);
      return () => controller.detachHost(page, element);
    },
    [controller, page],
  );

  return (
    <div
      className="mpdf-page"
      data-page={page}
      role="group"
      aria-label={`${page + 1}쪽`}
      data-slot={offsetX === undefined ? undefined : offsetX === 0 ? 'current' : offsetX < 0 ? 'prev' : 'next'}
      style={{
        top,
        left,
        width,
        height,
        transform: offsetX === undefined ? undefined : `translate3d(${offsetX}px, 0, 0)`,
      }}
    >
      <div
        className="mpdf-page__sheet"
        style={{ left: -clipLeft, top: -clipTop, width: sheetWidth, height: sheetHeight }}
      >
        <div ref={tileHostRef} className="mpdf-page__tiles" />
        {hits && hits.length > 0 && pageInfo ? <SearchHighlights hits={hits} pageInfo={pageInfo} zoom={zoom} /> : null}
        {onLinkActivate ? (
          <LinkLayer tab={tab} page={page} pageInfo={pageInfo} scale={zoom} onActivate={onLinkActivate} />
        ) : null}
        {renderOverlay ? (
          <div className="mpdf-page__overlay">
            {renderOverlay({
              pane,
              tab,
              page,
              pageInfo,
              scale: zoom,
              widthPx: sheetWidth,
              heightPx: sheetHeight,
              viewRotation,
            })}
          </div>
        ) : null}
      </div>
      {cue !== undefined ? <div key={cue} className="mpdf-page__cue" aria-hidden="true" /> : null}
    </div>
  );
});

/** 검색 결과 사각형을 쪽 좌표로 바꿔 그립니다. 활성 결과는 `data-active` 로 다른 색을 씁니다. */
function SearchHighlights({ hits, pageInfo, zoom }: { hits: readonly PageHit[]; pageInfo: PageInfo; zoom: number }) {
  const transform = createPageTransform(pageInfo, zoom);
  const marks: ReactNode[] = [];
  for (const hit of hits) {
    hit.rects.forEach((rect, index) => {
      const view = transform.rectToView(rect);
      marks.push(
        <div
          key={`${hit.index}:${index}`}
          className="mpdf-hit"
          data-active={hit.active ? '' : undefined}
          style={{ left: view.x, top: view.y, width: view.width, height: view.height }}
        />,
      );
    });
  }
  return (
    <div className="mpdf-page__hits" aria-hidden="true">
      {marks}
    </div>
  );
}
