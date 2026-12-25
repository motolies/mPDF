import { describe, expect, it } from 'vitest';

import { formatPageRanges, parsePageRanges, parsePagesPerFile, splitFileCount } from './page-ranges';

describe('쪽 범위 해석', () => {
  it('쉼표로 나눈 번호와 범위를 0부터 세는 범위로 바꾸고 쪽 수를 셉니다', () => {
    expect(parsePageRanges('1-10, 15, 20-25', 30)).toEqual({
      ok: true,
      ranges: [
        { first: 0, last: 9 },
        { first: 14, last: 14 },
        { first: 19, last: 24 },
      ],
      pageTotal: 17,
    });
  });

  it('공백·여러 줄표 모양·끝의 쉼표를 받아들이고 입력 순서를 지킵니다', () => {
    const result = parsePageRanges(' 5 – 7 ,3~3, 1 ,', 10);
    expect(result).toEqual({
      ok: true,
      ranges: [
        { first: 4, last: 6 },
        { first: 2, last: 2 },
        { first: 0, last: 0 },
      ],
      pageTotal: 5,
    });
  });

  it('한쪽이 빈 범위는 처음부터·끝까지로 읽습니다', () => {
    expect(parsePageRanges('8-', 10)).toMatchObject({ ok: true, ranges: [{ first: 7, last: 9 }] });
    expect(parsePageRanges('-3', 10)).toMatchObject({ ok: true, ranges: [{ first: 0, last: 2 }] });
  });

  it('잘못된 입력은 어느 토막이 왜 틀렸는지 알려 줍니다', () => {
    const error = (text: string, pageCount = 10) => {
      const result = parsePageRanges(text, pageCount);
      return result.ok ? null : result.error;
    };
    expect(error('')).toContain('입력하세요');
    expect(error(' , ')).toContain('입력하세요');
    expect(error('1-3, 가')).toContain('‘가’');
    expect(error('0')).toContain('1 이상');
    expect(error('2.5')).toContain('‘2.5’');
    expect(error('5-2')).toContain('앞 번호가 뒤 번호보다 큽니다');
    expect(error('3-12')).toContain('10쪽까지');
    expect(error('1-2-3')).toContain('‘1-2-3’');
    expect(error('-')).toContain('‘-’');
  });
});

describe('쪽 범위 만들기', () => {
  it('이어지는 쪽은 범위로 묶고 1부터 센 번호로 씁니다', () => {
    expect(formatPageRanges([0, 1, 2, 4, 9, 7, 8])).toBe('1-3, 5, 8-10');
    expect(formatPageRanges(new Set([3]))).toBe('4');
    expect(formatPageRanges([])).toBe('');
  });

  it('만든 문자열을 다시 해석하면 같은 쪽이 나옵니다', () => {
    const pages = [0, 2, 3, 4, 10];
    const result = parsePageRanges(formatPageRanges(pages), 20);
    expect(result.ok && result.ranges).toEqual([
      { first: 0, last: 0 },
      { first: 2, last: 4 },
      { first: 10, last: 10 },
    ]);
  });
});

describe('N쪽 단위 나누기', () => {
  it('만들어질 파일 수를 셉니다', () => {
    expect(splitFileCount(958, 100)).toBe(10);
    expect(splitFileCount(10, 5)).toBe(2);
    expect(splitFileCount(10, 0)).toBe(0);
  });

  it('쪽 단위는 1 이상, 쪽 수보다 작은 정수만 받습니다', () => {
    expect(parsePagesPerFile(' 10 ', 958)).toEqual({ ok: true, value: 10 });
    expect(parsePagesPerFile('', 958)).toMatchObject({ ok: false });
    expect(parsePagesPerFile('0', 958)).toMatchObject({ ok: false });
    expect(parsePagesPerFile('1.5', 958)).toMatchObject({ ok: false });
    expect(parsePagesPerFile('958', 958)).toMatchObject({ ok: false, error: expect.stringContaining('957쪽 이하') });
    expect(parsePagesPerFile('1', 1)).toMatchObject({ ok: false, error: expect.stringContaining('하나뿐') });
  });
});
