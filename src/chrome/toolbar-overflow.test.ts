import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { resetAnnotStore, resetDocsStore, useAnnotStore, type DocView } from '../store';
import type { MenuEntry, MenuItemEntry } from './MenuButton';
import { cropButtonLabel, foldedMenuEntries, toolbarMenuGroups, viewMenuEntries, type ToolbarState } from './toolbar-more-entries';
import { FOLD_ORDER, SPACER_MIN_WIDTH, foldIdForTool, measureToolbar, planFolding, type FoldId } from './toolbar-overflow';

/**
 * 도구 막대 항목의 대략적인 너비(사이 간격 2px 포함)입니다. 아이콘 단추 28px, 분할 단추 28+24px, 보기 방식 단추 약 34px,
 * 뒤로·앞으로 묶음 28+2+28px. 접지 않는 부분은 약 576px 입니다(열기·쪽 이동·배율·손/선택·실행 취소·다시 실행·저장▾·검색·더보기,
 * 구분선·여백 포함).
 */
const WIDTHS = new Map<FoldId, number>([
  ['sidebar', 30],
  ['history', 60],
  ['bookmark', 30],
  ['fit-width', 30],
  ['fit-page', 30],
  ['crop', 30],
  ['layout', 36],
  ['tool-extract', 30],
  ['tool-markup', 54],
  ['tool-freeText', 30],
  ['tool-shapes', 54],
  ['tool-ink', 30],
  ['tool-note', 30],
  ['tool-eraser', 30],
  ['pin', 30],
  ['overview', 30],
  ['focus', 30],
]);
const FIXED = 576;

/** 창 폭에서 접힐 항목을 구합니다. */
function foldedAt(windowWidth: number, keep?: ReadonlySet<FoldId>): Set<FoldId> {
  return planFolding({ order: FOLD_ORDER, widths: WIDTHS, budget: windowWidth - FIXED, ...(keep ? { keep } : {}) });
}

describe('접기 계산', () => {
  it('모두 들어가면 아무것도 접지 않습니다', () => {
    expect(foldedAt(1200)).toEqual(new Set());
    // 경계: 꼭 맞으면 접지 않고, 1px 모자라면 첫 항목(뒤로·앞으로)만 접습니다.
    const total = [...WIDTHS.values()].reduce((sum, width) => sum + width, 0);
    expect(foldedAt(FIXED + total)).toEqual(new Set());
    expect(foldedAt(FIXED + total - 1)).toEqual(new Set(['history']));
  });

  it('모자란 만큼만 순서대로 접습니다(뒤로·앞으로 → 여백 잘라 보기 → 맞춤 → 보기 방식 → 집중·쪽 개요 → 도구 유지 → 주석 도구 뒤부터)', () => {
    expect([...foldedAt(800)]).toEqual([
      'history',
      'crop',
      'fit-page',
      'fit-width',
      'layout',
      'focus',
      'overview',
      'pin',
      'tool-eraser',
      'tool-note',
      'tool-ink',
      'tool-shapes',
    ]);
  });

  it('최소 창 640px 에서는 책갈피·사이드바만 남기고 접어, 접지 않는 부분이 잘리지 않습니다', () => {
    const folded = foldedAt(640);
    expect(folded.has('bookmark')).toBe(false);
    expect(folded.has('sidebar')).toBe(false);
    expect(folded.size).toBe(FOLD_ORDER.length - 2);
    const shown = [...WIDTHS].filter(([id]) => !folded.has(id)).reduce((sum, [, width]) => sum + width, 0);
    expect(FIXED + shown).toBeLessThanOrEqual(640);
  });

  it('꺼내기는 주석 도구 가운데 가장 늦게, 책갈피·사이드바보다는 먼저 접습니다', () => {
    const order = [...FOLD_ORDER];
    expect(order.indexOf('tool-extract')).toBeGreaterThan(order.indexOf('tool-markup'));
    expect(order.indexOf('tool-extract')).toBeLessThan(order.indexOf('bookmark'));
    expect(order[0]).toBe('history');
  });

  it('여백 잘라 보기는 단축키(⌘K)와 보기 방식 메뉴 항목이 있어 뒤로·앞으로 다음, 맞춤보다 먼저 접습니다', () => {
    expect(FOLD_ORDER.slice(0, 3)).toEqual(['history', 'crop', 'fit-page']);
  });

  it('남길 항목(지금 고른 도구)은 건너뛰고 그다음 것을 더 접습니다', () => {
    const keep = new Set<FoldId>(['tool-eraser']);
    const folded = foldedAt(800, keep);
    expect(folded.has('tool-eraser')).toBe(false);
    expect([...folded]).toEqual([
      'history',
      'crop',
      'fit-page',
      'fit-width',
      'layout',
      'focus',
      'overview',
      'pin',
      'tool-note',
      'tool-ink',
      'tool-shapes',
    ]);
  });

  it('다 접어도 모자라면 접을 수 있는 것을 모두 접고, 너비를 모르는 항목(그리지 않음)은 접지 않습니다', () => {
    expect(foldedAt(100).size).toBe(FOLD_ORDER.length);
    const partial = new Map<FoldId, number>([['focus', 30]]);
    expect(planFolding({ order: FOLD_ORDER, widths: partial, budget: 0 })).toEqual(new Set(['focus']));
  });

  it('같은 입력이면 같은 답입니다(지금 무엇이 접혀 있는지와 무관해 흔들리지 않음)', () => {
    expect(foldedAt(733)).toEqual(foldedAt(733));
  });
});

