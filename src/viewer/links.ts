// 링크 층의 순수 로직입니다: 쪽별 링크 캐시, 화면 사각형 계산, 툴팁 문구.
import type { Backend, DocId, PageInfo, PageLink, PageSize } from '../ipc';
import { createPageTransform, type ViewRect } from '../lib/coords';

/** 화면에 그릴 링크 상자 하나입니다. `rect` 는 쪽 전체 상자 좌상단 기준 CSS 픽셀입니다. */
export interface LinkBox {
  link: PageLink;
  rect: ViewRect;
  /** 툴팁과 접근 가능한 이름으로 쓰는 문구입니다. */
  label: string;
}

/** 링크가 가리키는 곳을 사용자 문구로 바꿉니다. 쪽 번호는 1부터 셉니다. */
export function linkLabel(link: PageLink): string {
  return link.target.type === 'page' ? `${link.target.page + 1}쪽으로 이동` : link.target.uri;
}

/** 링크들을 지금 쪽 정보(보기 회전 포함)와 배율에 맞춰 화면 사각형으로 바꿉니다. 넓이가 없는 링크는 뺍니다. */
export function layoutLinks(links: readonly PageLink[], pageInfo: PageInfo, scale: number): LinkBox[] {
  const transform = createPageTransform(pageInfo, scale);
  const boxes: LinkBox[] = [];
  for (const link of links) {
    const rect = transform.rectToView(link.rect);
    if (rect.width > 0 && rect.height > 0) boxes.push({ link, rect, label: linkLabel(link) });
  }
  return boxes;
}

/** 쪽별 링크를 한 번씩만 받아 두는 캐시입니다. */
export interface PageLinkCache {
  /** 이미 받은 링크입니다. 아직 받지 않았으면 undefined 입니다. */
  peek(docId: DocId, pageSizes: readonly PageSize[], page: number): readonly PageLink[] | undefined;
  /** 링크를 받습니다. 같은 쪽을 받는 중이면 그 요청을 같이 기다립니다. 실패하면 빈 배열이며 다음에 다시 받습니다. */
  load(docId: DocId, pageSizes: readonly PageSize[], page: number): Promise<readonly PageLink[]>;
}

/** 한 문서·쪽 구성의 캐시 칸입니다. */
interface CacheEntry {
  docId: DocId;
  pages: Map<number, readonly PageLink[]>;
  pending: Map<number, Promise<readonly PageLink[]>>;
}

/**
 * 링크 캐시를 만듭니다. 문서(`docId`)나 쪽 구성(`pageSizes` 배열 정체성)이 바뀌면 그 문서의 캐시를 버립니다.
 * 쪽 구성 배열을 약한 참조로 잡아 탭이 닫히면 저절로 사라집니다.
 */
export function createPageLinkCache(backend: () => Pick<Backend, 'pageLinks'>): PageLinkCache {
  const entries = new WeakMap<readonly PageSize[], CacheEntry>();
  let warned = false;

  /** 문서·쪽 구성에 맞는 캐시 칸을 찾고, 없거나 다른 문서의 것이면 새로 만듭니다. */
  const entryFor = (docId: DocId, pageSizes: readonly PageSize[]): CacheEntry => {
    let entry = entries.get(pageSizes);
    if (!entry || entry.docId !== docId) {
      entry = { docId, pages: new Map(), pending: new Map() };
      entries.set(pageSizes, entry);
    }
    return entry;
  };

  return {
    peek: (docId, pageSizes, page) => entryFor(docId, pageSizes).pages.get(page),
    load: (docId, pageSizes, page) => {
      const entry = entryFor(docId, pageSizes);
      const done = entry.pages.get(page);
      if (done) return Promise.resolve(done);
      const pending = entry.pending.get(page);
      if (pending) return pending;
      const request = Promise.resolve()
        .then(() => backend().pageLinks(docId, page))
        .then(
          (links) => {
            entry.pages.set(page, links);
            return links as readonly PageLink[];
          },
          (error: unknown) => {
            if (!warned) {
              warned = true;
              console.warn('[viewer] 쪽 링크를 받지 못했습니다', { page, error });
            }
            return [] as readonly PageLink[];
          },
        )
        .finally(() => entry.pending.delete(page));
      entry.pending.set(page, request);
      return request;
    },
  };
}
