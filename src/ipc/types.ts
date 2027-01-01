// 백엔드(Rust)와 주고받는 값의 계약입니다.
// `crates/mpdf-core/src/types.rs` 와 필드 이름·의미가 1:1 로 대응합니다.
// 좌표는 모두 PDF 사용자 공간(pt, 좌하단 원점)이며, 화면 좌표와의 변환은 `src/lib/coords.ts` 에서만 합니다.

/** 열린 문서 세션의 식별자입니다. */
export type DocId = number;

/** `openDocument` 의 응답입니다. */
export interface DocumentInfo {
  docId: DocId;
  path: string;
  /** 원본 PDF의 암호화 여부입니다. 쪽 발췌본에는 보호가 이어지지 않습니다. */
  encrypted?: boolean;
  pageCount: number;
  fileSize: number;
  /**
   * 지난 실행에서 저장하지 못하고 남은 주석 연산 수입니다(비정상 종료 복구용).
   * 0 보다 크면 `takeRecoveredOps` 로 받아 되살리거나 `discardRecoveredOps` 로 버립니다.
   * 저장하지 못한 문서 상태 묶음(책갈피·책 쪽 번호 맞춤)도 이 수에 들어갑니다.
   */
  recoverableOps: number;
  /**
   * 파일(PDF)에 저장돼 있는 문서 상태 묶음입니다. 없으면 null 이고, 값이 빠져 있어도(옛 백엔드·테스트) null 로 봅니다.
   * `openDocument`·`saveAs`·`applyPageEdits` 의 응답에 실립니다. 미저장 변경은 반영되지 않습니다.
   */
  docState?: DocState | null;
}

/**
 * PDF 안에 함께 기록하는 마지막 읽던 자리입니다. 배율은 PC마다 다른 값이라 넣지 않습니다.
 * 미저장 변경으로 치지 않고, 다른 이유로 저장할 때 함께 기록합니다.
 */
export interface StateView {
  /** 쪽 번호(0부터)입니다. */
  page: number;
  /** 쪽 높이에 대한 세로 위치 비율(0~1)입니다. */
  pageOffset: number;
  /** 기록한 시각(유닉스 밀리초)입니다. 앱 데이터의 `SavedView.savedAt` 과 견줘 최근 것을 씁니다. */
  savedAt: number;
}

/**
 * PDF 파일 안(첨부 파일 `mpdf-state.json`)에 보관하는 문서 상태 묶음입니다. 파일과 함께 다른 PC로 옮겨집니다.
 * 책갈피와 책 쪽 번호 맞춤은 주석처럼 미저장 변경으로 쌓였다가 저장할 때 파일에 기록됩니다.
 * 묶음은 언제나 값 전체를 바꿔 씁니다(일부만 고치는 연산은 없음).
 */
export interface DocState {
  /** 쪽 순서의 책갈피입니다(한 쪽에 하나). */
  bookmarks: Bookmark[];
  /** 책 쪽 번호 맞춤(책의 1쪽에 해당하는 PDF 쪽 번호, 0부터)입니다. 맞추지 않았으면 null 입니다. */
  bookPageStart: number | null;
  /** 마지막 읽던 자리입니다. 기록한 적이 없으면 null 입니다. */
  view: StateView | null;
}

/** `takeRecoveredOps` 의 응답입니다. 지난 실행에서 저장하지 못한 변경입니다. */
export interface RecoveredEdits {
  /** 주석 연산입니다(적용 순서). */
  ops: AnnotOp[];
  /** 저장하지 못한 문서 상태 묶음 가운데 마지막 것입니다. 없으면 null 입니다. */
  docState: DocState | null;
}

/** 화면에 보이는 쪽 크기(pt)입니다. 회전과 CropBox 가 이미 반영돼 있습니다. */
export interface PageSize {
  width: number;
  height: number;
}

/** PDF 사용자 공간의 사각형입니다. */
export interface PdfRect {
  left: number;
  bottom: number;
  right: number;
  top: number;
}

/** PDF 사용자 공간의 점입니다. */
export interface PdfPoint {
  x: number;
  y: number;
}