describe('지금 고른 도구의 항목', () => {
  it('묶음 도구는 그 분할 단추, 단독 도구는 그 단추이며, 손·선택은 접지 않으므로 없습니다', () => {
    expect(foldIdForTool('underline')).toBe('tool-markup');
    expect(foldIdForTool('arrow')).toBe('tool-shapes');
    expect(foldIdForTool('freeText')).toBe('tool-freeText');
    expect(foldIdForTool('eraser')).toBe('tool-eraser');
    expect(foldIdForTool('extract')).toBe('tool-extract');
    expect(foldIdForTool('hand')).toBeNull();
    expect(foldIdForTool('select')).toBeNull();
  });
});

/** 측정용 가짜 요소입니다. */
interface FakeElement {
  width: number;
  margin?: number;
  gap?: number;
  rendered?: boolean;
  classes?: string[];
  fold?: FoldId;
  children?: FakeElement[];
}

/** 가짜 요소를 DOM 비슷한 객체로 만듭니다(measureToolbar 가 쓰는 것만). */
function element(spec: FakeElement, parent: unknown = null): Element {
  const node: Record<string, unknown> = {
    parentElement: parent,
    dataset: spec.fold ? { fold: spec.fold } : {},
    getClientRects: () => (spec.rendered === false ? [] : [{}]),
    getBoundingClientRect: () => ({ width: spec.width }),
    matches: (selector: string) => (spec.classes ?? []).some((name) => selector.includes(`.${name}`)),
    __style: { columnGap: `${spec.gap ?? 0}px`, marginLeft: `${spec.margin ?? 0}px`, marginRight: `${spec.margin ?? 0}px` },
  };
  const children = (spec.children ?? []).map((child) => element(child, node));
  node.children = children;
  node.querySelectorAll = () => {
    const found: unknown[] = [];
    const walk = (list: unknown[]) => {
      for (const child of list as Array<Record<string, unknown>>) {
        if ((child.dataset as { fold?: string }).fold) found.push(child);
        walk(child.children as unknown[]);
      }
    };
    walk(children);
    return found;
  };
  return node as unknown as Element;
}

