// 쪽 작업 대화상자 요청 대기열입니다. 비동기 흐름(적용·인쇄)은 약속으로 묻고 `PagesDialogHost` 가 띄워 답을 돌려줍니다.
// 크롬의 대화상자 대기열(`src/chrome/dialogs.ts`)과 같은 방식이며, 겹쳐 띄울 수 있도록 대기열 전체를 쌓아 그립니다
// (나누기 대화상자 위에 확인을 띄우는 경우). 화면 모양은 크롬과 같은 `confirm-dialog` 클래스를 씁니다.
import { create } from 'zustand';

/** 확인 대화상자의 단추 하나입니다. */
export interface ChoiceAction {
  value: string;
  label: string;
  tone?: 'primary' | 'danger';
  /** 열릴 때 포커스를 줄 단추입니다(위험하지 않은 쪽). */
  autoFocus?: boolean;
  /** 오른쪽 묶음과 떨어진 왼쪽에 둡니다(되돌릴 수 없는 선택). */
  separate?: boolean;
}

/** 확인 대화상자 내용입니다. */
export interface ChoiceOptions {
  title: string;
  /** 본문 문단들입니다. */
  paragraphs: readonly string[];
  /** 본문 아래 목록입니다(파일 경로 등). */
  list?: readonly string[];
  /** 작게 보일 원인 문구입니다. */
  detail?: string;
  actions: readonly ChoiceAction[];
}

/** 대화상자 요청입니다. */
export type PagesDialogRequest =
  | ({ id: number; kind: 'choice'; resolve: (value: string) => void } & ChoiceOptions)
  | { id: number; kind: 'split'; tabId: string }
  | { id: number; kind: 'merge' };

interface PagesDialogState {
  queue: readonly PagesDialogRequest[];
}

export const usePagesDialogStore = create<PagesDialogState>()(() => ({ queue: [] }));

let seq = 0;

/** 요청을 대기열 끝에 넣습니다. */
function enqueue(request: PagesDialogRequest): void {
  usePagesDialogStore.setState((state) => ({ queue: [...state.queue, request] }));
}

/** 요청 번호를 만듭니다. */
function nextId(): number {
  seq += 1;
  return seq;
}

/** 확인 대화상자를 띄우고 고른 단추 값을 받습니다. Esc 로 닫으면 빈 문자열입니다. */
export function askChoice(options: ChoiceOptions): Promise<string> {
  return new Promise((resolve) => enqueue({ id: nextId(), kind: 'choice', resolve, ...options }));
}

/** 나누기 대화상자를 엽니다. 같은 대화상자가 이미 떠 있으면 다시 열지 않습니다. */
export function showSplitDialog(tabId: string): void {
  if (usePagesDialogStore.getState().queue.some((item) => item.kind === 'split')) return;
  enqueue({ id: nextId(), kind: 'split', tabId });
}

/** 합치기 대화상자를 엽니다. 이미 떠 있으면 다시 열지 않습니다. */
export function showMergeDialog(): void {
  if (usePagesDialogStore.getState().queue.some((item) => item.kind === 'merge')) return;
  enqueue({ id: nextId(), kind: 'merge' });
}

/** 요청을 닫습니다. 확인 대화상자면 `value` 로 답합니다. */
export function settlePagesDialog(id: number, value = ''): void {
  const request = usePagesDialogStore.getState().queue.find((item) => item.id === id);
  if (!request) return;
  usePagesDialogStore.setState((state) => ({ queue: state.queue.filter((item) => item.id !== id) }));
  if (request.kind === 'choice') request.resolve(value);
}

/** 대기열을 비웁니다(테스트용). 남은 확인은 빈 값(취소)으로 답합니다. */
export function resetPagesDialogs(): void {
  for (const request of usePagesDialogStore.getState().queue) settlePagesDialog(request.id);
}
