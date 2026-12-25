import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { ExtractController, ExtractSelection } from './extract';
import { ExtractBar, extractBarPosition } from './ExtractBar';

const PAGE = { width: 600, height: 800 };
const BAR = { width: 120, height: 30 };

describe('꺼내기 막대의 위치', () => {
  it('선택의 오른쪽 끝에 맞춰 바로 아래에 둡니다', () => {
    expect(extractBarPosition({ x: 100, y: 100, width: 300, height: 40 }, PAGE, BAR)).toEqual({ left: 280, top: 146 });
  });

  it('아래에 자리가 없으면 위에 둡니다', () => {
    expect(extractBarPosition({ x: 100, y: 740, width: 300, height: 40 }, PAGE, BAR)).toEqual({ left: 280, top: 704 });
  });

  it('쪽 상자 밖으로 나가지 않게 자릅니다(왼쪽 끝·쪽 전체를 덮는 선택)', () => {
    expect(extractBarPosition({ x: 0, y: 10, width: 50, height: 20 }, PAGE, BAR)).toEqual({ left: 0, top: 36 });
    expect(extractBarPosition({ x: 0, y: 0, width: 600, height: 800 }, PAGE, BAR)).toEqual({ left: 480, top: 0 });
  });

  it('막대가 쪽보다 크면 좌상단에 붙입니다', () => {
    expect(extractBarPosition({ x: 10, y: 10, width: 20, height: 20 }, { width: 80, height: 20 }, BAR)).toEqual({ left: 0, top: 0 });
  });
});

describe('꺼내기 막대의 단추', () => {
  /** 막대를 문자열로 그립니다. 그리는 동안 복사는 실행되지 않으므로 컨트롤러는 빈 가짜입니다. */
  const render = (selection: ExtractSelection) =>
    renderToStaticMarkup(
      createElement(ExtractBar, {
        selection,
        job: null,
        anchor: { x: 10, y: 10, width: 100, height: 20 },
        pageWidth: PAGE.width,
        pageHeight: PAGE.height,
        controller: {} as ExtractController,
      }),
    );

  it('단추마다 Tab 에 멈춥니다(모두 tabindex=0, 화살표로 단추 사이를 옮기는 탭 정지 하나 방식이 아님)', () => {
    const area = render({ kind: 'area', rect: { left: 0, bottom: 0, right: 10, top: 10 } });
    expect(area).toContain('그림으로 복사');
    expect(area).toContain('글자로 복사');
    expect(area.match(/tabindex="0"/g)).toHaveLength(2);
    expect(area).not.toContain('tabindex="-1"');

    const text = render({ kind: 'text', rects: [], text: '가나다' });
    expect(text.match(/tabindex="0"/g)).toHaveLength(1);
  });
});
