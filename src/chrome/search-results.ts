// 검색 결과 목록 패널의 줄 계산과 발췌문 강조입니다.
import type { SearchHit, SearchOptions } from '../ipc';
import { pageLabelText } from './page-labels';

/** 목록의 한 줄입니다. 결과 줄의 `index` 는 검색 스토어 `hits` 의 번호입니다. */
export type SearchRow = { type: 'header'; page: number; count: number } | { type: 'item'; index: number; hit: SearchHit };

/** 결과를 쪽별 머리줄 + 결과 줄로 펼칩니다. 결과는 이미 쪽 순서로 오지만, 순서가 섞여도 쪽 순으로 묶습니다. */
export function buildSearchRows(hits: readonly SearchHit[]): SearchRow[] {
  const byPage = new Map<number, number[]>();
  hits.forEach((hit, index) => {
    const list = byPage.get(hit.page);
    if (list) list.push(index);
    else byPage.set(hit.page, [index]);
  });
  const rows: SearchRow[] = [];
  for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
    const indexes = byPage.get(page) ?? [];
    rows.push({ type: 'header', page, count: indexes.length });
    for (const index of indexes) {
      const hit = hits[index];
      if (hit) rows.push({ type: 'item', index, hit });
    }
  }
  return rows;
}

/** 발췌문의 한 조각입니다. `match` 가 true 면 검색어와 일치하는 부분입니다. */
export interface SnippetPart {
  text: string;
  match: boolean;
}

/** 단어를 이루는 글자인지 확인합니다(한글·영문·숫자·밑줄). */
function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}_]/u.test(char);
}

/**
 * 발췌문에서 검색어와 일치하는 부분을 나눕니다. 대소문자 구분·단어 단위 옵션을 따르고,
 * 일치가 없으면 발췌문 전체를 한 조각으로 돌려줍니다. 공백은 한 칸으로 줄입니다.
 */
export function highlightSnippet(snippet: string, query: string, options: SearchOptions): SnippetPart[] {
  const text = snippet.replace(/\s+/g, ' ').trim();
  const needle = query.trim();
  if (!needle || !text) return text ? [{ text, match: false }] : [];
  const haystack = options.matchCase ? text : text.toLocaleLowerCase();
  const target = options.matchCase ? needle : needle.toLocaleLowerCase();
  const parts: SnippetPart[] = [];
  let cursor = 0;
  let from = 0;
  while (from <= haystack.length - target.length) {
    const found = haystack.indexOf(target, from);
    if (found < 0) break;
    const end = found + target.length;
    const bounded = !options.wholeWord || (!isWordChar(text[found - 1]) && !isWordChar(text[end]));
    if (bounded) {
      if (found > cursor) parts.push({ text: text.slice(cursor, found), match: false });
      parts.push({ text: text.slice(found, end), match: true });
      cursor = end;
      from = end;
    } else {
      from = found + 1;
    }
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}

/** 결과 줄의 낭독용 이름입니다: "N쪽: 발췌문". 쪽 번호는 책 쪽 번호 맞춤(`bookPageStart`)을 따릅니다. */
export function searchRowLabel(hit: SearchHit, bookPageStart: number | null = null): string {
  const text = hit.snippet.replace(/\s+/g, ' ').trim();
  return `${pageLabelText(hit.page, bookPageStart)}: ${text || '(발췌문 없음)'}`;
}
