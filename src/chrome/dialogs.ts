// 앱 대화상자 요청 대기열입니다. 비동기 흐름(닫기 확인 등)이 약속으로 묻고, `DialogHost` 가 하나씩 띄워 답을 돌려줍니다.
import { create } from 'zustand';

/** 저장하지 않은 변경 확인의 답입니다. */
export type UnsavedChoice = 'save' | 'discard' | 'cancel';
/** 닫기 확인이 실패한 뒤 탈출구의 답입니다. */
export type FallbackChoice = 'retry' | 'discard' | 'cancel';

/** 되돌릴 수 없는 동작을 하기 전에 묻는 확인의 내용입니다. */
export interface ConfirmRequest {
  title: string;
  message: string;
  /** 확인 단추 글자입니다(예: '지우기'). */
  confirmLabel: string;
  /**
   * 확인 단추의 색입니다. 생략하면 되돌릴 수 없는 동작을 뜻하는 위험 색('danger')이고,
   * 지우는 일이 아닌 확인(예: 바깥 주소 열기)은 'primary' 를 씁니다.
   */
  tone?: 'danger' | 'primary';
}

/** 대화상자 요청입니다. */
export type DialogRequest =
  | { id: number; kind: 'unsaved'; titles: string[]; resolve: (choice: UnsavedChoice) => void }
  | { id: number; kind: 'guard-failed'; detail: string; resolve: (choice: FallbackChoice) => void }
  | ({ id: number; kind: 'confirm'; resolve: (confirmed: boolean) => void } & ConfirmRequest);

interface DialogState {
  queue: DialogRequest[];
}

export const useDialogStore = create<DialogState>()(() => ({ queue: [] }));

let seq = 0;

/** 요청을 대기열에 넣습니다. */
function enqueue(request: DialogRequest): void {
  useDialogStore.setState((state) => ({ queue: [...state.queue, request] }));
}

/** 저장하지 않은 변경이 있는 문서들을 닫을지 묻습니다. */
export function askUnsavedChanges(titles: string[]): Promise<UnsavedChoice> {
  return new Promise((resolve) => {
    seq += 1;
    enqueue({ id: seq, kind: 'unsaved', titles, resolve });
  });
}

/** 닫기 전 확인이 실패한 뒤 다시 닫으려 할 때 어떻게 할지 묻습니다. */
export function askGuardFallback(detail: string): Promise<FallbackChoice> {
  return new Promise((resolve) => {
    seq += 1;
    enqueue({ id: seq, kind: 'guard-failed', detail, resolve });
  });
}

/** 되돌릴 수 없는 동작을 할지 묻습니다. 확인하면 true, 취소·Esc 면 false 입니다. */
export function askConfirm(request: ConfirmRequest): Promise<boolean> {
  return new Promise((resolve) => {
    seq += 1;
    enqueue({ id: seq, kind: 'confirm', ...request, resolve });
  });
}

/** 요청에 답하고 대기열에서 뺍니다. */
export function settleDialog(id: number, value: string): void {
  const request = useDialogStore.getState().queue.find((item) => item.id === id);
  if (!request) return;
  useDialogStore.setState((state) => ({ queue: state.queue.filter((item) => item.id !== id) }));
  if (request.kind === 'unsaved') {
    request.resolve(value === 'save' || value === 'discard' ? value : 'cancel');
  } else if (request.kind === 'guard-failed') {
    request.resolve(value === 'retry' || value === 'discard' ? value : 'cancel');
  } else {
    request.resolve(value === 'confirm');
  }
}

/** 대기열을 비웁니다(테스트용). 남은 요청은 '취소'로 답합니다. */
export function resetDialogs(): void {
  for (const request of useDialogStore.getState().queue) settleDialog(request.id, 'cancel');
}
