// 쪽 범위 문자열("1-10, 15, 20-25")의 해석과 만들기입니다. 화면의 쪽 번호는 1부터, 백엔드 범위는 0부터입니다.
import type { PageRange } from '../ipc/types';

/** 해석 결과입니다. 실패하면 사람이 읽을 오류 문구를 돌려줍니다. */
export type RangeParseResult =
  | { ok: true; ranges: PageRange[]; pageTotal: number }
  | { ok: false; error: string };

/** 범위 구분에 쓰는 줄표 모양들입니다(키보드·입력기에 따라 다르게 들어옴). */
const DASH = /\s*[-–—~〜]\s*/;

/** 쪽 번호 한 개를 읽습니다. 1 이상의 정수가 아니면 null 입니다. */
function readNumber(text: string): number | null {
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/**
 * 쪽 범위 문자열을 해석합니다. 쉼표로 나누고, 각 토막은 `N`, `N-M`, `N-`(끝까지), `-M`(처음부터) 중 하나입니다.
 * 빈 토막(끝의 쉼표 등)은 건너뜁니다. 같은 쪽이 여러 번 들어가도 입력한 순서 그대로 둡니다.
 */
export function parsePageRanges(text: string, pageCount: number): RangeParseResult {
  const parts = text
    .split(/[,，、;]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return { ok: false, error: '쪽 범위를 입력하세요. 예: 1-10, 15, 20-25' };
  const ranges: PageRange[] = [];
  let pageTotal = 0;
  for (const part of parts) {
    const pieces = part.split(DASH);
    if (pieces.length > 2) return { ok: false, error: `‘${part}’를 읽을 수 없습니다. 범위는 1-10 처럼 적습니다.` };
    const [head = '', tail] = pieces;
    let first: number | null;
    let last: number | null;
    if (tail === undefined) {
      first = readNumber(head);
      last = first;
    } else {
      first = head === '' ? 1 : readNumber(head);
      last = tail === '' ? pageCount : readNumber(tail);
      if (head === '' && tail === '') first = null;
    }
    if (first === null || last === null) {
      return { ok: false, error: `‘${part}’를 읽을 수 없습니다. 쪽 번호는 1 이상의 숫자로 적습니다.` };
    }
    if (first > last) return { ok: false, error: `‘${part}’: 앞 번호가 뒤 번호보다 큽니다.` };
    if (last > pageCount) return { ok: false, error: `‘${part}’: 이 문서는 ${pageCount}쪽까지 있습니다.` };
    ranges.push({ first: first - 1, last: last - 1 });
    pageTotal += last - first + 1;
  }
  return { ok: true, ranges, pageTotal };
}

/** 쪽 번호(0부터)의 중복을 빼고 오름차순으로 이어지는 쪽을 범위로 묶습니다. */
export function groupPageRanges(pages: Iterable<number>): PageRange[] {
  const sorted = [...new Set(pages)].filter((page) => Number.isInteger(page) && page >= 0).sort((a, b) => a - b);
  const ranges: PageRange[] = [];
  for (const page of sorted) {
    const previous = ranges.at(-1);
    if (previous && previous.last + 1 === page) previous.last = page;
    else ranges.push({ first: page, last: page });
  }
  return ranges;
}

/** 쪽 번호(0부터) 묶음을 "1-3, 5" 꼴의 문자열로 만듭니다. */
export function formatPageRanges(pages: Iterable<number>): string {
  return groupPageRanges(pages)
    .map(({ first, last }) => (first === last ? String(first + 1) : `${first + 1}-${last + 1}`))
    .join(', ');
}

/** `pagesPerFile` 쪽씩 나눌 때 만들어질 파일 수입니다. 값이 잘못되면 0 입니다. */
export function splitFileCount(pageCount: number, pagesPerFile: number): number {
  if (!Number.isInteger(pagesPerFile) || pagesPerFile < 1 || pageCount < 1) return 0;
  return Math.ceil(pageCount / pagesPerFile);
}

/** 쪽 단위 입력값을 읽습니다. 1 이상 `pageCount` 이하의 정수가 아니면 오류 문구를 돌려줍니다. */
export function parsePagesPerFile(text: string, pageCount: number): { ok: true; value: number } | { ok: false; error: string } {
  if (pageCount < 2) return { ok: false, error: '쪽이 하나뿐이라 나눌 수 없습니다.' };
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, error: '몇 쪽씩 나눌지 입력하세요.' };
  const value = readNumber(trimmed);
  if (value === null) return { ok: false, error: '1 이상의 정수로 입력하세요.' };
  if (value >= pageCount) return { ok: false, error: `이 문서는 ${pageCount}쪽이라 ${pageCount - 1}쪽 이하로 나눠야 파일이 둘 이상 생깁니다.` };
  return { ok: true, value };
}