describe('도구 막대 측정', () => {
  beforeEach(() => {
    vi.stubGlobal('getComputedStyle', (target: { __style: Record<string, string> }) => ({
      paddingLeft: '8px',
      paddingRight: '8px',
      ...target.__style,
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('접지 않는 부분 = 직속 요소·여백·간격의 합 − 보이는 접기 항목, 접힌 항목은 기억한 너비를 씁니다', () => {
    const row = element({
      width: 640,
      gap: 2,
      children: [
        // 파일 묶음: 열기(28) + 사이드바(접기, 28) + 간격 2
        { width: 58, gap: 2, children: [{ width: 28 }, { width: 28, fold: 'sidebar' }] },
        { width: 1, margin: 4 },
        // 늘어나는 빈칸과 상태 글자는 계산에서 뺍니다(빈칸은 최소 폭만).
        { width: 300, classes: ['toolbar__spacer'] },
        { width: 120, classes: ['toolbar__status'] },
        // 보기 묶음: 검색(28) + 집중(접힘) + 더보기(28)
        { width: 58, gap: 2, children: [{ width: 28 }, { width: 0, fold: 'focus', rendered: false }, { width: 28 }] },
        { width: 0, rendered: false },
      ],
    }) as HTMLElement;
    Object.defineProperty(row, 'clientWidth', { value: 640 });
    const remembered = new Map<FoldId, number>([['focus', 30]]);

    const metrics = measureToolbar(row, remembered);

    // 여백 16 + 58 + (2+1+8) + (2+8) + 2 + (2+58) = 157, 보이는 접기 항목(사이드바 28+2) 30 을 뺌.
    expect(metrics.fixed).toBe(16 + 58 + 2 + 9 + 2 + SPACER_MIN_WIDTH + 2 + 2 + 58 - 30);
    expect(metrics.available).toBe(640);
    expect(metrics.widths.get('sidebar')).toBe(30);
    expect(metrics.widths.get('focus')).toBe(30);
  });
});

describe('더보기 메뉴의 접힌 항목', () => {
  const state: ToolbarState = {
    hasDoc: true,
    viewerState: { page: 0, pageCount: 3, zoom: 1, zoomMode: 'fit-width', layoutMode: 'continuous' },
    sidebarOpen: true,
    bookmarked: false,
    overviewOpen: false,
    reference: false,
    focusMode: false,
    tool: 'circle',
    sticky: false,
    canBack: true,
    canForward: false,
    cropState: 'measuring',
  };
  const layoutEntries: MenuEntry[] = [{ kind: 'item', id: 'continuous', label: '연속 보기', checked: true, onSelect: () => {} }];
  const items = (entries: MenuEntry[]) => entries.filter((entry): entry is MenuItemEntry => entry.kind === 'item');

  beforeEach(() => {
    resetDocsStore();
    resetAnnotStore();
  });

  it('더보기의 고정 묶음은 모든 접기 항목을 한 번씩 포함하고 쪽 번호 맞추기를 쪽 관리에 둡니다', () => {
    const entries: MenuEntry[] = [...layoutEntries, { kind: 'item', id: 'book-page', label: '책 쪽 번호 맞추기…', onSelect: () => {} }];
    const groups = toolbarMenuGroups(state, entries);
    const ids = items([...groups.tools, ...groups.view, ...groups.pages]).map((entry) => entry.id);
    const expected = items(foldedMenuEntries(new Set(FOLD_ORDER), state, entries)).map((entry) => entry.id);
    expect(ids.toSorted()).toEqual([...expected, 'fold-tool-hand', 'fold-tool-select'].toSorted());
    expect(items(groups.pages).map((entry) => entry.id)).toEqual(['fold-overview', 'book-page']);
    expect(items(groups.tools).find((entry) => entry.checked)).toMatchObject({ label: '타원' });
  });

  it('접힌 것이 없으면 비어 있습니다', () => {
    expect(foldedMenuEntries(new Set(), state, layoutEntries)).toEqual([]);
  });

  it('도구 막대 순서로 같은 이름·단축키를 쓰고, 분할 단추는 종류별 항목으로 풉니다', () => {
    const entries = items(foldedMenuEntries(new Set<FoldId>(['tool-shapes', 'fit-width', 'bookmark', 'focus']), state, layoutEntries));
    expect(entries.map((entry) => [entry.label, entry.shortcut])).toEqual([
      ['현재 쪽 책갈피', 'Mod+D'],
      ['폭 맞춤', 'Mod+0'],
      ['사각형', 'R'],
      ['타원', 'O'],
      ['선', 'L'],
      ['화살표', 'A'],
      ['집중 모드', 'Mod+Shift+F'],
    ]);
    // 켜고 끄기는 checkbox, 여럿 중 하나는 radio 이고 지금 상태를 보여 줍니다.
    expect(entries.find((entry) => entry.label === '타원')).toMatchObject({ checked: true });
    expect(entries.find((entry) => entry.label === '현재 쪽 책갈피')).toMatchObject({ role: 'checkbox', checked: false, keepsFocus: true });
    expect(entries.find((entry) => entry.label === '폭 맞춤')).toMatchObject({ checked: true });
  });

  it('메뉴에서 고르면 도구 막대 단추와 같은 동작을 하고, 쪽 개요가 열린 동안 주석 도구는 쓸 수 없습니다', () => {
    const entries = items(foldedMenuEntries(new Set<FoldId>(['tool-eraser', 'pin']), state, layoutEntries));
    entries.find((entry) => entry.label === '지우개')?.onSelect();
    expect(useAnnotStore.getState().tool).toBe('eraser');
    entries.find((entry) => entry.label === '도구 유지')?.onSelect();
    expect(useAnnotStore.getState().toolSticky).toBe(true);

    const covered = items(foldedMenuEntries(new Set<FoldId>(['tool-eraser']), { ...state, overviewOpen: true }, layoutEntries));
    expect(covered.find((entry) => entry.label === '지우개')?.disabled).toBe(true);
    const reference = items(foldedMenuEntries(new Set<FoldId>(['tool-eraser', 'pin']), { ...state, reference: true }, layoutEntries));
    expect(reference.map((entry) => entry.disabled)).toEqual([true, true]);
  });

  it('보기 방식이 접히면 묶음 이름과 보기 방식 메뉴의 항목이 그대로 들어갑니다', () => {
    const entries = foldedMenuEntries(new Set<FoldId>(['layout']), state, layoutEntries);
    expect(entries[0]).toMatchObject({ kind: 'group-label', label: '보기 방식' });
    expect(entries.slice(1)).toEqual(layoutEntries);
  });

  it('뒤로·앞으로는 사이드바 뒤에 단축키와 함께 들어가고, 갈 수 없는 쪽은 쓸 수 없습니다', () => {
    const entries = items(foldedMenuEntries(new Set<FoldId>(['history', 'sidebar', 'bookmark']), state, layoutEntries));
    expect(entries.map((entry) => [entry.label, entry.shortcut, entry.disabled ?? false])).toEqual([
      ['사이드바', 'Alt+Mod+S', false],
      ['뒤로', 'Mod+[', false],
      ['앞으로', 'Mod+]', true],
      ['현재 쪽 책갈피', 'Mod+D', false],
    ]);
  });

  it('여백 잘라 보기가 접히면 쪽 맞춤 다음에 도구 막대와 같은 이름(상태 포함)·단축키의 체크 항목으로 들어갑니다', () => {
    const entries = items(foldedMenuEntries(new Set<FoldId>(['crop', 'fit-page', 'history']), state, layoutEntries));
    expect(entries.map((entry) => entry.id)).toEqual(['fold-back', 'fold-forward', 'fold-fit-page', 'fold-crop']);
    expect(entries.at(-1)).toMatchObject({
      label: '여백 잘라 보기 · 재는 중',
      shortcut: 'Mod+K',
      role: 'checkbox',
      checked: true,
      disabled: false,
    });
    const off = items(foldedMenuEntries(new Set<FoldId>(['crop']), { ...state, cropState: 'off' }, layoutEntries));
    expect(off[0]).toMatchObject({ label: '여백 잘라 보기', checked: false });
    const noDoc = items(foldedMenuEntries(new Set<FoldId>(['crop']), { ...state, hasDoc: false, cropState: 'off' }, layoutEntries));
    expect(noDoc[0]?.disabled).toBe(true);
  });

  it('보기 방식도 접히면 그 묶음에 같은 항목이 있으므로 여백 잘라 보기를 따로 넣지 않습니다', () => {
    const entries = foldedMenuEntries(new Set<FoldId>(['crop', 'layout']), state, layoutEntries);
    expect(entries.some((entry) => entry.id === 'fold-crop')).toBe(false);
    expect(entries[0]).toMatchObject({ kind: 'group-label', label: '보기 방식' });
  });

  it('꺼내기 도구가 접히면 주석 도구 맨 앞에 들어갑니다', () => {
    const entries = items(foldedMenuEntries(new Set<FoldId>(['tool-extract', 'tool-ink']), state, layoutEntries));
    expect(entries.map((entry) => [entry.label, entry.shortcut])).toEqual([
      ['꺼내기', 'C'],
      ['펜', 'P'],
    ]);
  });
});

describe('보기 방식 메뉴', () => {
  const view: DocView = {
    layoutMode: 'spread',
    coverAlone: true,
    cropMargins: false,
    cropState: 'off',
    cropInsets: null,
    viewRotation: 0,
    bookPageStart: null,
  };
  const items = (entries: MenuEntry[]) => entries.filter((entry): entry is MenuItemEntry => entry.kind === 'item');

  it('세 가지 방식 뒤에 그 책의 보기 옵션을 두고, 켜고 끄는 항목은 지금 상태를 보여 줍니다', () => {
    const entries = items(viewMenuEntries({ tabId: 'tab-1', view, magnifier: true, readingFullscreen: false, split: true }));
    expect(entries.map((entry) => entry.label)).toEqual([
      '연속 보기',
      '한 쪽씩 보기',
      '두 쪽 펼쳐 보기',
      '나란히 보기',
      '첫 쪽을 표지로 따로 두기',
      '여백 잘라 보기',
      '돋보기',
      '시계 방향으로 돌리기',
      '반시계 방향으로 돌리기',
      '전체 화면으로 읽기',
      '책 쪽 번호 맞추기…',
    ]);
    expect(entries.find((entry) => entry.id === 'spread')).toMatchObject({ checked: true, shortcut: 'Mod+3' });
    expect(entries.find((entry) => entry.id === 'split-view')).toMatchObject({ role: 'checkbox', checked: true });
    expect(entries.find((entry) => entry.id === 'cover-alone')).toMatchObject({ role: 'checkbox', checked: true });
    expect(entries.find((entry) => entry.id === 'crop-margins')).toMatchObject({ role: 'checkbox', checked: false, shortcut: 'Mod+K' });
    expect(entries.find((entry) => entry.id === 'magnifier')).toMatchObject({ role: 'checkbox', checked: true });
    expect(entries.find((entry) => entry.id === 'rotate-cw')).toMatchObject({ shortcut: 'Mod+R' });
    expect(entries.find((entry) => entry.id === 'rotate-ccw')).toMatchObject({ shortcut: 'Mod+L' });
    expect(entries.find((entry) => entry.id === 'book-page')).toMatchObject({ keepsFocus: true });
  });

  it('여백 잘라 보기 단추의 이름은 꺼짐 밖의 상태를 덧붙입니다', () => {
    expect(cropButtonLabel('off')).toBe('여백 잘라 보기');
    expect(cropButtonLabel('measuring')).toBe('여백 잘라 보기 · 재는 중');
    expect(cropButtonLabel('on')).toBe('여백 잘라 보기 · 켜짐');
    expect(cropButtonLabel('none')).toBe('여백 잘라 보기 · 켜짐, 잘라 낼 여백 없음');
  });

  it('열린 문서가 없으면 문서에 작용하는 항목은 쓸 수 없고, 전체 화면으로 읽기는 쓸 수 있습니다', () => {
    const entries = items(viewMenuEntries({ tabId: null, view, magnifier: false, readingFullscreen: true, split: false }));
    expect(entries.filter((entry) => !entry.disabled).map((entry) => entry.id)).toEqual(['reading-fullscreen']);
    expect(entries.find((entry) => entry.id === 'reading-fullscreen')).toMatchObject({ checked: true });
  });
});
