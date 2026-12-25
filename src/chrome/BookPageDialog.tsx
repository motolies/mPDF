// 책 쪽 번호 맞추기 대화상자입니다. "지금 보는 쪽(PDF N쪽)은 책의 [ ]쪽입니다" 로 책의 1쪽 위치(`bookPageStart`)를 정합니다.
// - 맞추면 그 쪽부터 1, 2, 3…, 그 앞(표지·목차)은 i, ii, iii… 로 보입니다. 값은 책(파일)마다 기억합니다(`useDocViewStore`).
// - 이미 맞췄으면 '맞춤 풀기' 로 PDF 순번으로 되돌립니다.
// - 모달은 `showModal()` 로 열어 포커스 가두기·Esc 닫기를 브라우저에 맡기고, 닫히면 포커스를 문서로 돌려줍니다.
// 도구 줄 메뉴가 `openBookPageDialog` 를 부르고, 화면 A 가 `App.tsx` 에 `BookPageDialogHost` 를 올립니다.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { create } from 'zustand';

import { useDocView, useDocViewStore } from '../store';
import { getViewerState } from '../viewer';
import { focusDocument } from './focus-document';
import { bookPageStartFromInput, pageLabel } from './page-labels';

/** 열려 있는 대화상자의 대상입니다. */
interface BookPageRequest {
  /** 요청마다 늘어나는 번호입니다(같은 탭으로 다시 열면 새로 그림). */
  id: number;
  tabId: string;
  /** 열 때 보던 쪽(0부터)입니다. */
  page: number;
}

const useBookPageDialogStore = create<{ request: BookPageRequest | null }>()(() => ({ request: null }));

let seq = 0;

/**
 * 탭의 책 쪽 번호 맞추기 대화상자를 엽니다. 뷰어가 아직 없으면 열지 않습니다.
 * 지금 보는 쪽은 쪽 번호 칸과 같은 값(`ViewerState.page`)입니다(두 쪽 보기에서 오른쪽 쪽이 현재 쪽이면 그 쪽).
 */
export function openBookPageDialog(tabId: string): void {
  const page = getViewerState(tabId)?.page;
  if (page === undefined) return;
  seq += 1;
  useBookPageDialogStore.setState({ request: { id: seq, tabId, page } });
}

/** 대화상자를 닫힌 상태로 되돌립니다(테스트용). */
export function resetBookPageDialog(): void {
  useBookPageDialogStore.setState({ request: null });
}

/** 지금 열린 요청입니다(테스트용). */
export function bookPageDialogRequest(): BookPageRequest | null {
  return useBookPageDialogStore.getState().request;
}

/** 대화상자 자리입니다. 열려 있을 때만 그립니다. */
export function BookPageDialogHost() {
  const request = useBookPageDialogStore((state) => state.request);
  return request ? <BookPageDialog key={request.id} request={request} /> : null;
}

/** 입력란의 처음 값입니다. 이미 맞췄고 지금 쪽이 책 본문이면 그 책 쪽 번호입니다. */
function initialText(page: number, start: number | null): string {
  return start !== null && page >= start ? pageLabel(page, start) : '';
}

/** 책 쪽 번호 맞추기 대화상자입니다. */
function BookPageDialog({ request }: { request: BookPageRequest }) {
  const { tabId, page } = request;
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const inputId = useId();
  const hintId = useId();
  const current = useDocView(tabId).bookPageStart;
  const [text, setText] = useState(() => initialText(page, current));
  const [error, setError] = useState<string | null>(null);

  // 정리 단계에서 close() 를 부르지 않습니다(StrictMode 이중 실행 때 바로 닫힘). 요소가 빠지면 최상위 층에서 내려갑니다.
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
      const input = dialog.querySelector<HTMLInputElement>('input');
      input?.focus();
      input?.select();
    }
  }, []);

  /** 대화상자를 닫습니다(닫힘 이벤트가 요청을 지움). */
  const close = () => ref.current?.close();

  /** 입력한 책 쪽 번호로 맞춥니다. 받을 수 없는 값이면 이유를 보여 주고 열어 둡니다. */
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const result = bookPageStartFromInput(page, text);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    useDocViewStore.getState().setBookPageStart(tabId, result.start);
    close();
  };

  /** 맞춤을 풀어 PDF 순번으로 되돌립니다. */
  const clear = () => {
    useDocViewStore.getState().setBookPageStart(tabId, null);
    close();
  };

  return (
    <dialog
      ref={ref}
      className="confirm-dialog book-page-dialog"
      aria-labelledby={titleId}
      onClose={() => {
        useBookPageDialogStore.setState((state) => (state.request?.id === request.id ? { request: null } : state));
        focusDocument(tabId);
      }}
    >
      <form onSubmit={submit} noValidate>
        <h1 id={titleId} className="confirm-dialog__title">
          책 쪽 번호 맞추기
        </h1>
        <div className="confirm-dialog__body">
          <p className="book-page-dialog__line">
            <label htmlFor={inputId}>지금 보는 쪽(PDF {page + 1}쪽)은 책의</label>
            <input
              id={inputId}
              type="text"
              inputMode="numeric"
              className="book-page-dialog__input"
              value={text}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={hintId}
              aria-invalid={error ? true : undefined}
              onChange={(event) => {
                setText(event.currentTarget.value);
                setError(null);
              }}
            />
            <span>쪽입니다.</span>
          </p>
          <p id={hintId} className="book-page-dialog__hint" data-error={error ? true : undefined} aria-live="polite">
            {error ?? '맞추면 그 앞의 표지·목차 쪽은 i, ii, iii… 로 보입니다. 쪽 칸에 #17 처럼 적으면 PDF 순번으로 갑니다.'}
          </p>
        </div>
        <div className="confirm-dialog__actions">
          <div className="confirm-dialog__separate">
            {current !== null ? (
              <button type="button" className="dialog-button" onClick={clear}>
                맞춤 풀기
              </button>
            ) : null}
          </div>
          <div className="confirm-dialog__main">
            <button type="button" className="dialog-button" onClick={close}>
              취소
            </button>
            <button type="submit" className="dialog-button dialog-button--primary">
              맞추기
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
