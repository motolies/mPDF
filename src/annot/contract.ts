// 주석 편집 화면(M2)의 두 트랙이 맞추는 계약입니다.
//   - 주석 스토어(`src/store/annots.ts`, 편집 기반 트랙)가 `AnnotStore` 를 구현해 `useAnnotStore` 로 내보냅니다.
//   - 오버레이·도구(`src/annot`, 오버레이 트랙)는 이 인터페이스만 보고 스토어를 씁니다.
// 좌표는 모두 PDF 사용자 공간이며 화면 좌표와의 변환은 `src/lib/coords.ts` 로만 합니다.
import type { AnnotKind, AnnotOp, AnnotStyle, Annotation } from '../ipc';

/**
 * 도구입니다. 'hand' 는 읽기 전용(끌어서 화면 이동), 'select' 는 선택·이동·크기 조절, 나머지는 그 종류의 주석을 새로 만듭니다.
 * 'highlight' 는 형광펜 방식(`HighlightMode`)에 따라 다릅니다. 'free' 면 끈 자취대로 자유 형광펜을, 'text' 면 글자 위에서는
 * 텍스트 형광펜, 글자가 없는 곳(스캔 쪽)에서는 영역 형광펜을 만듭니다.
 */
export type Tool =
  /**
   * 손 도구입니다. 주석을 고르거나 옮기거나 편집하지 않습니다(포인터·방향키·Enter·더블클릭·Delete 모두).
   * 쪽 위를 끌면 뷰어가 화면을 옮깁니다(`ViewerOptions.dragToPan`). 이 도구로 바꾸면 선택을 풉니다.
   */
  | 'hand'
  | 'select'
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'freeText'
  | 'square'
  | 'circle'
  | 'line'
  | 'arrow'
  | 'ink'
  | 'note'
  /** 지우개입니다. 끌어서 닿은 mPDF 주석을 지웁니다(펜·자유 형광펜은 획 단위: 닿은 획만 지우고 남은 획이 없으면 주석을 지움). */
  | 'eraser'
  /**
   * 꺼내기 도구입니다. 주석을 만들거나 바꾸지 않고, 끌어서 고른 것을 클립보드로 꺼냅니다.
   *   - 글자 위에서 끌면 글자 선택(형광펜 도구와 같은 방식). `Backend.textRects` 가 돌려주는 글자를 복사합니다.
   *   - 글자가 없는 곳에서 끌거나 Alt 를 누르고 끌면 사각 영역. '그림으로 복사'(`Backend.copyImage`)와
   *     '글자로 복사'(글자층이 있으면 `Backend.regionText`, 없으면 `Backend.recognizeText`)를 고릅니다.
   * 선택은 오버레이 안에만 두고 스토어에 넣지 않습니다. 다른 도구로 바꾸거나 Esc 를 누르면 사라집니다.
   * 한 번 꺼낸 뒤의 도구는 다른 도구와 같은 규칙(도구 유지가 꺼져 있으면 쉬는 도구로)을 따릅니다.
   */
  | 'extract';

/** 형광펜 도구의 방식입니다. 'free' 는 자유롭게 긋기(기본), 'text' 는 글자를 따라 긋기입니다. */
export type HighlightMode = 'free' | 'text';

/** 한 탭(문서)의 주석 편집 상태입니다. */
export interface AnnotTabState {
  /**
   * 쪽별 주석 목록입니다. 파일에서 읽은 주석에 미저장 연산을 겹친 현재 모습입니다.
   * 아직 읽지 않은 쪽은 키가 없습니다. 배열 순서가 그리는 순서(뒤가 위)입니다.
   */
  byPage: ReadonlyMap<number, readonly Annotation[]>;
  /** 목록에서 마지막으로 찾아간 위치입니다. 편집 선택과 독립적이며 PDF에 저장하지 않습니다. */
  listTarget?: { page: number; id: string; started: number };
  /**
   * 선택한 주석의 id 입니다. 없으면 null 입니다.
   * 읽기 전용(`foreign`) 주석도 선택할 수 있습니다. 고치거나 지울 수는 없습니다.
   */
  selectedId: string | null;
  /**
   * 선택한 주석 id 전부입니다(영역 끌기·Shift+클릭으로 여러 개). 하나만 선택했으면 원소 하나, 없으면 빈 배열입니다.
   * `selectedId` 는 이 배열의 마지막 원소(가장 최근에 고른 것)와 같습니다. 여러 선택은 같은 쪽 안에서만 합니다.
   */
  selectedIds: readonly string[];
  /** 텍스트를 편집 중인 주석(텍스트 박스·메모)의 id 입니다. 없으면 null 입니다. */
  editingId: string | null;
  /**
   * 실행 취소할 단계가 있는지 여부입니다.
   * 지난 실행에서 되살린 연산은 실행 취소 기록에 넣지 않으므로 한 단계씩 되돌릴 수 없습니다.
   * 삭제를 실행 취소하면 그 주석은 맨 위(배열 맨 뒤)로 돌아옵니다.
   */
  canUndo: boolean;
  canRedo: boolean;
  /**
   * 저장하지 않은 주석 변경이 있는지 여부입니다. 책갈피·책 쪽 번호 맞춤의 미저장은 여기 들어가지 않습니다.
   * 둘을 합친 값은 탭의 `dirty`(`DocTab.dirty`)입니다.
   */
  dirty: boolean;
  /** 저장 중이면 true 입니다. */
  saving: boolean;
}

/** 저장 방식입니다. */
export interface SaveOptions {
  /**
   * 사용자가 직접 누른 저장(Cmd+S, 메뉴의 저장)이면 true 입니다.
   * 이때는 미저장 변경이 없어도 읽던 자리가 파일에 기록된 자리와 다르면 파일에 씁니다.
   * 앱이 부르는 저장(쪽 편집 준비, 인쇄 전, 닫기 전 확인의 저장)은 넘기지 않습니다.
   */
  explicit?: boolean;
}

