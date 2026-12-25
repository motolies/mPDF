// 앱 대화상자를 띄우는 곳입니다. 대기열의 첫 요청을 모달 `<dialog>` 로 보여 주고, 없으면 주석 복구 질문을 보여 줍니다.
// 모달은 `showModal()` 로 열어 페이지를 비활성화·포커스 가두기·Esc 처리를 브라우저에 맡깁니다.
// Esc(cancel)는 언제나 위험하지 않은 쪽(취소·되살리기)으로 처리합니다.
import { useEffect, useId, useRef, type ReactNode } from 'react';

import { useAnnotStore, type RecoveryPrompt } from '../store';
import { settleDialog, useDialogStore, type DialogRequest } from './dialogs';

/** 대화상자 단추 하나입니다. */
interface DialogAction {
  value: string;
  label: string;
  tone?: 'primary' | 'danger';
  autoFocus?: boolean;
  /** 오른쪽 단추 묶음과 떨어진 왼쪽에 둡니다(되돌릴 수 없는 선택). */
  separate?: boolean;
}

/** 대화상자 자리입니다. */
export function DialogHost() {
  const request = useDialogStore((state) => state.queue[0]);
  const recovery = useAnnotStore((state) => state.recovery[0]);
  if (request) return <RequestDialog key={`r${request.id}`} request={request} />;
  if (recovery) return <RecoveryDialog key={`rec-${recovery.tabId}`} prompt={recovery} />;
  return null;
}

/** 대기열 요청의 대화상자입니다. */
function RequestDialog({ request }: { request: DialogRequest }) {
  if (request.kind === 'unsaved') {
    const single = request.titles.length === 1;
    return (
      <ConfirmDialog
        title="저장하지 않은 변경이 있습니다"
        actions={[
          { value: 'discard', label: '저장 안 함', tone: 'danger', separate: true },
          { value: 'cancel', label: '취소', autoFocus: true },
          { value: 'save', label: '저장', tone: 'primary' },
        ]}
        onClose={(value) => settleDialog(request.id, value || 'cancel')}
      >
        {single ? (
          <p>‘{request.titles[0]}’의 주석·책갈피 변경을 저장할까요? 저장하지 않으면 변경이 사라집니다.</p>
        ) : (
          <>
            <p>다음 문서의 주석·책갈피 변경을 저장할까요? 저장하지 않으면 변경이 사라집니다.</p>
            <ul className="confirm-dialog__list">
              {request.titles.map((title, index) => (
                <li key={`${index}-${title}`}>{title}</li>
              ))}
            </ul>
          </>
        )}
      </ConfirmDialog>
    );
  }
  if (request.kind === 'confirm') {
    // Esc·기본 포커스는 취소(되돌릴 수 있는 쪽)입니다.
    return (
      <ConfirmDialog
        title={request.title}
        actions={[
          { value: 'cancel', label: '취소', autoFocus: true },
          { value: 'confirm', label: request.confirmLabel, tone: request.tone ?? 'danger' },
        ]}
        onClose={(value) => settleDialog(request.id, value || 'cancel')}
      >
        <p>{request.message}</p>
      </ConfirmDialog>
    );
  }
  return (
    <ConfirmDialog
      title="닫기 전 확인에 실패했습니다"
      actions={[
        { value: 'discard', label: '저장하지 않고 닫기', tone: 'danger', separate: true },
        { value: 'cancel', label: '취소' },
        { value: 'retry', label: '다시 시도', tone: 'primary', autoFocus: true },
      ]}
      onClose={(value) => settleDialog(request.id, value || 'cancel')}
    >
      <p>저장하지 않은 변경을 확인하는 중에 문제가 생겼습니다. 다시 시도하거나, 저장하지 않고 닫을 수 있습니다.</p>
      {/* 원문 오류는 '자세히' 를 펼쳤을 때만 보입니다. */}
      <details>
        <summary>자세히</summary>
        <p className="confirm-dialog__detail">{request.detail}</p>
      </details>
    </ConfirmDialog>
  );
}

/** 지난 실행에서 저장하지 못한 변경(주석·책갈피)을 되살릴지 묻는 대화상자입니다. Esc 는 되살리기(되돌릴 수 있는 쪽)입니다. */
function RecoveryDialog({ prompt }: { prompt: RecoveryPrompt }) {
  return (
    <ConfirmDialog
      title="저장하지 않은 변경이 있습니다"
      actions={[
        { value: 'discard', label: '버리기', tone: 'danger', separate: true },
        { value: 'restore', label: '되살리기', tone: 'primary', autoFocus: true },
      ]}
      onClose={(value) => void useAnnotStore.getState().resolveRecovery(prompt.tabId, value !== 'discard')}
    >
      <p>
        ‘{prompt.title}’에 지난번에 저장하지 못한 주석·책갈피 변경 {prompt.count}개가 남아 있습니다. 되살릴까요?
      </p>
    </ConfirmDialog>
  );
}

/**
 * 확인 대화상자입니다. `<form method="dialog">` 단추로 닫고, 닫힐 때 고른 단추 값(Esc 면 빈 값)을 알려 줍니다.
 */
function ConfirmDialog({
  title,
  actions,
  onClose,
  children,
}: {
  title: string;
  actions: DialogAction[];
  onClose: (value: string) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const closed = useRef(false);

  // 정리 단계에서 close() 를 부르면 StrictMode 의 이중 실행 때 close 이벤트로 바로 '취소'가 되므로 닫지 않습니다.
  // 요소가 문서에서 빠지면 브라우저가 최상위 층에서 내립니다.
  // React 의 autoFocus 는 HTML 속성을 남기지 않고 마운트 때 focus() 를 불러, 열리기 전이라 무시됩니다.
  // 열린 직후 표시해 둔 안전한 단추에 직접 포커스를 줍니다.
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    }
  }, []);

  const handleClose = () => {
    if (closed.current) return;
    closed.current = true;
    const dialog = ref.current;
    const value = dialog?.returnValue ?? '';
    if (dialog) dialog.returnValue = '';
    onClose(value);
  };

  const separate = actions.filter((action) => action.separate);
  const main = actions.filter((action) => !action.separate);
  const button = (action: DialogAction) => (
    <button
      key={action.value}
      value={action.value}
      className={`dialog-button${action.tone ? ` dialog-button--${action.tone}` : ''}`}
      data-autofocus={action.autoFocus || undefined}
    >
      {action.label}
    </button>
  );

  return (
    <dialog ref={ref} className="confirm-dialog" aria-labelledby={titleId} aria-describedby={bodyId} onClose={handleClose}>
      <h1 id={titleId} className="confirm-dialog__title">
        {title}
      </h1>
      <div id={bodyId} className="confirm-dialog__body">
        {children}
      </div>
      <form method="dialog" className="confirm-dialog__actions">
        <div className="confirm-dialog__separate">{separate.map(button)}</div>
        <div className="confirm-dialog__main">{main.map(button)}</div>
      </form>
    </dialog>
  );
}
