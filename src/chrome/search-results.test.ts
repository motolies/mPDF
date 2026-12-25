import { describe, expect, it } from 'vitest';

import type { SearchHit } from '../ipc';
import { buildSearchRows, highlightSnippet, searchRowLabel } from './search-results';

/** 시험용 결과입니다. */
function hit(page: number, snippet = '본문'): SearchHit {
  return { page, snippet, rects: [{ left: 0, bottom: 0, right: 10, top: 10 }] };
}

const plain = { matchCase: false, wholeWord: false };

describe('buildSearchRows', () => {
  it('쪽별 머리줄과 결과 줄로 펼치고, 결과 줄은 스토어의 결과 번호를 가집니다', () => {
    const rows = buildSearchRows([hit(0), hit(0), hit(3)]);
    expect(rows.map((row) => (row.type === 'header' ? `h${row.page}:${row.count}` : `i${row.index}`))).toEqual([
      'h0:2',
      'i0',
      'i1',
      'h3:1',
      'i2',
    ]);
  });

  it('순서가 섞여 와도 쪽 순으로 묶습니다', () => {
    const rows = buildSearchRows([hit(5), hit(1), hit(5)]);
    expect(rows.map((row) => (row.type === 'header' ? `h${row.page}` : `i${row.index}`))).toEqual(['h1', 'i1', 'h5', 'i0', 'i2']);
  });

  it('결과가 없으면 빈 목록이고, 수천 건도 한 번에 펼칩니다', () => {
    expect(buildSearchRows([])).toEqual([]);
    const many = Array.from({ length: 5000 }, (_, index) => hit(Math.floor(index / 10)));
    const rows = buildSearchRows(many);
    expect(rows.filter((row) => row.type === 'header')).toHaveLength(500);
    expect(rows).toHaveLength(5500);
  });
});

describe('highlightSnippet', () => {
  it('대소문자를 무시하고 일치 부분을 모두 나눕니다', () => {
    expect(highlightSnippet('PDF viewer and pdf editor', 'pdf', plain)).toEqual([
      { text: 'PDF', match: true },
      { text: ' viewer and ', match: false },
      { text: 'pdf', match: true },
      { text: ' editor', match: false },
    ]);
  });

  it('대소문자 구분이면 같은 모양만 강조합니다', () => {
    const parts = highlightSnippet('PDF viewer and pdf editor', 'pdf', { matchCase: true, wholeWord: false });
    expect(parts.filter((part) => part.match).map((part) => part.text)).toEqual(['pdf']);
  });

  it('단어 단위면 낱말 경계에서만 강조합니다(한글 포함)', () => {
    const options = { matchCase: false, wholeWord: true };
    expect(highlightSnippet('cat concat cat.', 'cat', options).filter((part) => part.match)).toHaveLength(2);
    expect(highlightSnippet('보고서 보고 보고서', '보고', options).filter((part) => part.match).map((part) => part.text)).toEqual(['보고']);
  });

  it('공백을 한 칸으로 줄이고, 일치가 없거나 검색어가 비면 통째로 돌려줍니다', () => {
    expect(highlightSnippet('  첫 줄\n  둘째 줄 ', '없음', plain)).toEqual([{ text: '첫 줄 둘째 줄', match: false }]);
    expect(highlightSnippet('본문', '  ', plain)).toEqual([{ text: '본문', match: false }]);
    expect(highlightSnippet('', '본문', plain)).toEqual([]);
  });

  it('겹치는 일치는 앞에서부터 하나씩 강조합니다', () => {
    expect(highlightSnippet('aaaa', 'aa', plain)).toEqual([
      { text: 'aa', match: true },
      { text: 'aa', match: true },
    ]);
  });
});

describe('searchRowLabel', () => {
  it('쪽 번호와 발췌문을 낭독용으로 잇습니다', () => {
    expect(searchRowLabel(hit(4, '  찾은\n문장 '))).toBe('5쪽: 찾은 문장');
    expect(searchRowLabel(hit(0, ''))).toBe('1쪽: (발췌문 없음)');
  });

  it('쪽 번호는 책 쪽 번호 맞춤을 따릅니다', () => {
    expect(searchRowLabel(hit(4, '문장'), 2)).toBe('3쪽: 문장');
    expect(searchRowLabel(hit(1, '문장'), 2)).toBe('ii쪽: 문장');
  });
});
