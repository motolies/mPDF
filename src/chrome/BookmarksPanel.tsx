// 사이드바의 책갈피 패널입니다. 쪽 순서로 보여 주고, 누르면 그 쪽으로 이동합니다.
// - 이름은 두 줄까지 보이고, 잘리면 앱 툴팁으로 전체 이름을 보여 줍니다. 쪽 번호('N쪽', 책 쪽 번호 맞춤을 따름)는 늘 보입니다.
// - 삭제 단추는 늘 보이고, 누르면 무엇을 지우는지 확인한 뒤 지웁니다(되돌리기가 없음).
//   이름 바꾸기 단추는 줄에 마우스를 올리거나 줄 안에 포커스가 있을 때만 자리를 차지합니다(터치 환경은 늘 보임).
// - 누르면 그 쪽으로 가며 이동 기록(뒤로·앞으로)에 남깁니다.
// - 이름 바꾸기: 연필 단추, 이름 더블클릭, 항목에서 F2. 도구 막대·⌘D 로 새로 달면 그 항목의 입력란이 바로 열립니다.
//   입력란은 내용에 맞춰 높이가 늘어나는 여러 줄 입력이지만 Enter 는 확정이라 줄바꿈은 들어가지 않습니다.
// 책갈피는 보통 몇 개 안 되므로 가상화하지 않습니다.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';

import type { Bookmark } from '../ipc';
import { bookmarkLabel, jumpTo, useBookmarkStore, useDocView, type DocTab } from '../store';
import { useViewerState } from '../viewer';
import { confirmDeleteBookmark } from './delete-confirm';
import { focusDocument, focusDocumentAfterPointer } from './focus-document';
import { PencilIcon, TrashIcon } from './icons';
import { pageLabelText } from './page-labels';
import { formatCombo } from './shortcuts';
import { BOOKMARK_SHORTCUT } from './view-commands';

/** 책갈피 패널입니다. */
export function BookmarksPanel({ tab }: { tab: DocTab }) {
  const state = useBookmarkStore((store) => store.tabs.get(tab.id));
  const renamingPage = useBookmarkStore((store) => (store.renaming?.tabId === tab.id ? store.renaming.page : null));
  const currentPage = useViewerState(tab.id)?.page ?? null;
  const bookPageStart = useDocView(tab.id).bookPageStart;

  if (!state || !state.loaded) {
    return (
      <p className="panel-message" role="status">
        책갈피를 불러오는 중…
      </p>
    );
  }
  if (state.list.length === 0) {
    return (
      <p className="panel-message">
        책갈피가 없습니다. 도구 막대의 책갈피 단추나 {formatCombo(BOOKMARK_SHORTCUT)}로 지금 쪽에 책갈피를 달 수 있습니다.
      </p>
    );
  }

  return (
    <ul className="bookmarks" aria-label="책갈피">
      {state.list.map((bookmark) => (
        <BookmarkRow
          key={bookmark.page}
          tab={tab}
          bookmark={bookmark}
          current={bookmark.page === currentPage}
          editing={renamingPage === bookmark.page}
          bookPageStart={bookPageStart}
        />
      ))}
    </ul>
  );
}

interface BookmarkRowProps {
  tab: DocTab;
  bookmark: Bookmark;
  current: boolean;
  editing: boolean;
  /** 책 쪽 번호 맞춤입니다(쪽 표시와 이름 없는 책갈피의 기본 이름). */
  bookPageStart: number | null;
}

/**
 * 글자가 상자 안에서 잘렸는지(두 줄 말줄임) 지켜봅니다. 글자나 상자 크기가 바뀌면 다시 잽니다.
 * `shown` 이 false 면(이름 입력 중이라 글자 요소가 없음) 재지 않고, 다시 보일 때 새 요소를 지켜봅니다.
 */
function useClamped(ref: RefObject<HTMLElement | null>, text: string, shown: boolean): boolean {
  const [clamped, setClamped] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!shown || !element) return;
    const check = () => setClamped(element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, text, shown]);
  return clamped;
}

