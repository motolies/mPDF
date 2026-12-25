// 나누기 대화상자입니다. ① 쪽 범위를 새 파일로 쓰기 ② N쪽씩 나눠 폴더에 쓰기 중 하나를 고릅니다.
// 범위 입력은 그 자리에서 확인해 안내하고, 쪽 개요에서 고른 쪽이 있으면 범위 입력란에 미리 채웁니다.
// 실행 중에는 Esc 로 닫히지 않고, 끝나면 같은 대화상자에서 결과(만든 파일 수·경로)를 보여 줍니다.
import { useId, useMemo, useRef, useState, type FormEvent } from 'react';

import { useAnnotStore } from '../store/annots';
import { fileNameOf, useDocsStore } from '../store/docs';
import { baseNameOf, extractToFile, splitToFolder, type FileJobResult } from './actions';
import { settlePagesDialog } from './dialogs';
import { isEdited } from './edit-model';
import { formatPageRanges, parsePageRanges, parsePagesPerFile, splitFileCount } from './page-ranges';
import { usePagesStore } from './pages-store';
import { useModalDialog } from './use-modal-dialog';
import { sortedSelection } from './selection';

/** 결과 목록에 다 보여 줄 최대 파일 수입니다. 넘치면 '외 N개' 로 줄입니다. */
const RESULT_LIST_LIMIT = 6;

type SplitMode = 'range' | 'every';

/** 대화상자 단계입니다. */
type Phase = { kind: 'edit' } | { kind: 'running' } | { kind: 'done'; mode: SplitMode; result: Extract<FileJobResult, { status: 'done' }> };

/**
 * 개요에서 고른 쪽을 범위 문자열로 만듭니다. 고른 쪽이 없으면 빈 문자열입니다.
 * 나누기는 파일에 있는 쪽만 다루므로 적용하지 않은 빈 쪽(음수 식별자)은 뺍니다.
 */
function initialRangeText(tabId: string): string {
  const editor = usePagesStore.getState().tabs.get(tabId);
  return editor ? formatPageRanges(sortedSelection(editor.selection).filter((page) => page >= 0)) : '';
}

