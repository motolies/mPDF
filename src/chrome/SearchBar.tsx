// 문서 검색 막대입니다. 문서 영역 오른쪽 위에 떠서 문서 영역을 좁히지 않습니다.
// 입력은 잠깐 멈추면 검색을 시작하고, Enter/Shift+Enter 로 다음/이전 결과, Esc 로 닫습니다.
// '결과 목록' 단추는 사이드바의 검색 결과 패널(쪽별 발췌문)을 엽니다.
import { useEffect, useRef, type KeyboardEvent } from 'react';

import { useDocsStore, useSearchStore, useSettingsStore, useSidebarOpen, useUiStore, type SearchState } from '../store';
import { focusDocument } from './focus-document';
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, MatchCaseIcon, SearchIcon, SearchResultsIcon, WholeWordIcon } from './icons';
import { needsOcr, SearchOcr } from './SearchOcr';
import { ToolButton } from './ToolButton';

/** 입력이 멈춘 뒤 검색을 시작하기까지 기다리는 시간입니다. */
const SEARCH_INPUT_DELAY_MS = 250;

/** 검색 막대입니다. 열려 있지 않으면 그리지 않습니다. */
export function SearchBar() {
  const open = useSearchStore((state) => state.open);
  const activeTabId = useDocsStore((state) => state.activeTabId);

  // 문서를 모두 닫으면 검색도 닫습니다.
  useEffect(() => {
    if (open && activeTabId === null) useSearchStore.getState().closeSearch();
  }, [open, activeTabId]);

  // 검색 중에 다른 탭으로 옮기면 같은 검색어로 그 문서를 다시 검색합니다.
  useEffect(() => {
    const search = useSearchStore.getState();
    if (open && activeTabId && search.tabId !== activeTabId && search.query) void search.start(activeTabId);
  }, [open, activeTabId]);

  if (!open || activeTabId === null) return null;
  return <SearchBox tabId={activeTabId} />;
}

/** 검색 입력과 옵션·이동 버튼입니다. */
function SearchBox({ tabId }: { tabId: string }) {
  const query = useSearchStore((state) => state.query);
  const options = useSearchStore((state) => state.options);
  const focusRequest = useSearchStore((state) => state.focusRequest);
  const offerOcr = useSearchStore((state) => needsOcr(state, tabId));
  const hasHits = useSearchStore((state) => state.hits.length > 0);
  // 사이드바 열림은 붙인 방식(설정)과 겹친 방식(화면 상태)이 따로 있으므로 지금 방식의 값을 봅니다.
  const sidebarOpen = useSidebarOpen();
  const sidebarPanel = useSettingsStore((state) => state.settings.appearance.sidebarPanel);
  const listShown = sidebarOpen && sidebarPanel === 'search';
  const inputRef = useRef<HTMLInputElement>(null);

  /** 사이드바의 검색 결과 목록을 열거나 닫습니다(닫으면 사이드바를 접음). */
  const toggleResultList = () => {
    const ui = useUiStore.getState();
    if (listShown) ui.toggleSidebar(false);
    else ui.showSidebarPanel('search');
  };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Cmd/Ctrl+F 를 누를 때마다 입력란에 포커스를 주고 기존 검색어를 고릅니다.
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusRequest]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  /** 예약된 검색이 있으면 지금 시작합니다. 예약이 있었으면 true 입니다. */
  const flushPending = (): boolean => {
    if (!timer.current) return false;
    clearTimeout(timer.current);
    timer.current = null;
    void useSearchStore.getState().start(tabId);
    return true;
  };

  const onChange = (value: string) => {
    useSearchStore.getState().setQuery(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void useSearchStore.getState().start(tabId);
    }, SEARCH_INPUT_DELAY_MS);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      // 한글 등 IME 조합을 확정하는 Enter 는 검색 이동으로 쓰지 않습니다(Safari 는 keyCode 229 로 구분).
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (flushPending()) return;
      const search = useSearchStore.getState();
      if (search.status === 'idle' && search.query) void search.start(tabId);
      else if (event.shiftKey) search.prev();
      else search.next();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (timer.current) clearTimeout(timer.current);
      useSearchStore.getState().closeSearch();
      focusDocument(tabId);
    }
  };

  return (
    <div className="searchbar" role="search" aria-label="문서 검색">
      <SearchIcon className="searchbar__icon" />
      <input
        ref={inputRef}
        className="searchbar__input"
        type="text"
        aria-label="검색어"
        placeholder="문서에서 찾기"
        enterKeyHint="search"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={onKeyDown}
      />
      <SearchStatusText />
      <div className="searchbar__buttons">
        <ToolButton
          label="대소문자 구분"
          pressed={options.matchCase}
          onClick={() => useSearchStore.getState().setOptions({ matchCase: !options.matchCase })}
        >
          <MatchCaseIcon />
        </ToolButton>
        <ToolButton
          label="단어 단위"
          pressed={options.wholeWord}
          onClick={() => useSearchStore.getState().setOptions({ wholeWord: !options.wholeWord })}
        >
          <WholeWordIcon />
        </ToolButton>
        <ToolButton label="이전 결과" hint="(Shift+Enter)" disabled={!hasHits} onClick={() => useSearchStore.getState().prev()}>
          <ChevronUpIcon />
        </ToolButton>
        <ToolButton label="다음 결과" hint="(Enter)" disabled={!hasHits} onClick={() => useSearchStore.getState().next()}>
          <ChevronDownIcon />
        </ToolButton>
        <ToolButton label="결과 목록" pressed={listShown} onClick={toggleResultList}>
          <SearchResultsIcon />
        </ToolButton>
        <ToolButton
          label="검색 닫기"
          hint="(Esc)"
          onClick={() => {
            useSearchStore.getState().closeSearch();
            focusDocument(tabId);
          }}
        >
          <CloseIcon />
        </ToolButton>
      </div>
      {offerOcr ? <SearchOcr tabId={tabId} /> : null}
    </div>
  );
}

