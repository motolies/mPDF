// 화면 트랙들이 공유하는 상태 타입의 계약입니다.
// 스토어 구현은 `src/store` (크롬 트랙)가 맡고, 뷰어·주석 트랙은 이 타입만 봅니다.
import type { DocumentInfo, PageInsets, PageSize, ViewRotation } from '../ipc';
import type { PageLayoutMode } from '../viewer/contract';

/** 열린 문서 탭 하나입니다. */
export interface DocTab {
  /** 탭 식별자입니다. 같은 파일을 두 번 열어도 서로 다릅니다. */
  id: string;
  doc: DocumentInfo;
  /** 탭에 표시할 이름(파일 이름)입니다. */
  title: string;
  /** 모든 쪽의 표시 크기입니다. 탭을 만들 때 한 번 받아 둡니다. */
  pageSizes: PageSize[];
  /** 저장하지 않은 변경(주석 또는 책갈피·책 쪽 번호 맞춤)이 있는지 여부입니다. */
  dirty: boolean;
}

/**
 * 여백 잘라 보기의 상태입니다.
 * - 'off': 꺼짐
 * - 'measuring': 켰고 표본 쪽을 재는 중(쓸 수 있는 결과가 아직 없어 자르지 않음)
 * - 'on': 켰고 잘라 보는 중
 * - 'none': 켰지만 잘라 낼 여백이 거의 없어 자르지 않음(`cropsNothing`)
 */
export type CropState = 'off' | 'measuring' | 'on' | 'none';

/**
 * 한 탭(문서)에 지금 적용된 보기 상태입니다. 책(파일)별로 기억한 값(`DocSettings`)이 있으면 그것,
 * 없으면 설정의 기본값입니다. 보기 회전만 기억하지 않고 탭을 닫으면 사라집니다.
 */
export interface DocView {
  layoutMode: PageLayoutMode;
  /** 두 쪽 보기에서 첫 쪽(표지)을 혼자 둘지 여부입니다. */
  coverAlone: boolean;
  /** 여백 잘라 보기를 켰는지 여부입니다(책에 정한 값, 없으면 설정의 기본값). */
  cropMargins: boolean;
  /** 여백 잘라 보기의 지금 상태입니다. 도구 막대 단추와 안내 알림이 씁니다. */
  cropState: CropState;
  /**
   * 뷰어에 넘길 쪽별 잘라 내기 값입니다(`ViewerOptions.cropInsets`).
   * 여백 잘라 보기가 꺼져 있거나 아직 계산하지 못했으면 null 입니다.
   */
  cropInsets: ReadonlyArray<PageInsets | null> | null;
  /** 보기 회전입니다(파일은 바꾸지 않음). */
  viewRotation: ViewRotation;
  /** 책의 1쪽에 해당하는 PDF 쪽 번호(0부터)입니다. 맞추지 않았으면 null 입니다. */
  bookPageStart: number | null;
}

/**
 * 탭별 보기 상태 스토어의 상태와 동작입니다(`src/store/doc-view.ts`, 크롬 트랙이 구현).
 * 값을 바꾸면 그 탭의 책 설정으로 기억합니다(보기 회전 제외, 책 쪽 번호 맞춤은 저장할 때 PDF에 기록). 탭이 닫히면 그 탭의 상태를 지웁니다.
 * 화면은 `useDocView(tabId)` 훅으로, 훅 밖에서는 `docViewOf(tabId)` 로 읽습니다.
 */
export interface DocViewStore {
  /** 쪽 배치를 바꿉니다. 배율 규칙(연속은 폭 맞춤, 한 쪽·두 쪽은 쪽 맞춤)은 부르는 쪽이 따로 적용합니다. */
  setLayoutMode(tabId: string, mode: PageLayoutMode): void;
  setCoverAlone(tabId: string, on: boolean): void;
  /** 여백 잘라 보기를 켜거나 끕니다. 켜면 내용 상자 계산을 시작하고, 끝나는 대로 `cropInsets` 가 채워집니다. */
  setCropMargins(tabId: string, on: boolean): void;
  /**
   * 그 쪽의 주석이 잘라 낼 범위에 걸치는지 알립니다(`src/chrome/CropGuard.tsx`). 걸치는 쪽은 자르지 않습니다.
   * 값이 바뀌지 않으면 아무 일도 하지 않고, 보이는 값이 그대로면 `cropInsets` 도 같은 배열로 둡니다.
   * 탭이 닫히면 함께 지우고, 쪽 편집 뒤에는 쪽 번호가 달라지므로 비웁니다.
   */
  setCropGuard(tabId: string, page: number, on: boolean): void;
  /** 보기를 시계 방향(90) 또는 반시계 방향(-90)으로 돌립니다. */
  rotateView(tabId: string, by: 90 | -90): void;
  /** 책 쪽 번호 맞춤을 정하거나(쪽 번호) 풉니다(null). */
  setBookPageStart(tabId: string, start: number | null): void;
}
