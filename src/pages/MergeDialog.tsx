// 합치기 대화상자입니다. 파일을 더하고(열린 문서를 처음에 넣어 둠) 순서를 바꾸거나 뺀 뒤 새 파일로 합칩니다.
// 끝나면 같은 대화상자에서 합친 파일을 열지 묻습니다. 실행 중에는 Esc 로 닫히지 않습니다.
import { Fragment, useEffect, useId, useRef, useState } from 'react';

import { CloseIcon } from '../chrome/icons';
import { getBackend } from '../ipc';
import { useAnnotStore } from '../store/annots';
import { fileNameOf, useDocsStore } from '../store/docs';
import { dirtyOpenTitles, mergeToFile, type FileJobResult } from './actions';
import { settlePagesDialog } from './dialogs';
import { MoveDownIcon, MoveUpIcon, PlusIcon } from './icons';
import { useModalDialog } from './use-modal-dialog';

/** 목록의 한 줄입니다. 같은 파일을 두 번 넣을 수 있어 따로 번호를 붙입니다. */
interface MergeRow {
  key: number;
  path: string;
}

type Phase = { kind: 'edit' } | { kind: 'running' } | { kind: 'done'; result: Extract<FileJobResult, { status: 'done' }> };

let rowSeq = 0;

/** 목록 줄을 만듭니다. */
function row(path: string): MergeRow {
  rowSeq += 1;
  return { key: rowSeq, path };
}

/** 처음 목록입니다. 활성 탭의 문서를 넣어 둡니다. */
function initialRows(): MergeRow[] {
  const { tabs, activeTabId } = useDocsStore.getState();
  const active = tabs.find((tab) => tab.id === activeTabId);
  return active ? [row(active.doc.path)] : [];
}

/** 옮긴 뒤 포커스를 되돌릴 자리입니다. */
interface FocusRequest {
  key: number | null;
  control: 'up' | 'down' | 'remove' | 'add';
}

