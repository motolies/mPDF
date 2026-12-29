// 사이드바의 주석 목록 패널입니다(세 번째 패널).
// - 처음 열 때 모든 쪽의 주석을 묶음 단위로 이어 읽어 점진적으로 채웁니다(검색과 같은 방식).
// - 쪽 순으로 묶어 종류 아이콘·내용 발췌·쪽 번호(책 쪽 번호 맞춤을 따름)를 보여 주고, 누르면 그 위치로 이동해 잠시 강조합니다.
//   눌러 이동하면 이동 기록(뒤로·앞으로)에 남기고, 방향키로 훑는 이동은 남기지 않습니다.
// - 목록 위의 칩으로 종류와 색을 고르고 주석 전체 내용에서 검색합니다. 여러 개를 고를 수 있고 '전체'로 풉니다.
// - 다른 프로그램이 만든 주석은 "읽기 전용"으로 표시하고 삭제 단추를 두지 않습니다. 삭제 단추는 확인한 뒤 지웁니다(실행 취소 가능).
// - 줄 높이가 정해진 가상 목록입니다. 지금 묶음의 쪽 머리줄은 스크롤해도 목록 위에 붙어 있습니다
//   (가상 목록의 줄은 따로 떠 있어 `position: sticky` 가 듣지 않으므로, 스크롤 위치로 묶음을 구해 따로 그림).
// - 키보드: 목록에 포커스를 두고 ↑/↓·Home/End 로 주석을 옮기고 Enter 로 이동합니다(aria-activedescendant).
// - 위쪽 막대의 '내보내기' 단추로 주석이 있는 쪽을 PDF로 발췌하거나 전체 요약을 Markdown으로 저장합니다.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import type { Annotation } from '../ipc';
import type { AnnotationFilter } from '../store/annots';
import { fileNameOf, jumpTo, useAnnotStore, useDocView, type DocTab } from '../store';
import { setActivePane, useActivePane } from '../viewer/panes';
import { exportAnnotatedPages, exportAnnotationSummary } from './annot-export';
import { KIND_LABELS, kindIcon } from './annot-meta';
import {
  NO_FILTER,
  annotationExcerpt as excerpt,
  annotationFacets,
  annotationMeta,
  annotationModifiedHint,
  buildAnnotationRows,
  colorName,
  effectiveFilter,
  isFiltering,
  scrollToRowBelowHeader,
  stickyHeaderAt,
  toggleInSet,
  type AnnotationFacets,
} from './annot-list-rows';
import { endTextEditing } from './close-flow';
import { canDeleteAnnotation, confirmDeleteAnnotations } from './delete-confirm';
import { focusDocumentAfterPointer, listMayHandleKey } from './focus-document';
import { CloseIcon, ExportIcon, SearchIcon, TrashIcon } from './icons';
import { MenuButton, type MenuEntry } from './MenuButton';
import { pageLabel, pageLabelText } from './page-labels';
import { ToolButton } from './ToolButton';
import { prefixOffsets, visibleRows } from './virtual-list';

/** 쪽 머리줄 높이입니다. `chrome.css` 의 `.annot-list__header` 높이와 같아야 합니다. */
const HEADER_HEIGHT = 28;
/** 주석 줄 높이입니다. `chrome.css` 의 `.annot-item` 높이와 같아야 합니다. */
const ITEM_HEIGHT = 44;
/** 선택이 없을 때 구독 선택자가 돌려줄 빈 배열입니다. */
const NO_SELECTION: readonly string[] = [];

/** 줄의 DOM id 입니다. */
function rowId(tabId: string, annotationId: string): string {
  return `annot-row-${tabId}-${annotationId}`;
}

