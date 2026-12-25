// 쪽 작업 대화상자가 함께 쓰는 모달 열기 훅입니다(대화상자 자리와 각 대화상자 사이의 순환 가져오기를 피하려고 따로 둠).
import { useEffect, type RefObject } from 'react';

/**
 * 마운트되면 모달로 열고 `data-autofocus` 요소(없으면 첫 입력란·단추)에 포커스를 줍니다.
 * 정리 단계에서 닫지 않습니다(StrictMode 의 이중 실행 때 close 이벤트로 바로 닫히지 않게). 요소가 빠지면 브라우저가 내립니다.
 */
export function useModalDialog(ref: RefObject<HTMLDialogElement | null>): void {
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    const target = dialog.querySelector<HTMLElement>('[data-autofocus]') ?? dialog.querySelector<HTMLElement>('input, button');
    target?.focus();
  }, [ref]);
}
