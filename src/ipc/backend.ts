// 화면 코드가 백엔드를 부르는 유일한 창구입니다.
// 실제 구현(`tauri.ts`)과 목 구현(`mock.ts`)이 이 인터페이스를 따릅니다.
import type {
  AnnotationChunk,
  AnnotOp,
  Bitmap,
  Bookmark,
  CacheInfo,
  DocId,
  DocSettings,
  DocState,
  DocumentInfo,
  IncomingTransfer,
  MenuCommand,
  OutlineNode,
  OcrProgress,
  PageEdit,
  PageInfo,
  PageLink,
  PageRange,
  PageSize,
  PdfiumVersion,
  PdfPoint,
  PdfRect,
  PointerState,
  RecentFile,
  RecoveredEdits,
  RegionRequest,
  SavedView,
  SaveOutcome,
  SearchChunk,
  SearchOptions,
  SharedTopic,
  TextBoxFont,
  TextSelection,
  TileRequest,
  TransferTarget,
  TransferTicket,
  UpdateInfo,
  WindowAtPoint,
  WindowInfo,
} from './types';

/** 백엔드가 제공하는 기능 전체입니다. 메서드 이름은 Rust 명령 이름의 camelCase 입니다. */
export interface Backend {
  /** PDFium 연결 상태를 확인합니다. */
  pdfiumVersion(): Promise<PdfiumVersion>;

  /**
   * 경로로 문서를 엽니다. 이미 앱의 어느 창에 열린 파일이면 열지 않고 `already-open` 으로 거부합니다.
   * 그때 셸이 그 문서를 쥔 창을 앞으로 가져오고, 그 창은 `onActivateDoc` 으로 탭을 활성화합니다.
   */
  openDocument(path: string): Promise<DocumentInfo>;
  /**
   * 문서 세션을 닫습니다.
   * 미저장 주석 연산이 남아 있으면 버리는 것으로 보고 저널도 지웁니다(다음에 열 때 복구를 묻지 않음).
   * 저장하려면 닫기 전에 `save` 를 부릅니다. 닫지 않고 앱이 끝나면 저널이 남아 다음에 복구를 묻습니다.
   */
  closeDocument(docId: DocId): Promise<void>;

  /** 모든 쪽의 표시 크기를 쪽 순서대로 받습니다. */
  pageSizes(docId: DocId): Promise<PageSize[]>;
  /** 한 쪽의 회전·상자 정보를 받습니다. */
  pageInfo(docId: DocId, page: number): Promise<PageInfo>;

  /** 타일을 렌더합니다. 취소되면 `CANCELLED` 메시지로 거부됩니다. */
  renderTile(request: TileRequest): Promise<Bitmap>;
  /** 아직 시작하지 않은 타일 요청을 취소합니다. */
  cancelRenders(docId: DocId, requestIds: number[]): Promise<void>;
  /** 긴 변이 `maxSize` 픽셀인 썸네일을 받습니다. */
  renderThumbnail(docId: DocId, page: number, maxSize: number): Promise<Bitmap>;

  /** 목차를 받습니다. 없으면 빈 배열입니다. */
  outline(docId: DocId): Promise<OutlineNode[]>;
  /** `fromPage` 부터 최대 `pageCount` 쪽을 검색합니다. */
  search(
    docId: DocId,
    query: string,
    options: SearchOptions,
    fromPage: number,
    pageCount: number,
  ): Promise<SearchChunk>;
  /** 한 쪽에서 두 점 사이의 텍스트와 사각형을 받습니다. */
  textRects(docId: DocId, page: number, from: PdfPoint, to: PdfPoint): Promise<TextSelection>;

