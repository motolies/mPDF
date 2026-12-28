import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { createMockBackend } from '../ipc/mock';
import type { PageOverlayContext } from '../viewer/contract';
import { AnnotationOverlay } from './AnnotationOverlay';
import { buildBox, buildInk, buildNote } from './geometry';
import { provideAnnotStore } from './store';
import { createFakeAnnotStore, FAKE_DEFAULT_STYLES } from './testing/fake-store';

/** 두 화면에서 같은 문서의 첫 쪽을 봅니다. */
function context(pane: 'primary' | 'reference'): PageOverlayContext {
  const size = { width: 300, height: 500 };
  const box = { left: 0, bottom: 0, right: 300, top: 500 };
  return {
    pane,
    tab: {
      id: 't',
      title: 't.pdf',
      doc: { docId: 1, path: '/t.pdf', pageCount: 1, fileSize: 1, recoverableOps: 0 },
      dirty: true,
      pageSizes: [size],
    },
    page: 0,
    pageInfo: { index: 0, size, rotation: 0, mediaBox: box, cropBox: box, hasText: false },
    scale: 1,
    widthPx: size.width,
    heightPx: size.height,
    viewRotation: 0,
  };
}

it('참고 화면은 선택 테두리와 편집기 없이 같은 쪽의 주석 변경을 반영합니다', () => {
  const { store } = createFakeAnnotStore(createMockBackend(), () => undefined, 'select');
  // 서버 렌더링은 초기 스냅샷을 읽으므로 매번 지금 상태를 제공합니다.
  provideAnnotStore({ ...store, getInitialState: store.getState });
  const draft = { id: 's', page: 0, style: FAKE_DEFAULT_STYLES.square, now: '' };
  const square = buildBox('square', draft, { x: 5, y: 5 }, { x: 25, y: 25 });
  const marker = buildInk({ ...draft, id: 'm', style: FAKE_DEFAULT_STYLES.marker }, [[{ x: 1, y: 2 }, { x: 3, y: 4 }]], 'marker');
  store.getState().commit('t', [{ type: 'create', annotation: square }, { type: 'create', annotation: marker }]);
  store.getState().select('t', square.id);
  const render = (pane: 'primary' | 'reference') => renderToStaticMarkup(createElement(AnnotationOverlay, context(pane)));
  expect(render('primary')).toContain('annot-focus');
  const right = render('reference');
  expect(right).toContain('data-tool="hand"');
  expect(right).toContain(marker.style.color);
  expect(right).toContain(square.style.color);
  expect(right).not.toMatch(/annot-focus|annot-selection|textarea|annot-handle/);
  const changed = { ...square, style: { ...square.style, color: '#123456' } };
  store.getState().commit('t', [{ type: 'update', annotation: changed }]);
  expect(render('reference')).toContain('#123456');
  store.getState().commit('t', [{ type: 'delete', id: square.id, page: 0 }]);
  expect(render('reference')).not.toContain('#123456');
});

it('손 도구에서는 외부 메모도 열 수 있고 목록 위치는 기본 화면에만 잠시 표시합니다', () => {
  const { store } = createFakeAnnotStore(createMockBackend(), () => undefined, 'hand');
  provideAnnotStore({ ...store, getInitialState: store.getState });
  const draft = { id: 'note', page: 0, style: FAKE_DEFAULT_STYLES.note, now: '' };
  const note = buildNote(draft, { x: 30, y: 30 }, context('primary').pageInfo!.cropBox, '긴 메모');
  store.getState().commit('t', [{ type: 'create', annotation: note }]);
  const tab = store.getState().tabs.get('t')!;
  const locate = (started: number) => {
    const byPage = new Map([[0, [{ ...note, foreign: true }]]]);
    const listTarget = { page: 0, id: note.id, started };
    store.setState({ tabs: new Map([['t', { ...tab, byPage, listTarget }]]) });
  };
  const render = (pane: 'primary' | 'reference') => renderToStaticMarkup(createElement(AnnotationOverlay, context(pane)));
  locate(performance.now());
  const primary = render('primary');
  expect(primary).toContain('annot-note-hit');
  expect(primary).toContain('annot-location');
  expect(primary).not.toMatch(/annot-focus|annot-selection|textarea|annot-handle/);
  expect(render('reference')).not.toContain('annot-location');
  locate(performance.now() - 1600);
  expect(render('primary')).not.toContain('annot-location');
  store.getState().setTool('select');
  expect(render('primary')).not.toContain('annot-note-hit');
  expect(render('reference')).toContain('annot-note-hit');
});
