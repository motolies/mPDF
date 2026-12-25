import { describe, expect, it } from 'vitest';

import type { EditSummary } from './edit-model';
import {
  BAR_FOLD_STEPS,
  MAX_BAR_FOLD,
  barFoldsAt,
  firstSentence,
  moreMenuSections,
  nextFoldLevel,
  overviewSummary,
  rowOverflows,
  shortSummaryText,
  summaryText,
  visibleNotice,
  type MoreItemId,
  type SummaryInput,
} from './overview-bar';

const edits = (patch: Partial<EditSummary>): EditSummary => ({
  rotated: 0,
  deleted: 0,
  inserted: 0,
  remaining: 10,
  reordered: false,
  ...patch,
});
const hint = { text: 'Shift·⌘+클릭으로 여러 쪽을 고르고, 끌어서 순서를 바꿉니다', short: '끌어서 순서 바꾸기', tone: 'hint' as const };
const input = (patch: Partial<SummaryInput>): SummaryInput => ({ progress: null, notice: null, allDeleted: false, edits: null, hint, ...patch });
const menuItems = (level: number): MoreItemId[] => moreMenuSections(barFoldsAt(level)).flatMap((section) => [...section.items]);

describe('요약 자리 문구', () => {
  it('진행 > 안내 > 경고 > 편집 요약 > 사용 안내 순서로 하나를 고릅니다', () => {
    const all = input({ progress: '쪽 편집을 적용하는 중…', notice: '쪽 편집을 적용했습니다.', allDeleted: true, edits: edits({ rotated: 1 }) });
    expect(overviewSummary(all)).toMatchObject({ text: '쪽 편집을 적용하는 중…', tone: 'progress' });
    expect(overviewSummary({ ...all, progress: null })).toMatchObject({ text: '쪽 편집을 적용했습니다.', tone: 'notice' });
    expect(overviewSummary({ ...all, progress: null, notice: null })).toMatchObject({ tone: 'warning' });
    expect(overviewSummary({ ...all, progress: null, notice: null, allDeleted: false })).toMatchObject({ text: '1쪽 회전', tone: 'edits' });
    expect(overviewSummary(input({}))).toBe(hint);
  });

  it('여러 문장 안내는 폭이 모자랄 때 첫 문장만 보이고, 한 문장이면 짧은 문구가 없습니다', () => {
    const view = overviewSummary(input({ notice: '적용하지 않은 편집이 있어 이동하지 않았습니다. 적용하거나 되돌린 뒤 이동하세요.' }));
    expect(view.short).toBe('적용하지 않은 편집이 있어 이동하지 않았습니다.');
    expect(overviewSummary(input({ notice: '쪽 개요를 닫은 뒤 검색할 수 있습니다.' })).short).toBeUndefined();
    expect(firstSentence('쪽 편집을 ‘책-편집.pdf’에 적용했습니다.')).toBeUndefined();
  });

  it('편집 요약은 전체 문구와, 지울 쪽부터 적는 짧은 문구를 만듭니다', () => {
    const summary = edits({ reordered: true, rotated: 3, deleted: 2 });
    expect(summaryText(summary)).toBe('순서 바뀜 · 3쪽 회전 · 2쪽 삭제 예정');
    expect(shortSummaryText(summary)).toBe('삭제 2 · 회전 3 · 순서');
    const withBlanks = edits({ rotated: 1, deleted: 1, inserted: 2 });
    expect(summaryText(withBlanks)).toBe('1쪽 회전 · 빈 쪽 2개 추가 · 1쪽 삭제 예정');
    expect(shortSummaryText(withBlanks)).toBe('삭제 1 · 회전 1 · 빈 쪽 2');
    expect(overviewSummary(input({ edits: summary }))).toMatchObject({ short: '삭제 2 · 회전 3 · 순서', tone: 'edits' });
    // 편집이 있다고 넘겼지만 요약할 것이 없으면(빈 요약) 사용 안내를 보입니다.
    expect(overviewSummary(input({ edits: edits({}) }))).toBe(hint);
  });

  it('화면에 보일 안내만, 시간이 지나지 않은 동안 보입니다', () => {
    expect(visibleNotice({ id: 5, text: '안내', visible: true }, 0)).toBe('안내');
    expect(visibleNotice({ id: 5, text: '안내', visible: true }, 5)).toBeNull();
    expect(visibleNotice({ id: 6, text: '1쪽을 돌렸습니다.', visible: false }, 0)).toBeNull();
    expect(visibleNotice(null, 0)).toBeNull();
  });
});

