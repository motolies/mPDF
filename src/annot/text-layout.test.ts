import { describe, expect, it } from 'vitest';

import { isBlankText, wrapText, type MeasureText } from './text-layout';

// 고정폭 측정: 한글·한자는 2칸, 나머지 1칸, 1칸 = 10pt 로 봅니다(실제 측정은 캔버스 measureText).
const measure: MeasureText = (text) =>
  Array.from(text).reduce((sum, ch) => sum + (/[\u3131-\uD7A3\u4E00-\u9FFF]/u.test(ch) ? 20 : 10), 0);

describe('wrapText', () => {
  it('공백에서만 줄을 나누고 줄 끝 공백은 지웁니다', () => {
    expect(wrapText('hello world foo', 100, measure)).toEqual(['hello', 'world foo']);
    expect(wrapText('hello world foo', 110, measure)).toEqual(['hello world', 'foo']); // 딱 맞으면 들어감
    expect(wrapText('hello   world', 80, measure)).toEqual(['hello', 'world']);
  });

  it('한글 낱말도 붙여 두고(keep-all) 한글·영문을 섞어 나눕니다', () => {
    // "가나다 abc 라마" : 가나다(60) + ' '(10) + abc(30) = 100
    expect(wrapText('가나다 abc 라마', 100, measure)).toEqual(['가나다 abc', '라마']);
    expect(wrapText('가나다 abc 라마', 70, measure)).toEqual(['가나다', 'abc', '라마']);
  });

  it('한 줄보다 긴 낱말은 글자 단위로 자릅니다', () => {
    expect(wrapText('abcdefghij', 40, measure)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrapText('xx 가나다라마바', 80, measure)).toEqual(['xx', '가나다라', '마바']);
    // 글자 하나도 안 들어가는 좁은 상자에서도 줄마다 한 글자씩은 넣습니다.
    expect(wrapText('가나', 5, measure)).toEqual(['가', '나']);
  });

  it('사용자 줄바꿈·빈 줄·CRLF 를 그대로 둡니다', () => {
    expect(wrapText('첫 줄\n\n셋째\r\n넷째', 1000, measure)).toEqual(['첫 줄', '', '셋째', '넷째']);
    expect(wrapText('', 100, measure)).toEqual(['']);
    expect(wrapText('끝\n', 100, measure)).toEqual(['끝', '']);
  });

  it('문단 첫머리 공백은 들여쓰기로 남기되, 들어가지 않으면 버립니다', () => {
    expect(wrapText('  ab cd', 1000, measure)).toEqual(['  ab cd']);
    expect(wrapText('    abcdef', 60, measure)).toEqual(['abcdef']);
  });

  it('결합 문자(자소 묶음)를 쪼개지 않습니다', () => {
    const family = '👨‍👩‍👧';
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const byGlyph: MeasureText = (text) => Array.from(segmenter.segment(text)).length * 10;
    const lines = wrapText(`${family}${family}${family}`, 10, byGlyph);
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line === family)).toBe(true);
  });
});

describe('isBlankText', () => {
  it('공백·줄바꿈만 있으면 빈 내용입니다', () => {
    expect(isBlankText(' \n\t ')).toBe(true);
    expect(isBlankText(' a ')).toBe(false);
  });
});
