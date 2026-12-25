// 목차 패널입니다. 문서 목차를 접고 펼치는 트리로 보여 주고, 누르면 해당 쪽으로 이동합니다.
// 키보드(WAI-ARIA 트리): ↑/↓ 이동, → 펼치기·첫 자식, ← 접기·부모, Home/End, Enter/Space 이동.
// 화살표류는 트리에 키보드로 들어왔을 때만 쓰고, 마우스로 눌러 포커스만 남은 항목에서는 전역 쪽 넘김 키에 넘깁니다.
// 마우스로 눌러 이동하면 포커스를 문서로 돌려주고, 키보드로 이동하면 트리에 둡니다.
// 지금 읽는 장(현재 쪽이 든 항목, 접혀 있으면 보이는 조상)을 강조합니다. 키보드 포커스 항목과는 별개입니다.
// 이동은 이동 기록(뒤로·앞으로)에 남기고, 쪽 번호는 책 쪽 번호 맞춤을 따릅니다.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import type { OutlineNode } from '../ipc';
import { jumpTo, useDocView, useDocsStore, type DocTab } from '../store';
import { useViewerState } from '../viewer';
import { focusDocument, listMayHandleKey } from './focus-document';
import { ChevronRightIcon } from './icons';
import { currentOutlineKey, flattenOutline, nearestVisibleKey, type VisibleOutlineItem } from './outline';
import { pageLabel } from './page-labels';

/** 목차 패널입니다. 처음 보일 때 목차를 불러옵니다. */
export function OutlinePanel({ tab }: { tab: DocTab }) {
  const outline = useDocsStore((state) => state.outlines[tab.id]);
  const loadOutline = useDocsStore((state) => state.loadOutline);
  const bookPageStart = useDocView(tab.id).bookPageStart;
  const currentPage = useViewerState(tab.id)?.page ?? null;

  useEffect(() => {
    void loadOutline(tab.id);
  }, [loadOutline, tab.id]);

  if (!outline || outline.status === 'loading') {
    return (
      <p className="panel-message" role="status">
        목차를 불러오는 중…
      </p>
    );
  }
  if (outline.status === 'error') {
    return (
      // 원문 오류는 화면 글자에 넣지 않고 툴팁으로만 보입니다(자세히 보기 대용).
      <p className="panel-message" role="alert" data-tooltip={outline.message || undefined}>
        목차를 읽지 못했습니다. 문서를 다시 열어 보세요.
      </p>
    );
  }
  if (outline.nodes.length === 0) {
    return <p className="panel-message">이 문서에는 목차가 없습니다.</p>;
  }
  return (
    <OutlineTree
      nodes={outline.nodes}
      bookPageStart={bookPageStart}
      currentPage={currentPage}
      onNavigate={(page, byPointer) => {
        jumpTo(tab.id, page);
        if (byPointer) focusDocument(tab.id);
      }}
    />
  );
}

interface OutlineTreeProps {
  nodes: OutlineNode[];
  /** 책 쪽 번호 맞춤입니다(쪽 번호 표시용). */
  bookPageStart: number | null;
  /** 뷰어의 현재 쪽입니다(지금 읽는 장 강조용). 뷰어가 없으면 null 입니다. */
  currentPage: number | null;
  /** 항목으로 이동합니다. `byPointer` 는 마우스로 눌렀는지 여부입니다(문서로 포커스를 돌려줄지). */
  onNavigate: (page: number, byPointer: boolean) => void;
}