/** 진행·결과 수 문구를 만듭니다. 화면용(진행 포함)과 낭독용(끝났을 때만)을 나눕니다. */
function searchStatusText(state: Pick<SearchState, 'status' | 'hits' | 'activeIndex' | 'searchedPages' | 'totalPages' | 'noTextLayer' | 'error' | 'query'>): {
  visual: string;
  announce: string;
} {
  const count = state.hits.length;
  const position = state.activeIndex === null ? 0 : state.activeIndex + 1;
  switch (state.status) {
    case 'idle':
      return { visual: '', announce: '' };
    case 'searching': {
      const progress = `${state.searchedPages}/${state.totalPages}쪽`;
      return { visual: count > 0 ? `${position}/${count}+ · ${progress}` : `검색 중 ${progress}`, announce: '' };
    }
    case 'done':
      if (count > 0) return { visual: `${position}/${count}`, announce: `결과 ${count}개 중 ${position}번째` };
      if (state.noTextLayer) {
        return { visual: '', announce: '검색할 수 있는 글자를 찾지 못했습니다.' };
      }
      return { visual: '결과 없음', announce: '결과가 없습니다' };
    case 'error':
      // 원문 오류는 화면 글자·낭독에 넣지 않고 '검색 실패' 글자의 툴팁으로만 보입니다.
      return { visual: '검색 실패', announce: '검색하지 못했습니다. 다시 검색해 보세요.' };
  }
}

/** 검색 진행·결과 수 표시입니다. 낭독은 검색이 끝났을 때만 합니다(묶음마다 읽지 않도록). */
function SearchStatusText() {
  const status = useSearchStore((state) => state.status);
  const hits = useSearchStore((state) => state.hits);
  const activeIndex = useSearchStore((state) => state.activeIndex);
  const searchedPages = useSearchStore((state) => state.searchedPages);
  const totalPages = useSearchStore((state) => state.totalPages);
  const noTextLayer = useSearchStore((state) => state.noTextLayer);
  const error = useSearchStore((state) => state.error);
  const query = useSearchStore((state) => state.query);
  const text = searchStatusText({ status, hits, activeIndex, searchedPages, totalPages, noTextLayer, error, query });
  return (
    <>
      <span className="searchbar__count" data-status={status} aria-hidden="true" data-tooltip={error ?? undefined}>
        {text.visual}
      </span>
      <span className="visually-hidden" role="status">
        {text.announce}
      </span>
    </>
  );
}
