// 뷰어(`src/viewer`)가 바깥(크롬·주석 트랙)에 제공하는 것의 계약입니다.
// `src/viewer/index.ts` 는 아래 세 가지를 이 타입대로 내보내야 합니다.
//   - `Viewer`         : React 컴포넌트, props 는 `ViewerProps`
//   - `useViewerState` : (tabId: string, pane?: ViewerPane) => ViewerState | null   (값이 바뀌면 다시 그리는 훅)
//   - `getViewer`      : (tabId: string, pane?: ViewerPane) => ViewerHandle | null  (명령을 내리는 핸들)
import type { ReactNode } from 'react';

import type { PageInfo, PageInsets, PageLink, PdfRect, SavedView, SearchHit, ViewRotation, ZoomMode } from '../ipc';
import type { DocTab } from '../store/contract';
import type { ViewerPane } from './panes';

/**
 * 쪽 배치 방식입니다.
 * - 'continuous': 세로로 이어 붙인 연속 스크롤(기본).
 * - 'single': 한 번에 한 쪽만 보여 주고 좌우로 넘깁니다(가로 쓸어 넘기기, ←/→, PageUp/PageDown, 스페이스).
 *   쪽이 화면보다 크면(확대) 쪽 안에서 스크롤하고, 가장자리에서 더 밀면 이웃 쪽으로 넘어갑니다.
 * - 'spread': 책처럼 좌우 두 쪽을 나란히 보여 주고 한 번에 두 쪽씩 넘깁니다. 넘김 방식은 'single' 과 같습니다.
 *   `ViewerOptions.spreadCoverAlone` 이 true 면 첫 쪽(표지)만 혼자 두고 2·3쪽부터 짝을 짓습니다.
 *   쪽 수가 맞지 않아 남는 마지막 쪽은 혼자 보입니다. 맞춤 배율은 펼친 두 쪽 전체를 기준으로 계산합니다.
 *   혼자인 쪽은 가운데가 아니라 책에서의 자리에 놓습니다: 표지는 오른쪽 칸, 끝에 남는 쪽은 왼쪽 칸입니다
 *   (빈 짝이 옆에 있는 펼침으로 다루므로 다른 펼침과 쪽 위치·배율이 같습니다).
 */
export type PageLayoutMode = 'continuous' | 'single' | 'spread';

/** 종이색(쪽 그림에 씌우는 색 필터)입니다. 'night' 는 밝기를 뒤집어 어두운 바탕에 밝은 글자로 보여 줍니다. */
export type PaperTone = 'none' | 'sepia' | 'night';

/** 한 쪽씩·두 쪽 보기에서 쓸어 넘기는 민감도입니다. 'high' 일수록 덜 밀어도 넘어갑니다. */
export type TurnSensitivity = 'low' | 'normal' | 'high';

/**
 * 뷰어 동작 옵션입니다(설정 화면의 값). 빠진 값은 기본값을 씁니다.
 * 값이 바뀌면 다시 마운트하지 않고 바로 반영합니다.
 */
export interface ViewerOptions {
  /** 종이색입니다. 기본 'none'. 주석 오버레이에는 씌우지 않고 쪽 그림(타일·미리보기)에만 씌웁니다. */
  paperTone?: PaperTone;
  /** 넘김 민감도입니다. 기본 'normal'. */
  turnSensitivity?: TurnSensitivity;
  /** 넘김 전환(미끄러짐)을 쓸지 여부입니다. 기본 true. 시스템의 '동작 줄이기' 가 켜져 있으면 값과 무관하게 끕니다. */
  pageTurnAnimation?: boolean;
  /** 확대를 멈췄을 때 맞춤 배율에 붙일지 여부입니다. 기본 true. */
  snapToFit?: boolean;
  /** 'spread' 에서 첫 쪽을 혼자 둘지 여부입니다. 기본 true. */
  spreadCoverAlone?: boolean;
  /**
   * 마우스로 끌어 화면을 옮길지 여부입니다(손 도구). 기본 false.
   * 켜면 문서 영역(쪽과 쪽 밖 여백)에서 왼쪽 버튼으로 끌 때 스크롤 위치를 옮기고 커서를 grab/grabbing 으로 바꿉니다.
   * 끌어서 쪽을 넘기지는 않습니다. 주석 오버레이는 이때 포인터를 받지 않아야 합니다(`pointer-events: none`).
   */
  dragToPan?: boolean;
  /**
   * 보기 회전입니다(시계 방향, 파일은 바꾸지 않음). 기본 0.
   * 쪽 그림·배치·검색 강조·링크·주석 오버레이가 함께 돕니다. 썸네일과 쪽 개요에는 적용하지 않습니다.
   * 값이 바뀌면 지금 쪽을 유지한 채 배치를 새로 만들고 맞춤 배율을 다시 계산합니다.
   */
  viewRotation?: ViewRotation;
  /**
   * 여백 잘라 보기입니다. 쪽 번호(0부터)로 찾는 배열이며, 원소가 null 인 쪽과 배열에 없는 쪽은 자르지 않습니다.
   * 값은 보기 회전을 적용하기 전의 쪽 기준이며, 뷰어가 보기 회전에 맞춰 돌려 씁니다.
   * 배치와 맞춤 배율은 잘린 크기로 계산하고, 잘린 바깥은 보이지 않을 뿐 좌표는 그대로입니다
   * (주석·검색 강조·링크의 위치가 변하지 않음). null 이나 생략이면 자르지 않습니다.
   * 배열 정체성이 바뀌면 화면 위치를 유지한 채 배치를 새로 만듭니다.
   */
  cropInsets?: ReadonlyArray<PageInsets | null> | null;
  /**
   * 돋보기입니다. 기본 false. 켜면 포인터 주변을 현재 배율의 2배로 그린 창이 포인터를 따라다닙니다.
   * 쪽 그림만 보이고 주석 오버레이는 들어가지 않습니다. 종이색은 쪽과 같게 씌웁니다.
   */
  magnifier?: boolean;
}

