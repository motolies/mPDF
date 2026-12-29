// 사이드바의 검색 결과 패널입니다.
// - 검색 막대의 결과를 쪽별로 묶어 발췌문(일치 부분 강조)과 함께 보여 주고, 누르면 그 결과로 이동합니다.
// - 수천 건이어도 버벅이지 않게 줄 높이가 정해진 가상 목록으로 그립니다.
// - 키보드: 목록에 포커스를 두고 ↑/↓·Home/End 로 결과를 옮깁니다(aria-activedescendant). 옮기면 바로 그 결과로 갑니다.
// - 결과를 눌러 고르면 이동 기록(뒤로·앞으로)에 남깁니다. 방향키로 훑는 이동은 남기지 않습니다.
// - 쪽 번호는 책 쪽 번호 맞춤을 따릅니다.
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { useDocView, useSearchStore, type DocTab } from '../store';
import { focusDocumentAfterPointer, listMayHandleKey } from './focus-document';
import { pageLabelText } from './page-labels';
import { buildSearchRows, highlightSnippet, searchRowLabel } from './search-results';
import { needsOcr, SearchOcr } from './SearchOcr';
import { prefixOffsets, scrollToRow, visibleRows } from './virtual-list';

const HEADER_HEIGHT = 26;
const ITEM_HEIGHT = 52;

/** 줄의 DOM id 입니다. */
function rowId(tabId: string, index: number): string {
  return `search-row-${tabId}-${index}`;
}

/** 검색 결과 패널입니다. */
export function SearchResultsPanel({ tab }: { tab: DocTab }) {
  const open = useSearchStore((state) => state.open);
  const offerOcr = useSearchStore((state) => needsOcr(state, tab.id));
  const resultTabId = useSearchStore((state) => state.tabId);
  const query = useSearchStore((state) => state.query);

  if (!open || !query.trim()) {
    return (
      <div className="search-results__empty">
        <p className="panel-message">검색어를 입력하면 결과가 여기에 쪽별로 보입니다.</p>
        <button type="button" className="dialog-button search-results__open" onClick={() => useSearchStore.getState().openSearch()}>
          검색 열기
        </button>
      </div>
    );
  }
  if (resultTabId !== tab.id) {
    return (
      <p className="panel-message" role="status">
        검색하는 중…
      </p>
    );
  }
  return offerOcr ? <SearchOcr tabId={tab.id} /> : <SearchResultList tabId={tab.id} />;
}

/** 결과 목록 본문입니다. */
function SearchResultList({ tabId }: { tabId: string }) {
  const hits = useSearchStore((state) => state.hits);
  const activeIndex = useSearchStore((state) => state.activeIndex);
  const status = useSearchStore((state) => state.status);
  const searchedPages = useSearchStore((state) => state.searchedPages);
  const totalPages = useSearchStore((state) => state.totalPages);
  const query = useSearchStore((state) => state.query);
  const options = useSearchStore((state) => state.options);
  const bookPageStart = useDocView(tabId).bookPageStart;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => setViewport(element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const rows = useMemo(() => buildSearchRows(hits), [hits]);
  const offsets = useMemo(() => prefixOffsets(rows.map((row) => (row.type === 'header' ? HEADER_HEIGHT : ITEM_HEIGHT))), [rows]);
  const rowOfHit = useMemo(() => {
    const map = new Map<number, number>();
    rows.forEach((row, index) => {
      if (row.type === 'item') map.set(row.index, index);
    });
    return map;
  }, [rows]);
  const range = visibleRows(offsets, scrollTop, viewport);
  const activeRow = activeIndex === null ? -1 : (rowOfHit.get(activeIndex) ?? -1);

  // 활성 결과가 바뀌면(검색 막대의 이전·다음 포함) 그 줄이 보이게 스크롤합니다.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || activeRow < 0) return;
    const target = scrollToRow(offsets, activeRow, element.scrollTop, element.clientHeight);
    if (target !== null) {
      element.scrollTop = target;
      setScrollTop(target);
    }
  }, [offsets, activeRow]);

  /** 목록의 키보드 조작입니다. 포인터로 눌러 포커스만 남았으면 화살표류를 전역 쪽 넘김 키에 넘깁니다(`listMayHandleKey`). */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (hits.length === 0 || !listMayHandleKey(event)) return;
    let next: number | null = null;
    if (event.key === 'ArrowDown') next = activeIndex === null ? 0 : Math.min(hits.length - 1, activeIndex + 1);
    else if (event.key === 'ArrowUp') next = activeIndex === null ? 0 : Math.max(0, activeIndex - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = hits.length - 1;
    else if (event.key === 'Enter' && activeIndex !== null) next = activeIndex;
    if (next === null) return;
    event.preventDefault();
    useSearchStore.getState().selectHit(next);
  };

  const pages = new Set(hits.map((hit) => hit.page)).size;
  const summary =
    status === 'searching'
      ? `결과 ${hits.length}개 · 검색 중 ${searchedPages}/${totalPages}쪽`
      : status === 'error'
        ? '검색하지 못했습니다. 다시 검색해 보세요.'
        : hits.length > 0
          ? `결과 ${hits.length}개 · ${pages}쪽`
          : '결과가 없습니다.';
  const activeRendered = activeRow >= range.start && activeRow < range.end;

  return (
    <div className="search-results">
      {/* 진행 중에는 낭독하지 않고(묶음마다 읽지 않게) 끝났을 때만 상태로 알립니다. */}
      <p className="search-results__summary" role={status === 'searching' ? undefined : 'status'}>
        {summary}
      </p>
      <div
        ref={scrollRef}
        className="search-results__scroll"
        role="listbox"
        aria-label={`‘${query}’ 검색 결과`}
        tabIndex={0}
        aria-activedescendant={activeRendered && activeIndex !== null ? rowId(tabId, activeIndex) : undefined}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        onKeyDown={onKeyDown}
      >
        <div className="search-results__canvas" style={{ height: offsets[offsets.length - 1] ?? 0 }}>
          {rows.slice(range.start, range.end).map((row, offset) => {
            const index = range.start + offset;
            const top = offsets[index] ?? 0;
            if (row.type === 'header') {
              return (
                <div key={`h${row.page}`} role="presentation" className="search-results__header" style={{ transform: `translateY(${top}px)` }}>
                  {pageLabelText(row.page, bookPageStart)} <span className="search-results__count">{row.count}개</span>
                </div>
              );
            }
            const selected = row.index === activeIndex;
            return (
              <div
                key={row.index}
                id={rowId(tabId, row.index)}
                role="option"
                aria-selected={selected}
                aria-label={searchRowLabel(row.hit, bookPageStart)}
                className="search-hit"
                style={{ transform: `translateY(${top}px)` }}
                onClick={(event) => {
                  useSearchStore.getState().selectHit(row.index, { record: true });
                  // 마우스로 골랐으면 포커스를 문서로 돌려줍니다(키보드로 목록을 다루는 중이면 목록에 둠).
                  focusDocumentAfterPointer(event, tabId);
                }}
              >
                <span className="search-hit__snippet" aria-hidden="true">
                  {highlightSnippet(row.hit.snippet, query, options).map((part, partIndex) =>
                    part.match ? (
                      <mark key={partIndex} className="search-hit__mark">
                        {part.text}
                      </mark>
                    ) : (
                      <span key={partIndex}>{part.text}</span>
                    ),
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
