// 쪽 개요·쪽 작업 화면의 진입점입니다. 계약은 `contract.ts` 를 따릅니다.
// - PageOverview      : 문서 영역을 덮는 쪽 격자(쪽 편집 포함)
// - openSplitDialog   : 나누기 대화상자
// - openMergeDialog   : 합치기 대화상자
// - printDocument     : 인쇄(미저장 주석이 있으면 저장할지 물음)
// - PagesDialogHost   : 위 대화상자와 쪽 작업 확인을 띄우는 자리. 크롬이 `DialogHost` 옆에 한 번 마운트합니다.
import { printDocumentFlow } from './actions';
import { showMergeDialog, showSplitDialog } from './dialogs';

export type { PageMapping, PageOverviewProps } from './contract';
export { PageOverview } from './PageOverview';
export { PagesDialogHost } from './PagesDialogHost';
export { hasPendingEdits } from './pages-store';

/** 나누기 대화상자를 엽니다. */
export function openSplitDialog(tabId: string): void {
  showSplitDialog(tabId);
}

/** 합치기 대화상자를 엽니다(열린 문서가 없어도 됨). 활성 탭의 문서를 처음 목록에 넣습니다. */
export function openMergeDialog(): void {
  showMergeDialog();
}

/** 미저장 주석이 있으면 저장할지 물은 뒤 인쇄합니다. 실패하면 알림을 띄웁니다. */
export async function printDocument(tabId: string): Promise<void> {
  await printDocumentFlow(tabId);
}