/** `ViewerHandle.navigateByKey` 가 받는 탐색 키입니다(`KeyboardEvent.key` 값, Space 는 `' '`). */
export type NavKey =
  | 'ArrowLeft'
  | 'ArrowRight'
  | 'ArrowUp'
  | 'ArrowDown'
  | 'PageUp'
  | 'PageDown'
  | 'Home'
  | 'End'
  | ' ';

/** `Viewer` 컴포넌트의 props 입니다. */
export interface ViewerProps {
  /** 참고 화면은 같은 세션의 기본 화면과 별도로 탐색합니다. */
  pane?: ViewerPane;
  tab: DocTab;
  /**
   * 처음 열 때 복원할 보기 상태입니다. 없으면 첫 쪽, 폭 맞춤입니다.
   * 처음 마운트할 때 한 번만 읽습니다. 나중에 값을 바꿔도 반영되지 않으므로 탭을 만들기 전에 준비해야 합니다.
   */
  initialView?: SavedView | null;
  /**
   * 쪽 배치 방식입니다. 생략하면 'continuous' 입니다. 값이 바뀌면 현재 쪽을 유지한 채 배치를 바꿉니다.
   * 'single' 로 바뀔 때 확대 방식이 'fit-width' 였다면 그대로 두고, 화면이 바꾸고 싶으면 `setZoomMode` 를 부릅니다.
   */
  layoutMode?: PageLayoutMode;
  /** 뷰어 동작 옵션입니다. 생략하면 모두 기본값입니다. */
  options?: ViewerOptions;
  /**
   * 쪽 위에 겹쳐 그릴 내용을 만드는 함수입니다(M2 주석 오버레이가 사용).
   * DOM 에 올려 둔 쪽(화면과 그 위아래 한 화면 분량)에 대해 불립니다.
   * 스크롤할 때 주석이 늦게 나타나지 않도록 엄밀히 보이는 범위보다 넓습니다.
   */
  renderPageOverlay?: (context: PageOverlayContext) => ReactNode;
  /**
   * 사용자가 쪽 안의 링크를 눌렀을 때 불립니다. 뷰어는 보이는 쪽의 링크를 `Backend.pageLinks` 로 받아
   * 누를 수 있는 층을 그리기만 하고, 이동(쪽 링크)이나 열기(바깥 주소)는 화면이 합니다.
   * 주석 오버레이가 포인터를 받지 않을 때(손 도구)만 눌립니다. 끌어서 화면을 옮긴 경우에는 불리지 않습니다.
   * 생략하면 링크 층을 그리지 않습니다.
   */
  onLinkActivate?: (link: PageLink, page: number) => void;
}

/** 쪽 오버레이를 그릴 때 필요한 정보입니다. */
export interface PageOverlayContext {
  /** 생략하면 기본 화면입니다. 참고 화면은 읽기 전용입니다. */
  pane?: ViewerPane;
  tab: DocTab;
  page: number;
  /**
   * 회전·상자 정보입니다. 아직 받지 못했으면 null 입니다.
   * 보기 회전이 있으면 `rotation` 과 `size` 는 그것을 더한 값입니다(나머지 필드는 파일 값 그대로).
   * 오버레이는 이 값을 `src/lib/coords.ts` 에 그대로 넘기면 됩니다.
   */
  pageInfo: PageInfo | null;
  /** 현재 배율입니다(1 = 1pt 가 1 CSS 픽셀). */
  scale: number;
  /**
   * 쪽 전체가 화면에서 차지하는 크기(CSS 픽셀)입니다. 오버레이는 이 크기의 상자를 꽉 채웁니다.
   * 여백 잘라 보기가 켜져 있어도 잘리기 전 쪽 전체의 크기이며, 잘린 바깥은 뷰어가 가립니다.
   */
  widthPx: number;
  heightPx: number;
  /**
   * 지금 적용된 보기 회전입니다. `Backend.copyImage`·`recognizeText` 에 넘기는 `RegionRequest.rotate` 로 씁니다
   * (오버레이의 CSS 픽셀 사각형에 `요청 scale / scale` 을 곱하면 요청의 장치 픽셀 사각형이 됩니다).
   */
  viewRotation: ViewRotation;
}