/** 좌표 변환에 필요한 쪽 정보입니다. */
export interface PageInfo {
  index: number;
  size: PageSize;
  /** 0, 90, 180, 270 중 하나입니다. */
  rotation: 0 | 90 | 180 | 270;
  mediaBox: PdfRect;
  cropBox: PdfRect;
  hasText: boolean;
}

/**
 * 타일 렌더 요청입니다.
 * 쪽 전체를 `scale` 배(1.0 = 1pt 가 1 장치 픽셀)로 그린 그림의 좌상단 기준
 * `(x, y)` 에서 `width × height` 장치 픽셀을 잘라 받습니다.
 */
export interface TileRequest {
  docId: DocId;
  page: number;
  scale: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 취소에 쓰는 번호입니다. 문서 안에서 유일해야 합니다. */
  requestId: number;
  withAnnotations: boolean;
  /**
   * 보기 회전입니다(파일은 바꾸지 않음). 생략하면 0 입니다.
   * 쪽을 `scale` 배로 그린 뒤 시계 방향으로 이만큼 더 돌린 그림을 기준으로 `(x, y, width, height)` 를 잽니다.
   * 90·270 이면 그림의 폭과 높이가 서로 바뀝니다.
   */
  rotate?: ViewRotation;
}

/** 보기 회전 각도입니다(시계 방향). 쪽의 /Rotate 에 더해집니다. */
export type ViewRotation = 0 | 90 | 180 | 270;

/**
 * 쪽의 한 영역을 가리키는 요청입니다(영역을 그림으로 복사하거나 글자를 인식할 때).
 * 뜻은 `TileRequest` 와 같습니다. `width`·`height` 는 각각 4096 이하여야 합니다.
 * mPDF 가 만든 주석은 그림에 들어가지 않습니다.
 */
export interface RegionRequest {
  docId: DocId;
  page: number;
  scale: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotate?: ViewRotation;
}

/** 링크가 가리키는 곳입니다. */
export type LinkTarget =
  /** 같은 문서의 쪽입니다. `point` 는 도착 위치(PDF 사용자 공간)이며 없으면 쪽 맨 위입니다. */
  | { type: 'page'; page: number; point: PdfPoint | null }
  /** 바깥 주소입니다(http, https, mailto 등). 화면이 확인을 받은 뒤 `openExternal` 로 엽니다. */
  | { type: 'uri'; uri: string };

/** 쪽 안의 링크 하나입니다. 대상이 없는 링크는 목록에 넣지 않습니다. */
export interface PageLink {
  /** 누를 수 있는 영역입니다(PDF 사용자 공간). */
  rect: PdfRect;
  target: LinkTarget;
}