  /** 열기 대화상자를 띄워 고른 PDF 경로들을 받습니다. 취소하면 빈 배열입니다. */
  pickPdfFiles(): Promise<string[]>;
  /** 최근 파일 목록을 최근 순으로 받습니다. 즐겨찾기도 같은 목록에 섞여 옵니다(`pinned`). */
  recentFiles(): Promise<RecentFile[]>;
  /** 문서를 열었음을 기록합니다(최근 파일 맨 앞으로). `pageCount` 는 시작 화면의 진행률에 씁니다. */
  touchRecent(path: string, pageCount?: number): Promise<void>;
  /**
   * 즐겨찾기에 넣거나 뺍니다. 기록에 없는 경로는 무시합니다.
   * 최근 개수 제한 밖의 문서를 빼면 기록에서 사라질 수 있으므로, 바꾼 뒤 목록을 다시 받습니다.
   */
  setRecentPinned(path: string, pinned: boolean): Promise<void>;
  /** 최근 파일 기록에서 한 건을 지웁니다. 파일은 그대로 둡니다. */
  removeRecent(path: string): Promise<void>;
  /** 최근 파일을 Finder(파일 탐색기)에서 보여 줍니다. 기록에 없는 경로는 오류입니다. */
  revealRecent(path: string): Promise<void>;
  /** 문서를 열지 않고 첫 쪽을 긴 변 `maxSize`(1~2048) 픽셀로 그립니다. 암호·손상·없는 파일은 오류입니다. */
  coverThumbnail(path: string, maxSize: number): Promise<Bitmap>;
  /** 문서의 마지막 보기 상태를 저장합니다. */
  saveView(path: string, view: SavedView): Promise<void>;

  /** 파일 경로에 딸린 책갈피를 쪽 순서로 받습니다. 없으면 빈 배열입니다. */
  bookmarks(path: string): Promise<Bookmark[]>;
  /**
   * 파일 경로의 책갈피 전체를 바꿔 씁니다(빈 배열이면 지웁니다).
   * 같은 쪽이 두 번 오면 뒤의 것을 남기고, 쪽 순서로 정렬해 보관합니다.
   */
  setBookmarks(path: string, bookmarks: Bookmark[]): Promise<void>;

  /** 앱 시작 시 파일 연결·명령줄 인자로 넘어온 경로를 한 번 받습니다. */
  takePendingFiles(): Promise<string[]>;
  /**
   * 실행 중에 열어 달라는 요청(파일 연결, 창에 끌어다 놓기)을 구독합니다.
   * 반환값을 호출하면 구독을 끊습니다.
   */
  onOpenRequest(handler: (paths: string[]) => void): Promise<() => void>;
  /**
   * 창을 닫으려 할 때 불릴 처리기를 등록합니다. 반환값을 호출하면 등록을 지웁니다.
   * 처리기가 끝날 때까지 창은 닫히지 않으며, `false` 를 돌려주면 닫기를 취소합니다.
   * 읽던 위치 저장(M1)과 저장하지 않은 변경 확인(M2)에 씁니다. 처리기는 하나만 등록합니다.
   * 처리기에는 시간 상한이 없습니다(사용자에게 묻는 동안 기다립니다). 다만 프런트가 닫기 요청을
   * 3초 안에 받지 못하면(멈춘 경우) 셸이 창을 닫습니다. 그때 미저장 연산은 저널에 남아 다음에 복구됩니다.
   * 닫기를 취소하면 셸에 거절을 알리고(여러 창을 차례로 닫던 흐름이 멈춤), 닫으면 창이 사라지기 전에
   * `openPaths` 로 읽은 이 창의 탭 경로를 알립니다(업데이트 재시작이 모든 창의 파일을 다시 여는 데 씀).
   */
  onCloseRequested(handler: () => Promise<boolean>, openPaths?: () => string[]): Promise<() => void>;
  /**
   * 앱 메뉴에서 온 명령을 구독합니다. 반환값을 호출하면 구독을 끊습니다.
   * 메뉴가 없는 환경(브라우저, 목)에서는 아무 명령도 오지 않으므로 화면 단축키도 함께 둡니다.
   */
  onMenuCommand(handler: (command: MenuCommand) => void): Promise<() => void>;

  // ----- 여러 창 -----

