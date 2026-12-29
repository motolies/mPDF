// 문서 영역입니다. 탭마다 `Viewer` 를 계속 마운트해 두고, 비활성 탭은 `hidden`(display:none)으로 숨깁니다.
// 숨긴 뷰어는 크기가 0 이 되므로 렌더 요청을 하지 않고, 다시 보이면 스크롤 위치를 유지한 채 이어서 그립니다.
// 아래 줄에는 읽기 진행률을 두고, 쪽 개요가 열리면 문서 영역 전체를 덮어 그립니다.
// 문서를 연 직후·탭을 바꾼 뒤·탭을 닫아 다른 탭이 활성이 된 뒤에는 키보드 포커스를 그 탭의 문서로 돌려줍니다.
// 보기 방식·표지·보기 회전·여백 잘라 보기는 탭(책)마다 다르므로 탭마다 따로 뷰어에 넘기고(`useDocView`),
// 종이색·넘김 등 앱 전체 설정과 손 도구 여부는 모든 탭이 함께 씁니다. 돋보기는 보이는 탭에만 켭니다.
// 쪽 오버레이에는 주석 오버레이와 함께 여백 잘라 보기의 주석 보호(`CropGuard`, 그리는 것 없음)를 쪽마다 둡니다.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { PageLink, SavedView } from '../ipc';
import {
  selectActiveTab,
  useAnnotStore,
  useDocView,
  useDocsStore,
  useMagnifierActive,
  useSettingsStore,
  useUiStore,
  type DocTab,
} from '../store';
import { Viewer, getViewer, useViewerState } from '../viewer';
import type { PageOverlayContext, ViewerOptions } from '../viewer/contract';
import { closeSplit, getActivePane, setActivePane, useActivePane, useSplit, type ViewerPane } from '../viewer/panes';
import { CropGuard } from './CropGuard';
import { enteredByKeyboard, returnFocusToDocument } from './focus-document';
import { CloseIcon } from './icons';
import { docPanelDomId, docTabDomId } from './ids';
import { OverviewHost } from './OverviewHost';
import { PropertiesBar } from './PropertiesBar';
import { ReadingProgress } from './ReadingProgress';
import { SearchBar } from './SearchBar';
import { StartScreen } from './StartScreen';
import { useTabBarShown } from './TabBar';
import { activateLink } from './view-commands';

/** 모든 탭이 함께 쓰는 뷰어 옵션입니다(탭마다 다른 값은 `DocPane` 이 더함). */
type SharedViewerOptions = Pick<ViewerOptions, 'paperTone' | 'turnSensitivity' | 'pageTurnAnimation' | 'snapToFit' | 'dragToPan'>;

export interface DocumentAreaProps {
  /** 쪽 위 오버레이(M2 주석 레이어)입니다. 여백 잘라 보기의 주석 보호(`CropGuard`)와 함께 `Viewer` 에 넘깁니다. */
  renderPageOverlay?: (context: PageOverlayContext) => ReactNode;
}