/** 주석 스토어의 상태와 동작입니다. */
export interface AnnotStore {
  /** 현재 도구입니다. 모든 탭이 함께 씁니다. */
  tool: Tool;
  /**
   * 도구 유지 모드입니다. true 면 주석을 만든 뒤에도 같은 도구가 유지되고,
   * false 면 한 번 쓰고 쉬는 도구(`restTool`)로 돌아갑니다.
   * 주석을 만드는 도구에만 적용합니다. 지우개는 이 값과 무관하게 계속 유지됩니다.
   */
  toolSticky: boolean;
  /**
   * 쉬는 도구입니다. 앱을 시작할 때의 도구이고, 주석을 만든 뒤(도구 유지가 꺼져 있을 때)와 Esc 의 마지막 단계에서 돌아가는 도구입니다.
   * 설정 `annotation.defaultTool` 과 같은 값이며 기본은 'hand' 입니다. 스토어는 이 값을 저장하지 않습니다(설정 쪽이 저장하고 `setRestTool` 로 알려 줌).
   */
  restTool: RestTool;
  /** 형광펜 도구의 방식입니다. 마지막 선택을 기억하며 기본은 'free' 입니다. */
  highlightMode: HighlightMode;
  /** 도구별로 마지막에 쓴 모양입니다. 새 주석을 만들 때 씁니다. */
  styles: Readonly<Record<AnnotKind, AnnotStyle>>;
  /** 탭 id → 편집 상태입니다. 탭이 닫히면 지워집니다. */
  tabs: ReadonlyMap<string, AnnotTabState>;

  /**
   * 도구를 바꿉니다. 주석을 건드리지 않는 도구('hand'·'extract')로 바꾸면 모든 탭의 선택(selectedId·selectedIds)과
   * 텍스트 편집 대상을 풉니다(편집 중이던 글은 오버레이가 확정).
   */
  setTool(tool: Tool): void;
  setToolSticky(sticky: boolean): void;
  /**
   * 쉬는 도구를 바꿉니다. 지금 도구가 예전 쉬는 도구였으면 지금 도구도 새 값으로 바꿉니다(설정 변경이 바로 보이게).
   * 그 결과 'hand' 가 되면 `setTool('hand')` 와 같이 선택·편집을 풉니다.
   */
  setRestTool(tool: RestTool): void;
  /** 형광펜 방식을 바꾸고 기억합니다(다음에 긋는 형광펜부터 적용). */
  setHighlightMode(mode: HighlightMode): void;
  /** 한 종류의 기본 모양을 바꿉니다(다음에 만드는 주석부터 적용). */
  setStyle(kind: AnnotKind, patch: Partial<AnnotStyle>): void;

  /** 쪽의 주석을 아직 읽지 않았으면 읽습니다. 이미 읽었거나 읽는 중이면 아무것도 하지 않습니다. */
  ensurePage(tabId: string, page: number): void;
  /**
   * `select`·`selectMany`·`setEditing` 은 도구가 'hand'·'extract' 일 때 주석을 고르거나 편집 대상을 정하면(null·빈 목록이 아니면)
   * 먼저 도구를 'select' 로 바꿉니다.
   */
  /** 선택을 바꿉니다. null 이면 선택을 풉니다. 여러 선택도 이 하나로 바뀝니다. */
  select(tabId: string, id: string | null): void;
  /** 여러 주석을 선택합니다. 빈 배열이면 선택을 풉니다. 읽기 전용 주석은 넣지 않습니다. */
  selectMany(tabId: string, ids: readonly string[]): void;
  /** 텍스트 편집 대상을 바꿉니다. */
  setEditing(tabId: string, id: string | null): void;

  /**
   * 연산을 적용합니다. 화면 상태에 바로 반영하고, 실행 취소 기록을 남기고, 코어에 기록합니다.
   * 한 번의 호출이 실행 취소 한 단계입니다. 끌어 옮기는 중간 과정은 보내지 말고 놓았을 때 한 번만 보냅니다.
   * 읽기 전용(`foreign`) 주석을 바꾸는 연산은 무시합니다.
   */
  commit(tabId: string, ops: AnnotOp[]): void;
  undo(tabId: string): void;
  redo(tabId: string): void;

  /**
   * 저장합니다. 성공하면 true 입니다.
   * 미저장 변경이 없으면 아무것도 하지 않고 true 를 돌려줍니다.
   * 코어에 아직 보내지 못한 연산이 있으면 먼저 보내고, 보내지 못하면 false 입니다.
   * 파일에 쓰게 되면 문서 상태 묶음(책갈피·책 쪽 번호 맞춤·지금 읽던 자리)도 함께 기록합니다.
   * `options.explicit` 이 true 면(사용자가 직접 누른 저장) 바뀐 것이 읽던 자리뿐이어도 기록합니다.
   */
  save(tabId: string, options?: SaveOptions): Promise<boolean>;
  /** 저장 대화상자를 띄워 다른 이름으로 저장합니다. 취소하면 false 입니다. */
  saveAs(tabId: string): Promise<boolean>;
}

/** 새 주석의 id 를 만듭니다. 구현은 스토어 쪽이 `src/store` 에서 내보냅니다. */
export type NewAnnotationId = () => string;

/**
 * 주석을 만든 뒤(도구 유지가 꺼져 있을 때)와 Esc 의 마지막 단계에서 돌아가는 도구입니다.
 * 설정 `annotation.defaultTool` 의 값이며, 앱을 시작할 때의 도구이기도 합니다.
 */
export type RestTool = Extract<Tool, 'hand' | 'select'>;
