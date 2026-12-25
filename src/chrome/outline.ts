// 목차 트리의 계산입니다: 화면 순서의 한 줄 목록으로 펼치기(키보드 이동에 사용), 지금 읽는 장 고르기.
import type { OutlineNode } from '../ipc';

/** 화면에 보이는 목차 항목 하나입니다. */
export interface VisibleOutlineItem {
  /** 트리 안 위치로 만든 키입니다(예: "0.2.1"). */
  key: string;
  node: OutlineNode;
  /** 1부터 세는 깊이입니다(aria-level). */
  level: number;
  parentKey: string | null;
  /** 형제 사이 위치(1부터)와 형제 수입니다(aria-posinset, aria-setsize). */
  posInSet: number;
  setSize: number;
  hasChildren: boolean;
  expanded: boolean;
}

/** 펼쳐진 항목만 따라 내려가며 보이는 항목을 화면 순서대로 돌려줍니다. */
export function flattenOutline(nodes: readonly OutlineNode[], expanded: ReadonlySet<string>): VisibleOutlineItem[] {
  const result: VisibleOutlineItem[] = [];
  const walk = (list: readonly OutlineNode[], level: number, parentKey: string | null) => {
    list.forEach((node, index) => {
      const key = parentKey === null ? String(index) : `${parentKey}.${index}`;
      const hasChildren = node.children.length > 0;
      const isExpanded = hasChildren && expanded.has(key);
      result.push({
        key,
        node,
        level,
        parentKey,
        posInSet: index + 1,
        setSize: list.length,
        hasChildren,
        expanded: isExpanded,
      });
      if (isExpanded) walk(node.children, level + 1, key);
    });
  };
  walk(nodes, 1, null);
  return result;
}

/**
 * 지금 읽는 장의 키를 고릅니다. 펼침 여부와 무관하게 트리 전체에서 현재 쪽 이하인 항목 가운데 쪽이 가장 큰 것이고,
 * 같은 쪽이면 문서 순서상 뒤(더 깊은 것)입니다. 쪽이 없는 항목은 건너뛰고, 해당하는 항목이 없으면 null 입니다.
 */
export function currentOutlineKey(nodes: readonly OutlineNode[], currentPage: number): string | null {
  let bestKey: string | null = null;
  let bestPage = -1;
  const walk = (list: readonly OutlineNode[], parentKey: string | null) => {
    list.forEach((node, index) => {
      const key = parentKey === null ? String(index) : `${parentKey}.${index}`;
      if (node.page !== null && node.page <= currentPage && node.page >= bestPage) {
        bestKey = key;
        bestPage = node.page;
      }
      walk(node.children, key);
    });
  };
  walk(nodes, null);
  return bestKey;
}

/** 항목이 접힌 조상 안에 있어 보이지 않으면 보이는 가장 가까운 조상의 키로 올립니다. 보이는 조상도 없으면 null 입니다. */
export function nearestVisibleKey(key: string, visibleKeys: { has(key: string): boolean }): string | null {
  let candidate = key;
  while (!visibleKeys.has(candidate)) {
    const dot = candidate.lastIndexOf('.');
    if (dot < 0) return null;
    candidate = candidate.slice(0, dot);
  }
  return candidate;
}
