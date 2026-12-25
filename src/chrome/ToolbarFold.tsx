// 도구 막대에서 접을 수 있는 항목의 감싸개입니다(`toolbar-overflow.ts`).
import type { ReactNode } from 'react';

import { useFolded, type FoldId } from './toolbar-overflow';

/**
 * 접을 수 있는 항목을 감쌉니다. 접히면 `hidden` 이 되지만 DOM 에는 남아 상태(분할 단추의 마지막 종류 등)를 지킵니다.
 * 너비 측정은 이 감싸개(`data-fold`)로 합니다.
 */
export function Fold({ id, children }: { id: FoldId; children: ReactNode }) {
  const folded = useFolded(id);
  return (
    <span className="toolbar__fold" data-fold={id} hidden={folded || undefined}>
      {children}
    </span>
  );
}