  /** 새 창을 만들어 앞으로 가져오고 그 이름을 돌려줍니다. */
  newWindow(): Promise<string>;
  /** 살아 있는 창 목록을 최근 사용 순으로 받습니다. */
  listWindows(): Promise<WindowInfo[]>;
  /**
   * 이 창을 뺀 모든 창을 차례로 닫고(창마다 저장 확인을 거침), 닫힌 창들에 열려 있던 파일 경로를 돌려줍니다.
   * 어느 창에서 사용자가 취소하면 거기서 멈추고 `close-declined` 로 거부합니다. 이미 닫힌 창은 닫힌 채입니다.
   */
  closeOtherWindows(): Promise<string[]>;
  /** 함께 쓰는 값을 바꿨음을 다른 창들에 알립니다. 이 창에는 오지 않습니다. */
  notifyWindows(topic: SharedTopic): Promise<void>;
  /** 다른 창이 함께 쓰는 값을 바꿨다는 알림을 구독합니다. 반환값을 호출하면 구독을 끊습니다. */
  onSharedChanged(handler: (topic: SharedTopic) => void): Promise<() => void>;
  /** 이 창이 쥔 문서를 보여 달라는 요청(같은 파일을 다시 열려 함)을 구독합니다. 반환값을 호출하면 구독을 끊습니다. */
  onActivateDoc(handler: (docId: DocId) => void): Promise<() => void>;

  /** 창을 여러 개 띄울 수 있는 환경인지입니다. false 면(브라우저, 목) 탭을 옮기거나 창을 합치는 항목을 보이지 않습니다. */
  supportsWindows(): boolean;
  /** 이 창을 앞으로 가져옵니다. 뒤에 있는 창이 사용자에게 물어야 할 때와 옮겨 온 탭을 받은 뒤에 씁니다. */
  bringToFront(): Promise<void>;
  /** 화면 논리 좌표에 있는 이 앱의 창입니다. 겹치면 최근에 쓴 창이고, 없으면 null 입니다. */
  windowAt(x: number, y: number): Promise<WindowAtPoint | null>;
  /**
   * 포인터의 지금 위치와 눌림입니다. macOS 밖이거나 읽지 못하면 거부합니다.
   * 끌기가 끝난 자리는 이것으로 압니다(`dragend` 의 화면 좌표는 잡은 위치만큼 어긋남). 끌기가 끝났는데 눌려 있으면 Esc 로
   * 취소한 것입니다.
   */
  pointerState(): Promise<PointerState>;
  /**
   * 무엇인가를 이 창 위로 끄는 동안의 포인터 자리를 구독합니다. 창 밖으로 나가거나 취소하면 null 이 옵니다.
   * 좌표는 제목 막대를 포함한 창의 왼쪽 위부터 잰 값이라, 뷰포트 좌표로 쓰려면 `PointerState.inset` 을 뺍니다.
   * 셸이 파일 끌기를 처리하느라 웹뷰에는 `drag`·`dragover` 가 오지 않으므로, 탭을 끌 때의 자리를 이것으로 압니다.
   */
  onDragOver(handler: (point: { x: number; y: number } | null) => void): Promise<() => void>;
  /** 이 창을 확인 없이 바로 없앱니다. 탭을 모두 다른 창에 내주어 확인할 것이 없을 때만 씁니다. */
  destroyWindow(): Promise<void>;