/** 나누기 대화상자입니다. */
export function SplitDialog({ requestId, tabId }: { requestId: number; tabId: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const rangeHintId = useId();
  const everyHintId = useId();
  const tab = useDocsStore((state) => state.tabs.find((item) => item.id === tabId) ?? null);
  const dirtyAnnotations = useAnnotStore((state) => Boolean(state.tabs.get(tabId)?.dirty));
  const pendingEdits = usePagesStore((state) => {
    const editor = state.tabs.get(tabId);
    return editor ? isEdited(editor.present) : false;
  });
  const [rangeText, setRangeText] = useState(() => initialRangeText(tabId));
  const [mode, setMode] = useState<SplitMode>('range');
  const [everyText, setEveryText] = useState(() => (tab && tab.doc.pageCount > 10 ? '10' : '1'));
  const [submitted, setSubmitted] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'edit' });
  const [error, setError] = useState<string | null>(null);
  useModalDialog(ref);

  const pageCount = tab?.doc.pageCount ?? 0;
  const range = useMemo(() => parsePageRanges(rangeText, pageCount), [rangeText, pageCount]);
  const every = useMemo(() => parsePagesPerFile(everyText, pageCount), [everyText, pageCount]);
  const running = phase.kind === 'running';

  /** 대화상자를 닫습니다(닫힘 이벤트가 대기열에서 뺌). */
  const close = () => ref.current?.close();

  /** 고른 방식으로 실행합니다. 입력이 틀리면 안내만 보여 줍니다. */
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!tab || running) return;
    const current = mode;
    if (current === 'range' && !range.ok) return;
    if (current === 'every' && !every.ok) return;
    setError(null);
    setPhase({ kind: 'running' });
    const result =
      current === 'range' && range.ok
        ? await extractToFile(tab, range.ranges)
        : every.ok
          ? await splitToFolder(tab, every.value)
          : ({ status: 'cancelled' } as const);
    if (result.status === 'done') setPhase({ kind: 'done', mode: current, result });
    else {
      setPhase({ kind: 'edit' });
      if (result.status === 'error') setError(result.message);
    }
  };

  const rangeError = mode === 'range' && !range.ok && (submitted || rangeText.trim() !== '') ? range.error : null;
  const everyError = mode === 'every' && !every.ok && (submitted || everyText.trim() !== '') ? every.error : null;

  return (
    <dialog
      ref={ref}
      className="confirm-dialog pages-dialog"
      aria-labelledby={titleId}
      aria-busy={running || undefined}
      onCancel={(event) => {
        // 실행 중에는 Esc 로 닫지 않습니다(결과를 받기 전에 대화상자가 사라지지 않게).
        if (running) event.preventDefault();
      }}
      onClose={() => settlePagesDialog(requestId)}
    >
      {phase.kind === 'done' ? (
        <SplitResult titleId={titleId} mode={phase.mode} result={phase.result} onClose={close} />
      ) : (
        <form onSubmit={(event) => void submit(event)}>
          <h1 id={titleId} className="confirm-dialog__title">
            나누기
          </h1>
          <div className="confirm-dialog__body">
            {tab ? (
              <p className="pages-dialog__lead">
                ‘{tab.title}’ · {pageCount}쪽. 원본 파일은 바뀌지 않고 새 파일을 만듭니다.
              </p>
            ) : (
              <p role="alert">문서가 닫혀 나눌 수 없습니다.</p>
            )}
            {dirtyAnnotations ? (
              <p className="pages-dialog__note">저장하지 않은 주석은 들어가지 않습니다. 파일에 저장된 내용으로 만듭니다.</p>
            ) : null}
            {pendingEdits ? (
              <p className="pages-dialog__note">
                쪽 개요에서 적용하지 않은 편집은 반영되지 않습니다. 쪽 번호는 지금 파일 기준입니다.
              </p>
            ) : null}
            {/* 실행 중에도 입력란을 막지 않습니다(막으면 Enter 를 누른 입력란의 포커스가 사라짐). 값은 누른 순간의 것을 씁니다. */}
            <fieldset className="pages-dialog__choices" disabled={!tab}>
              <legend className="visually-hidden">나누는 방식</legend>
              <label className="pages-dialog__choice">
                <input type="radio" name="split-mode" checked={mode === 'range'} onChange={() => setMode('range')} />
                <span>쪽 범위를 새 파일로</span>
              </label>
              <div className="pages-dialog__field" data-disabled={mode !== 'range' || undefined}>
                <input
                  type="text"
                  className="pages-dialog__input"
                  aria-label="쪽 범위"
                  aria-describedby={rangeHintId}
                  aria-invalid={rangeError ? true : undefined}
                  placeholder="예: 1-10, 15, 20-25"
                  value={rangeText}
                  autoComplete="off"
                  spellCheck={false}
                  data-autofocus
                  onFocus={() => setMode('range')}
                  onChange={(event) => setRangeText(event.target.value)}
                />
                <p id={rangeHintId} className="pages-dialog__hint" data-error={rangeError ? true : undefined} aria-live="polite">
                  {rangeError ?? (range.ok ? `${range.pageTotal}쪽을 새 파일 하나로 씁니다.` : '쉼표로 여러 범위를 적을 수 있습니다. 8- 는 8쪽부터 끝까지입니다.')}
                </p>
              </div>
              <label className="pages-dialog__choice">
                <input type="radio" name="split-mode" checked={mode === 'every'} onChange={() => setMode('every')} />
                <span>몇 쪽씩 나눠 여러 파일로</span>
              </label>
              <div className="pages-dialog__field" data-disabled={mode !== 'every' || undefined}>
                <span className="pages-dialog__inline">
                  <input
                    type="text"
                    inputMode="numeric"
                    className="pages-dialog__input pages-dialog__input--short"
                    aria-label="파일 하나의 쪽 수"
                    aria-describedby={everyHintId}
                    aria-invalid={everyError ? true : undefined}
                    value={everyText}
                    autoComplete="off"
                    onFocus={() => setMode('every')}
                    onChange={(event) => setEveryText(event.target.value)}
                  />
                  쪽씩
                </span>
                <p id={everyHintId} className="pages-dialog__hint" data-error={everyError ? true : undefined} aria-live="polite">
                  {everyError ??
                    (every.ok
                      ? `파일 ${splitFileCount(pageCount, every.value)}개를 고른 폴더에 만듭니다(${tab ? baseNameOf(tab.doc.path) : '문서'}-001.pdf …).`
                      : '')}
                </p>
              </div>
            </fieldset>
            {error ? (
              <p className="pages-dialog__error" role="alert">
                나누지 못했습니다. {error}
              </p>
            ) : null}
          </div>
          <div className="confirm-dialog__actions">
            <div className="confirm-dialog__separate" />
            <div className="confirm-dialog__main">
              <button
                type="button"
                className="dialog-button"
                aria-disabled={running || undefined}
                onClick={running ? undefined : close}
              >
                취소
              </button>
              <button
                type="submit"
                className="dialog-button dialog-button--primary"
                disabled={!tab}
                aria-disabled={running || undefined}
              >
                {running ? '만드는 중…' : mode === 'range' ? '새 파일로 저장…' : '폴더 고르기…'}
              </button>
            </div>
          </div>
        </form>
      )}
    </dialog>
  );
}

/** 나누기 결과 화면입니다. */
function SplitResult({
  titleId,
  mode,
  result,
  onClose,
}: {
  titleId: string;
  mode: SplitMode;
  result: Extract<FileJobResult, { status: 'done' }>;
  onClose: () => void;
}) {
  const shown = result.paths.slice(0, RESULT_LIST_LIMIT);
  const hidden = result.paths.length - shown.length;
  return (
    <>
      <h1 id={titleId} className="confirm-dialog__title">
        나누기를 마쳤습니다
      </h1>
      <div className="confirm-dialog__body" role="status">
        {mode === 'range' ? (
          <p>
            ‘{fileNameOf(result.paths[0] ?? '')}’에 {result.pageCount}쪽을 썼습니다.
          </p>
        ) : (
          <p>파일 {result.paths.length}개를 만들었습니다.</p>
        )}
        <ul className="confirm-dialog__list pages-dialog__paths">
          {shown.map((path) => (
            <li key={path}>{path}</li>
          ))}
          {hidden > 0 ? <li>외 {hidden}개</li> : null}
        </ul>
      </div>
      <div className="confirm-dialog__actions">
        <div className="confirm-dialog__separate" />
        <div className="confirm-dialog__main">
          <button type="button" className="dialog-button dialog-button--primary" autoFocus onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </>
  );
}