describe('막대 접기 단계', () => {
  it('단계가 오를수록 접힌 것이 누적되고, 범위를 벗어난 값은 잘라 씁니다', () => {
    for (let level = 1; level <= MAX_BAR_FOLD; level += 1) {
      const before = barFoldsAt(level - 1);
      const after = barFoldsAt(level);
      expect(after.size).toBe(before.size + 1);
      for (const fold of before) expect(after.has(fold)).toBe(true);
    }
    expect(barFoldsAt(-3).size).toBe(0);
    expect(barFoldsAt(99).size).toBe(BAR_FOLD_STEPS.length);
  });

  it('먼저 제목(문구)을 숨기고, 보조 단추를 접고, 되돌리기는 맨 마지막에 접습니다', () => {
    expect(BAR_FOLD_STEPS[0]).toBe('title');
    expect(BAR_FOLD_STEPS.indexOf('sizes')).toBeLessThan(BAR_FOLD_STEPS.indexOf('edit'));
    expect(BAR_FOLD_STEPS[BAR_FOLD_STEPS.length - 1]).toBe('revert');
    // 제목만 숨긴 단계에는 메뉴에 들어갈 것이 없어 더보기 단추가 없습니다.
    expect(menuItems(0)).toEqual([]);
    expect(menuItems(1)).toEqual([]);
    expect(menuItems(2)).toEqual(['size-small', 'size-medium', 'size-large']);
    expect(menuItems(MAX_BAR_FOLD - 1)).not.toContain('revert');
    expect(menuItems(MAX_BAR_FOLD)).toContain('revert');
  });

  it('더보기 메뉴는 막대에 보이던 순서(편집 → 기록 → 크기 → 적용 → 문서)를 따르고, 묶음 제목은 크기에만 붙습니다', () => {
    const sections = moreMenuSections(barFoldsAt(MAX_BAR_FOLD));
    expect(sections.map((section) => section.id)).toEqual(['edit', 'history', 'sizes', 'apply', 'document']);
    expect(sections.find((section) => section.id === 'sizes')?.label).toBe('썸네일 크기');
    expect(sections.find((section) => section.id === 'apply')?.items).toEqual(['revert', 'save-as']);
    // 빈 쪽 넣기는 편집 단추와 함께 접힙니다.
    expect(sections.find((section) => section.id === 'edit')?.items).toEqual(['rotate-left', 'rotate-right', 'delete', 'insert-blank']);
    expect(sections.filter((section) => section.label).map((section) => section.id)).toEqual(['sizes']);
  });

  it('적용·닫기는 어느 단계에서도 메뉴로 접지 않습니다', () => {
    for (let level = 0; level <= MAX_BAR_FOLD; level += 1) {
      const items: string[] = menuItems(level);
      expect(items).not.toContain('apply');
      expect(items).not.toContain('close');
    }
  });

  it('넘치면 한 단계씩 더 접고, 폭이 늘면 처음부터 다시 맞춥니다', () => {
    let measured = 0;
    const overflowing = (value: boolean) => () => {
      measured += 1;
      return value;
    };
    expect(nextFoldLevel({ level: 0, max: 3, reset: false, overflowing: overflowing(true) })).toBe(1);
    expect(nextFoldLevel({ level: 1, max: 3, reset: false, overflowing: overflowing(false) })).toBe(1);
    expect(nextFoldLevel({ level: 3, max: 3, reset: false, overflowing: overflowing(true) })).toBe(3);
    measured = 0;
    // 다시 맞출 때는 재지 않고 0 으로 돌아갑니다(다음 그리기에서 다시 잼).
    expect(nextFoldLevel({ level: 2, max: 3, reset: true, overflowing: overflowing(true) })).toBe(0);
    expect(measured).toBe(0);
    expect(nextFoldLevel({ level: 0, max: 3, reset: true, overflowing: overflowing(true) })).toBe(1);
  });

  it('자식 폭·간격·여백의 합이 막대 폭을 넘으면 넘침입니다(반올림 차이 0.5px 는 봐줌)', () => {
    expect(rowOverflows({ widths: [100, 200], gap: 12, padding: 24, available: 336 })).toBe(false);
    expect(rowOverflows({ widths: [100, 200.4], gap: 12, padding: 24, available: 336 })).toBe(false);
    expect(rowOverflows({ widths: [100, 201], gap: 12, padding: 24, available: 336 })).toBe(true);
    expect(rowOverflows({ widths: [], gap: 12, padding: 24, available: 0 })).toBe(false);
  });
});
