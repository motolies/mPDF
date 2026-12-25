// 쪽 작업 대화상자를 띄우는 곳입니다. 크롬의 `DialogHost` 옆에 한 번 마운트합니다.
// 대기열 전체를 차례로 쌓아 그립니다(먼저 연 것이 아래, 나중 것이 위). 모달은 `showModal()` 로 열어
// 뒤 화면 비활성화·포커스 가두기·Esc 처리를 브라우저에 맡기고, 닫히면 포커스가 연 곳으로 돌아갑니다.
import { useId, useRef, type ReactNode } from 'react';

import { settlePagesDialog, usePagesDialogStore, type ChoiceAction, type PagesDialogRequest } from './dialogs';
import { MergeDialog } from './MergeDialog';
import { SplitDialog } from './SplitDialog';
import { useModalDialog } from './use-modal-dialog';
import './pages.css';

/** 쪽 작업 대화상자 자리입니다. */
export function PagesDialogHost() {
  const queue = usePagesDialogStore((state) => state.queue);
  return <>{queue.map((request) => <RequestDialog key={request.id} request={request} />)}</>;
}

/** 요청 종류에 맞는 대화상자를 그립니다. */
function RequestDialog({ request }: { request: PagesDialogRequest }) {
  if (request.kind === 'split') return <SplitDialog requestId={request.id} tabId={request.tabId} />;
  if (request.kind === 'merge') return <MergeDialog requestId={request.id} />;
  return (
    <ChoiceDialog
      title={request.title}
      actions={request.actions}
      onClose={(value) => settlePagesDialog(request.id, value)}
    >
      {request.paragraphs.map((text, index) => (
        <p key={index}>{text}</p>
      ))}
      {request.list && request.list.length > 0 ? (
        <ul className="confirm-dialog__list">
          {request.list.map((item, index) => (
            <li key={`${index}-${item}`}>{item}</li>
          ))}
        </ul>
      ) : null}
      {request.detail ? <p className="confirm-dialog__detail">{request.detail}</p> : null}
    </ChoiceDialog>
  );
}

/**
 * 확인 대화상자입니다. `<form method="dialog">` 단추로 닫고, 닫힐 때 고른 단추 값(Esc 면 빈 값)을 알려 줍니다.
 * 크롬의 확인 대화상자와 같은 모양·배치(되돌릴 수 없는 선택은 왼쪽에 떼어 둠)입니다.
 */
function ChoiceDialog({
  title,
  actions,
  onClose,
  children,
}: {
  title: string;
  actions: readonly ChoiceAction[];
  onClose: (value: string) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const closed = useRef(false);
  useModalDialog(ref);

  /** 닫힌 단추 값을 한 번만 알립니다. */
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
  const button = (action: ChoiceAction) => (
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
