// 쪽 번호 표시와 입력 해석을 한 곳에 모읍니다. 책 쪽 번호 맞춤(`DocView.bookPageStart`)이 있으면
// 화면의 모든 쪽 번호(도구 줄, 진행률, 썸네일, 책갈피, 주석 목록, 검색 결과, 목차, 주석 내보내기)가 이 함수를 거칩니다.
// - 맞춤이 없으면 PDF 순번(1부터)입니다.
// - 맞춤이 있으면 그 쪽부터 책 쪽 번호(1, 2, 3…), 그 앞(표지·목차)은 PDF 첫 쪽부터 소문자 로마 숫자(i, ii, iii…)입니다.
// - 입력의 숫자는 책 쪽 번호(맞춤이 없으면 PDF 순번), 로마 숫자는 앞쪽, `#17` 은 PDF 순번입니다.

/** 로마 숫자의 값과 글자입니다(큰 값부터). */
const ROMAN_DIGITS: ReadonlyArray<readonly [number, string]> = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
];

/** 1 이상의 정수를 소문자 로마 숫자로 바꿉니다(예: 4 → 'iv'). */
export function toRoman(value: number): string {
  let rest = Math.floor(value);
  let text = '';
  for (const [amount, letters] of ROMAN_DIGITS) {
    while (rest >= amount) {
      text += letters;
      rest -= amount;
    }
  }
  return text;
}

/**
 * 로마 숫자 글자를 값으로 바꿉니다. 대소문자는 가리지 않고, 표준 꼴(`iv`, `xii`)만 받습니다(`iiii`·`ic` 는 null).
 */
export function parseRoman(text: string): number | null {
  const lower = text.trim().toLowerCase();
  if (!/^[mdclxvi]+$/.test(lower)) return null;
  let value = 0;
  let rest = lower;
  for (const [amount, letters] of ROMAN_DIGITS) {
    while (rest.startsWith(letters)) {
      value += amount;
      rest = rest.slice(letters.length);
    }
  }
  // 읽고 남은 글자가 있거나 다시 썼을 때 같지 않으면 표준 꼴이 아닙니다.
  return rest === '' && value > 0 && toRoman(value) === lower ? value : null;
}

/**
 * 쪽 번호(0부터)를 화면에 보일 글자로 바꿉니다(예: '12', 'iv').
 * `bookPageStart` 는 책의 1쪽에 해당하는 PDF 쪽 번호이며 null 이면 PDF 순번(1부터)을 씁니다.
 */
export function pageLabel(page: number, bookPageStart: number | null): string {
  if (bookPageStart === null) return String(page + 1);
  if (page >= bookPageStart) return String(page - bookPageStart + 1);
  return toRoman(page + 1);
}

/** 'N쪽' 꼴의 글자를 만듭니다(예: '12쪽', 'iv쪽'). */
export function pageLabelText(page: number, bookPageStart: number | null): string {
  return `${pageLabel(page, bookPageStart)}쪽`;
}

/**
 * 사용자가 쪽 칸에 친 글자를 쪽 번호(0부터)로 바꿉니다. 알 수 없거나 범위를 벗어나면 null 입니다.
 * 숫자는 책 쪽 번호(맞춤이 없으면 PDF 순번), 로마 숫자는 앞쪽, `#17` 은 PDF 순번입니다. 끝의 '쪽' 은 무시합니다.
 */
export function parsePageInput(text: string, bookPageStart: number | null, pageCount: number): number | null {
  const trimmed = text.trim().replace(/\s*쪽$/, '');
  let page: number | null = null;
  if (/^#\s*\d+$/.test(trimmed)) {
    page = Number.parseInt(trimmed.slice(1).trim(), 10) - 1;
  } else if (/^\d+$/.test(trimmed)) {
    const value = Number.parseInt(trimmed, 10);
    page = value < 1 ? null : (bookPageStart ?? 0) + value - 1;
  } else {
    // 로마 숫자는 맞춤 앞쪽(표지·목차)만 가리킵니다. 맞춤이 없으면 앞쪽도 없습니다.
    const roman = parseRoman(trimmed);
    if (roman !== null && bookPageStart !== null && roman - 1 < bookPageStart) page = roman - 1;
  }
  return page !== null && page >= 0 && page < pageCount ? page : null;
}

/** 책 쪽 번호 맞춤 입력을 해석한 결과입니다. */
export type BookPageStartInput = { ok: true; start: number } | { ok: false; error: string };

/**
 * "지금 쪽(PDF 순번 `page`, 0부터)은 책의 `text` 쪽" 이라는 입력으로 `bookPageStart` 를 구합니다.
 * 책 쪽 번호 k 면 `page − (k − 1)` 이며, 그 값이 0 보다 작으면(책의 1쪽이 PDF 첫 쪽보다 앞) 받지 않습니다.
 */
export function bookPageStartFromInput(page: number, text: string): BookPageStartInput {
  const trimmed = text.trim().replace(/\s*쪽$/, '');
  if (trimmed === '') return { ok: false, error: '책의 쪽 번호를 숫자로 적어 주세요.' };
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: '쪽 번호는 1 이상의 숫자로 적어 주세요.' };
  const bookPage = Number.parseInt(trimmed, 10);
  if (bookPage < 1) return { ok: false, error: '쪽 번호는 1 이상의 숫자로 적어 주세요.' };
  const start = page - (bookPage - 1);
  if (start < 0) {
    return {
      ok: false,
      error: `이 쪽은 PDF의 ${page + 1}번째 쪽이라 책의 ${page + 1}쪽보다 큰 번호로는 맞출 수 없습니다.`,
    };
  }
  return { ok: true, start };
}