/** 문서 영역입니다. 활성 탭이 없으면(열린 문서가 없거나 시작 화면을 켬) 시작 화면(이어 읽기·즐겨찾기·최근 파일)을 보여 줍니다. */
export function DocumentArea({ renderPageOverlay }: DocumentAreaProps) {
  const tabs = useDocsStore((state) => state.tabs);
  const activeTabId = useDocsStore((state) => state.activeTabId);
  const activeTab = useDocsStore(selectActiveTab);
  // 쪽 개요가 덮고 있는 동안 뒤의 뷰어는 포커스·키 입력(넘김 키)을 받지 않게 합니다.
  const covered = useUiStore((state) => state.overviewOpen) && activeTab !== null;
  const initialViews = useDocsStore((state) => state.initialViews);
  const view = useSettingsStore((state) => state.settings.view);
  // 손 도구일 때만 뷰어가 끌어서 화면을 옮깁니다(주석 오버레이는 그때 포인터를 받지 않습니다).
  const panning = useAnnotStore((state) => state.tool === 'hand');
  const magnifier = useMagnifierActive();
  // 탭 줄이 없으면 문서 영역의 이름을 탭 대신 문서 이름으로 붙입니다.
  const tabBarShown = useTabBarShown();
  // 설정의 보기 값으로 뷰어 옵션을 만듭니다. 값이 같으면 같은 객체라 숨은 뷰어가 다시 그려지지 않습니다.
  const shared = useMemo<SharedViewerOptions>(
    () => ({
      paperTone: view.paperTone,
      turnSensitivity: view.turnSensitivity,
      pageTurnAnimation: view.pageTurnAnimation,
      snapToFit: view.snapToFit,
      dragToPan: panning,
    }),
    [view.paperTone, view.turnSensitivity, view.pageTurnAnimation, view.snapToFit, panning],
  );
  // 쪽 오버레이: 여백 잘라 보기의 주석 보호 + 받은 오버레이(주석). 받은 함수가 같으면 같은 함수라 뷰어가 다시 그리지 않습니다.
  const renderOverlay = useCallback(
    (context: PageOverlayContext) => (
      <>
        <CropGuard tab={context.tab} page={context.page} pageInfo={context.pageInfo} viewRotation={context.viewRotation} />
        {renderPageOverlay?.(context)}
      </>
    ),
    [renderPageOverlay],
  );
  const movingTabs = useDocsStore((state) => state.movingTabs);
  // 문서 영역은 탭 순서와 무관하게 늘 같은 차례로 둡니다. 탭 순서를 바꿀 때 뷰어의 DOM 이 옮겨지면 포커스와 스크롤 자리를 잃습니다.
  const panes = useMemo(() => tabs.toSorted((a, b) => (a.id < b.id ? -1 : 1)), [tabs]);
  useActiveTabFocus(tabs, activeTabId);

  return (
    <main className="document-area" aria-label="문서">
      {panes.map((tab) => (
        <DocPane
          key={tab.id}
          tab={tab}
          active={tab.id === activeTabId}
          covered={covered || movingTabs.has(tab.id)}
          initialView={initialViews[tab.id] ?? null}
          shared={shared}
          magnifier={magnifier && tab.id === activeTabId}
          labelledByTab={tabBarShown}
          renderPageOverlay={renderOverlay}
        />
      ))}
      {activeTabId === null ? <StartScreen /> : null}
      {/* 두 막대만 담는 층입니다. 문서 영역 폭에 따라 자리를 바꾸는 컨테이너 쿼리의 기준입니다(chrome.css 의 .document-bars). */}
      <div className="document-bars">
        <div className="document-bars__layout">
          <PropertiesBar />
          <SearchBar />
        </div>
      </div>
      {activeTab ? <OverviewHost tab={activeTab} /> : null}
      {activeTabId ? <ReadingProgress tabId={activeTabId} /> : null}
    </main>
  );
}

interface DocPaneProps {
  tab: DocTab;
  active: boolean;
  /** 쪽 개요가 덮고 있거나 다른 창으로 옮기는 중이면 true 입니다(inert). */
  covered: boolean;
  initialView: SavedView | null;
  shared: SharedViewerOptions;
  /** 돋보기를 켤지입니다(보이는 탭에만 true). */
  magnifier: boolean;
  /** 탭 줄이 보여 탭이 이 영역의 이름이 되면 true 입니다. 아니면 문서 이름을 직접 붙입니다. */
  labelledByTab: boolean;
  renderPageOverlay: DocumentAreaProps['renderPageOverlay'];
}

/**
 * 탭 하나의 뷰어 영역입니다. 다른 탭이 바뀔 때 숨은 뷰어가 다시 그려지지 않도록 memo 합니다.
 * 이 탭(책)의 보기 상태로 뷰어 옵션을 만들고, 값이 같으면 같은 객체를 넘깁니다.
 */
const DocPane = memo(function DocPane({
  tab,
  active,
  covered,
  initialView,
  shared,
  magnifier,
  labelledByTab,
  renderPageOverlay,
}: DocPaneProps) {
  const view = useDocView(tab.id);
  const split = useSplit(tab.id);
  const current = useActivePane(tab.id);
  const [width, setWidth] = useState(50);
  useLayoutEffect(() => {
    if (!split) setWidth(50);
  }, [split]);
  const options = useMemo<ViewerOptions>(
    () => ({
      ...shared,
      spreadCoverAlone: view.coverAlone,
      viewRotation: view.viewRotation,
      cropInsets: view.cropInsets,
      magnifier,
    }),
    [shared, view.coverAlone, view.viewRotation, view.cropInsets, magnifier],
  );
  const tabId = tab.id;
  const onLinkActivate = useCallback((link: PageLink) => activateLink(tabId, link), [tabId]);

  const referenceOptions = useMemo(() => ({ ...options, dragToPan: true }), [options]);

  /** 머리줄과 손 도구를 누른 경우에도 이전 화면에 키보드 포커스가 남지 않도록 합니다. */
  const activate = (pane: ViewerPane) => {
    if (getActivePane(tabId) === pane) return;
    setActivePane(tabId, pane);
    getViewer(tabId, pane)?.focus();
  };

  /** 두 화면에서 같은 문서 세션과 쪽 배치, 주석 데이터를 사용합니다. */
  const column = (pane: ViewerPane) => (
    <div
      key={pane}
      className="doc-column"
      data-active={split && current === pane ? '' : undefined}
      onPointerDownCapture={() => activate(pane)}
      onFocusCapture={() => setActivePane(tabId, pane)}
    >
      {split ? (
        <div className="doc-column__title">
          <span>{pane === 'primary' ? '기본 화면' : '참고 화면'}</span>
          {pane === 'reference' ? (
            <button
              type="button"
              className="tool-button"
              aria-label="참고 화면 닫기"
              data-tooltip="참고 화면 닫기"
              onClick={() => {
                closeSplit(tabId);
                getViewer(tabId, 'primary')?.focus();
              }}
            >
              <CloseIcon width={14} height={14} />
            </button>
          ) : null}
        </div>
      ) : null}
      <Viewer
        key={pane}
        pane={pane}
        tab={tab}
        initialView={initialView}
        layoutMode={view.layoutMode}
        options={pane === 'primary' ? options : referenceOptions}
        renderPageOverlay={renderPageOverlay}
        onLinkActivate={onLinkActivate}
      />
    </div>
  );

  return (
    <section
      role={labelledByTab ? 'tabpanel' : undefined}
      id={docPanelDomId(tab.id)}
      aria-labelledby={labelledByTab ? docTabDomId(tab.id) : undefined}
      aria-label={labelledByTab ? undefined : tab.title}
      tabIndex={-1}
      hidden={!active}
      inert={covered}
      className="doc-pane"
      style={split ? { gridTemplateColumns: `minmax(0, ${width}fr) 7px minmax(0, ${100 - width}fr)` } : undefined}
    >
      {column('primary')}
      {split ? <SplitDivider width={width} onChange={setWidth} /> : null}
      {split ? column('reference') : null}
      <ViewAutosave tabId={tab.id} />
    </section>
  );
});

