// 쪽 개요(격자)입니다. 문서 영역 전체를 덮어 모든 쪽의 썸네일을 보여 주고, 쪽 편집(순서·회전·삭제·빈 쪽 넣기)을 모읍니다.
// - 가상화: 보이는 줄(+여유 줄)만 DOM 에 두고 그 칸만 썸네일을 요청합니다. 칸이 사라지면 시작 전 요청을 취소합니다.
// - 편집하지 않는 중(편집·선택이 없음)에 쪽을 누르면 그 쪽으로 이동하고 닫습니다.
//   Shift·Cmd/Ctrl+클릭이나 키보드로 고르기 시작하면 클릭은 고르기가 됩니다(이동은 두 번 누르기·Enter).
// - 끌어서 순서를 바꾸고(끌 곳 표시선), 키보드로도 모든 편집을 할 수 있습니다.
// - 빈 쪽은 마지막으로 고른 쪽 뒤(고른 쪽이 없으면 맨 끝)에 넣고, 적용 전까지 흰 종이로 보입니다(썸네일을 요청하지 않음).
// - 쪽을 눌러 이동하면 이동 기록(뒤로·앞으로)에 남깁니다.
// - 열려 있는 동안 실행 취소·다시 실행·쪽 개요 명령을 이 화면이 받습니다(메뉴 경로 포함).
// - 위쪽 막대는 늘 한 줄·같은 높이입니다. 폭이 모자라면 문구를 먼저 줄이고 보조 단추를 더보기 메뉴로 접습니다(`overview-bar.ts`).
// - 닫히면 문서 영역으로 포커스를 보냅니다.
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { registerCommand, runCommand } from '../chrome/commands';
import { returnFocusToDocument } from '../chrome/focus-document';
import { BookmarkIcon, CloseIcon, MoreIcon, RedoIcon, TrashIcon, UndoIcon } from '../chrome/icons';
import { MenuButton, type MenuEntry } from '../chrome/MenuButton';
import { ariaKeyShortcuts, formatCombo, isEditableTarget, isMacPlatform } from '../chrome/shortcuts';
import { thumbnailRequestSize } from '../chrome/thumbnail-layout';
import { ThumbnailAbortError, thumbnailLoader } from '../chrome/thumbnail-loader';
import { tooltipText } from '../chrome/tooltip';
import { getBackend, type Bitmap, type PageSize } from '../ipc';
import { jumpTo } from '../store';
import { useBookmarkStore } from '../store/bookmarks';
import { useViewerState } from '../viewer';
import { applyPageEditsFlow, confirmCloseOverview, installPagesCloseGuard } from './actions';
import type { PageOverviewProps } from './contract';
import { showSplitDialog } from './dialogs';
import {
  insertBlank,
  isBlank,
  isEdited,
  moveItems,
  moveItemsBy,
  movedPositions,
  nextBlankId,
  rotateItems,
  summarizeEdit,
  summaryHasEdits,
  toggleDeleteItems,
  type PageItem,
  type Rotation,
} from './edit-model';
import {
  THUMB_BOX_SIZES,
  cellRect,
  computeGridLayout,
  dropTargetAt,
  fitPageInBox,
  scrollTopToRevealCell,
  visibleCellRange,
  type DropTarget,
  type GridLayout,
  type ThumbSize,
} from './grid-layout';
import { BlankPageIcon, RestoreIcon, RotateLeftIcon, RotateRightIcon, SplitIcon } from './icons';
import {
  NOTICE_VISIBLE_MS,
  barFoldsAt,
  moreMenuSections,
  overviewSummary,
  visibleNotice,
  type MoreItemId,
  type SummaryView,
} from './overview-bar';
import { usePagesStore } from './pages-store';
import {
  clearSelection,
  clickSelect,
  emptySelection,
  lastChosen,
  moveFocus,
  selectAll,
  toggleFocused,
  type Selection,
} from './selection';
import { useBarFold, useClippedText } from './use-bar-fold';
import './pages.css';

const LABEL_HEIGHT = 22;
const GAP = 16;
const PADDING = 20;
const OVERSCAN_ROWS = 2;
/** 이만큼(px) 움직여야 끌기로 봅니다(누르기만 한 클릭과 구분). */
const DRAG_THRESHOLD = 6;
/** 가장자리에서 이 거리(px) 안으로 끌면 목록이 저절로 스크롤됩니다. */
const AUTOSCROLL_EDGE = 48;
/** 저절로 스크롤할 때 한 화면에 움직이는 최대 거리(px)입니다. */
const AUTOSCROLL_MAX = 22;
const SIZE_ORDER: readonly ThumbSize[] = ['small', 'medium', 'large'];
const SIZE_LABELS: Readonly<Record<ThumbSize, string>> = { small: '작게', medium: '보통', large: '크게' };
const EMPTY_ITEMS: readonly PageItem[] = [];
const EMPTY_SELECTION: Selection = emptySelection();

/** 진행 중인 끌기입니다. 화면에 드러나지 않는 값은 ref 에 둡니다. */
interface DragSession {
  pointerId: number;
  source: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  active: boolean;
  moving: ReadonlySet<number>;
}

/** 화면에 그릴 끌기 상태입니다. */
interface DragView {
  target: DropTarget;
  count: number;
  x: number;
  y: number;
  moving: ReadonlySet<number>;
}

/** 칸의 DOM id 입니다. */
function cellDomId(tabId: string, source: number): string {
  return `overview-${tabId}-${source}`;
}

/** 이벤트가 열린 popover 메뉴(더보기) 안에서 왔는지 확인합니다. 메뉴의 Esc·글자 키는 메뉴가 받습니다. */
function fromPopover(target: EventTarget): boolean {
  return target instanceof Element && target.closest('[popover]') !== null;
}

/** 회전 각도를 사람이 읽을 말로 바꿉니다. */
function rotationText(rotateBy: Rotation): string {
  if (rotateBy === 90) return '오른쪽으로 90° 회전';
  if (rotateBy === 270) return '왼쪽으로 90° 회전';
  return '180° 회전';
}

