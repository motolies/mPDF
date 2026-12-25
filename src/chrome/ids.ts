// 탭·패널 요소의 DOM id 규칙입니다. 탭 막대와 문서 영역이 같은 규칙으로 서로를 가리킵니다.

/** 문서 탭 버튼의 id 입니다. */
export function docTabDomId(tabId: string): string {
  return `doc-tab-${tabId}`;
}

/** 문서 탭 패널(뷰어를 감싼 영역)의 id 입니다. */
export function docPanelDomId(tabId: string): string {
  return `doc-panel-${tabId}`;
}

/** 사이드바 패널 탭 버튼의 id 입니다. */
export function sidebarTabDomId(panelId: string): string {
  return `sidebar-tab-${panelId}`;
}
