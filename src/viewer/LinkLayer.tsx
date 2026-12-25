// 쪽 안의 링크를 누를 수 있게 그리는 층입니다. 뷰어 핵심(PageView)이 검색 강조 층과 주석 오버레이 층 사이에 올립니다.
// - 층은 쪽 전체 상자를 꽉 채우고 포인터를 받지 않습니다. 링크 상자만 받아 빈 곳의 끌기·클릭은 아래로 통과합니다.
// - 링크는 `div role="link"` 입니다(컨트롤러의 끌어서 이동이 a[href]·button 에서는 시작되지 않음).
//   끌고 난 뒤의 click 은 컨트롤러가 capture 단계에서 먹으므로 여기서는 click 만 처리합니다.
// - 키보드 포커스는 주지 않습니다. 커서와 툴팁으로 대상(쪽·주소)을 보입니다.
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { getBackend, type DocId, type PageInfo, type PageLink, type PageSize } from '../ipc';
import type { DocTab } from '../store/contract';
import { createPageLinkCache, layoutLinks } from './links';
import './parts.css';

/** 링크 층 props 입니다. */
export interface LinkLayerProps {
  tab: DocTab;
  page: number;
  /** 유효 쪽 정보(보기 회전을 더한 값)입니다. null 이면 아무것도 그리지 않습니다. */
  pageInfo: PageInfo | null;
  /** 현재 배율(1 = 1pt 가 1 CSS 픽셀)입니다. */
  scale: number;
  onActivate: (link: PageLink, page: number) => void;
}

/** 앱 전체가 함께 쓰는 쪽별 링크 캐시입니다. */
const linkCache = createPageLinkCache(getBackend);

/** 받은 링크와 그것이 어느 문서·쪽 구성·쪽의 것인지입니다. */
interface LoadedLinks {
  docId: DocId;
  pageSizes: readonly PageSize[];
  page: number;
  links: readonly PageLink[];
}

/** 한 쪽의 링크를 캐시에서 꺼내거나 받아 옵니다. 아직 받지 못했으면 null 입니다. */
function usePageLinks(docId: DocId, pageSizes: readonly PageSize[], page: number): readonly PageLink[] | null {
  const cached = linkCache.peek(docId, pageSizes, page);
  const [loaded, setLoaded] = useState<LoadedLinks | null>(null);

  useEffect(() => {
    if (cached) return;
    let alive = true;
    void linkCache.load(docId, pageSizes, page).then((links) => {
      if (alive) setLoaded({ docId, pageSizes, page, links });
    });
    return () => {
      alive = false;
    };
  }, [cached, docId, pageSizes, page]);

  if (cached) return cached;
  return loaded && loaded.docId === docId && loaded.pageSizes === pageSizes && loaded.page === page ? loaded.links : null;
}

/** 링크 층을 그립니다. 링크가 없거나 쪽 정보를 아직 받지 못했으면 아무것도 그리지 않습니다. */
export function LinkLayer({ tab, page, pageInfo, scale, onActivate }: LinkLayerProps): ReactNode {
  const links = usePageLinks(tab.doc.docId, tab.pageSizes, page);
  const boxes = useMemo(
    () => (pageInfo && links && links.length > 0 ? layoutLinks(links, pageInfo, scale) : []),
    [links, pageInfo, scale],
  );
  if (boxes.length === 0) return null;

  return (
    <div className="mpdf-page__links">
      {boxes.map((box, index) => (
        <div
          key={index}
          role="link"
          className="mpdf-link"
          aria-label={box.label}
          data-tooltip={box.label}
          style={{ left: box.rect.x, top: box.rect.y, width: box.rect.width, height: box.rect.height }}
          onClick={() => onActivate(box.link, page)}
        />
      ))}
    </div>
  );
}