  /**
   * 탭 하나의 이동을 맡깁니다. 문서 세션은 닫지 않고 `payload`(화면 상태의 JSON)만 받을 창에 전해집니다.
   * 받는 창이 확정하면 `onTabAdopted`, 실패하거나 10초 안에 확정하지 않으면 `onTabTransferFailed` 가 이 창에 옵니다.
   */
  transferTabBegin(docId: DocId, payload: string, target: TransferTarget): Promise<TransferTicket>;
  /** 이 창이 받을 차례인 탭의 토큰들입니다. 새 창이 뜨면서 한 번 부릅니다. */
  pendingAdoptions(): Promise<string[]>;
  /** 받을 탭의 내용을 받습니다. 여러 번 불러도 같은 값입니다. */
  transferTabTake(token: string): Promise<IncomingTransfer>;
  /** 탭을 받았다고 확정합니다. 이때부터 문서의 주인은 이 창입니다. */
  transferTabCommit(token: string): Promise<void>;
  /** 이동을 그만둡니다. 보낸 창에 `reason` 과 함께 실패를 알립니다. */
  transferTabFail(token: string, reason: string): Promise<void>;
  /** 다른 모든 창에 탭을 이 창으로 보내라고 합니다. 탭을 내줄 창의 수를 돌려줍니다. */
  mergeAllWindows(): Promise<number>;
  /** 받을 탭이 생겼다는 알림을 구독합니다. 반환값을 호출하면 구독을 끊습니다. */
  onAdoptTab(handler: (token: string) => void): Promise<() => void>;
  /** 보낸 탭을 받는 창이 확정했다는 알림을 구독합니다. */
  onTabAdopted(handler: (moved: { token: string; docId: DocId }) => void): Promise<() => void>;
  /** 보낸 탭의 이동이 실패했다는 알림을 구독합니다. */
  onTabTransferFailed(handler: (failure: { token: string; reason: string }) => void): Promise<() => void>;
  /** 탭을 모두 `to` 창으로 보내라는 요청(모든 창 합치기)을 구독합니다. */
  onSendTabs(handler: (to: string) => void): Promise<() => void>;

  // ----- 앱 업데이트 -----

  /** 업데이트 상태를 받습니다. 네트워크를 쓰지 않습니다. */
  updateStatus(): Promise<UpdateInfo>;
  /**
   * 지금 확인하고 새 버전이면 받아서 준비해 둔 뒤 결과를 돌려줍니다(몇 분 걸릴 수 있음).
   * 확인·준비의 실패는 거부가 아니라 `failed` 상태로 옵니다.
   */
  updateCheck(): Promise<UpdateInfo>;
  /** 새 버전을 자동으로 확인하는지 받습니다. */
  updateAutoGet(): Promise<boolean>;
  /** 새 버전을 자동으로 확인할지 저장합니다. 다음 확인 시각부터 따릅니다. */
  updateAutoSet(enabled: boolean): Promise<void>;
  /**
   * 준비해 둔 새 버전을 적용하고 앱을 다시 시작합니다. 성공하면 풀리지 않고, 적용하지 못하면 다시 시작하지 않고 거부합니다.
   * `paths` 는 다시 시작한 뒤 열 파일입니다.
   * 셸의 재시작은 `onCloseRequested` 를 거치지 않으므로, 다른 창을 모두 닫고(`closeOtherWindows`) 이 창도 창 닫기와 같은
   * 저장 확인을 마친 뒤에만 부릅니다.
   */
  updateRestart(paths: string[]): Promise<void>;
  /** 화면에 보일 업데이트 상태(받아 둠·직접 설치 필요)가 바뀔 때를 구독합니다. 반환값을 호출하면 구독을 끊습니다. */
  onUpdateChanged(handler: (info: UpdateInfo) => void): Promise<() => void>;

  // ----- 주석 (M2) -----

