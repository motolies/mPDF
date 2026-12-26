// 열린 문서 탭 막대입니다.
// - 마우스로 탭을 누르면 전환하고 포커스를 그 문서로 돌려줍니다. 키보드로는 Ctrl+Tab·Ctrl+Shift+Tab 이나 Mod+Shift+]·[ 로 전환합니다.
// - 탭 줄은 Tab 에 멈추지 않고(탭·닫기 단추 모두 tabindex=-1), 화살표로 탭 사이를 옮기지 않습니다.
//   화살표·Home/End 는 어디서나 쪽을 넘깁니다(스펙 5.3 화면 조작 원칙, `nav-keys.ts`).
// - Delete/Backspace(포커스가 있는 탭), 가운데 클릭, 닫기 버튼, Cmd/Ctrl+W 로 닫습니다.
// - 탭이 많으면 가로로 스크롤하고, 비활성 탭은 줄어들며 긴 이름은 말줄임합니다.
// - 우클릭하면 그 자리에 탭 메뉴(새 창으로 분리, 다른 창으로 옮기기, 탭 닫기)를 띄웁니다.
// - 다른 창과 주고받는 중인 탭은 흐리게 하고 누르거나 닫을 수 없습니다.
// - macOS 에서는 탭을 끌어 순서를 바꾸고, 창 밖이나 다른 창에 놓아 분리하거나 옮깁니다(`tab-drag.ts`).
// - 설정의 탭 줄이 '자동'이면 탭이 하나일 때 그리지 않습니다(문서 이름과 저장 안 됨 표시는 창 제목이 대신함).
import { memo, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';

import { getBackend, type WindowInfo } from '../ipc';
import { useDocsStore, useSettingsStore, type AppearanceSettings, type DocTab } from '../store';
import { focusDocumentAfterPointer, returnFocusToDocument } from './focus-document';
import { docTabDomId } from './ids';
import { CloseIcon } from './icons';
import { MenuPopover } from './MenuButton';
import { formatCombo } from './shortcuts';
import { useTabDrag } from './tab-drag';
import { tabMenuEntries } from './window-entries';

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

/** 우클릭한 탭과 메뉴를 띄울 자리입니다. */
interface TabMenuTarget {
  tabId: string;
  x: number;
  y: number;
  windows: readonly WindowInfo[];
}

/**
 * 누른 단추를 뗄 때까지 기다립니다. macOS 는 누르는 순간 우클릭 이벤트가 오므로, 바로 메뉴를 띄우면 뗄 때의
 * '메뉴 밖을 누름' 판정이 메뉴를 닫습니다. `pressed` 가 아니면(키보드로 연 경우 등) 기다리지 않습니다.
 */
export function whenPointerReleased(pressed: boolean, target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): Promise<void> {
  if (!pressed) return Promise.resolve();
  return new Promise((resolve) => {
    const release = () => {
      target.removeEventListener('pointerup', release, true);
      target.removeEventListener('pointercancel', release, true);
      // 떼는 이벤트의 판정이 모두 끝난 다음에 엽니다.
      setTimeout(resolve, 0);
    };
    target.addEventListener('pointerup', release, true);
    target.addEventListener('pointercancel', release, true);
  });
}

/** 포인터 단추가 지금 눌려 있는지 따라갑니다. 떼는 이벤트가 오는 즉시 풀립니다. */
function usePointerPressed() {
  const pressed = useRef(false);
  useEffect(() => {
    const down = () => void (pressed.current = true);
    const up = () => void (pressed.current = false);
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    // 끌기가 시작되면 뗄 때 포인터 이벤트가 오지 않을 수 있습니다.
    window.addEventListener('dragend', up, true);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('dragend', up, true);
    };
  }, []);
  return pressed;
}

/** 다른 창 목록을 받습니다. 받지 못하면 옮길 창이 없는 것으로 봅니다. */
async function readWindows(): Promise<readonly WindowInfo[]> {
  try {
    return await getBackend().listWindows();
  } catch (error) {
    console.warn('창 목록을 받지 못했습니다', error);
    return [];
  }
}

/** 탭 우클릭 메뉴입니다. 포인터 자리에 크기 없는 기준점을 두고 그 아래에 메뉴를 띄웁니다. */
function TabMenu({ target, onClose }: { target: TabMenuTarget; onClose: (target: TabMenuTarget) => void }) {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tabCount = useDocsStore((state) => state.tabs.length);

  // 다른 탭에서 다시 우클릭하면 새 자리에 다시 띄웁니다.
  useEffect(() => {
    const menu = menuRef.current;
    menu?.showPopover();
    return () => menu?.hidePopover();
  }, [target]);

  return (
    <>
      <span ref={anchorRef} aria-hidden="true" style={{ position: 'fixed', left: target.x, top: target.y }} />
      <MenuPopover
        id={menuId}
        menuRef={menuRef}
        triggerRef={anchorRef}
        label="탭 메뉴"
        entries={tabMenuEntries(target.tabId, { supported: getBackend().supportsWindows(), tabCount, windows: target.windows })}
        onOpenChange={(open) => {
          if (!open) onClose(target);
        }}
      />
    </>
  );
}

