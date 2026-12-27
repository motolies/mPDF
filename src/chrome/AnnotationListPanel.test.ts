import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { AnnotationExportBar } from './AnnotationListPanel';

/** 전체 쪽이 세 개인 문서에서 필터에 맞는 쪽만 바꿔 메뉴를 그립니다. */
function menu(filteredPages: number[] | null, disabled = false): string {
  return renderToStaticMarkup(createElement(AnnotationExportBar, {
    tabId: 't',
    disabled,
    totalText: '주석 5개',
    allPages: [1, 2, 8],
    filteredPages,
  }));
}

describe('주석 내보내기 메뉴', () => {
  it('조건이 없으면 PDF 항목을 하나만 두고 전체 Markdown 요약을 유지합니다', () => {
    const html = menu(null);
    expect(html).not.toContain('현재 조건에 맞는 쪽');
    expect(html).toContain('주석이 있는 모든 쪽 (3쪽)');
    expect(html).toContain('선택한 쪽의 모든 주석이 포함됩니다.');
    expect(html).toContain('Markdown으로 전체 주석 요약');
  });

  it('조건에 맞는 쪽 수를 알리고 결과가 비었을 때는 해당 항목만 비활성화합니다', () => {
    expect(menu([2])).toContain('현재 조건에 맞는 쪽 (1쪽)');
    const empty = menu([]);
    expect(empty).toContain('현재 조건에 맞는 쪽 (0쪽)');
    expect(empty.match(/aria-disabled="true"/g)).toHaveLength(1);
    expect(menu(null, true)).toMatch(/aria-label="주석 내보내기"[^>]+aria-disabled="true"/);
  });
});