/** 목차 트리입니다. 포커스는 트리 안에서 한 항목만 받습니다(roving tabindex). */
function OutlineTree({ nodes, bookPageStart, currentPage, onNavigate }: OutlineTreeProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState('0');
  const treeRef = useRef<HTMLUListElement>(null);
  const shouldFocus = useRef(false);

  const visible = flattenOutline(nodes, expanded);
  const byKey = new Map(visible.map((item) => [item.key, item]));
  // 펼침 상태가 바뀌어 포커스 항목이 사라졌으면 가장 가까운 조상으로 옮깁니다.
  let currentKey = focusedKey;
  while (!byKey.has(currentKey) && currentKey.includes('.')) currentKey = currentKey.slice(0, currentKey.lastIndexOf('.'));
  if (!byKey.has(currentKey)) currentKey = visible[0]?.key ?? '0';

  // 키보드로 옮긴 경우에만 DOM 포커스를 따라 옮깁니다.
  useEffect(() => {
    if (!shouldFocus.current) return;
    shouldFocus.current = false;
    treeRef.current?.querySelector<HTMLElement>(`[data-key="${currentKey}"]`)?.focus();
  }, [currentKey]);

  const chapterKey = currentPage === null ? null : currentOutlineKey(nodes, currentPage);
  const chapterRowKey = chapterKey === null ? null : nearestVisibleKey(chapterKey, byKey);

  // 읽는 장이 바뀌면 그 줄이 보이게 합니다. 접고 펼칠 때는 누른 자리가 밀리지 않게 스크롤하지 않습니다.
  useEffect(() => {
    if (chapterKey === null) return;
    treeRef.current?.querySelector('.outline__row[data-current]')?.scrollIntoView({ block: 'nearest' });
  }, [chapterKey]);

  const toggle = (key: string, open?: boolean) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (open ?? !next.has(key)) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const moveTo = (key: string | undefined) => {
    if (!key) return;
    shouldFocus.current = true;
    setFocusedKey(key);
  };

  const activate = (item: VisibleOutlineItem, byPointer = false) => {
    if (item.node.page !== null) onNavigate(item.node.page, byPointer);
  };

  /** 트리의 키보드 조작입니다. 포인터로 눌러 포커스만 남은 항목이면 화살표류를 전역 쪽 넘김 키에 넘깁니다(`listMayHandleKey`). */
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!listMayHandleKey(event)) return;
    const item = byKey.get(currentKey);
    if (!item) return;
    const index = visible.indexOf(item);
    let handled = true;
    switch (event.key) {
      case 'ArrowDown':
        moveTo(visible[index + 1]?.key);
        break;
      case 'ArrowUp':
        moveTo(visible[index - 1]?.key);
        break;
      case 'Home':
        moveTo(visible[0]?.key);
        break;
      case 'End':
        moveTo(visible[visible.length - 1]?.key);
        break;
      case 'ArrowRight':
        if (item.hasChildren && !item.expanded) toggle(item.key, true);
        else if (item.expanded) moveTo(visible[index + 1]?.key);
        break;
      case 'ArrowLeft':
        if (item.expanded) toggle(item.key, false);
        else moveTo(item.parentKey ?? undefined);
        break;
      case 'Enter':
      case ' ':
        activate(item);
        break;
      default:
        handled = false;
    }
    if (handled) event.preventDefault();
  };

  /** 한 단계의 항목들을 그립니다. 펼친 항목은 하위 group 을 재귀로 그립니다. */
  const renderLevel = (list: readonly OutlineNode[], parentKey: string | null): ReactNode =>
    list.map((node, index) => {
      const key = parentKey === null ? String(index) : `${parentKey}.${index}`;
      const item = byKey.get(key);
      if (!item) return null;
      return (
        <li
          key={key}
          role="treeitem"
          data-key={key}
          aria-level={item.level}
          aria-posinset={item.posInSet}
          aria-setsize={item.setSize}
          aria-expanded={item.hasChildren ? item.expanded : undefined}
          aria-current={key === chapterRowKey ? 'true' : undefined}
          aria-disabled={node.page === null || undefined}
          tabIndex={key === currentKey ? 0 : -1}
          className="outline__item"
          onFocus={(event) => {
            if (event.target === event.currentTarget) setFocusedKey(key);
          }}
        >
          <div
            className="outline__row"
            style={{ paddingInlineStart: `${(item.level - 1) * 14 + 4}px` }}
            data-current={key === chapterRowKey || undefined}
            data-disabled={node.page === null || undefined}
            onClick={(event) => {
              setFocusedKey(key);
              // 행은 단추가 아니라 키보드로는 click 이 오지 않지만, 보조기기의 활성화(detail 0)는 트리에 둡니다.
              activate(item, event.detail > 0);
            }}
          >
            <span
              className="outline__toggle"
              data-open={item.expanded || undefined}
              data-leaf={!item.hasChildren || undefined}
              onClick={(event) => {
                event.stopPropagation();
                if (item.hasChildren) toggle(key);
              }}
            >
              {item.hasChildren ? <ChevronRightIcon width={12} height={12} /> : null}
            </span>
            <span className="outline__title">{node.title || '(제목 없음)'}</span>
            {node.page !== null ? <span className="outline__page">{pageLabel(node.page, bookPageStart)}</span> : null}
          </div>
          {item.expanded ? (
            <ul role="group" className="outline__group">
              {renderLevel(node.children, key)}
            </ul>
          ) : null}
        </li>
      );
    });

  return (
    <ul ref={treeRef} role="tree" aria-label="목차" className="outline" onKeyDown={onKeyDown}>
      {renderLevel(nodes, null)}
    </ul>
  );
}
