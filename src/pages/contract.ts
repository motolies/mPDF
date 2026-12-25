// 쪽 개요·쪽 작업 화면(`src/pages`, M3 화면 트랙)이 크롬 트랙에 제공하는 것의 계약입니다.
// `src/pages/index.ts` 는 아래 항목을 이 타입대로 내보내야 합니다.
//   - `PageOverview`     : React 컴포넌트, props 는 `PageOverviewProps`
//   - `openSplitDialog`  : (tabId: string) => void      나누기 대화상자를 엽니다
//   - `openMergeDialog`  : () => void                   합치기 대화상자를 엽니다(열린 문서가 없어도 됨)
//   - `printDocument`    : (tabId: string) => Promise<void>   미저장 주석이 있으면 저장한 뒤 인쇄합니다
// 대화상자는 크롬의 `DialogHost`(`src/chrome/dialogs.ts`)를 씁니다.
import type { DocTab } from '../store/contract';

/**
 * 쪽 개요(격자)의 props 입니다. 크롬이 문서 영역 전체를 덮어 그립니다.
 * 쪽을 누르면 그 쪽으로 이동하고 닫으며(`onClose` 호출 전에 뷰어의 `goToPage` 를 부름),
 * 쪽 편집(순서 변경·삭제·회전)은 이 화면 안에서 모았다가 '적용' 으로 파일에 씁니다.
 * 적용하지 않은 편집이 있는 채로 닫으려 하면 이 화면이 버릴지 묻습니다.
 */
export interface PageOverviewProps {
  tab: DocTab;
  /** 개요를 닫아 달라는 요청입니다. 크롬이 `ui.overviewOpen` 을 끕니다. */
  onClose: () => void;
}

/**
 * 쪽 편집을 적용한 뒤의 쪽 대응입니다. `newIndexOf[옛 쪽]` 이 새 쪽 번호이고, 지워진 쪽은 -1 입니다.
 * 책갈피·마지막 보기 위치·검색 결과를 옮길 때 씁니다.
 */
export interface PageMapping {
  newIndexOf: readonly number[];
}