  /**
   * `fromPage` 부터 최대 `pageCount` 쪽의 주석을 파일에 저장된 상태 그대로 읽습니다.
   * 미저장 연산은 반영되지 않습니다(프런트 스토어가 자기 연산을 겹쳐 봅니다).
   */
  listAnnotations(docId: DocId, fromPage: number, pageCount: number): Promise<AnnotationChunk>;
  /**
   * 미저장 연산을 코어에 순서대로 기록합니다(저널에도 남습니다). 파일은 바뀌지 않습니다.
   * 실행 취소는 되돌리는 연산을 새로 보내는 방식으로 합니다.
   */
  applyAnnotationOps(docId: DocId, ops: AnnotOp[]): Promise<void>;
  /**
   * 문서 상태 묶음(책갈피·책 쪽 번호 맞춤·읽던 자리)을 미저장 변경으로 코어에 기록합니다(저널에도 남습니다).
   * 파일은 바뀌지 않고, 다음 `save`/`saveAs` 가 미저장 변경 가운데 마지막 묶음을 파일에 씁니다.
   * 쪽 수를 넘는 책갈피가 있으면 거절합니다.
   */
  setDocState(docId: DocId, state: DocState): Promise<void>;
  /**
   * 지난 실행에서 남은 미저장 변경(주석 연산과 문서 상태 묶음)을 받습니다. 받은 변경은 계속 미저장 상태로 남습니다.
   */
  takeRecoveredOps(docId: DocId): Promise<RecoveredEdits>;
  /** 지난 실행에서 남은 미저장 연산을 버립니다. */
  discardRecoveredOps(docId: DocId): Promise<void>;
  /** 미저장 연산을 파일에 기록합니다. 성공하면 미저장 연산과 저널이 비워집니다. */
  save(docId: DocId): Promise<SaveOutcome>;
  /**
   * 미저장 연산을 반영한 사본을 `path` 에 쓰고, 이 세션이 그 파일을 가리키게 바꿉니다.
   * 원본 파일은 바뀌지 않습니다. `docId` 는 그대로이고 경로·크기가 바뀐 정보를 돌려줍니다.
   */
  saveAs(docId: DocId, path: string): Promise<DocumentInfo>;
  /** 취소하면 null 입니다. exactPath를 켜면 덮어쓰기를 확인한 경로 그대로 돌려줍니다(확장자 보완 생략). */
  pickSavePath(suggestedName: string, options?: { exactPath: boolean }): Promise<string | null>;
  /** 텍스트 박스에 쓰는 글꼴 정보를 받습니다. */
  textBoxFont(): Promise<TextBoxFont>;

  // ----- 쪽 작업 (M3) -----

  /**
   * 쪽 편집(순서 변경·삭제·회전)을 파일에 씁니다. `targetPath` 가 없으면 열린 파일을 바꾸고,
   * 있으면 그 경로에 새로 쓴 뒤 이 세션이 그 파일을 가리키게 합니다(원본은 그대로).
   * `docId` 는 그대로이고 쪽 수·경로·크기가 바뀐 정보를 돌려줍니다. 끝난 뒤 `pageSizes` 를 다시 받아야 합니다.
   * 미저장 변경(주석 연산·문서 상태 묶음)이 남아 있으면 거절합니다.
   * `docState` 를 주면 쪽 편집과 같은 쓰기에 그 묶음(새 쪽 번호 기준)을 파일에 기록하고 응답의 `docState` 로 돌려줍니다.
   * 주지 않으면 파일의 묶음을 건드리지 않습니다.
   */
  applyPageEdits(docId: DocId, edit: PageEdit, targetPath?: string, docState?: DocState): Promise<DocumentInfo>;
  /** 고른 쪽 범위들을 순서대로 이어 `targetPath` 에 새 파일로 씁니다. 쓴 쪽 수를 돌려줍니다. */
  extractPages(docId: DocId, ranges: PageRange[], targetPath: string): Promise<number>;
  /** 고른 쪽의 미저장 주석까지 사본에 반영합니다. 원본 세션을 유지하고 쓴 쪽 수를 돌려줍니다. */
  exportAnnotatedPages(docId: DocId, ranges: PageRange[], targetPath: string): Promise<number>;
  /**
   * 문서를 `pagesPerFile` 쪽씩 잘라 `targetDir` 에 `<baseName>-001.pdf` 식의 이름으로 씁니다.
   * 만든 파일 경로를 순서대로 돌려줍니다. 같은 이름의 파일이 이미 있으면 거절하고 아무것도 쓰지 않습니다.
   */
  splitEvery(docId: DocId, pagesPerFile: number, targetDir: string, baseName: string): Promise<string[]>;
  /** 여러 PDF 를 순서대로 이어 `targetPath` 에 새 파일로 씁니다. 합친 쪽 수를 돌려줍니다. */
  mergeFiles(paths: string[], targetPath: string): Promise<number>;
  /**
   * 열린 문서의 파일을 OS 인쇄 대화상자로 보냅니다. 파일에 저장된 내용만 인쇄하므로
   * 미저장 주석이 있으면 화면이 먼저 저장합니다. 사용자가 취소해도 오류가 아닙니다.
   */
  print(docId: DocId): Promise<void>;

