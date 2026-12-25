// 텍스트 박스 줄바꿈입니다(DOM 없음, 글자 폭 측정 함수만 받음).
//
// 규칙은 편집용 <textarea> 의 CSS(`white-space: pre-wrap; word-break: keep-all; overflow-wrap: anywhere`)와
// 같게 맞춰, 편집을 끝냈을 때 줄이 바뀌어 보이지 않게 합니다.
// - 줄바꿈 기회는 공백뿐입니다. 한글·영문 모두 낱말(공백 사이)을 붙여 둡니다.
// - 한 줄보다 긴 낱말은 글자(자소 묶음) 단위로 자릅니다.
// - 사용자가 넣은 줄바꿈은 그대로 두고, 빈 줄은 빈 문자열로 남깁니다.
// - 줄 끝 공백은 너비 계산에서 빼고 결과에서도 지웁니다. 문단 첫머리 공백은 남깁니다.

/** 문자열의 폭(pt)을 재는 함수입니다. */
export type MeasureText = (text: string) => number;

/** 자소 묶음(사용자가 보는 글자 하나) 단위로 나눕니다. Intl.Segmenter 가 없으면 코드 포인트 단위입니다. */
function graphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(segmenter.segment(text), (part) => part.segment);
  }
  return Array.from(text);
}

/** 공백 묶음과 낱말 묶음으로 나눕니다. */
function tokenize(paragraph: string): string[] {
  return paragraph.match(/\s+|\S+/gu) ?? [];
}

/**
 * 한 줄보다 긴 낱말을 글자 단위로 자릅니다. 앞 줄들은 꽉 찬 상태로 돌려주고 마지막 조각은 이어 쓰게 둡니다.
 * 글자 하나도 들어가지 않는 좁은 상자라도 줄마다 최소 한 글자는 넣습니다(무한 반복 방지).
 */
function breakWord(word: string, maxWidth: number, measure: MeasureText): { full: string[]; rest: string } {
  const full: string[] = [];
  let line = '';
  for (const glyph of graphemes(word)) {
    const candidate = line + glyph;
    if (line !== '' && measure(candidate) > maxWidth) {
      full.push(line);
      line = glyph;
    } else {
      line = candidate;
    }
  }
  return { full, rest: line };
}

/** 문단 하나(줄바꿈 문자 없음)를 줄로 나눕니다. */
function wrapParagraph(paragraph: string, maxWidth: number, measure: MeasureText): string[] {
  const lines: string[] = [];
  let line = '';
  let pendingSpace = '';
  for (const token of tokenize(paragraph)) {
    if (/^\s+$/u.test(token)) {
      // 공백은 다음 낱말이 같은 줄에 들어갈 때만 씁니다. 문단 첫머리 공백은 들여쓰기로 남깁니다.
      if (line === '' && lines.length === 0) line = token;
      else pendingSpace += token;
      continue;
    }
    const candidate = line + pendingSpace + token;
    if (measure(candidate) <= maxWidth) {
      line = candidate;
      pendingSpace = '';
      continue;
    }
    // 들어가지 않습니다. 지금 줄을 끝내고(비어 있지 않으면) 낱말을 새 줄에서 시작합니다.
    if (line.trim() !== '') {
      lines.push(line.trimEnd());
      line = '';
    } else if (line !== '') {
      // 들여쓰기 공백만 있던 줄에 낱말이 안 들어가면 공백을 버리고 낱말부터 씁니다.
      line = '';
    }
    pendingSpace = '';
    if (measure(token) <= maxWidth) {
      line = token;
    } else {
      const { full, rest } = breakWord(token, maxWidth, measure);
      lines.push(...full);
      line = rest;
    }
  }
  lines.push(line.trimEnd());
  return lines;
}

/**
 * 원문을 상자 안쪽 너비(`maxWidth`, pt)에 맞춰 줄 목록으로 나눕니다.
 * 결과는 `Annotation.textLines` 에 그대로 넣고, 코어는 줄마다 그리기만 합니다.
 */
export function wrapText(text: string, maxWidth: number, measure: MeasureText): string[] {
  const width = Math.max(maxWidth, 0);
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .flatMap((paragraph) => (paragraph === '' ? [''] : wrapParagraph(paragraph, width, measure)));
}

/** 원문이 실제로 비어 있는지(공백·줄바꿈만 있는지) 확인합니다. 비면 주석을 만들지 않습니다. */
export function isBlankText(text: string): boolean {
  return text.trim() === '';
}
