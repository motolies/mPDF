import { describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { readingPercent, readingProgressText } from './ReadingProgress';

describe('읽기 진행률', () => {
  it('백분율은 PDF 쪽 수 기준이고 마지막 쪽이면 100 입니다', () => {
    expect(readingPercent(27, 520)).toBe(5);
    expect(readingPercent(519, 520)).toBe(100);
    expect(readingPercent(0, 0)).toBe(0);
  });

  it('책 쪽 번호를 맞췄으면 앞에 책 쪽 번호를, 아니면 PDF 순번만 보입니다', () => {
    expect(readingProgressText(27, 520, null)).toBe('28 / 520 (5%)');
    expect(readingProgressText(27, 520, 16)).toBe('12쪽 · 28 / 520 (5%)');
    expect(readingProgressText(3, 520, 16)).toBe('iv쪽 · 4 / 520 (1%)');
  });
});