/** 주석 목록 패널입니다. */
export function AnnotationListPanel({ tab }: { tab: DocTab }) {
  const reference = useActivePane(tab.id) === 'reference';
  const byPage = useAnnotStore((state) => state.tabs.get(tab.id)?.byPage);
  const target = useAnnotStore((state) => state.tabs.get(tab.id)?.listTarget);
  const selectedId = useAnnotStore((state) => state.tabs.get(tab.id)?.selectedId ?? null);
  const activeId = target?.id ?? selectedId;
  const isCurrent = (item: Annotation) => item.id === activeId && (!target || item.page === target.page);
  // 여러 개를 골랐으면(영역 끌기·Shift+클릭) 모두 강조합니다. 키보드 위치(activedescendant)는 마지막에 고른 것입니다.
  const selectedIds = useAnnotStore((state) => state.tabs.get(tab.id)?.selectedIds ?? NO_SELECTION);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const listing = useAnnotStore((state) => state.listings.get(tab.id));
  const bookPageStart = useDocView(tab.id).bookPageStart;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const chosenFilter = useAnnotStore((state) => state.listFilters.get(tab.id) ?? NO_FILTER);
  const setChosenFilter = (next: AnnotationFilter) => useAnnotStore.getState().setListFilter(tab.id, next);

  useEffect(() => {
    void useAnnotStore.getState().loadAllAnnotations(tab.id);
  }, [tab.id]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => setViewport(element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const facets = useMemo(() => annotationFacets(byPage), [byPage]);
  // 고른 조건 중 목록에서 사라진 종류·색은 뺍니다(칩이 사라져 풀 수 없게 되지 않도록).
  const filter = useMemo(() => effectiveFilter(chosenFilter, facets), [chosenFilter, facets]);
  const filtering = isFiltering(filter);
  const { total, pages: allPages } = facets;
  const rows = useMemo(() => buildAnnotationRows(byPage, filter, allPages), [byPage, filter, allPages]);
  // 같은 쪽에 여러 주석이 있어도 머리줄은 하나이므로 표시한 쪽과 내보낼 쪽이 일치합니다.
  const filteredPages = useMemo(
    () => (filtering ? rows.flatMap((row) => (row.type === 'header' ? [row.page] : [])) : null),
    [filtering, rows],
  );
  const offsets = useMemo(() => prefixOffsets(rows.map((row) => (row.type === 'header' ? HEADER_HEIGHT : ITEM_HEIGHT))), [rows]);
  const items = useMemo(() => rows.flatMap((row, index) => (row.type === 'item' ? [{ index, annotation: row.annotation }] : [])), [rows]);
  const range = visibleRows(offsets, scrollTop, viewport);
  // 필터로 빠진 주석이 선택돼 있으면 -1 이라 목록에는 선택 표시·스크롤·키보드 위치가 없습니다.
  const selectedIndex = rows.findIndex((row) => row.type === 'item' && isCurrent(row.annotation));
  const sticky = stickyHeaderAt(rows, offsets, scrollTop, HEADER_HEIGHT);

  // 선택한 주석이 바뀌면(오버레이에서 고른 경우 포함) 그 줄이 위에 붙은 머리줄에 가리지 않게 보이도록 스크롤합니다.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || selectedIndex < 0) return;
    const target = scrollToRowBelowHeader(offsets, selectedIndex, element.scrollTop, element.clientHeight, HEADER_HEIGHT);
    if (target !== null) {
      element.scrollTop = target;
      setScrollTop(target);
    }
  }, [offsets, selectedIndex]);

  /** 주석 위치로 이동하고 위치만 표시합니다. `record` 가 true 면 이동 기록에 남깁니다. */
  const reveal = (annotation: Annotation, record: boolean) => {
    setActivePane(tab.id, 'primary');
    jumpTo(tab.id, annotation.page, annotation.rect, { record });
    useAnnotStore.getState().locateAnnotation(tab.id, annotation);
  };

  /** 목록의 키보드 조작입니다. 포인터로 눌러 포커스만 남았으면 화살표류를 전역 쪽 넘김 키에 넘깁니다(`listMayHandleKey`). */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (items.length === 0 || !listMayHandleKey(event)) return;
    const current = items.findIndex((item) => isCurrent(item.annotation));
    let next: number | null = null;
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : Math.min(items.length - 1, current + 1);
    else if (event.key === 'ArrowUp') next = current < 0 ? 0 : Math.max(0, current - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    else if (event.key === 'Enter' && current >= 0) next = current;
    if (next === null) return;
    event.preventDefault();
    const item = items[next];
    // 방향키로 훑는 이동은 기록하지 않고, Enter 로 고른 이동만 기록합니다.
    if (item) reveal(item.annotation, event.key === 'Enter');
  };

  const status =
    listing?.status === 'loading'
      ? `주석을 읽는 중… ${listing.scannedPages}/${listing.totalPages}쪽`
      : listing?.status === 'error'
        ? '주석 목록을 읽지 못했습니다. 문서를 다시 열어 보세요.'
        : '';
  const activeRendered = selectedIndex >= range.start && selectedIndex < range.end;
  const totalText = filtering ? `주석 ${total}개 중 ${items.length}개` : `주석 ${total}개`;

  return (
    <div className="annot-list">
      <AnnotationExportBar
        tabId={tab.id}
        disabled={total === 0 || listing?.status !== 'done'}
        totalText={`${totalText} · ${(filteredPages ?? allPages).length}쪽`}
        allPages={allPages}
        filteredPages={filteredPages}
      />
      <div className="annot-search" role="search" aria-label="주석 검색">
        <SearchIcon className="searchbar__icon" />
        <input
          ref={searchRef}
          className="searchbar__input"
          type="text"
          aria-label="주석 내용 검색"
          placeholder="주석 내용 검색"
          autoComplete="off"
          spellCheck={false}
          value={filter.query}
          onChange={(event) => setChosenFilter({ ...filter, query: event.currentTarget.value })}
        />
        {filter.query ? (
          <ToolButton
            label="주석 검색어 지우기"
            onClick={() => {
              setChosenFilter({ ...filter, query: '' });
              searchRef.current?.focus();
            }}
          >
            <CloseIcon width={14} height={14} />
          </ToolButton>
        ) : null}
      </div>
      <FilterChips facets={facets} filter={filter} onChange={setChosenFilter} />
      {/* 원문 오류는 화면 글자에 넣지 않고 툴팁으로만 보입니다(자세히 보기 대용). */}
      <p className="annot-list__status" role="status" data-tooltip={listing?.status === 'error' ? (listing.error ?? undefined) : undefined}>
        {status}
      </p>
      {total === 0 && listing?.status === 'done' ? <p className="panel-message">이 문서에는 주석이 없습니다.</p> : null}
      {total > 0 && rows.length === 0 && filtering ? <p className="panel-message">고른 조건에 맞는 주석이 없습니다.</p> : null}
      <div
        ref={scrollRef}
        className="annot-list__scroll"
        role="listbox"
        aria-label="주석 목록"
        aria-multiselectable="true"
        tabIndex={0}
        aria-activedescendant={activeRendered && activeId ? rowId(tab.id, activeId) : undefined}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        onKeyDown={onKeyDown}
      >
        {/* 지금 묶음의 머리줄입니다. 자리를 차지하지 않고(음수 아래 여백) 목록 맨 위에 붙어 있습니다. */}
        {sticky ? (
          <div className="annot-list__sticky" aria-hidden="true">
            <div className="annot-list__header" style={{ transform: `translateY(${sticky.offset}px)` }}>
              {pageLabelText(sticky.page, bookPageStart)} <span className="annot-list__count">{sticky.count}개</span>
            </div>
          </div>
        ) : null}
        <div className="annot-list__canvas" style={{ height: offsets[offsets.length - 1] ?? 0 }}>
          {rows.slice(range.start, range.end).map((row, offset) => {
            const index = range.start + offset;
            const top = offsets[index] ?? 0;
            if (row.type === 'header') {
              return (
                <div key={`h${row.page}`} role="presentation" className="annot-list__header" style={{ transform: `translateY(${top}px)` }}>
                  {pageLabelText(row.page, bookPageStart)} <span className="annot-list__count">{row.count}개</span>
                </div>
              );
            }
            const annotation = row.annotation;
            const selected = target ? isCurrent(annotation) : selectedSet.has(annotation.id);
            const pageText = pageLabelText(annotation.page, bookPageStart);
            return (
              <div
                // 쪽 번호를 함께 넣습니다. 여러 쪽에 같은 id 가 있어도 key 가 겹쳐 옛 줄이 남지 않게 합니다.
                key={`${annotation.page}:${annotation.id}`}
                id={rowId(tab.id, annotation.id)}
                role="option"
                aria-selected={selected}
                aria-label={`${pageText} ${KIND_LABELS[annotation.kind]}: ${excerpt(annotation)}${annotation.foreign ? ' (읽기 전용)' : ''}`}
                className="annot-item"
                data-foreign={annotation.foreign || undefined}
                style={{ transform: `translateY(${top}px)` }}
                onClick={(event) => {
                  reveal(annotation, true);
                  // 마우스로 골랐으면 포커스를 문서로 돌려줍니다(키보드로 목록을 다루는 중이면 목록에 둠).
                  focusDocumentAfterPointer(event, tab.id);
                }}
              >
                {/* 아이콘은 테마 글자색으로 그리고, 주석 색은 테두리를 두른 점으로 보여 줍니다(검정 주석도 어두운 테마에서 보이게). */}
                <span className="annot-item__icon" aria-hidden="true">
                  {kindIcon(annotation.kind)}
                  <span className="annot-item__swatch" style={{ background: annotation.style.color }} />
                </span>
                <span className="annot-item__text" aria-hidden="true">
                  <span className="annot-item__title">{excerpt(annotation)}</span>
                  <span className="annot-item__meta" data-tooltip={annotationModifiedHint(annotation)}>
                    {annotationMeta(annotation)}
                  </span>
                </span>
                <span className="annot-item__page" aria-hidden="true">
                  {pageLabel(annotation.page, bookPageStart)}
                </span>
                {!reference && canDeleteAnnotation(annotation) ? (
                  // 목록의 탐색 위치는 편집 선택이 아니므로 탭 순서에 넣지 않습니다(목록은 aria-activedescendant 로 다룸).
                  <button
                    type="button"
                    tabIndex={-1}
                    className="tool-button annot-item__delete"
                    aria-label={`${pageText} ${KIND_LABELS[annotation.kind]} 주석 삭제`}
                    data-tooltip="삭제"
                    onClick={(event) => {
                      // 줄을 누른 것(위치 이동)으로 넘기지 않습니다.
                      event.stopPropagation();
                      void confirmDeleteAnnotations(tab.id, [annotation]);
                    }}
                  >
                    <TrashIcon width={14} height={14} />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * 종류·색 필터 칩입니다. 선택지가 둘 이상인 묶음만 보이고, 검색 중에는 ‘전체’를 항상 노출합니다.
 * 칩은 켜고 끄는 단추(aria-pressed)이며, '전체'는 모든 조건을 풉니다.
 */
function FilterChips({
  facets,
  filter,
  onChange,
}: {
  facets: AnnotationFacets;
  filter: AnnotationFilter;
  onChange: (filter: AnnotationFilter) => void;
}) {
  const showKinds = facets.kinds.length > 1;
  const showColors = facets.colors.length > 1;
  if (!showKinds && !showColors && !filter.query) return null;
  return (
    <div className="annot-filter" role="group" aria-label="주석 거르기">
      <button type="button" className="annot-filter__chip" aria-pressed={!isFiltering(filter)} onClick={() => onChange(NO_FILTER)}>
        전체
      </button>
      {showKinds
        ? facets.kinds.map((kind) => (
            <button
              key={kind}
              type="button"
              className="annot-filter__chip"
              aria-pressed={filter.kinds.has(kind)}
              onClick={() => onChange({ ...filter, kinds: toggleInSet(filter.kinds, kind) })}
            >
              {KIND_LABELS[kind]}
            </button>
          ))
        : null}
      {showColors
        ? facets.colors.map((color) => (
            <button
              key={color}
              type="button"
              className="annot-filter__chip annot-filter__chip--color"
              aria-pressed={filter.colors.has(color)}
              aria-label={`${colorName(color)} 색`}
              data-tooltip={colorName(color)}
              onClick={() => onChange({ ...filter, colors: toggleInSet(filter.colors, color) })}
            >
              <span className="annot-filter__swatch" style={{ background: color }} aria-hidden="true" />
            </button>
          ))
        : null}
    </div>
  );
}

/** 표시한 주석·쪽 수와 PDF 발췌, 전체 Markdown 요약 메뉴입니다. */
export function AnnotationExportBar({
  tabId,
  disabled,
  totalText,
  allPages,
  filteredPages,
}: {
  tabId: string;
  disabled: boolean;
  totalText: string;
  allPages: readonly number[];
  filteredPages: readonly number[] | null;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  /** PDF 발췌의 완료·실패는 앱 알림에서, 요약 결과는 목록 상단에서 알립니다. */
  const run = async (pages?: readonly number[]) => {
    if (disabled || busy) return;
    setBusy(true);
    setMessage('');
    try {
      if (pages) return await exportAnnotatedPages(pages);
      const outcome = await exportAnnotationSummary(tabId);
      if (outcome.status === 'saved') setMessage(`저장함: ${fileNameOf(outcome.path)}`);
      else if (outcome.status === 'failed') setMessage('내보내지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };

  const entries: MenuEntry[] = [{ kind: 'group-label', id: 'pdf', label: 'PDF로 내보내기' }];
  if (filteredPages) {
    entries.push({
      kind: 'item',
      id: 'filtered',
      label: `현재 조건에 맞는 쪽 (${filteredPages.length}쪽)`,
      disabled: filteredPages.length === 0,
      onSelect: () => void run(filteredPages),
    });
  }
  entries.push(
    { kind: 'item', id: 'all', label: `주석이 있는 모든 쪽 (${allPages.length}쪽)`, onSelect: () => void run(allPages) },
    { kind: 'group-label', id: 'note', label: '선택한 쪽의 모든 주석이 포함됩니다.' },
    { kind: 'separator', id: 'separator' },
    { kind: 'item', id: 'markdown', label: 'Markdown으로 전체 주석 요약…', onSelect: () => void run() },
  );

  return (
    <>
      <div className="annot-list__bar">
        <span className="annot-list__total" role="status">{totalText}</span>
        <MenuButton
          label="주석 내보내기"
          menuLabel="주석 내보내기. PDF에는 선택한 쪽의 모든 주석이 포함됩니다."
          icon={<ExportIcon />}
          disabled={disabled || busy}
          className="annot-list__export"
          onOpen={() => endTextEditing([tabId])}
          entries={entries}
        />
      </div>
      <p className="annot-list__export-status" role="status" data-tooltip={message || undefined}>
        {busy ? '내보내는 중…' : message}
      </p>
    </>
  );
}
