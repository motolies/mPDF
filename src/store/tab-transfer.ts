// 탭 하나의 화면 상태를 다른 창에 넘길 묶음으로 만들고 푸는 곳입니다. 문서 세션(`docId`)은 닫지 않고 그대로 이어 씁니다.
// - 꺼내기: 스토어마다 자기 몫(`export…Tab`)을 JSON 으로 왕복할 수 있는 값으로 내줍니다.
// - 넣기: `useDocsStore.adoptTab` 이 탭을 목록에 넣기 직전에 `onTabAdopting` 으로 나눠 주고, 스토어는 받아 두었다가
//   탭이 생길 때 백엔드에서 읽는 대신 씁니다.
// 묶음을 주고받는 순서와 실패 처리는 화면 쪽(`src/chrome/tab-transfer.ts`)이 맡습니다.
import type { DocumentInfo, PageSize, SavedView } from '../ipc';
import { exportAnnotTab, isAnnotTabSettled, useAnnotStore, type AnnotTabSnapshot } from './annots';
import { exportBookmarkTab, type BookmarkTabSnapshot } from './bookmarks';
import { exportDocStateTab, isDocStateSettled, settleDocState, type DocStateTabSnapshot } from './doc-state';
import { exportDocViewTab, settleDocView, type DocViewTabSnapshot } from './doc-view';
import { defaultInitialView, dirtySourcesOf, readViewerView, useDocsStore, type DirtySource } from './docs';
import { exportNavTab, type NavTabSnapshot } from './nav-history';

/** 스토어별 탭 상태입니다. */
export interface TabStoreSnapshots {
  annots: AnnotTabSnapshot;
  bookmarks: BookmarkTabSnapshot;
  docState: DocStateTabSnapshot;
  docView: DocViewTabSnapshot;
  navHistory: NavTabSnapshot;
}

/** 다른 창에 넘기는 탭 하나입니다. 두 창은 같은 앱의 같은 화면이므로 모양이 바뀌어도 옮겨 주는 처리는 두지 않습니다. */
export interface TabTransfer {
  version: 1;
  doc: DocumentInfo;
  title: string;
  pageSizes: PageSize[];
  /** 뷰어의 지금 자리입니다. 받는 창이 같은 쪽·배율로 엽니다. */
  view: SavedView;
  dirtySources: DirtySource[];
  /** 받은 창에서 바로 보일지입니다. 창을 합칠 때는 받는 창이 보던 문서를 그대로 둡니다. */
  activate: boolean;
  stores: TabStoreSnapshots;
}

/**
 * 탭의 전송·저장이 끝나기를 기다립니다. 주석 변경을 코어가 받지 못했으면 false 입니다.
 * 기다리는 사이 또 바뀔 수 있으므로, 넘기기 직전에 `isTabSettled` 로 다시 봅니다.
 */
export async function settleTab(tabId: string): Promise<boolean> {
  if (!(await useAnnotStore.getState().settleTab(tabId))) return false;
  await settleDocState(tabId);
  await settleDocView(tabId);
  return true;
}

/** 지금 이 순간 탭의 상태를 꺼내도 되는지 봅니다(보내는 중·저장 중·편집 중인 것이 없음). */
export function isTabSettled(tabId: string): boolean {
  return isAnnotTabSettled(tabId) && isDocStateSettled(tabId);
}

/** 탭의 상태를 묶습니다. 탭이 없거나 처음 읽기가 끝나지 않았으면 null 입니다. */
export function exportTab(tabId: string, activate: boolean): TabTransfer | null {
  const { tabs, initialViews } = useDocsStore.getState();
  const tab = tabs.find((item) => item.id === tabId);
  const annots = exportAnnotTab(tabId);
  const bookmarks = exportBookmarkTab(tabId);
  const docState = exportDocStateTab(tabId);
  const docView = exportDocViewTab(tabId);
  if (!tab || !annots || !bookmarks || !docState || !docView) return null;
  return {
    version: 1,
    doc: tab.doc,
    title: tab.title,
    pageSizes: tab.pageSizes,
    view: readViewerView(tabId) ?? initialViews[tabId] ?? defaultInitialView('fit-width'),
    dirtySources: dirtySourcesOf(tabId),
    activate,
    stores: { annots, bookmarks, docState, docView, navHistory: exportNavTab(tabId) },
  };
}

/** 받은 JSON 을 풉니다. 이 화면이 아는 모양이 아니면 던집니다. */
export function parseTabTransfer(payload: string): TabTransfer {
  const value = JSON.parse(payload) as Partial<TabTransfer> | null;
  if (value?.version !== 1 || !value.doc || !value.stores) throw new Error('넘겨받은 탭의 형식을 알 수 없습니다');
  return value as TabTransfer;
}
