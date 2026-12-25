import { describe, expect, it } from 'vitest';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ToolButton, type ToolButtonProps } from './ToolButton';

/** 단추를 그린 HTML 입니다. */
function render(props: Partial<Omit<ToolButtonProps, 'children'>>): string {
  const all: ToolButtonProps = { label: '여백 잘라 보기', onClick: () => {}, children: 'x', ...props };
  return renderToStaticMarkup(createElement(ToolButton, all));
}

describe('ToolButton', () => {
  it('일하는 중이면 data-busy 를 붙이고, 아니면 붙이지 않습니다', () => {
    expect(render({ busy: true, pressed: true })).toContain('data-busy="true"');
    expect(render({ busy: false })).not.toContain('data-busy');
    expect(render({})).not.toContain('data-busy');
  });

  it('상태를 덧붙인 이름이 접근 가능한 이름과 툴팁(단축키 포함)에 함께 들어갑니다', () => {
    const html = render({ label: '여백 잘라 보기 · 재는 중', shortcut: 'Mod+K', pressed: true, busy: true });
    expect(html).toContain('aria-label="여백 잘라 보기 · 재는 중"');
    expect(html).toMatch(/data-tooltip="여백 잘라 보기 · 재는 중 \((⌘K|Ctrl\+K)\)"/);
    expect(html).toContain('aria-pressed="true"');
  });

  it('툴팁 글자를 따로 주면 툴팁만 바뀌고 접근 가능한 이름은 그대로입니다', () => {
    const html = render({ label: '보고서.pdf 즐겨찾기', tooltip: '즐겨찾기 해제', pressed: true });
    expect(html).toContain('aria-label="보고서.pdf 즐겨찾기"');
    expect(html).toContain('data-tooltip="즐겨찾기 해제"');
  });
});