/** 문서 탭 막대입니다. 보일 때가 아니면(`tabBarShown`) 그리지 않습니다. */
export function TabBar() {
  const tabs = useDocsStore((state) => state.tabs);
  const activeTabId = useDocsStore((state) => state.activeTabId);
  const shown = useTabBarShown();
  const listRef = useRef<HTMLDivElement>(null);
  const movingTabs = useDocsStore((state) => state.movingTabs);
  const [menu, setMenu] = useState<TabMenuTarget | null>(null);
  const pressed = usePointerPressed();
  const { enabled: draggable, drag, handlers } = useTabDrag(listRef);
  /** 닫힌 메뉴를 치웁니다. 그사이 다른 탭의 메뉴를 띄웠으면(늦게 온 닫힘) 그대로 둡니다. */
  const closeMenu = useCallback((closed: TabMenuTarget) => {
    setMenu((current) => (current === closed ? null : current));
    returnFocusToDocument(useDocsStore.getState().activeTabId);
  }, []);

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

  /** 탭을 우클릭하면 메뉴를 띄웁니다. 키보드로 열어 자리가 없으면 탭 아래에 둡니다. 옮기는 중인 탭에는 띄우지 않습니다. */
  const onContextMenu = async (event: MouseEvent<HTMLDivElement>) => {
    const item = (event.target as Element).closest<HTMLElement>('.doc-tab');
    const tabId = item?.querySelector<HTMLElement>('[data-tab-id]')?.dataset.tabId;
    if (!item || !tabId || useDocsStore.getState().movingTabs.has(tabId)) return;
    event.preventDefault();
    const box = item.getBoundingClientRect();
    const byPointer = event.clientX !== 0 || event.clientY !== 0;
    const [x, y] = byPointer ? [event.clientX, event.clientY] : [box.left, box.bottom];
    const [windows] = await Promise.all([readWindows(), whenPointerReleased(pressed.current)]);
    // 기다리는 사이 탭이 닫혔으면 띄우지 않습니다.
    if (useDocsStore.getState().tabs.some((tab) => tab.id === tabId)) setMenu({ tabId, x, y, windows });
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
      <div
        ref={listRef}
        role="tablist"
        aria-label="열린 문서"
        className="tabbar__list"
        onKeyDown={onKeyDown}
        onContextMenu={(event) => void onContextMenu(event)}
        {...handlers}
      >
        {tabs.map((tab) => (
          <DocTabItem key={tab.id} tab={tab} active={tab.id === activeTabId} moving={movingTabs.has(tab.id)} draggable={draggable} dragging={drag?.tabId === tab.id} />
        ))}
      </div>
      {drag && drag.markerX !== null ? <div className="tabbar__drop-marker" aria-hidden="true" style={{ left: drag.markerX }} /> : null}
      {menu ? <TabMenu key={`${menu.tabId}:${menu.x}:${menu.y}`} target={menu} onClose={closeMenu} /> : null}
    </div>
  );
}

interface DocTabItemProps {
  tab: DocTab;
  active: boolean;
  /** 다른 창과 주고받는 중인지입니다. */
  moving?: boolean;
  /** 끌 수 있는 환경인지입니다. 옮기는 중인 탭은 그래도 끌리지 않습니다. */
  draggable?: boolean;
  /** 지금 끌고 있는 탭인지입니다. */
  dragging?: boolean;
}

/**
 * 탭 하나입니다. 다른 탭의 변경에 다시 그려지지 않도록 memo 합니다.
 * 탭과 닫기 단추는 Tab 에 멈추지 않습니다(tabindex=-1). -1 을 명시해 마우스로 누르면 WKWebView 에서도 포커스를 받습니다.
 */
export const DocTabItem = memo(function DocTabItem({ tab, active, moving = false, draggable = false, dragging = false }: DocTabItemProps) {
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
      data-moving={moving || undefined}
      data-dragging={dragging || undefined}
      draggable={(draggable && !moving) || undefined}
      onAuxClick={onAuxClick}
      onMouseDown={(event) => {
        // Windows 의 가운데 버튼 자동 스크롤을 막습니다. 우클릭(macOS 의 Control+클릭 포함)은 탭에 포커스를 주지 않아,
        // 메뉴가 닫힌 뒤 포커스가 보던 문서로 돌아가게 합니다(탭에 남으면 Delete 가 탭을 닫음).
        if (event.button !== 0 || event.ctrlKey) event.preventDefault();
      }}
    >
      <button
        type="button"
        role="tab"
        id={docTabDomId(tab.id)}
        data-tab-id={tab.id}
        aria-selected={active}
        aria-disabled={moving || undefined}
        aria-keyshortcuts="Delete"
        tabIndex={-1}
        className="doc-tab__label"
        data-tooltip={tab.doc.path}
        onClick={(event) => {
          if (moving) return;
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
        {moving ? <span className="visually-hidden">(다른 창으로 옮기는 중)</span> : null}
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
