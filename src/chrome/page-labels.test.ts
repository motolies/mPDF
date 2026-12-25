import { describe, expect, it } from 'vitest';

import { bookPageStartFromInput, pageLabel, pageLabelText, parsePageInput, parseRoman, toRoman } from './page-labels';

describe('로마 숫자', () => {
  it('소문자 로마 숫자로 쓰고 표준 꼴만 읽습니다', () => {
    expect([1, 2, 3, 4, 5, 9, 14, 40, 90, 400, 1994].map(toRoman)).toEqual([
      'i',
      'ii',
      'iii',
      'iv',
      'v',
      'ix',
      'xiv',
      'xl',
      'xc',
      'cd',
      'mcmxciv',
    ]);
    expect(parseRoman('iv')).toBe(4);
    expect(parseRoman('XIV')).toBe(14);
    expect(parseRoman(' xii ')).toBe(12);
    expect(parseRoman('iiii')).toBeNull();
    expect(parseRoman('ic')).toBeNull();
    expect(parseRoman('')).toBeNull();
    expect(parseRoman('12')).toBeNull();
  });
});

describe('pageLabel', () => {
  it('맞춤이 없으면 PDF 순번입니다', () => {
    expect(pageLabel(0, null)).toBe('1');
    expect(pageLabel(27, null)).toBe('28');
    expect(pageLabelText(27, null)).toBe('28쪽');
  });

  it('맞춤 쪽부터 1, 2, 3… 이고 그 앞은 PDF 첫 쪽부터 i, ii, iii… 입니다', () => {
    // PDF 5번째 쪽(0부터 4)이 책의 1쪽입니다.
    const start = 4;
    expect([0, 1, 2, 3].map((page) => pageLabel(page, start))).toEqual(['i', 'ii', 'iii', 'iv']);
    expect([4, 5, 30].map((page) => pageLabel(page, start))).toEqual(['1', '2', '27']);
    expect(pageLabelText(2, start)).toBe('iii쪽');
    expect(pageLabel(0, 0)).toBe('1');
  });
});

describe('parsePageInput', () => {
  it('맞춤이 없으면 숫자는 PDF 순번이고 로마 숫자는 받지 않습니다', () => {
    expect(parsePageInput('28', null, 100)).toBe(27);
    expect(parsePageInput(' 1 ', null, 100)).toBe(0);
    expect(parsePageInput('iv', null, 100)).toBeNull();
  });

  it('맞춤이 있으면 숫자는 책 쪽 번호, 로마 숫자는 앞쪽, #N 은 PDF 순번입니다', () => {
    const start = 4;
    expect(parsePageInput('1', start, 100)).toBe(4);
    expect(parsePageInput('12', start, 100)).toBe(15);
    expect(parsePageInput('12쪽', start, 100)).toBe(15);
    expect(parsePageInput('iii', start, 100)).toBe(2);
    expect(parsePageInput('IV', start, 100)).toBe(3);
    expect(parsePageInput('#17', start, 100)).toBe(16);
    expect(parsePageInput('# 1', start, 100)).toBe(0);
  });

  it('범위를 벗어나거나 알 수 없는 글자는 null 입니다', () => {
    const start = 4;
    // 로마 숫자는 맞춤 앞쪽까지만 가리킵니다.
    expect(parsePageInput('v', start, 100)).toBeNull();
    expect(parsePageInput('97', start, 100)).toBeNull();
    expect(parsePageInput('96', start, 100)).toBe(99);
    expect(parsePageInput('0', start, 100)).toBeNull();
    expect(parsePageInput('#0', start, 100)).toBeNull();
    expect(parsePageInput('#101', start, 100)).toBeNull();
    expect(parsePageInput('', start, 100)).toBeNull();
    expect(parsePageInput('-3', start, 100)).toBeNull();
    expect(parsePageInput('1.5', start, 100)).toBeNull();
    expect(parsePageInput('abc', start, 100)).toBeNull();
    expect(parsePageInput('1', null, 0)).toBeNull();
  });
});

describe('bookPageStartFromInput', () => {
  it('지금 쪽 − (책 쪽 번호 − 1) 을 책의 1쪽으로 정합니다', () => {
    expect(bookPageStartFromInput(27, '12')).toEqual({ ok: true, start: 16 });
    expect(bookPageStartFromInput(27, '28')).toEqual({ ok: true, start: 0 });
    expect(bookPageStartFromInput(0, '1쪽')).toEqual({ ok: true, start: 0 });
  });

  it('책의 1쪽이 PDF 첫 쪽보다 앞이 되거나 숫자가 아니면 이유와 함께 받지 않습니다', () => {
    const tooLarge = bookPageStartFromInput(27, '29');
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.error).toContain('28쪽보다 큰 번호');
    expect(bookPageStartFromInput(27, '').ok).toBe(false);
    expect(bookPageStartFromInput(27, '0').ok).toBe(false);
    expect(bookPageStartFromInput(27, 'xii').ok).toBe(false);
  });
});
