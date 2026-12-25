import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { bookPageDialogRequest, openBookPageDialog, resetBookPageDialog } from './BookPageDialog';
import { resetViewerDouble, setViewerStateForTest } from './testing/viewer-double';

beforeEach(() => {
  resetViewerDouble();
  resetBookPageDialog();
});

describe('openBookPageDialog', () => {
  it('지금 보는 쪽을 담아 대화상자를 열고, 뷰어가 없으면 열지 않습니다', () => {
    openBookPageDialog('none');
    expect(bookPageDialogRequest()).toBeNull();

    // 쪽 번호 칸과 같은 값(뷰어가 보고하는 현재 쪽)을 씁니다. 두 쪽 보기의 오른쪽 쪽이 현재 쪽이어도 그 쪽입니다.
    setViewerStateForTest('t', { page: 27, pageCount: 40, zoom: 1, zoomMode: 'fit-page', layoutMode: 'spread' });
    openBookPageDialog('t');
    expect(bookPageDialogRequest()).toMatchObject({ tabId: 't', page: 27 });

    // 다시 열면 새 요청(새로 그림)입니다.
    const first = bookPageDialogRequest()?.id;
    openBookPageDialog('t');
    expect(bookPageDialogRequest()?.id).not.toBe(first);
  });
});
