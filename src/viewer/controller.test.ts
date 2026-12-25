// 컨트롤러의 DOM 없는 경로(화면에 붙기 전)를 확인합니다: 쪽 편집으로 쪽 수가 바뀔 때·옵션 변경·두 쪽 보기의 지금 쪽.
import { describe, expect, it } from 'vitest';

import type { PageSize } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import type { DocTab } from '../store/contract';
import { ViewerController } from './controller';

const A4: PageSize = { width: 595, height: 842 };

/** 쪽 수만 다른 같은 문서(docId 그대로)의 탭을 만듭니다. */
function makeTab(count: number, base?: DocTab): DocTab {
  const pageSizes = Array.from({ length: count }, () => A4);
  if (base) return { ...base, pageSizes };
  return {
    id: 'tab',
    doc: { docId: 1, path: '/mock/a.pdf', pageCount: count } as unknown as DocTab['doc'],
    title: 'a.pdf',
    pageSizes,
    dirty: false,
  };
}

describe('ViewerController (화면에 붙기 전)', () => {
  it('두 쪽 보기의 지금 쪽은 펼침의 왼쪽입니다', () => {
    const controller = new ViewerController(
      makeTab(40),
      { page: 38, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 },
      'spread',
      {},
      createMockBackend(),
    );
    // 첫 쪽 혼자: [0], [1,2], …, [37,38], [39]
    expect(controller.getState()).toMatchObject({ page: 37, pageCount: 40, layoutMode: 'spread' });
    expect(controller.getSnapshot().current).toBe(37);
  });

  it('쪽 편집으로 쪽 수가 줄어 지금 쪽이 범위를 벗어나면 마지막 쪽(이 든 펼침)으로 옮깁니다', () => {
    const tab = makeTab(40);
    const controller = new ViewerController(
      tab,
      { page: 38, pageOffset: 0.5, zoomMode: 'fit-page', zoom: 1 },
      'spread',
      {},
      createMockBackend(),
    );
    controller.setTab(makeTab(30, tab));
    expect(controller.getState()).toMatchObject({ page: 29, pageCount: 30 });
    expect(controller.getSnapshot().layout.count).toBe(30);
    // 아직 화면에 붙기 전이면 저장 값(되살릴 보기)도 범위 안으로 자릅니다.
    expect(controller.getSavedView().page).toBeLessThanOrEqual(29);
  });

  it('연속 배치에서도 쪽 수가 줄면 공개 상태의 쪽 번호가 범위를 넘지 않습니다', () => {
    const tab = makeTab(40);
    const controller = new ViewerController(
      tab,
      { page: 35, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 },
      'continuous',
      undefined,
      createMockBackend(),
    );
    controller.setTab(makeTab(10, tab));
    expect(controller.getState()).toMatchObject({ page: 9, pageCount: 10 });
    // 쪽 수가 다시 늘어도 안전합니다.
    controller.setTab(makeTab(50, tab));
    expect(controller.getState().pageCount).toBe(50);
  });

  it('쪽 편집 뒤에는 검색 강조와 쪽 정보를 비웁니다(쪽 번호가 가리키는 내용이 달라질 수 있음)', () => {
    const tab = makeTab(20);
    const controller = new ViewerController(tab, null, 'continuous', undefined, createMockBackend());
    controller.setSearchHits([{ page: 3, snippet: 'x', rects: [{ left: 0, bottom: 0, right: 10, top: 10 }] }], 0);
    expect(controller.getSnapshot().hits.size).toBe(1);
    controller.setTab(makeTab(19, tab));
    expect(controller.getSnapshot().hits.size).toBe(0);
    expect(controller.getSnapshot().pageInfos.size).toBe(0);
  });

  it('쪽 크기 배열이 그대로면(제목·dirty 만 바뀜) 배치를 다시 만들지 않습니다', () => {
    const tab = makeTab(20);
    const controller = new ViewerController(tab, null, 'continuous', undefined, createMockBackend());
    const layout = controller.getSnapshot().layout;
    controller.setTab({ ...tab, dirty: true });
    expect(controller.getSnapshot().layout).toBe(layout);
  });

  it('첫 쪽 혼자 옵션을 바꾸면 지금 쪽을 유지한 채 그 쪽이 든 새 펼침으로 맞춥니다', () => {
    const controller = new ViewerController(
      makeTab(40),
      { page: 37, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 },
      'spread',
      { spreadCoverAlone: true },
      createMockBackend(),
    );
    expect(controller.getState().page).toBe(37);
    // [36,37] 로 짝이 바뀝니다.
    controller.setOptions({ spreadCoverAlone: false });
    expect(controller.getState().page).toBe(37);
    expect(controller.getSnapshot().current).toBe(36);
    expect(controller.getSnapshot().coverAlone).toBe(false);
    // 같은 값을 새 객체로 다시 넘겨도 바뀌지 않습니다.
    const snapshot = controller.getSnapshot();
    controller.setOptions({ spreadCoverAlone: false });
    expect(controller.getSnapshot()).toBe(snapshot);
  });

  it('배치를 바꾸면 지금 쪽을 유지합니다(두 쪽 보기에서 펼침의 오른쪽 쪽이어도)', () => {
    const controller = new ViewerController(
      makeTab(40),
      { page: 10, pageOffset: 0, zoomMode: 'fit-page', zoom: 1 },
      'single',
      undefined,
      createMockBackend(),
    );
    expect(controller.getState().page).toBe(10);
    controller.setLayoutMode('spread');
    // 첫 쪽 혼자: 10쪽은 [9,10]
    expect(controller.getState()).toMatchObject({ page: 10, layoutMode: 'spread' });
    expect(controller.getSnapshot().current).toBe(9);
    controller.setLayoutMode('single');
    expect(controller.getState()).toMatchObject({ page: 10, layoutMode: 'single' });
  });
});