  /** 폴더 선택 대화상자를 띄워 고른 폴더 경로를 받습니다. 취소하면 null 입니다. */
  pickFolder(): Promise<string | null>;
  /** UTF-8 텍스트 파일을 씁니다(주석 요약 내보내기). 같은 경로의 파일은 덮어씁니다. */
  writeTextFile(path: string, text: string): Promise<void>;
  /** 디스크에 쌓인 데이터 크기를 받습니다. */
  cacheInfo(): Promise<CacheInfo>;
  /** 썸네일 캐시를 비웁니다. 지운 바이트 수를 돌려줍니다. */
  clearThumbnailCache(): Promise<number>;
  /** 최근 파일 기록(문서별 보기 위치 포함)을 지웁니다. 즐겨찾기와 책갈피는 남깁니다. */
  clearRecent(): Promise<void>;

  // ----- 읽기 편의 -----

  /** 파일 경로에 딸린 보기 설정을 받습니다. 없으면 `EMPTY_DOC_SETTINGS` 와 같은 값입니다. */
  docSettings(path: string): Promise<DocSettings>;
  /** 파일 경로의 보기 설정 전체를 바꿔 씁니다. 모두 비어 있으면 그 경로 항목을 지웁니다. */
  setDocSettings(path: string, settings: DocSettings): Promise<void>;

  /** 한 쪽의 링크 목록을 받습니다. 없으면 빈 배열입니다. */
  pageLinks(docId: DocId, page: number): Promise<PageLink[]>;
  /** 한 쪽의 사각형 안에 있는 글자를 받습니다(글자층이 있는 쪽). 없으면 빈 문자열입니다. */
  regionText(docId: DocId, page: number, rect: PdfRect): Promise<string>;
  /**
   * 쪽의 한 영역을 그려 글자를 인식합니다(스캔 쪽용, 그 영역만 인식하고 결과를 저장하지 않음).
   * 줄은 위에서 아래 순서로 줄바꿈해 잇습니다. 글자를 찾지 못하면 빈 문자열입니다.
   * 지원하지 않는 운영체제에서는 `unsupported` 오류로 거부됩니다.
   */
  recognizeText(request: RegionRequest): Promise<string>;

  /** 저장된 문서의 지정 범위를 인식합니다. 인식한 쪽이 없으면 사본을 만들지 않습니다. */
  startDocumentOcr(docId: DocId, targetPath: string, ranges: PageRange[], jobId: string,
    onProgress: (progress: OcrProgress) => void): Promise<OcrProgress>;
  /** 취소 요청 후에도 시작 명령이 끝날 때까지 작업 상태를 유지합니다. */
  cancelDocumentOcr(jobId: string): Promise<void>;
  /** 글자를 클립보드에 넣습니다. */
  copyText(text: string): Promise<void>;
  /** 쪽의 한 영역을 그려 그림으로 클립보드에 넣습니다. */
  copyImage(request: RegionRequest): Promise<void>;
  /**
   * 주소를 기본 프로그램(브라우저·메일)으로 엽니다. http, https, mailto 만 받고 그 밖은 거부합니다.
   * 화면이 사용자에게 주소를 보여 주고 확인을 받은 뒤에 부릅니다.
   */
  openExternal(url: string): Promise<void>;

  /** 창을 전체 화면으로 바꾸거나 되돌립니다. */
  setFullscreen(on: boolean): Promise<void>;
  /** 창이 지금 전체 화면인지 알려 줍니다. OS 쪽에서 바뀐 경우를 맞출 때 씁니다. */
  isFullscreen(): Promise<boolean>;
  /**
   * 창 제목에 문서 이름을 보입니다(탭 줄을 숨겼을 때 문서 이름과 저장 안 됨 표시의 자리).
   * `name` 이 null 이면 기본 제목으로 되돌립니다. `dirty` 면 저장하지 않은 변경 표시를 붙입니다.
   * 개발 실행이 붙이는 제목 머리말은 그대로 둡니다.
   */
  setDocumentTitle(name: string | null, dirty: boolean): Promise<void>;
}