/** 합치기 대화상자입니다. */
export function MergeDialog({ requestId }: { requestId: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const listId = useId();
  const [rows, setRows] = useState<MergeRow[]>(initialRows);
  const [phase, setPhase] = useState<Phase>({ kind: 'edit' });
  const [error, setError] = useState<string | null>(null);
  const focusRequest = useRef<FocusRequest | null>(null);
  useModalDialog(ref);

  const running = phase.kind === 'running';
  const paths = rows.map((item) => item.path);
  // 선택 함수가 새 배열을 돌려주면 매번 다시 그리게 되므로 문자열로 묶어 비교합니다.
  const dirtyTitles = useAnnotStore(() => dirtyOpenTitles(paths).join('\u0000'));

  // 줄을 옮기거나 뺀 뒤, 누른 단추(또는 이웃 줄·추가 단추)로 포커스를 되돌립니다.
  useEffect(() => {
    const request = focusRequest.current;
    const dialog = ref.current;
    if (!request || !dialog) return;
    focusRequest.current = null;
    const selector =
      request.key === null
        ? '[data-merge-add]'
        : `[data-merge-row="${request.key}"] [data-merge-control="${request.control}"]:not(:disabled)`;
    const target =
      dialog.querySelector<HTMLElement>(selector) ??
      (request.key === null ? null : dialog.querySelector<HTMLElement>(`[data-merge-row="${request.key}"] [data-merge-control="remove"]`)) ??
      dialog.querySelector<HTMLElement>('[data-merge-add]');
    target?.focus();
  }, [rows]);

  /** 대화상자를 닫습니다. */
  const close = () => ref.current?.close();

  /** 파일 선택 대화상자로 파일을 더합니다. */
  const addFiles = async () => {
    try {
      const picked = await getBackend().pickPdfFiles();
      if (picked.length > 0) setRows((current) => [...current, ...picked.map(row)]);
    } catch (cause) {
      // 원문은 개발자용이라 콘솔에만 남깁니다.
      console.error('파일 선택 창을 띄우지 못했습니다', cause);
      setError('파일 선택 창을 띄우지 못했습니다. 다시 해 보세요.');
    }
  };

  /** 줄을 한 칸 위(-1)·아래(1)로 옮깁니다. */
  const move = (index: number, delta: -1 | 1) => {
    setRows((current) => {
      const target = index + delta;
      const item = current[index];
      if (!item || target < 0 || target >= current.length) return current;
      const next = [...current];
      next.splice(index, 1);
      next.splice(target, 0, item);
      focusRequest.current = { key: item.key, control: delta < 0 ? 'up' : 'down' };
      return next;
    });
  };

  /** 줄을 뺍니다. 포커스는 다음 줄(없으면 앞 줄, 그것도 없으면 추가 단추)로 갑니다. */
  const remove = (index: number) => {
    setRows((current) => {
      const neighbor = current[index + 1] ?? current[index - 1] ?? null;
      focusRequest.current = { key: neighbor?.key ?? null, control: 'remove' };
      return current.filter((_, position) => position !== index);
    });
  };

  /** 합칩니다. */
  const submit = async () => {
    if (running) return;
    setError(null);
    setPhase({ kind: 'running' });
    const result = await mergeToFile(paths);
    if (result.status === 'done') setPhase({ kind: 'done', result });
    else {
      setPhase({ kind: 'edit' });
      if (result.status === 'error') setError(result.message);
    }
  };

  /** 합친 파일을 열고 대화상자를 닫습니다. */
  const openResult = (path: string) => {
    close();
    void useDocsStore.getState().openPath(path);
  };

  return (
    <dialog
      ref={ref}
      className="confirm-dialog pages-dialog"
      aria-labelledby={titleId}
      aria-busy={running || undefined}
      onCancel={(event) => {
        if (running) event.preventDefault();
      }}
      onClose={() => settlePagesDialog(requestId)}
    >
      {phase.kind === 'done' ? (
        // 단계마다 키를 달아 새로 만듭니다. 같은 자리의 단추를 다시 쓰면 autoFocus 가 걸리지 않기 때문입니다.
        <Fragment key="done">
          <h1 id={titleId} className="confirm-dialog__title">
            합치기를 마쳤습니다
          </h1>
          <div className="confirm-dialog__body" role="status">
            <p>
              {phase.result.pageCount}쪽을 합쳐 ‘{fileNameOf(phase.result.paths[0] ?? '')}’를 만들었습니다. 지금 열까요?
            </p>
            <p className="confirm-dialog__detail">{phase.result.paths[0]}</p>
          </div>
          <div className="confirm-dialog__actions">
            <div className="confirm-dialog__separate" />
            <div className="confirm-dialog__main">
              <button type="button" className="dialog-button" onClick={close}>
                닫기
              </button>
              <button
                type="button"
                className="dialog-button dialog-button--primary"
                autoFocus
                onClick={() => openResult(phase.result.paths[0] ?? '')}
              >
                열기
              </button>
            </div>
          </div>
        </Fragment>
      ) : (
        <Fragment key="edit">
          <h1 id={titleId} className="confirm-dialog__title">
            합치기
          </h1>
          <div className="confirm-dialog__body">
            <p className="pages-dialog__lead">위에서부터 차례로 이어 새 PDF 하나로 만듭니다. 원본 파일은 바뀌지 않습니다.</p>
            {rows.length > 0 ? (
              <ol id={listId} className="merge-list" aria-label="합칠 파일">
                {rows.map((item, index) => (
                  <li key={item.key} className="merge-list__row" data-merge-row={item.key}>
                    <span className="merge-list__index" aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className="merge-list__name" data-tooltip={item.path}>
                      <span className="merge-list__file">{fileNameOf(item.path)}</span>
                      <span className="merge-list__path">{item.path}</span>
                    </span>
                    <button
                      type="button"
                      className="tool-button"
                      data-merge-control="up"
                      aria-label={`${fileNameOf(item.path)} 위로`}
                      data-tooltip="위로"
                      disabled={running || index === 0}
                      onClick={() => move(index, -1)}
                    >
                      <MoveUpIcon />
                    </button>
                    <button
                      type="button"
                      className="tool-button"
                      data-merge-control="down"
                      aria-label={`${fileNameOf(item.path)} 아래로`}
                      data-tooltip="아래로"
                      disabled={running || index === rows.length - 1}
                      onClick={() => move(index, 1)}
                    >
                      <MoveDownIcon />
                    </button>
                    <button
                      type="button"
                      className="tool-button"
                      data-merge-control="remove"
                      aria-label={`${fileNameOf(item.path)} 빼기`}
                      data-tooltip="빼기"
                      disabled={running}
                      onClick={() => remove(index)}
                    >
                      <CloseIcon />
                    </button>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="pages-dialog__empty">아직 넣은 파일이 없습니다.</p>
            )}
            <button
              type="button"
              className="dialog-button pages-dialog__add"
              data-merge-add
              data-autofocus={rows.length < 2 || undefined}
              disabled={running}
              onClick={() => void addFiles()}
            >
              <PlusIcon /> 파일 추가…
            </button>
            {dirtyTitles ? (
              <p className="pages-dialog__note">
                {dirtyTitles
                  .split('\u0000')
                  .map((title) => `‘${title}’`)
                  .join(', ')}
                의 저장하지 않은 주석은 들어가지 않습니다. 저장된 내용만 합쳐집니다.
              </p>
            ) : null}
            {error ? (
              <p className="pages-dialog__error" role="alert">
                {error}
              </p>
            ) : null}
          </div>
          <div className="confirm-dialog__actions">
            <div className="confirm-dialog__separate" />
            <div className="confirm-dialog__main">
              {/* 실행 중에는 aria-disabled 로만 막습니다. disabled 로 바꾸면 누른 단추의 포커스가 사라집니다.
                  파일이 모자랄 때도 aria-disabled 로 두어 포인터·키보드 포커스에서 앱 툴팁(까닭)이 뜨게 합니다. */}
              <button
                type="button"
                className="dialog-button"
                aria-disabled={running || undefined}
                onClick={running ? undefined : close}
              >
                취소
              </button>
              <button
                type="button"
                className="dialog-button dialog-button--primary"
                data-autofocus={rows.length >= 2 || undefined}
                aria-disabled={running || rows.length < 2 || undefined}
                data-tooltip={rows.length < 2 ? '파일을 둘 이상 넣어야 합칠 수 있습니다' : undefined}
                onClick={running || rows.length < 2 ? undefined : () => void submit()}
              >
                {running ? '합치는 중…' : '합쳐서 저장…'}
              </button>
            </div>
          </div>
        </Fragment>
      )}
    </dialog>
  );
}