/** 두 화면 모두 문서 영역의 4분의 1 이상 남깁니다. */
function clampWidth(width: number): number {
  return Math.max(25, Math.min(75, width));
}

/** 사이드바 구분선과 같은 키보드 규칙으로 기본 화면의 너비를 조절합니다. */
function SplitDivider({ width, onChange }: { width: number; onChange: (width: number) => void }) {
  return (
    <div
      className="doc-divider"
      role="separator"
      aria-label="기본 화면 너비"
      aria-orientation="vertical"
      aria-valuenow={Math.round(width)}
      aria-valuetext={`${Math.round(width)}%`}
      aria-valuemin={25}
      aria-valuemax={75}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const divider = event.currentTarget;
        if (!divider.hasPointerCapture(event.pointerId)) return;
        const bounds = divider.parentElement?.getBoundingClientRect();
        if (!bounds || bounds.width <= divider.offsetWidth) return;
        const left = event.clientX - bounds.left - divider.offsetWidth / 2;
        onChange(clampWidth(100 * left / (bounds.width - divider.offsetWidth)));
      }}
      onDoubleClick={() => onChange(50)}
      onKeyDown={(event) => {
        if (!enteredByKeyboard(event.currentTarget)) return;
        const next = { ArrowLeft: width - 5, ArrowRight: width + 5, Home: 25, End: 75 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        onChange(clampWidth(next));
      }}
    />
  );
}

/**
 * 활성 탭이 바뀌면 그 탭의 문서로 포커스를 돌려줍니다. 뷰어는 같은 커밋에서 붙으므로(자식 effect 가 먼저) 핸들이 준비돼 있습니다.
 * - 새로 연 탭: 키보드로 들어간 단추에 있어도 문서로 보냅니다(글자 입력란·대화상자·메뉴에 있으면 둠).
 * - 탭 전환·닫기 뒤 새 활성 탭: 포커스가 갈 곳 없는 자리(body, 포인터로 누른 탭)일 때만 보냅니다.
 *   탭 막대를 키보드로 다루는 중이면(Enter 로 전환, Delete 로 닫기) 탭 막대에 둡니다.
 */
function useActiveTabFocus(tabs: readonly DocTab[], activeTabId: string | null): void {
  const seen = useRef<{ ids: ReadonlySet<string>; active: string | null }>({ ids: new Set(), active: null });
  useEffect(() => {
    const previous = seen.current;
    seen.current = { ids: new Set(tabs.map((tab) => tab.id)), active: activeTabId };
    if (!activeTabId || activeTabId === previous.active) return;
    returnFocusToDocument(activeTabId, { evenFromKeyboard: !previous.ids.has(activeTabId) });
  }, [tabs, activeTabId]);
}

/** 쪽·배율이 바뀌면 보기 위치 저장을 예약합니다(디바운스). 처음 복원된 상태는 저장하지 않습니다. */
function ViewAutosave({ tabId }: { tabId: string }) {
  const state = useViewerState(tabId, 'primary');
  const page = state?.page;
  const zoom = state?.zoom;
  const zoomMode = state?.zoomMode;
  const seen = useRef(false);

  useEffect(() => {
    if (page === undefined) return;
    if (!seen.current) {
      seen.current = true;
      return;
    }
    useDocsStore.getState().scheduleViewSave(tabId);
  }, [tabId, page, zoom, zoomMode]);

  return null;
}