/** 쪽 개요입니다. */
export function PageOverview({ tab, onClose }: PageOverviewProps) {
  const tabId = tab.id;
  const pageCount = tab.doc.pageCount;
  const isMac = useMemo(() => isMacPlatform(), []);
  const viewerState = useViewerState(tabId);
  const currentPage = viewerState?.page ?? 0;
  const latestPage = useRef(currentPage);
  latestPage.current = currentPage;
  const latestClose = useRef(onClose);
  latestClose.current = onClose;

  const editor = usePagesStore((state) => state.tabs.get(tabId));
  const thumbSize = usePagesStore((state) => state.thumbSize);
  const bookmarkList = useBookmarkStore((state) => state.tabs.get(tabId)?.list);
  const bookmarked = useMemo(() => new Set((bookmarkList ?? []).map((bookmark) => bookmark.page)), [bookmarkList]);

  const rootRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [scrollTop, setScrollTop] = useState(0);
  const scrollFrame = useRef(0);
  const [drag, setDrag] = useState<DragView | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const autoscrollFrame = useRef(0);
  const suppressClick = useRef(false);
  const centeredOnce = useRef(false);
  /** 개요를 열기 전에 포커스가 있던 곳입니다(문서 영역에 포커스를 줄 수 없을 때만 돌아감). */
  const previousFocus = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const helpId = useId();

  // 편집 상태를 준비합니다. 편집도 선택도 없으면 포커스를 지금 보는 쪽에 둡니다.
  useLayoutEffect(() => {
    installPagesCloseGuard();
    const store = usePagesStore.getState();
    const page = Math.max(0, Math.min(pageCount - 1, latestPage.current));
    store.ensureTab(tabId, pageCount, page);
    const current = usePagesStore.getState().tabs.get(tabId);
    if (current && !isEdited(current.present) && current.selection.selected.size === 0 && current.selection.focus !== page) {
      store.setSelection(tabId, emptySelection(page));
    }
    centeredOnce.current = false;
  }, [tabId, pageCount]);

  const ready = editor !== undefined && editor.pageCount === pageCount;
  const items = ready ? editor.present.items : EMPTY_ITEMS;
  const selection = ready ? editor.selection : EMPTY_SELECTION;
  const busy = ready && editor.busy;
  const revision = editor?.revision ?? 0;
  const box = THUMB_BOX_SIZES[thumbSize];
  const order = useMemo(() => items.map((item) => item.source), [items]);
  const summary = useMemo(() => summarizeEdit({ items }), [items]);
  const edited = summaryHasEdits(summary);
  /** 칸마다 순서가 바뀐 쪽이나 빈 쪽이면 새 쪽 번호, 아니면 -1 입니다(번호 옆에 '→ N' 으로 표시). */
  const movedTo = useMemo(() => movedPositions({ items }), [items]);
  const layout = useMemo(
    () => computeGridLayout(items.length, viewport.width, { box, labelHeight: LABEL_HEIGHT, gap: GAP, padding: PADDING }),
    [items.length, viewport.width, box],
  );
  const layoutRef = useRef<GridLayout>(layout);
  layoutRef.current = layout;
  const focusIndex = useMemo(() => (selection.focus === null ? -1 : order.indexOf(selection.focus)), [order, selection.focus]);
  const range = visibleCellRange(layout, scrollTop, viewport.height, OVERSCAN_ROWS);

  // ----- 위쪽 막대: 한 줄 맞추기·요약 자리 -----
  const barRef = useRef<HTMLElement>(null);
  const summaryRef = useRef<HTMLParagraphElement>(null);
  const selectedCount = selection.selected.size;
  const metaText = `${selectedCount > 0 ? `${selectedCount}쪽 고름 · ` : ''}${pageCount}쪽`;
  const { level: foldLevel, width: barWidth } = useBarFold(barRef, metaText.length);
  const folds = barFoldsAt(foldLevel);
  const status = editor?.status ?? null;
  // 열 때 남아 있던 안내는 지난 것이므로 다시 보이지 않습니다. 새 안내는 잠깐 보인 뒤 사라집니다.
  const [expiredNoticeId, setExpiredNoticeId] = useState(() => usePagesStore.getState().tabs.get(tabId)?.status?.id ?? 0);
  useEffect(() => {
    if (!status?.visible) return;
    const id = status.id;
    const timer = setTimeout(() => setExpiredNoticeId(id), NOTICE_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [status]);
  const hint: SummaryView = {
    text: `Shift·${isMac ? '⌘' : 'Ctrl'}+클릭으로 여러 쪽을 고르고, 끌어서 순서를 바꿉니다`,
    short: '끌어서 순서 바꾸기',
    tone: 'hint',
  };
  const summaryView = overviewSummary({
    progress: editor?.progress ?? null,
    notice: visibleNotice(status, expiredNoticeId),
    allDeleted: ready && summary.remaining === 0,
    edits: edited ? summary : null,
    hint,
  });
  // 전체 문구가 잘리면 짧은 문구로 바꾸고, 전체 문구는 툴팁으로 보여 줍니다.
  const summaryClipped = useClippedText(summaryRef, `${summaryView.text}|${barWidth}|${foldLevel}`);

  // 화면 크기를 따라갑니다(사이드바 열고 닫기·창 크기 조절).
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 열리면 목록에 포커스를 둡니다. 닫히면(쪽을 골라 이동, Esc, 닫기 단추) 문서 영역으로 포커스를 보냅니다.
  // 개요는 문서를 덮는 보기이므로 닫은 뒤에는 문서를 읽는 것이 다음 일입니다(열 때 누른 도구 줄 단추로 돌아가지 않음).
  // 개요 밖(도구 줄 단추 등)에 포커스가 있으면 앱 공통 규칙(`returnFocusToDocument`)에 맡깁니다:
  // 포인터로 누른 단추면 문서로, 키보드로 들어간 단추면 그대로 둡니다.
  useEffect(() => {
    const root = rootRef.current;
    const active = document.activeElement;
    // 개발 모드에서 효과가 두 번 돌 때(두 번째에는 이미 격자에 포커스가 있음) 처음 기억한 자리를 지킵니다.
    if (active instanceof HTMLElement && !(root?.contains(active) ?? false)) previousFocus.current = active;
    scrollRef.current?.focus({ preventScroll: true });
    return () => {
      returnFocusToDocument(tabId);
      // 문서 영역에 줄 수 없으면(문서 패널이 없는 하니스 등) 열기 전 자리로 돌려보냅니다. 위 처리 뒤 화면에서 확인합니다.
      requestAnimationFrame(() => {
        const now = document.activeElement;
        const previous = previousFocus.current;
        if ((!now || now === document.body) && previous?.isConnected) previous.focus({ preventScroll: true });
      });
    };
  }, [tabId]);

  useEffect(
    () => () => {
      cancelAnimationFrame(scrollFrame.current);
      cancelAnimationFrame(autoscrollFrame.current);
    },
    [],
  );

  // 포커스한 칸이 보이도록 스크롤합니다. 처음 한 번은 가운데에 둡니다.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || element.clientHeight === 0 || focusIndex < 0 || viewport.width === 0) return;
    let target: number | null;
    if (!centeredOnce.current) {
      centeredOnce.current = true;
      const rect = cellRect(layout, focusIndex);
      target = Math.max(0, rect.y - (element.clientHeight - rect.height) / 2);
    } else {
      target = scrollTopToRevealCell(layout, focusIndex, element.scrollTop, element.clientHeight);
    }
    if (target !== null) {
      element.scrollTop = target;
      setScrollTop(element.scrollTop);
    }
  }, [focusIndex, layout, viewport.width]);

  /** 스크롤 위치를 한 화면에 한 번만 반영합니다. */
  const onScroll = () => {
    cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = requestAnimationFrame(() => {
      if (scrollRef.current) setScrollTop(scrollRef.current.scrollTop);
    });
  };

  // ----- 상태 바꾸기 -----

  /** 지금 편집 상태를 스토어에서 바로 읽습니다(닫힌 값이 낡지 않게). */
  const readEditor = useCallback(() => {
    const current = usePagesStore.getState().tabs.get(tabId);
    return current && current.pageCount === pageCount ? current : null;
  }, [tabId, pageCount]);

  const select = useCallback((next: Selection) => usePagesStore.getState().setSelection(tabId, next), [tabId]);
  const announce = useCallback((text: string) => usePagesStore.getState().announce(tabId, text), [tabId]);

  /** 고른 쪽들을 돌립니다(빈 쪽은 돌리지 않음). */
  const rotate = useCallback(
    (delta: 90 | -90) => {
      const current = readEditor();
      if (!current || current.busy) return;
      const targets = current.selection.selected;
      if (targets.size === 0) return announce('돌릴 쪽을 먼저 고르세요.');
      const count = current.present.items.filter((item) => targets.has(item.source) && !isBlank(item)).length;
      if (count === 0) return announce('빈 쪽은 돌리지 않습니다.');
      usePagesStore
        .getState()
        .edit(tabId, (state) => rotateItems(state, targets, delta), `${count}쪽을 ${delta > 0 ? '오른쪽' : '왼쪽'}으로 돌렸습니다.`);
    },
    [readEditor, announce, tabId],
  );

  /** 고른 쪽들의 삭제 표시를 뒤집고, 고른 빈 쪽은 뺍니다(넣은 것을 취소). */
  const toggleDelete = useCallback(() => {
    const current = readEditor();
    if (!current || current.busy) return;
    const targets = current.selection.selected;
    if (targets.size === 0) return announce('지울 쪽을 먼저 고르세요.');
    const chosen = current.present.items.filter((item) => targets.has(item.source));
    const pages = chosen.filter((item) => !isBlank(item));
    const blanks = chosen.length - pages.length;
    const restoring = pages.length > 0 && pages.every((item) => item.deleted);
    const parts: string[] = [];
    if (pages.length > 0) parts.push(restoring ? `${pages.length}쪽을 되살렸습니다.` : `${pages.length}쪽을 삭제 예정으로 표시했습니다.`);
    if (blanks > 0) parts.push(`빈 쪽 ${blanks}개를 뺐습니다.`);
    usePagesStore.getState().edit(tabId, (state) => toggleDeleteItems(state, targets), parts.join(' '));
  }, [readEditor, announce, tabId]);

  /** 마지막으로 고른 쪽 뒤에(고른 쪽이 없으면 맨 끝에) 빈 쪽 하나를 넣고, 넣은 빈 쪽을 고릅니다. 크기는 이웃 쪽을 따릅니다. */
  const pageSizes = tab.pageSizes;
  const insertBlankPage = useCallback(() => {
    const current = readEditor();
    if (!current || current.busy) return;
    const after = lastChosen(current.selection, current.present.items.map((item) => item.source));
    const id = nextBlankId(current.present);
    const inserted = usePagesStore
      .getState()
      .edit(
        tabId,
        (state) => insertBlank(state, after, (source) => pageSizes[source], id),
        after === null ? '맨 끝에 빈 쪽을 넣었습니다.' : '고른 쪽 뒤에 빈 쪽을 넣었습니다.',
      );
    if (inserted) select({ selected: new Set([id]), anchor: id, focus: id });
  }, [readEditor, select, pageSizes, tabId]);

  /** 고른 쪽들을 칸 수만큼 옮기거나(`delta`) 맨 앞·맨 뒤(`edge`)로 옮깁니다. */
  const moveSelected = useCallback(
    (delta: number, edge?: 'start' | 'end') => {
      const current = readEditor();
      if (!current || current.busy) return;
      const targets = current.selection.selected;
      if (targets.size === 0) return announce('옮길 쪽을 먼저 고르세요.');
      const length = current.present.items.length;
      usePagesStore
        .getState()
        .edit(
          tabId,
          (state) => (edge ? moveItems(state, targets, edge === 'start' ? 0 : length) : moveItemsBy(state, targets, delta)),
          `${targets.size}쪽을 옮겼습니다.`,
        );
    },
    [readEditor, announce, tabId],
  );

  /** 그 쪽으로 이동하고 개요를 닫습니다(편집이 없을 때만). */
  const navigate = useCallback(
    (source: number) => {
      const current = readEditor();
      if (current && isEdited(current.present)) {
        announce('적용하지 않은 편집이 있어 이동하지 않았습니다. 적용하거나 되돌린 뒤 이동하세요.');
        return;
      }
      if (current) select(clearSelection(current.selection));
      jumpTo(tabId, source);
      latestClose.current();
    },
    [readEditor, announce, select, tabId],
  );

  /**
   * 적용 흐름이 끝난 뒤 포커스를 격자로 되돌립니다.
   * - 포커스가 사라졌으면(누른 단추가 화면에서 빠짐) 언제나 되돌립니다.
   * - 적용에 성공했고 포커스가 위쪽 막대에 남아 있으면 되돌립니다. 적용 단추는 그 자리에 남지만 편집이 없어져 비활성이 되므로,
   *   다음 일(쪽 고르기)을 바로 이어 할 수 있게 합니다. 취소했으면 누른 단추에 그대로 둡니다.
   */
  const refocusGrid = useCallback((applied: boolean) => {
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected;
    const inBar = active instanceof Element && active.closest('.page-overview__bar') !== null;
    if (lost || (applied && inBar)) scrollRef.current?.focus({ preventScroll: true });
  }, []);

  /** 편집을 적용하고, 끝나면 포커스를 격자로 되돌립니다. */
  const apply = useCallback(
    async (mode: 'replace' | 'save-as') => {
      refocusGrid(await applyPageEditsFlow(tabId, mode));
    },
    [tabId, refocusGrid],
  );

  /** 모든 편집을 되돌리고 포커스를 격자로 옮깁니다. */
  const revertAll = useCallback(() => {
    usePagesStore.getState().revert(tabId);
    scrollRef.current?.focus({ preventScroll: true });
  }, [tabId]);

  /** 개요를 닫아 달라고 합니다. 적용하지 않은 편집이 있으면 묻습니다. */
  const requestClose = useCallback(async () => {
    if ((await confirmCloseOverview(tabId)) === 'close') latestClose.current();
  }, [tabId]);

  /** 썸네일 크기를 한 단계 키우거나(1) 줄입니다(-1). */
  const stepSize = useCallback((delta: 1 | -1) => {
    const store = usePagesStore.getState();
    const index = SIZE_ORDER.indexOf(store.thumbSize);
    const next = SIZE_ORDER[Math.max(0, Math.min(SIZE_ORDER.length - 1, index + delta))];
    if (next) store.setThumbSize(next);
  }, []);

  // 열려 있는 동안 실행 취소·다시 실행·쪽 개요 명령(메뉴·단축키)을 이 화면이 받습니다.
  useEffect(() => {
    const modalOpen = () => document.querySelector('dialog:modal') !== null;
    const offs = [
      registerCommand('undo', () => {
        if (!modalOpen()) usePagesStore.getState().undo(tabId);
      }),
      registerCommand('redo', () => {
        if (!modalOpen()) usePagesStore.getState().redo(tabId);
      }),
      registerCommand('overview', () => {
        if (!modalOpen()) void requestClose();
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [tabId, requestClose]);

  // ----- 키보드 -----

  /** 개요 어디서나 받는 키입니다(Esc, 실행 취소, 회전, 삭제, 모두 고르기, 크기). */
  const onRootKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || isEditableTarget(event.target)) return;
    // 더보기 메뉴 안의 키는 메뉴가 처리합니다(Esc 로 메뉴만 닫고 개요는 닫지 않음).
    if (fromPopover(event.target)) return;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const { code, key } = event;
    if (key === 'Escape') {
      event.preventDefault();
      if (dragRef.current?.active) return cancelDrag();
      const current = readEditor();
      if (current && current.selection.selected.size > 0) return select(clearSelection(current.selection));
      void requestClose();
      return;
    }
    if (mod && !event.altKey && code === 'KeyZ') {
      event.preventDefault();
      runCommand(event.shiftKey ? 'redo' : 'undo', 'shortcut');
      return;
    }
    if (mod && !isMac && !event.shiftKey && code === 'KeyY') {
      event.preventDefault();
      runCommand('redo', 'shortcut');
      return;
    }
    if (mod && !event.shiftKey && !event.altKey && code === 'KeyA') {
      event.preventDefault();
      const current = readEditor();
      if (current) select(selectAll(current.selection, current.present.items.map((item) => item.source)));
      return;
    }
    if (mod && (code === 'Equal' || code === 'NumpadAdd')) {
      event.preventDefault();
      return stepSize(1);
    }
    if (mod && (code === 'Minus' || code === 'NumpadSubtract')) {
      event.preventDefault();
      return stepSize(-1);
    }
    // 검색 막대는 개요 뒤에 가려지므로 개요가 열린 동안에는 열지 않습니다.
    if (mod && code === 'KeyF') {
      event.preventDefault();
      return announce('쪽 개요를 닫은 뒤 검색할 수 있습니다.');
    }
    if (mod || event.altKey) return;
    if (code === 'BracketLeft' || code === 'BracketRight') {
      event.preventDefault();
      return rotate(code === 'BracketRight' ? 90 : -90);
    }
    if (key === 'Delete' || key === 'Backspace') {
      event.preventDefault();
      return toggleDelete();
    }
    // 개요 뒤 문서에 작용하는 글자 단축키(주석 도구 등)가 돌지 않게 보조키 없는 글자 키를 막습니다.
    if (/^Key[A-Z]$/.test(code)) event.preventDefault();
  };

  /** 격자 목록에서 받는 키입니다(포커스 이동·선택·옮기기·이동). */
  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const current = readEditor();
    if (!current) return;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const columns = layoutRef.current.columns;
    const pageRows = Math.max(1, Math.floor(viewport.height / (layoutRef.current.cellHeight + GAP)));
    const steps: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -columns,
      ArrowDown: columns,
      PageUp: -columns * pageRows,
      PageDown: columns * pageRows,
      Home: 0,
      End: 0,
    };
    if (event.key in steps) {
      event.preventDefault();
      const delta = steps[event.key] ?? 0;
      const edge = event.key === 'Home' ? 'start' : event.key === 'End' ? 'end' : undefined;
      if (event.altKey) {
        if (!current.busy) moveSelected(delta, edge);
        return;
      }
      const to = edge === 'start' ? 0 : edge === 'end' ? order.length - 1 : undefined;
      select(moveFocus(current.selection, order, delta, { shift: event.shiftKey, mod }, to));
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      const focus = current.selection.focus;
      if (event.shiftKey && focus !== null) select(clickSelect(current.selection, order, focus, { shift: true, mod: true }));
      else select(toggleFocused(current.selection));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (current.selection.focus !== null) navigate(current.selection.focus);
    }
  };

  // ----- 마우스: 누르기·끌기 -----

  /** 끌기 중인 포인터 위치를 격자 내용 좌표로 바꿔 놓을 자리를 다시 계산합니다. */
  const updateDropTarget = useCallback(() => {
    const session = dragRef.current;
    const element = scrollRef.current;
    if (!session?.active || !element) return;
    const rect = element.getBoundingClientRect();
    const target = dropTargetAt(
      layoutRef.current,
      session.lastX - rect.left + element.scrollLeft,
      session.lastY - rect.top + element.scrollTop,
    );
    setDrag({ target, count: session.moving.size, x: session.lastX, y: session.lastY, moving: session.moving });
  }, []);

  /** 가장자리 가까이 끌고 있으면 목록을 저절로 스크롤합니다. */
  const autoscroll = useCallback(() => {
    const session = dragRef.current;
    const element = scrollRef.current;
    autoscrollFrame.current = 0;
    if (!session?.active || !element) return;
    const rect = element.getBoundingClientRect();
    let speed = 0;
    if (session.lastY < rect.top + AUTOSCROLL_EDGE) speed = -(1 - Math.max(0, session.lastY - rect.top) / AUTOSCROLL_EDGE);
    else if (session.lastY > rect.bottom - AUTOSCROLL_EDGE) speed = 1 - Math.max(0, rect.bottom - session.lastY) / AUTOSCROLL_EDGE;
    if (speed === 0) return;
    element.scrollTop += Math.round(Math.max(-1, Math.min(1, speed)) * AUTOSCROLL_MAX);
    updateDropTarget();
    autoscrollFrame.current = requestAnimationFrame(autoscroll);
  }, [updateDropTarget]);

  /** 끌기를 취소합니다(Esc, 포인터 잃음). 이어지는 클릭은 무시합니다. */
  const cancelDrag = useCallback(() => {
    const session = dragRef.current;
    dragRef.current = null;
    cancelAnimationFrame(autoscrollFrame.current);
    autoscrollFrame.current = 0;
    setDrag(null);
    if (session?.active) {
      suppressClick.current = true;
      try {
        scrollRef.current?.releasePointerCapture(session.pointerId);
      } catch {
        // 이미 풀린 포인터입니다.
      }
    }
  }, []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    suppressClick.current = false;
    if (event.button !== 0 || busy) return;
    const cell = (event.target as Element).closest<HTMLElement>('[data-source]');
    if (!cell) return;
    dragRef.current = {
      pointerId: event.pointerId,
      source: Number(cell.dataset.source),
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      active: false,
      moving: new Set(),
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    session.lastX = event.clientX;
    session.lastY = event.clientY;
    if (!session.active) {
      if (Math.hypot(event.clientX - session.startX, event.clientY - session.startY) < DRAG_THRESHOLD) return;
      const current = readEditor();
      if (!current || current.busy) {
        dragRef.current = null;
        return;
      }
      // 고른 쪽을 끌면 고른 쪽 전부를, 고르지 않은 쪽을 끌면 그 쪽만 옮깁니다(그 쪽을 고름).
      if (current.selection.selected.has(session.source)) session.moving = new Set(current.selection.selected);
      else {
        session.moving = new Set([session.source]);
        select(clickSelect(current.selection, order, session.source));
      }
      session.active = true;
      scrollRef.current?.setPointerCapture(event.pointerId);
    }
    updateDropTarget();
    if (!autoscrollFrame.current) autoscrollFrame.current = requestAnimationFrame(autoscroll);
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragRef.current = null;
    cancelAnimationFrame(autoscrollFrame.current);
    autoscrollFrame.current = 0;
    if (!session.active) return;
    suppressClick.current = true;
    const element = scrollRef.current;
    setDrag(null);
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const target = dropTargetAt(layoutRef.current, event.clientX - rect.left + element.scrollLeft, event.clientY - rect.top + element.scrollTop);
    usePagesStore
      .getState()
      .edit(tabId, (state) => moveItems(state, session.moving, target.index), `${session.moving.size}쪽을 옮겼습니다.`);
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    const cell = (event.target as Element).closest<HTMLElement>('[data-source]');
    const current = readEditor();
    if (!cell || !current || current.busy) return;
    const source = Number(cell.dataset.source);
    const mod = isMac ? event.metaKey : event.ctrlKey;
    if (event.shiftKey || mod) {
      select(clickSelect(current.selection, order, source, { shift: event.shiftKey, mod }));
      return;
    }
    const choosing = isEdited(current.present) || current.selection.selected.size > 0;
    if (choosing) select(clickSelect(current.selection, order, source));
    else navigate(source);
  };

  const onDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const cell = (event.target as Element).closest<HTMLElement>('[data-source]');
    if (cell) navigate(Number(cell.dataset.source));
  };

  // ----- 그리기 -----

  const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
  const requestSize = thumbnailRequestSize(box, dpr);
  const cells: ReactNode[] = [];
  for (let index = range.start; index < range.end; index += 1) {
    const item = items[index];
    if (!item) continue;
    const rect = cellRect(layout, index);
    cells.push(
      <PageCell
        key={item.source}
        id={cellDomId(tabId, item.source)}
        docId={tab.doc.docId}
        revision={revision}
        item={item}
        x={rect.x}
        y={rect.y}
        box={box}
        size={isBlank(item) ? item.blank : tab.pageSizes[item.source]}
        requestSize={requestSize}
        movedTo={movedTo[index] ?? -1}
        selected={selection.selected.has(item.source)}
        focused={item.source === selection.focus}
        current={item.source === currentPage}
        bookmarked={bookmarked.has(item.source)}
        lifted={drag !== null && drag.moving.has(item.source)}
        position={index + 1}
        total={items.length}
      />,
    );
  }
  const focusRendered = focusIndex >= range.start && focusIndex < range.end && selection.focus !== null;
  // 고른 원래 쪽이 모두 삭제 예정이면 삭제 단추가 '되살리기'입니다(고른 빈 쪽은 그와 함께 빠짐).
  const selectedPages = items.filter((item) => selection.selected.has(item.source) && !isBlank(item));
  const targetsDeleted = selectedPages.length > 0 && selectedPages.every((item) => item.deleted);
  const insertHint = selectedCount > 0 ? '(고른 쪽 뒤에)' : '(맨 끝에)';
  const noSelection = selectedCount === 0 || busy;
  const canUndo = !busy && Boolean(editor?.past.length);
  const canRedo = !busy && Boolean(editor?.future.length);
  // 적용 묶음은 늘 그려 두고(막대 높이·단추 자리가 편집 여부로 바뀌지 않게) 편집이 없으면 비활성으로 둡니다.
  const canRevert = edited && !busy;
  const canApply = canRevert && summary.remaining > 0;
  const applyBlocked = !edited
    ? '아직 편집한 쪽이 없습니다'
    : summary.remaining === 0
      ? '한 쪽 이상 남겨야 적용할 수 있습니다'
      : null;
  const sizeKeys = `(${formatCombo('Mod+=')} / ${formatCombo('Mod+-')})`;
  const undo = () => usePagesStore.getState().undo(tabId);
  const redo = () => usePagesStore.getState().redo(tabId);
  const saveAs = () => void apply('save-as');

  /** 더보기 메뉴 항목 하나를 만듭니다(막대에서 접힌 단추와 같은 일을 합니다). */
  const moreEntry = (id: MoreItemId): MenuEntry => {
    switch (id) {
      case 'rotate-left':
        return {
          kind: 'item',
          id,
          label: '왼쪽으로 돌리기',
          icon: <RotateLeftIcon />,
          shortcut: '[',
          disabled: noSelection,
          onSelect: () => rotate(-90),
        };
      case 'rotate-right':
        return {
          kind: 'item',
          id,
          label: '오른쪽으로 돌리기',
          icon: <RotateRightIcon />,
          shortcut: ']',
          disabled: noSelection,
          onSelect: () => rotate(90),
        };
      case 'delete':
        return {
          kind: 'item',
          id,
          label: targetsDeleted ? '되살리기' : '삭제 표시',
          icon: targetsDeleted ? <RestoreIcon /> : <TrashIcon />,
          shortcut: 'Delete',
          disabled: noSelection,
          onSelect: toggleDelete,
        };
      case 'insert-blank':
        return { kind: 'item', id, label: '빈 쪽 넣기', icon: <BlankPageIcon />, disabled: busy, onSelect: insertBlankPage };
      case 'undo':
        return { kind: 'item', id, label: '실행 취소', icon: <UndoIcon />, shortcut: 'Mod+Z', disabled: !canUndo, onSelect: undo };
      case 'redo':
        return { kind: 'item', id, label: '다시 실행', icon: <RedoIcon />, shortcut: 'Mod+Shift+Z', disabled: !canRedo, onSelect: redo };
      case 'size-small':
      case 'size-medium':
      case 'size-large': {
        const size: ThumbSize = id === 'size-small' ? 'small' : id === 'size-large' ? 'large' : 'medium';
        const choose = () => usePagesStore.getState().setThumbSize(size);
        return { kind: 'item', id, label: SIZE_LABELS[size], checked: thumbSize === size, onSelect: choose };
      }
      case 'revert':
        return { kind: 'item', id, label: '되돌리기', disabled: !canRevert, onSelect: revertAll };
      case 'save-as':
        return { kind: 'item', id, label: '다른 이름으로 적용…', disabled: !canApply, onSelect: saveAs };
      case 'split':
        return { kind: 'item', id, label: '나누기…', icon: <SplitIcon />, disabled: busy, onSelect: () => showSplitDialog(tabId) };
    }
  };
  const moreEntries: MenuEntry[] = moreMenuSections(folds).flatMap((section, index) => {
    const head: MenuEntry[] = [];
    if (index > 0) head.push({ kind: 'separator', id: `${section.id}-sep` });
    if (section.label) head.push({ kind: 'group-label', id: `${section.id}-label`, label: section.label });
    return [...head, ...section.items.map(moreEntry)];
  });

  return (
    <section ref={rootRef} className="page-overview" aria-labelledby={titleId} onKeyDown={onRootKeyDown}>
      <header
        ref={barRef}
        className="page-overview__bar"
        data-fold={foldLevel}
        data-compact={folds.has('compact') || undefined}
      >
        {/* 접혀도 제목은 보조기기에 남깁니다(개요와 격자의 이름). */}
        <div className={folds.has('compact') ? 'page-overview__heading visually-hidden' : 'page-overview__heading'}>
          <h2 id={titleId} className={folds.has('title') ? 'page-overview__title visually-hidden' : 'page-overview__title'}>
            쪽 개요
          </h2>
          <span className="page-overview__meta">{metaText}</span>
        </div>

        {folds.has('edit') && folds.has('history') ? null : (
          <div className="page-overview__group" role="group" aria-label="쪽 편집">
            {folds.has('edit') ? null : (
              <>
                <BarButton label="왼쪽으로 돌리기" shortcut="[" disabled={noSelection} onClick={() => rotate(-90)}>
                  <RotateLeftIcon />
                </BarButton>
                <BarButton label="오른쪽으로 돌리기" shortcut="]" disabled={noSelection} onClick={() => rotate(90)}>
                  <RotateRightIcon />
                </BarButton>
                <BarButton
                  label={targetsDeleted ? '되살리기' : '삭제 표시'}
                  shortcut="Delete"
                  disabled={noSelection}
                  onClick={toggleDelete}
                >
                  {targetsDeleted ? <RestoreIcon /> : <TrashIcon />}
                </BarButton>
                <BarButton label="빈 쪽 넣기" hint={insertHint} disabled={busy} onClick={insertBlankPage}>
                  <BlankPageIcon />
                </BarButton>
              </>
            )}
            {folds.has('edit') || folds.has('history') ? null : <span className="page-overview__separator" aria-hidden="true" />}
            {folds.has('history') ? null : (
              <>
                <BarButton label="실행 취소" shortcut="Mod+Z" disabled={!canUndo} onClick={undo}>
                  <UndoIcon />
                </BarButton>
                <BarButton label="다시 실행" shortcut="Mod+Shift+Z" disabled={!canRedo} onClick={redo}>
                  <RedoIcon />
                </BarButton>
              </>
            )}
          </div>
        )}

        {folds.has('sizes') ? null : (
          <div className="page-overview__sizes" role="group" aria-label="썸네일 크기">
            {SIZE_ORDER.map((size) => (
              <button
                key={size}
                type="button"
                className="page-overview__size"
                aria-pressed={thumbSize === size}
                data-tooltip={tooltipText(`썸네일 ${SIZE_LABELS[size]}`, undefined, sizeKeys)}
                onClick={() => usePagesStore.getState().setThumbSize(size)}
              >
                {SIZE_LABELS[size]}
              </button>
            ))}
          </div>
        )}

        {/* 남는 폭을 모두 쓰고, 모자라면 짧은 문구·말줄임으로 줄입니다. 화면 낭독기 안내는 아래 숨은 상태 줄이 맡습니다. */}
        <p
          ref={summaryRef}
          className="page-overview__summary"
          data-tone={summaryView.tone}
          data-tooltip={summaryClipped ? summaryView.text : undefined}
        >
          {summaryClipped && summaryView.short ? summaryView.short : summaryView.text}
        </p>

        <div className="page-overview__apply" role="group" aria-label="편집 적용">
          {folds.has('revert') ? null : (
            <button
              type="button"
              className="dialog-button"
              aria-disabled={!canRevert || undefined}
              data-tooltip={edited ? '적용하지 않은 쪽 편집을 모두 버립니다' : '아직 편집한 쪽이 없습니다'}
              onClick={canRevert ? revertAll : undefined}
            >
              되돌리기
            </button>
          )}
          {folds.has('saveAs') ? null : (
            <button
              type="button"
              className="dialog-button"
              aria-disabled={!canApply || undefined}
              data-tooltip={applyBlocked ?? '편집한 결과를 새 파일로 씁니다. 지금 파일은 그대로 둡니다.'}
              onClick={canApply ? saveAs : undefined}
            >
              다른 이름으로 적용…
            </button>
          )}
          <button
            type="button"
            className="dialog-button dialog-button--primary"
            aria-disabled={!canApply || undefined}
            data-tooltip={applyBlocked ?? '편집을 지금 파일에 씁니다'}
            onClick={canApply ? () => void apply('replace') : undefined}
          >
            적용
          </button>
        </div>

        <div className="page-overview__group" role="group" aria-label="문서">
          {folds.has('split') ? null : (
            <BarButton label="나누기…" disabled={busy} onClick={() => showSplitDialog(tabId)}>
              <SplitIcon />
            </BarButton>
          )}
          {moreEntries.length > 0 ? (
            <MenuButton
              label="더보기"
              menuLabel="쪽 개요 더보기"
              icon={<MoreIcon />}
              entries={moreEntries}
              className="menu-trigger--more"
            />
          ) : null}
          <BarButton label="개요 닫기" shortcut="Escape" disabled={busy} onClick={() => void requestClose()}>
            <CloseIcon />
          </BarButton>
        </div>
      </header>

      <div
        ref={scrollRef}
        className="page-overview__scroll"
        role="listbox"
        aria-multiselectable="true"
        aria-labelledby={titleId}
        aria-describedby={helpId}
        aria-busy={busy || undefined}
        aria-activedescendant={focusRendered && selection.focus !== null ? cellDomId(tabId, selection.focus) : undefined}
        tabIndex={0}
        data-dragging={drag ? true : undefined}
        onScroll={onScroll}
        onKeyDown={onGridKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={() => {
          if (dragRef.current?.active) cancelDrag();
        }}
        onClick={onClick}
        onDoubleClick={onDoubleClick}
      >
        <div className="page-overview__canvas" style={{ height: layout.totalHeight }}>
          {cells}
          {drag ? (
            <div
              className="page-overview__drop-line"
              aria-hidden="true"
              style={{ transform: `translate(${drag.target.line.x - 1.5}px, ${drag.target.line.y}px)`, height: drag.target.line.height }}
            />
          ) : null}
        </div>
      </div>

      {drag ? (
        <div className="page-overview__drag-badge" aria-hidden="true" style={{ transform: `translate(${drag.x + 14}px, ${drag.y + 10}px)` }}>
          {drag.count}쪽 옮기기
        </div>
      ) : null}

      <p id={helpId} className="visually-hidden">
        방향키로 쪽을 옮겨 다니고, Shift+방향키로 범위를, Space 로 한 쪽씩 고릅니다. Enter 는 그 쪽으로 이동합니다. Alt+방향키로 고른 쪽을
        옮기고, 대괄호 키로 돌리고, Delete 로 삭제 표시를 합니다. 빈 쪽은 위쪽 막대의 '빈 쪽 넣기'로 고른 쪽 뒤에 넣고, Delete 로 뺍니다.
      </p>
      <p className="visually-hidden" role="status">
        {status ? `${status.text}${status.id % 2 === 0 ? '\u200b' : ''}` : ''}
      </p>
    </section>
  );
}

/**
 * 개요 도구 막대의 아이콘 단추입니다. 이름·툴팁·단축키 표시를 한곳에서 맞춥니다.
 * 툴팁은 앱 툴팁(`data-tooltip`)이라 설정의 툴팁 지연·끄기를 따릅니다. 비활성은 `aria-disabled` 로만 표시해
 * 포커스와 툴팁이 남습니다(누른 단추가 비활성이 되어도 포커스가 사라지지 않음).
 */
function BarButton({
  label,
  shortcut,
  hint,
  disabled,
  onClick,
  children,
}: {
  label: string;
  /** 단축키입니다(`'Mod+Z'`, `'['`, `'Escape'` 형식). 툴팁 표시와 `aria-keyshortcuts` 를 여기서 만듭니다. */
  shortcut?: string;
  /** 툴팁 끝에 덧붙일 짧은 설명입니다(예: '(맨 끝에)'). */
  hint?: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="tool-button"
      aria-label={label}
      data-tooltip={tooltipText(label, shortcut, hint)}
      aria-keyshortcuts={shortcut ? ariaKeyShortcuts(shortcut) : undefined}
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
    >
      {children}
    </button>
  );
}

interface PageCellProps {
  id: string;
  docId: number;
  revision: number;
  item: PageItem;
  x: number;
  y: number;
  box: number;
  size: PageSize | undefined;
  requestSize: number;
  /** 순서가 바뀐 쪽이나 빈 쪽이면 결과 문서에서의 쪽 번호(0부터), 아니면 -1 입니다. */
  movedTo: number;
  selected: boolean;
  focused: boolean;
  current: boolean;
  bookmarked: boolean;
  /** 끌려 가는 중이면 true 입니다. */
  lifted: boolean;
  position: number;
  total: number;
}

/**
 * 격자 칸 하나입니다. 스크롤·편집으로 다른 칸이 바뀔 때 다시 그리지 않도록 memo 합니다.
 * 빈 쪽은 썸네일을 요청하지 않고 흰 종이에 '빈 쪽' 표시를 그리며, 번호 자리에는 결과 문서에서의 쪽 번호만 보입니다.
 */
const PageCell = memo(function PageCell(props: PageCellProps) {
  const { id, docId, revision, item, x, y, box, size, requestSize, movedTo, selected, focused, current, bookmarked, lifted } = props;
  const fit = fitPageInBox(size, box - 6);
  const blank = isBlank(item);
  const original = item.source + 1;
  const moved = movedTo >= 0;
  const parts = [
    blank
      ? `빈 쪽, 새 ${movedTo + 1}쪽 자리에 넣음`
      : item.deleted
        ? `${original}쪽, 삭제 예정`
        : moved
          ? `${original}쪽, 새 ${movedTo + 1}쪽 자리로 옮김`
          : `${original}쪽`,
  ];
  if (item.rotateBy !== 0) parts.push(rotationText(item.rotateBy));
  if (bookmarked) parts.push('책갈피');
  if (current) parts.push('지금 보는 쪽');

  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      aria-posinset={props.position}
      aria-setsize={props.total}
      aria-label={parts.join(', ')}
      className="page-cell"
      data-source={item.source}
      data-blank={blank || undefined}
      data-deleted={item.deleted || undefined}
      data-focused={focused || undefined}
      data-current={current || undefined}
      data-lifted={lifted || undefined}
      style={{ transform: `translate(${x}px, ${y}px)`, width: box }}
    >
      <div className="page-cell__box" style={{ width: box, height: box }}>
        <div
          className="page-cell__paper"
          style={{ width: fit.width, height: fit.height, transform: item.rotateBy ? `rotate(${item.rotateBy}deg)` : undefined }}
        >
          {blank ? null : <CellThumb docId={docId} page={item.source} size={requestSize} revision={revision} />}
        </div>
        {blank ? (
          <span className="page-cell__blank" aria-hidden="true">
            빈 쪽
          </span>
        ) : null}
        {item.deleted ? (
          <span className="page-cell__deleted" aria-hidden="true">
            삭제 예정
          </span>
        ) : null}
        {item.rotateBy !== 0 && !item.deleted ? (
          <span className="page-cell__rotation" aria-hidden="true">
            {item.rotateBy === 270 ? '↺90°' : `↻${item.rotateBy}°`}
          </span>
        ) : null}
        {bookmarked ? (
          <span className="page-cell__bookmark" aria-hidden="true">
            <BookmarkIcon filled width={14} height={14} />
          </span>
        ) : null}
      </div>
      <span className="page-cell__label" aria-hidden="true">
        {blank ? null : item.deleted ? <s>{original}</s> : original}
        {moved ? <span className="page-cell__moved">→ {movedTo + 1}</span> : null}
      </span>
    </div>
  );
});

