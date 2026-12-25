import { describe, expect, it } from 'vitest';

import { cssFontFamily, firstBaselineOffset, layoutTextBox, TEXT_BOX_PADDING, textBoxHeight } from './text-box';

const FONT = { family: 'Test Sans', lineHeight: 1.5 };
const measure = (text: string) => Array.from(text).length * 10;

describe('텍스트 상자 배치', () => {
  it('높이는 여백 두 번 + 줄 수 × 글꼴 크기 × 줄 높이이고, 빈 상자도 한 줄 높이입니다', () => {
    expect(textBoxHeight(3, 12, 1.5)).toBe(2 * TEXT_BOX_PADDING + 3 * 18);
    expect(textBoxHeight(0, 12, 1.5)).toBe(2 * TEXT_BOX_PADDING + 18);
  });

  it('첫 줄 기준선은 반행간 모델(여백 + (줄 간격 - 글꼴 높이)/2 + ascent)입니다', () => {
    // 글꼴 높이 = 10 × (0.8 + 0.2) = 10, 줄 간격 15 → 반행간 2.5
    expect(firstBaselineOffset(10, 1.5, { ascent: 0.8, descent: 0.2 })).toBeCloseTo(TEXT_BOX_PADDING + 2.5 + 8, 9);
  });

  it('상자 너비에서 좌우 여백을 뺀 폭으로 줄을 나눕니다', () => {
    // 안쪽 폭 = 58 - 8 = 50 → 5글자
    const layout = layoutTextBox('abcde fghij klm', 58, 10, FONT, measure);
    expect(layout.lines).toEqual(['abcde', 'fghij', 'klm']);
    expect(layout.height).toBe(textBoxHeight(3, 10, 1.5));
  });

  it('글꼴 이름을 CSS 값으로 감쌉니다(일반 계열은 그대로)', () => {
    expect(cssFontFamily('Noto Sans KR')).toBe('"Noto Sans KR"');
    expect(cssFontFamily('sans-serif')).toBe('sans-serif');
    expect(cssFontFamily('A"B')).toBe('"A\\"B"');
  });
});