/** 렌더 결과입니다. `rgba` 길이는 `width * height * 4` 입니다. */
export interface Bitmap {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

/** 목차 항목입니다. `page` 는 0부터 세며 대상이 없으면 null 입니다. */
export interface OutlineNode {
  title: string;
  page: number | null;
  children: OutlineNode[];
}

/** 검색 옵션입니다. */
export interface SearchOptions {
  matchCase: boolean;
  wholeWord: boolean;
}

/** 검색 결과 한 건입니다. */
export interface SearchHit {
  page: number;
  snippet: string;
  rects: PdfRect[];
}

/** 쪽 범위를 나눠 검색한 한 묶음입니다. `nextPage` 가 null 이면 끝까지 검색한 것입니다. */
export interface SearchChunk {
  hits: SearchHit[];
  nextPage: number | null;
}

/** 두 점 사이에서 선택된 텍스트와 그 사각형 목록입니다. */
export interface TextSelection {
  text: string;
  rects: PdfRect[];
}

/** 최근 파일 한 건입니다. 마지막으로 읽던 위치를 함께 담습니다. */
export interface RecentFile {
  path: string;
  name: string;
  /** 마지막으로 연 시각(유닉스 밀리초)입니다. */
  lastOpened: number;
  view: SavedView | null;
  /** 즐겨찾기에 넣었으면 true 입니다. */
  pinned: boolean;
  /** 전체 쪽 수입니다. 아직 모르면(옛 기록) 키가 없습니다. */
  pageCount?: number;
}

/**
 * 책갈피 한 건입니다. PDF 파일 안의 문서 상태 묶음(`DocState`)에 보관합니다(다른 뷰어에서는 보이지 않음).
 * 앱 데이터에 파일 경로별로 보관하던 옛 책갈피(`Backend.bookmarks`)도 같은 모양입니다.
 */
export interface Bookmark {
  /** 쪽 번호(0부터)입니다. 한 쪽에 책갈피는 하나입니다. */
  page: number;
  /** 사용자가 붙인 이름입니다. 비어 있으면 화면이 'N쪽' 으로 보여 줍니다. */
  label: string;
  /** 만든 시각(유닉스 밀리초)입니다. */
  createdAt: number;
}

/** 문서별로 기억하는 보기 상태입니다. */
export interface SavedView {
  page: number;
  /** 쪽 높이에 대한 세로 위치 비율(0~1)입니다. */
  pageOffset: number;
  zoomMode: ZoomMode;
  /** `zoomMode` 가 'custom' 일 때의 배율입니다(1 = 100%). */
  zoom: number;
  /**
   * 저장한 시각(유닉스 밀리초)입니다. PDF 안의 `StateView.savedAt` 과 견줘 최근 것을 고르는 데 씁니다.
   * 이 값을 두기 전에 저장한 기록에는 없습니다.
   */
  savedAt?: number;
}

/** 확대 방식입니다. */
export type ZoomMode = 'custom' | 'fit-width' | 'fit-page';

/**
 * 쪽의 네 변에서 잘라 낼 비율(0~1)입니다. 화면에 보이는 쪽(파일의 회전 반영, 보기 회전은 반영 전) 기준입니다.
 * 예: `left: 0.1` 은 왼쪽에서 쪽 폭의 10% 를 잘라 냅니다.
 */
export interface PageInsets {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * 여백 잘라 보기의 계산 결과입니다. 쪽마다 따로 자르면 글자 크기가 흔들리므로 홀·짝 쪽별 공통 상자를 씁니다.
 * `pageCount` 가 지금 문서의 쪽 수와 다르면 낡은 값으로 보고 다시 계산합니다.
 */
export interface CropBoxes {
  pageCount: number;
  /** 1·3·5…쪽(쪽 번호 0·2·4…)에 쓰는 값입니다. */
  oddPages: PageInsets;
  /** 2·4·6…쪽(쪽 번호 1·3·5…)에 쓰는 값입니다. */
  evenPages: PageInsets;
  /** 자르지 않는 쪽 번호(0부터)입니다. 내용이 공통 상자를 벗어나거나 크기가 다른 쪽입니다. 오름차순입니다. */
  exceptions: number[];
  /** 모든 쪽을 검사했으면 true 입니다. false 면 다음에 열 때 남은 쪽을 마저 검사합니다. */
  complete: boolean;
  /** 판정 기준 번호입니다(`CROP_VERSION`). 없는 값은 옛 결과이고, 번호가 다르면 다시 잽니다. */
  version?: number;
}

/**
 * 파일(책)별로 기억하는 보기 설정입니다. 앱 데이터에 파일 경로별로 보관하며 PDF 파일은 바꾸지 않습니다.
 * 최근 파일 기록과 따로 보관하므로 기록을 지워도 남습니다. null 은 '따로 정하지 않음(설정의 기본값을 씀)'입니다.
 */
export interface DocSettings {
  /** 쪽 배치 방식입니다. */
  layoutMode: 'continuous' | 'single' | 'spread' | null;
  /** 두 쪽 보기에서 첫 쪽(표지)을 혼자 둘지 여부입니다. */
  coverAlone: boolean | null;
  /** 여백 잘라 보기를 켰는지 여부입니다. null 이면 설정의 기본값(`ViewSettings.cropMargins`)을 따릅니다. */
  cropMargins: boolean | null;
  /** 여백 잘라 보기의 계산 결과입니다. 아직 계산하지 않았으면 null 입니다. */
  crop: CropBoxes | null;
  /** 책의 1쪽에 해당하는 PDF 쪽 번호(0부터)입니다. 맞추지 않았으면 null 입니다. */
  bookPageStart: number | null;
}

/** 아무것도 정하지 않은 파일별 보기 설정입니다. */
export const EMPTY_DOC_SETTINGS: DocSettings = {
  layoutMode: null,
  coverAlone: null,
  cropMargins: null,
  crop: null,
  bookPageStart: null,
};

/** PDFium 엔진 연결 상태입니다. */
export interface PdfiumVersion {
  apiVersion: string;
  libraryPath: string;
}

/**
 * 앱 메뉴(와 메뉴 단축키)가 프런트로 보내는 명령입니다.
 * macOS 는 메뉴가 단축키를 먼저 가져가므로, 메뉴와 겹치는 단축키는 이 통로로 받습니다.
 * Rust `menu.rs` 의 명령 문자열과 같아야 합니다.
 */
export type MenuCommand =
  | 'scan'
  | 'close-tab'
  | 'save'
  | 'save-as'
  | 'undo'
  | 'redo'
  | 'settings'
  | 'print'
  | 'overview'
  | 'focus-mode'
  /** 전체 화면으로 읽기입니다. macOS 보기 메뉴의 전체 화면 항목을 대신합니다. */
  | 'reading-fullscreen'
  | 'layout-continuous'
  | 'layout-single'
  | 'layout-spread'
  /** 활성 탭의 여백 잘라 보기를 켜거나 끕니다(보기 메뉴, `Cmd/Ctrl+K`). */
  | 'crop-margins'
  /** 새 버전이 있는지 지금 확인합니다(앱 메뉴 "업데이트 확인…", 설정의 "지금 확인"). 단축키는 없습니다. */
  | 'check-update'
  /** 새 창을 엽니다(더보기 메뉴, 메뉴가 없는 환경의 `Ctrl+N`). macOS 메뉴의 '새 창'은 Rust 가 직접 처리해 이 통로로 오지 않습니다. */
  | 'new-window'
  /** 활성 탭을 새 창으로 분리합니다(윈도우 메뉴, 더보기 메뉴). */
  | 'detach-tab'
  /** 다른 창의 탭을 모두 이 창으로 모읍니다(윈도우 메뉴, 더보기 메뉴). */
  | 'merge-windows';

/** 살아 있는 창 하나의 정보입니다. */
export interface WindowInfo {
  /** 창 이름입니다(`main`, `doc-<번호>`). */
  label: string;
  /** 창 제목 전체입니다. 앱 이름과 저장 안 됨 표시가 붙어 있으므로 문서 이름으로 쓰지 않습니다(`document` 를 씀). */
  title: string;
  /** 그 창이 지금 보이는 문서의 이름입니다. 시작 화면이면 null 입니다. */
  document: string | null;
  /** 목록을 부른 창이면 true 입니다. */
  current: boolean;
}

/** 화면의 한 점에 있는 창입니다. */
export interface WindowAtPoint {
  label: string;
  /** 부른 창이면 true 입니다. */
  current: boolean;
}

/** 포인터의 지금 상태입니다. */
export interface PointerState {
  /** 마우스 단추가 눌려 있는지입니다. */
  pressed: boolean;
  /** 화면 논리 좌표입니다(`windowAt` 과 같은 좌표계). */
  x: number;
  y: number;
  /** 부른 창의 웹뷰 왼쪽 위에서 잰 위치입니다(뷰포트 좌표와 같음). 창 밖이면 범위를 벗어난 값입니다. */
  local: { x: number; y: number };
  /** 부른 창의 바깥 왼쪽 위에서 웹뷰 왼쪽 위까지의 거리입니다. `y` 가 제목 막대 높이입니다. */
  inset: { x: number; y: number };
}

/** 탭을 옮길 곳입니다. 새 창이면 놓을 자리(화면 논리 픽셀, 없으면 부른 창에서 비껴 놓음), 있는 창이면 이름과 탭 자리입니다. */
export type TransferTarget = { kind: 'new'; x?: number; y?: number } | { kind: 'window'; label: string; index?: number };

/** 이동을 맡긴 결과입니다. `label` 은 받을 창의 이름입니다. */
export interface TransferTicket {
  token: string;
  label: string;
}

/** 받을 탭입니다. `payload` 는 보낸 창이 만든 JSON 문자열이고, `index` 는 넣을 자리(없으면 맨 뒤)입니다. */
export interface IncomingTransfer {
  docId: DocId;
  payload: string;
  index: number | null;
}

/**
 * 창 사이에 함께 쓰는 값의 묶음입니다. 바꾼 창이 알리면 다른 창이 저장소에서 다시 읽습니다.
 * - settings: 설정(localStorage), recents: 최근 파일·즐겨찾기(백엔드), annot-styles: 도구별 마지막 모양(localStorage)
 */
export type SharedTopic = 'settings' | 'recents' | 'annot-styles';

/** 업데이트 상태입니다. Rust `updater.rs` 의 `UpdateStatus` 와 짝을 이룹니다. */
export type UpdateStatus =
  /** 이 실행은 스스로 업데이트하지 않습니다(공식 릴리스 빌드가 아니거나 앱 번들 밖에서 실행). */
  | { type: 'disabled' }
  /** 확인 전이거나 최신입니다. */
  | { type: 'idle' }
  | { type: 'checking' }
  | { type: 'downloading'; version: string }
  /** 새 버전을 받아 준비해 두었습니다. 다시 시작하거나 종료하면 적용돼 `version` 이 됩니다. `notes` 는 변경 안내이고 없으면 비어 있습니다. */
  | { type: 'ready'; version: string; notes: string }
  /** 새 버전이 있지만 설치 폴더에 쓸 수 없어 사용자가 직접 설치해야 합니다. */
  | { type: 'blocked'; version: string }
  /** 확인·준비·적용에 실패했습니다. `message` 는 화면 문구, `detail` 은 원문입니다('자세히'로만 보임). */
  | { type: 'failed'; message: string; detail: string };

/** 업데이트 정보입니다. */
export interface UpdateInfo {
  /** 지금 실행 중인 버전입니다. */
  currentVersion: string;
  status: UpdateStatus;
  /** 새 버전을 자동으로 확인하는지입니다. */
  autoCheck: boolean;
}

/** 취소된 렌더 요청이 거부될 때의 오류 메시지입니다. Rust 의 `CoreError::Cancelled` 와 같습니다. */
export const CANCELLED = 'cancelled';

// ---------------------------------------------------------------------------
// 주석 (M2)
// ---------------------------------------------------------------------------
//
// 원칙
// - 편집 중인 주석의 원본은 프런트의 주석 스토어입니다. 코어는 미저장 연산을 순서대로 쌓아 두기만
//   하고(저널), 저장할 때 새로 연 저장 전용 핸들에 한꺼번에 기록합니다.
// - mPDF 가 만든 주석(`foreign === false`)은 타일에 그려지지 않습니다. 화면에는 SVG 오버레이가 그립니다.
// - 다른 프로그램이 만든 주석(`foreign === true`)은 타일에 그려지고, 목록에는 보이지만 수정하지 않습니다.

/** 주석 종류입니다. 저장 형식은 스펙 4.2절을 따릅니다. */
export type AnnotKind =
  | 'highlight' // 텍스트 선택 형광펜 (Highlight)
  | 'underline' // 텍스트 선택 밑줄 (Underline)
  | 'strikeout' // 텍스트 선택 취소선 (StrikeOut)
  | 'areaHighlight' // 영역 형광펜 (Ink + 사용자 키, 사각형 하나)
  | 'marker' // 자유 긋기 형광펜 (Ink + 사용자 키)
  | 'freeText' // 텍스트 박스 (Stamp + 서브셋 글꼴)
  | 'square' // 사각형 (Square)
  | 'circle' // 타원 (Circle)
  | 'line' // 선 (Ink + 사용자 키)
  | 'arrow' // 화살표 (Ink + 사용자 키)
  | 'ink' // 자유 곡선 펜 (Ink)
  | 'note'; // 메모 (Text)

/** 주석 모양 속성입니다. 종류에 따라 쓰지 않는 값은 무시합니다. */
export interface AnnotStyle {
  /** 선·글자·형광펜 색입니다. `#rrggbb` 소문자입니다. */
  color: string;
  /** 사각형·타원의 채움 색 또는 텍스트 상자의 배경색입니다. 없으면 null 입니다. */
  fillColor: string | null;
  /** 불투명도(0~1)입니다. */
  opacity: number;
  /** 선 굵기(pt)입니다. */
  strokeWidth: number;
  /** 글꼴 크기(pt)입니다. 텍스트 박스에만 씁니다. */
  fontSize: number;
}

/**
 * 주석 하나입니다. 좌표는 모두 PDF 사용자 공간입니다.
 *
 * 종류별로 쓰는 위치 값:
 * - highlight·underline·strikeout: `quads`(줄·글꼴 단위 사각형 여러 개). `rect` 는 그 합집합입니다.
 * - areaHighlight: `quads` 에 사각형 하나, `rect` 와 같습니다. PDF 에는 쿼드포인트 없이 Ink 로 저장하고 읽을 때 `rect` 로 채웁니다.
 * - freeText: `rect`(상자), `contents`(원문), `textLines`(화면에서 줄바꿈한 결과).
 * - square·circle: `rect`.
 * - line·arrow: `points` 에 획 하나, 점 두 개(시작, 끝). `rect` 는 그 경계입니다.
 * - ink·marker: `points` 에 획 여러 개. `rect` 는 그 경계입니다.
 * - note: `rect`(아이콘 위치, 20×20pt), `contents`.
 * 쓰지 않는 배열은 빈 배열입니다.
 */
export interface Annotation {
  /** 주석 식별자입니다(PDF `/NM`). mPDF 가 만든 주석은 프런트가 UUID 로 발급합니다. */
  id: string;
  page: number;
  kind: AnnotKind;
  rect: PdfRect;
  quads: PdfRect[];
  points: PdfPoint[][];
  style: AnnotStyle;
  contents: string;
  /** 텍스트 박스의 줄 목록입니다. 프런트가 상자 너비에 맞춰 나눈 결과이며 코어는 그대로 그립니다. */
  textLines: string[];
  /** 수정 시각(ISO 8601)입니다. */
  modified: string;
  /** 다른 프로그램이 만든 주석이면 true 입니다. 읽기 전용입니다. */
  foreign: boolean;
}

/**
 * 주석 연산입니다. `update` 는 같은 id 의 주석 전체를 새 값으로 바꿉니다.
 * `update` 로 쪽을 옮길 수는 없습니다. 다른 쪽으로 옮기려면 옛 쪽의 `delete` 와 새 쪽의 `create` 를 함께 보냅니다.
 */
export type AnnotOp =
  | { type: 'create'; annotation: Annotation }
  | { type: 'update'; annotation: Annotation }
  | { type: 'delete'; id: string; page: number };

/** 쪽 범위를 나눠 읽은 주석 묶음입니다. `nextPage` 가 null 이면 끝까지 읽은 것입니다. */
export interface AnnotationChunk {
  annotations: Annotation[];
  nextPage: number | null;
}

/** 저장 결과입니다. */
export interface SaveOutcome {
  /** 저장 후 파일 크기입니다. */
  fileSize: number;
  /** 변경분만 덧붙였으면 'incremental', 전체를 다시 썼으면 'full' 입니다. */
  mode: 'incremental' | 'full';
  /** 기록한 연산 수입니다. */
  appliedOps: number;
}

/** 텍스트 박스에 쓰는 글꼴 정보입니다. 화면(오버레이)과 저장 결과의 줄바꿈을 맞추는 데 씁니다. */
export interface TextBoxFont {
  /** CSS `font-family` 로 쓸 글꼴 이름입니다. 코어가 PDF 에 넣는 글꼴과 같습니다. */
  family: string;
  /** 줄 높이 배수입니다(줄 간격 = 글꼴 크기 × 이 값). */
  lineHeight: number;
}

// ---------------------------------------------------------------------------
// 쪽 작업 (M3)
// ---------------------------------------------------------------------------
//
// 원칙
// - 쪽 편집(순서 변경·삭제·회전)은 화면(쪽 개요)에서 모아 두었다가 `applyPageEdits` 한 번으로 파일에 씁니다.
//   미저장 주석 연산이 남아 있으면 거절하므로 먼저 `save` 합니다.
// - 나누기·합치기는 항상 새 파일을 만들고 열려 있는 문서와 원본 파일은 바꾸지 않습니다.
// - 주석은 쪽과 함께 옮겨집니다.

/** 편집 결과 문서의 한 쪽입니다. */
export interface PageEditEntry {
  /** 원래 문서에서의 쪽 번호(0부터)입니다. 같은 쪽을 두 번 넣을 수는 없습니다. */
  source: number;
  /** 시계 방향으로 더 돌릴 각도입니다. 0, 90, 180, 270 중 하나입니다. */
  rotateBy: 0 | 90 | 180 | 270;
}

/** 새로 끼워 넣을 빈 쪽입니다. */
export interface BlankPage {
  /**
   * 끼운 뒤 결과 문서에서의 쪽 번호(0부터)입니다.
   * `0 <= index < pages.length + blanks.length` 이고 서로 겹치지 않습니다.
   */
  index: number;
  /** 쪽 크기(pt)입니다. */
  width: number;
  height: number;
}

/**
 * 쪽 편집 내용입니다. `pages` 의 순서가 원래 쪽들의 결과 순서이고, 빠진 쪽은 삭제됩니다.
 * `pages` 가 빈 배열(모든 쪽 삭제)인 것은 허용하지 않습니다.
 * `blanks` 가 있으면 `pages` 를 순서대로 놓은 뒤 빈 쪽을 `index` 자리에 끼웁니다(결과 쪽 수 = 둘의 합).
 */
export interface PageEdit {
  pages: PageEditEntry[];
  /** 끼워 넣을 빈 쪽입니다. 생략하면 없습니다. */
  blanks?: BlankPage[];
}

/** 쪽 범위입니다. 0부터 세고 양 끝을 포함합니다. */
export interface PageRange {
  first: number;
  last: number;
}

/** 앱이 디스크에 쌓아 둔 데이터의 크기입니다. */
export interface CacheInfo {
  /** 썸네일 캐시 크기(바이트)입니다. */
  thumbnailBytes: number;
}

// ── 오류 ──

/**
 * 백엔드 오류의 종류입니다. 화면은 이 값으로 사용자 문구(무엇이 잘못됐고 무엇을 하면 되는지)를 고릅니다.
 * Rust `mpdf_core::ErrorKind` 와 같은 값입니다(kebab-case).
 */
export type ErrorCode =
  /** 암호가 걸린 문서입니다(열기). */
  | 'password-required'
  /** PDF 가 아니거나 손상돼 읽을 수 없습니다. */
  | 'invalid-document'
  /** 파일이나 폴더가 없습니다. */
  | 'not-found'
  /** 읽거나 쓸 권한이 없습니다(읽기 전용 파일·폴더 포함). */
  | 'permission-denied'
  /** 디스크 공간이 모자랍니다. */
  | 'disk-full'
  /** 다른 프로그램이 파일을 바꿔 제자리 저장을 하지 않았습니다. 다른 이름으로 저장은 됩니다. */
  | 'file-changed'
  /** 다른 프로그램이 쪽 구성을 바꿔 저장할 수 없습니다. 다시 열어야 합니다. */
  | 'file-structure-changed'
  /** 저장 대상이 다른 탭에서 열려 있습니다. */
  | 'target-open-elsewhere'
  /** 이미 앱의 어느 창에 열려 있는 파일입니다(열기). 셸이 그 창을 앞으로 가져오므로 오류로 보이지 않습니다. */
  | 'already-open'
  /** 다른 창을 닫다가 사용자가 취소해 멈췄습니다(오류로 보이지 않습니다). */
  | 'close-declined'
  | 'ocr-busy'
  | 'target-exists'
  /** 요청이 취소됐습니다(오류로 보이지 않습니다). */
  | 'cancelled'
  /** PDF 엔진을 쓸 수 없습니다(라이브러리 없음·워커 종료 등). */
  | 'engine-unavailable'
  /** 이 운영체제에서는 지원하지 않는 기능입니다(예: 글자 인식). */
  | 'unsupported'
  /** 그 밖의 오류입니다. */
  | 'other';

/**
 * 백엔드가 던지는 오류 값입니다. `invoke` 가 거절될 때 이 모양의 객체가 옵니다.
 * `message` 는 개발자용 원문(한국어 또는 라이브러리 원문)이며 사용자에게는 '자세히' 로만 보입니다.
 * 화면은 `toIpcError` 로 임의의 값을 이 모양으로 바꿔 씁니다(문자열·Error 는 code 'other').
 */
export interface IpcError {
  code: ErrorCode;
  message: string;
}

/** 문서 글자 인식 중 처리한 쪽 수와 현재 단계입니다. */
export interface OcrProgress {
  processed: number;
  total: number;
  recognized: number;
  skipped: number;
  phase: 'recognizing' | 'saving';
}
