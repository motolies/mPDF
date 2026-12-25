import { describe, expect, it } from 'vitest';

import type { OutlineNode } from '../ipc';
import { currentOutlineKey, flattenOutline, nearestVisibleKey } from './outline';

const tree: OutlineNode[] = [
  {
    title: '1장',
    page: 0,
    children: [
      { title: '1.1', page: 1, children: [{ title: '1.1.1', page: 2, children: [] }] },
      { title: '1.2', page: 4, children: [] },
    ],
  },
  { title: '2장', page: 10, children: [] },
];

describe('flattenOutline', () => {
  it('접힌 상태에서는 최상위 항목만 보이고 트리 속성을 채웁니다', () => {
    const items = flattenOutline(tree, new Set());
    expect(items.map((item) => item.key)).toEqual(['0', '1']);
    expect(items[0]).toMatchObject({ level: 1, posInSet: 1, setSize: 2, hasChildren: true, expanded: false, parentKey: null });
    expect(items[1]).toMatchObject({ hasChildren: false, expanded: false });
  });

  it('펼친 항목의 자식만 화면 순서대로 끼워 넣습니다', () => {
    const items = flattenOutline(tree, new Set(['0', '0.0']));
    expect(items.map((item) => [item.key, item.level])).toEqual([
      ['0', 1],
      ['0.0', 2],
      ['0.0.0', 3],
      ['0.1', 2],
      ['1', 1],
    ]);
    expect(items[2]).toMatchObject({ parentKey: '0.0', posInSet: 1, setSize: 1 });
  });

  it('부모가 접혀 있으면 자식의 펼침 상태는 무시합니다', () => {
    const items = flattenOutline(tree, new Set(['0.0']));
    expect(items.map((item) => item.key)).toEqual(['0', '1']);
  });
});

describe('currentOutlineKey', () => {
  it('현재 쪽 이하에서 쪽이 가장 큰 항목을 펼침 여부와 무관하게 고릅니다', () => {
    expect(currentOutlineKey(tree, 0)).toBe('0');
    expect(currentOutlineKey(tree, 3)).toBe('0.0.0');
    expect(currentOutlineKey(tree, 9)).toBe('0.1');
    expect(currentOutlineKey(tree, 99)).toBe('1');
  });

  it('같은 쪽이면 뒤에 오는(더 깊은) 항목을 고릅니다', () => {
    const nodes: OutlineNode[] = [
      { title: '1장', page: 2, children: [{ title: '1.1', page: 2, children: [] }] },
      { title: '2장', page: 5, children: [] },
    ];
    expect(currentOutlineKey(nodes, 3)).toBe('0.0');
  });

  it('쪽 순서가 문서 순서와 달라도 쪽이 가장 큰 항목입니다', () => {
    const nodes: OutlineNode[] = [
      { title: '부록', page: 8, children: [] },
      { title: '본문', page: 1, children: [] },
    ];
    expect(currentOutlineKey(nodes, 9)).toBe('0');
    expect(currentOutlineKey(nodes, 5)).toBe('1');
  });

  it('쪽이 없는 항목은 건너뛰되 그 자식은 보고, 앞선 항목이 없으면 null 입니다', () => {
    const nodes: OutlineNode[] = [{ title: '묶음', page: null, children: [{ title: '1장', page: 3, children: [] }] }];
    expect(currentOutlineKey(nodes, 3)).toBe('0.0');
    expect(currentOutlineKey(nodes, 2)).toBeNull();
    expect(currentOutlineKey([], 2)).toBeNull();
  });
});

describe('nearestVisibleKey', () => {
  it('접혀서 안 보이면 보이는 가장 가까운 조상으로 올립니다', () => {
    const visible = (expanded: string[]) => new Set(flattenOutline(tree, new Set(expanded)).map((item) => item.key));
    expect(nearestVisibleKey('0.0.0', visible(['0', '0.0']))).toBe('0.0.0');
    expect(nearestVisibleKey('0.0.0', visible(['0']))).toBe('0.0');
    expect(nearestVisibleKey('0.0.0', visible([]))).toBe('0');
    expect(nearestVisibleKey('7', visible([]))).toBeNull();
  });
});
