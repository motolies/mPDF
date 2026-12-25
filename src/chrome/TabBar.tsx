// 열린 문서 탭 막대입니다.
// - 마우스로 탭을 누르면 전환하고 포커스를 그 문서로 돌려줍니다. 키보드로는 Ctrl+Tab·Ctrl+Shift+Tab 이나 Mod+Shift+]·[ 로 전환합니다.
// - 탭 줄은 Tab 에 멈추지 않고(탭·닫기 단추 모두 tabindex=-1), 화살표로 탭 사이를 옮기지 않습니다.
//   화살표·Home/End 는 어디서나 쪽을 넘깁니다(스펙 5.3 화면 조작 원칙, `nav-keys.ts`).
// - Delete/Backspace(포커스가 있는 탭), 가운데 클릭, 닫기 버튼, Cmd/Ctrl+W 로 닫습니다.
// - 탭이 많으면 가로로 스크롤하고, 비활성 탭은 줄어들며 긴 이름은 말줄임합니다.
// - 설정의 탭 줄이 '자동'이면 탭이 하나일 때 그리지 않습니다(문서 이름과 저장 안 됨 표시는 창 제목이 대신함).
import { memo, useEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react';

import { useDocsStore, useSettingsStore, type AppearanceSettings, type DocTab } from '../store';
import { focusDocumentAfterPointer } from './focus-document';
import { docTabDomId } from './ids';
import { CloseIcon } from './icons';
import { formatCombo } from './shortcuts';

/** 포커스가 있는 탭에서 그 탭을 닫는 키인지 확인합니다. 화살표·Home/End 는 탭 줄이 쓰지 않아 전역 쪽 넘김 키가 받습니다. */
export function isTabCloseKey(key: string): boolean {
  return key === 'Delete' || key === 'Backspace';
}

/** 탭 줄을 그릴지 정합니다. 열린 문서가 없으면 그리지 않고, '자동'이면 탭이 둘 이상일 때만 그립니다. */
export function tabBarShown(mode: AppearanceSettings['tabBar'], tabCount: number): boolean {
  if (tabCount === 0) return false;
  return mode === 'always' || tabCount > 1;
}

/** 탭 줄이 지금 보이는지 구독합니다. */
export function useTabBarShown(): boolean {
  const mode = useSettingsStore((state) => state.settings.appearance.tabBar);
  const count = useDocsStore((state) => state.tabs.length);
  return tabBarShown(mode, count);
}

/** 문서 탭 막대입니다. 보일 때가 아니면(`tabBarShown`) 그리지 않습니다. */
export function TabBar() {
  const tabs = useDocsStore((state) => state.tabs);
  const activeTabId = useDocsStore((state) => state.activeTabId);
  const shown = useTabBarShown();
  const listRef = useRef<HTMLDivElement>(null);

  // 활성 탭이 바뀌면 탭 막대만 스크롤해 보이게 합니다.
  useEffect(() => {
    const selected = listRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    selected?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId, tabs.length, shown]);

  if (!shown) return null;

  /** 포커스가 있는 탭에서 Delete/Backspace 를 누르면 그 탭을 닫습니다. 그 밖의 키는 건드리지 않습니다. */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const tabId = (event.target as HTMLElement).dataset?.tabId;
    if (!tabId || !isTabCloseKey(event.key)) return;
    event.preventDefault();
    closeAndRefocus(tabId);
  };

  /** 탭을 닫고 새 활성 탭으로 포커스를 옮깁니다(키보드로 닫았을 때 포커스를 잃지 않도록). */
  const closeAndRefocus = (tabId: string) => {
    const refocus = () => {
      const nextActive = useDocsStore.getState().activeTabId;
      if (nextActive) document.getElementById(docTabDomId(nextActive))?.focus();
    };
    const closing = useDocsStore.getState().closeTab(tabId);
    // 닫기 전 확인 가드가 없으면 탭이 이미 빠졌으므로 다음 프레임에 옮기고, 있으면 확인이 끝난 뒤 옮깁니다.
    if (!useDocsStore.getState().tabs.some((tab) => tab.id === tabId)) requestAnimationFrame(refocus);
    else void closing.then((closed) => closed && refocus());
  };

  return (
    <div className="tabbar">
      <div ref={listRef} role="tablist" aria-label="열린 문서" className="tabbar__list" onKeyDown={onKeyDown}>
        {tabs.map((tab) => (
          <DocTabItem key={tab.id} tab={tab} active={tab.id === activeTabId} />
        ))}
      </div>
    </div>
  );
}

/**
 * 탭 하나입니다. 다른 탭의 변경에 다시 그려지지 않도록 memo 합니다.
 * 탭과 닫기 단추는 Tab 에 멈추지 않습니다(tabindex=-1). -1 을 명시해 마우스로 누르면 WKWebView 에서도 포커스를 받습니다.
 */
export const DocTabItem = memo(function DocTabItem({ tab, active }: { tab: DocTab; active: boolean }) {
  const activateTab = useDocsStore((state) => state.activateTab);
  const closeTab = useDocsStore((state) => state.closeTab);

  /** 가운데 버튼 클릭으로 닫습니다. */
  const onAuxClick = (event: MouseEvent) => {
    if (event.button === 1) {
      event.preventDefault();
      void closeTab(tab.id);
    }
  };

  return (
    <div
      role="presentation"
      className="doc-tab"
      data-active={active || undefined}
      onAuxClick={onAuxClick}
      onMouseDown={(event) => {
        // Windows 의 가운데 버튼 자동 스크롤을 막습니다.
        if (event.button === 1) event.preventDefault();
      }}
    >
      <button
        type="button"
        role="tab"
        id={docTabDomId(tab.id)}
        data-tab-id={tab.id}
        aria-selected={active}
        aria-keyshortcuts="Delete"
        tabIndex={-1}
        className="doc-tab__label"
        data-tooltip={tab.doc.path}
        onClick={(event) => {
          activateTab(tab.id);
          // 이미 활성인 탭을 눌러도 포커스가 탭에 남지 않게 문서로 돌려줍니다(키보드로 누르면 탭에 둠).
          focusDocumentAfterPointer(event, tab.id);
        }}
      >
        {tab.dirty ? (
          <span className="doc-tab__dirty" aria-hidden="true">
            ●
          </span>
        ) : null}
        <span className="doc-tab__title">{tab.title}</span>
        {tab.dirty ? <span className="visually-hidden">(저장 안 됨)</span> : null}
      </button>
      {/* 마우스용 닫기 버튼입니다. 키보드는 Cmd/Ctrl+W, 보조기기는 탭에서 Delete 를 씁니다. */}
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        className="doc-tab__close"
        data-tooltip={`탭 닫기 (${formatCombo('Mod+W')})`}
        onClick={() => void closeTab(tab.id)}
      >
        <CloseIcon />
      </button>
    </div>
  );
});