/** 뷰어의 현재 상태입니다. */
export interface ViewerState {
  /**
   * 화면 가운데에 가장 가까운 쪽(0부터)입니다.
   * 단 `goToPage` 직후에는 사용자가 스크롤하기 전까지 요청한 쪽을 그대로 보고합니다.
   * 두 쪽 보기('spread')에서는 펼침의 왼쪽 쪽이 기본이고, `goToPage` 로 요청했거나 사용자가 누른 쪽이
   * 그 펼침 안에 있으면 그 쪽입니다. 쪽을 넘기면 다시 왼쪽 쪽으로 돌아갑니다.
   */
  page: number;
  pageCount: number;
  /** 현재 배율입니다(1 = 100%). 맞춤 모드에서도 실제 적용된 값이 들어갑니다. */
  zoom: number;
  zoomMode: ZoomMode;
  /** 지금 적용된 쪽 배치 방식입니다. */
  layoutMode: PageLayoutMode;
}

/** 뷰어에 명령을 내리는 핸들입니다. */
export interface ViewerHandle {
  /** 쪽으로 이동합니다. `rect` 를 주면 그 영역이 보이도록 맞춥니다. */
  goToPage(page: number, rect?: PdfRect): void;
  /** 다음 쪽으로 넘깁니다('spread' 에서는 다음 펼침). 마지막이면 아무 일도 하지 않습니다. 모든 배치 방식에서 동작합니다. */
  nextPage(): void;
  /** 이전 쪽으로 넘깁니다. 첫 쪽이면 아무 일도 하지 않습니다. */
  prevPage(): void;
  /**
   * 탐색 키 하나를 처리합니다. 문서 영역에 포커스가 있을 때 뷰어가 직접 하는 일과 같습니다.
   * 화면(전역 단축키)이 포커스 위치와 무관하게 쪽을 넘기려고 부릅니다.
   *   - 한 쪽·두 쪽 보기: ←/→ 넘김, ↑/↓ 는 한 줄씩·PageUp/PageDown·Space 는 한 화면씩 가다가 끝에서 넘김
   *     (위로 넘기면 이전 쪽의 아래 끝에서 시작), Home/End 첫·끝 쪽
   *   - 연속 보기: ↑/↓ 한 줄, PageUp/PageDown·Space 한 화면, Home/End 맨 위·맨 아래.
   *     ←/→ 는 가로로 스크롤할 것이 있으면 가로 스크롤, 없으면 이전·다음 쪽으로 이동합니다.
   * `shift` 는 Space 의 방향을 뒤집습니다. 처리했으면 true 를 돌려주며, 그때 호출자가 기본 동작을 막습니다.
   */
  navigateByKey(key: NavKey, shift?: boolean): boolean;
  /** 문서 영역에 키보드 포커스를 줍니다. 스크롤 위치는 바꾸지 않고, 마우스 조작 뒤라면 포커스 테두리를 그리지 않습니다. */
  focus(): void;
  /** 배율을 직접 지정합니다(모드는 'custom' 이 됩니다). */
  setZoom(zoom: number): void;
  setZoomMode(mode: Exclude<ZoomMode, 'custom'>): void;
  zoomIn(): void;
  zoomOut(): void;
  /** 지금 보기 상태를 저장용 값으로 돌려줍니다. */
  getSavedView(): SavedView;
  /**
   * `getSavedView` 로 받은 보기 상태(쪽, 쪽 안 위치, 배율)로 되돌립니다. 이동 기록(뒤로·앞으로)이 씁니다.
   * 쪽 수가 줄어 없는 쪽이면 마지막 쪽으로 갑니다.
   */
  restoreView(view: SavedView): void;
  /**
   * 검색 결과 강조를 설정합니다. `activeIndex` 는 현재 선택한 결과입니다.
   * 강조만 하고 스크롤하지 않습니다. 이동하려면 `goToPage(hit.page, hit.rects[0])` 을 함께 부릅니다.
   */
  setSearchHits(hits: SearchHit[], activeIndex: number | null): void;
  /**
   * 한 쪽(또는 전체)의 타일을 버리고 다시 그립니다(주석 변경 후 사용).
   * 쪽 편집(순서 변경·삭제·회전)으로 `tab.pageSizes` 가 바뀌면 뷰어가 배치를 새로 만들므로 따로 부르지 않아도 됩니다.
   */
  invalidate(page?: number): void;
}