/** 칸의 썸네일입니다. 마운트되면 대기열에 요청하고, 사라지면 시작 전 요청을 취소합니다. */
function CellThumb({ docId, page, size, revision }: { docId: number; page: number; size: number; revision: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    // 적용 뒤(revision > 0)에는 같은 문서 id 라도 내용이 바뀌었으므로 다른 키로 새로 받습니다.
    const key = revision > 0 ? `${docId}:${page}:${size}:r${revision}` : `${docId}:${page}:${size}`;
    const cached = thumbnailLoader.peek(key);
    if (cached) {
      draw(canvasRef.current, cached);
      setState('ready');
      return;
    }
    setState('loading');
    const controller = new AbortController();
    thumbnailLoader
      .get(key, () => getBackend().renderThumbnail(docId, page, size), controller.signal)
      .then((bitmap) => {
        if (controller.signal.aborted) return;
        draw(canvasRef.current, bitmap);
        setState('ready');
      })
      .catch((error: unknown) => {
        if (error instanceof ThumbnailAbortError || controller.signal.aborted) return;
        console.warn(`썸네일을 그리지 못했습니다(${page + 1}쪽)`, error);
        setState('error');
      });
    return () => controller.abort();
  }, [docId, page, size, revision]);

  return <canvas ref={canvasRef} className="page-cell__image" data-state={state} aria-hidden="true" />;
}

/** 비트맵을 캔버스에 그립니다. 캔버스 화소 크기는 비트맵에 맞추고, 화면 크기는 CSS 가 정합니다. */
function draw(canvas: HTMLCanvasElement | null, bitmap: Bitmap): void {
  if (!canvas || bitmap.width === 0 || bitmap.height === 0) return;
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  // IPC 로 받은 버퍼는 일반 ArrayBuffer 입니다(SharedArrayBuffer 아님).
  const image = new ImageData(bitmap.rgba as Uint8ClampedArray<ArrayBuffer>, bitmap.width, bitmap.height);
  canvas.getContext('2d')?.putImageData(image, 0, 0);
}