/** 책갈피 한 줄입니다. */
function BookmarkRow({ tab, bookmark, current, editing, bookPageStart }: BookmarkRowProps) {
  const label = bookmarkLabel(bookmark, bookPageStart);
  const named = bookmark.label.trim() !== '';
  const pageText = pageLabelText(bookmark.page, bookPageStart);
  const goRef = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const clamped = useClamped(labelRef, label, !editing);
  /** 패널에서 시작한 이름 고치기를 Enter·Esc 로 끝냈으면 포커스를 이 항목으로 돌려줍니다. */
  const focusRowAfterEdit = useRef(false);

  useEffect(() => {
    if (!editing && focusRowAfterEdit.current) {
      focusRowAfterEdit.current = false;
      goRef.current?.focus();
    }
  }, [editing]);

  const startRename = () => useBookmarkStore.getState().startRename(tab.id, bookmark.page, 'panel');

  /** 이름 입력을 끝냅니다. 방금 단 책갈피면 문서로, 패널에서 시작했으면 이 항목으로 포커스를 돌려줍니다(포커스를 잃어 끝난 경우는 그대로 둠). */
  const finish = (value: string | null, reason: RenameEnd) => {
    const renaming = useBookmarkStore.getState().renaming;
    const keyboardEnd = reason !== 'blur';
    if (keyboardEnd && renaming?.origin === 'panel') focusRowAfterEdit.current = true;
    const target = useBookmarkStore.getState().finishRename(value);
    if (keyboardEnd && target?.origin === 'new') focusDocument(tab.id);
  };

  /** 항목을 누르면 그 쪽으로 갑니다. 마우스로 눌렀으면 문서에 포커스를 줘 바로 쪽 넘김 키를 쓸 수 있게 합니다. */
  const go = (event: MouseEvent<HTMLButtonElement>) => {
    // 더블클릭의 두 번째 누름은 이름 고치기(onDoubleClick)가 받습니다.
    if (event.detail > 1) return;
    jumpTo(tab.id, bookmark.page);
    focusDocumentAfterPointer(event, tab.id);
  };

  const onGoKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'F2' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
      startRename();
    }
  };

  if (editing) {
    return (
      <li className="bookmark bookmark--editing" data-current={current || undefined}>
        <RenameField initial={bookmark.label} placeholder={pageText} onDone={finish} />
      </li>
    );
  }

  return (
    <li className="bookmark" data-current={current || undefined}>
      <button
        ref={goRef}
        type="button"
        className="bookmark__go"
        aria-current={current ? 'page' : undefined}
        aria-keyshortcuts="F2"
        data-tooltip={clamped ? label : undefined}
        onClick={go}
        onDoubleClick={startRename}
        onKeyDown={onGoKeyDown}
      >
        <span ref={labelRef} className="bookmark__label">
          {label}
        </span>
        <span className="bookmark__page">{named ? pageText : ''}</span>
      </button>
      <span className="bookmark__actions">
        <button
          type="button"
          className="tool-button bookmark__action bookmark__action--rename"
          aria-label={`‘${label}’ 이름 바꾸기`}
          data-tooltip="이름 바꾸기 (F2)"
          onClick={startRename}
        >
          <PencilIcon width={14} height={14} />
        </button>
        <button
          type="button"
          className="tool-button bookmark__action bookmark__action--delete"
          aria-label={`‘${label}’ 책갈피 삭제`}
          data-tooltip="삭제"
          onClick={() => void confirmDeleteBookmark(tab.id, bookmark)}
        >
          <TrashIcon width={14} height={14} />
        </button>
      </span>
    </li>
  );
}

/** 이름 입력을 끝낸 방법입니다. 'blur' 는 포커스가 다른 곳으로 옮겨 가서 끝난 경우입니다. */
type RenameEnd = 'enter' | 'escape' | 'blur';

/** 입력란 높이를 내용에 맞춥니다(대상 웹뷰 Safari 18 에 `field-sizing` 이 없어 스크립트로 잼). */
function fitHeight(area: HTMLTextAreaElement): void {
  area.style.height = 'auto';
  const border = area.offsetHeight - area.clientHeight;
  area.style.height = `${area.scrollHeight + border}px`;
}

/**
 * 책갈피 이름 입력란입니다. Enter·포커스 잃음은 확정, Esc 는 취소(null)입니다.
 * 한글 조합을 확정하는 Enter 는 확정으로 쓰지 않습니다(Safari 는 keyCode 229 로 구분).
 * 붙여 넣은 줄바꿈은 빈칸으로 바꿉니다(저장되는 이름에 줄바꿈이 들어가지 않게).
 */
function RenameField({
  initial,
  placeholder,
  onDone,
}: {
  initial: string;
  placeholder: string;
  onDone: (value: string | null, reason: RenameEnd) => void;
}) {
  const id = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);
  const [value, setValue] = useState(initial);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  useLayoutEffect(() => {
    if (ref.current) fitHeight(ref.current);
  }, [value]);

  /** 한 번만 끝냅니다(Enter 뒤 blur 가 다시 부르지 않게). */
  const finish = (result: string | null, reason: RenameEnd) => {
    if (done.current) return;
    done.current = true;
    onDone(result, reason);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter') {
      // Shift+Enter 를 포함해 줄바꿈은 넣지 않습니다. 한글 조합을 확정하는 Enter 는 확정으로 쓰지 않습니다.
      event.preventDefault();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      finish(value, 'enter');
    } else if (event.key === 'Escape') {
      // 전역 Esc(선택·도구 해제)로 넘기지 않습니다.
      event.preventDefault();
      event.stopPropagation();
      finish(null, 'escape');
    }
  };

  return (
    <>
      <label htmlFor={id} className="visually-hidden">
        책갈피 이름
      </label>
      <textarea
        ref={ref}
        id={id}
        className="bookmark__input"
        rows={1}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        enterKeyHint="done"
        spellCheck={false}
        onChange={(event) => setValue(event.currentTarget.value.replace(/[\r\n\u2028\u2029]+/g, ' '))}
        onKeyDown={onKeyDown}
        onBlur={() => {
          // 다른 앱으로 전환해 창이 포커스를 잃은 경우는 확정하지 않습니다(돌아오면 입력란에 포커스가 돌아옴).
          if (typeof document !== 'undefined' && !document.hasFocus()) return;
          finish(value, 'blur');
        }}
      />
    </>
  );
}
