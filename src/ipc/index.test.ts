import { afterEach, describe, expect, it } from 'vitest';

import { getBackend, setBackend } from './index';

afterEach(() => setBackend(null));

describe('getBackend', () => {
  it('Tauri 밖에서는 목 백엔드를 돌려주고 타일 크기 계약을 지킵니다', async () => {
    const backend = getBackend();
    const doc = await backend.openDocument('/mock/a.pdf');
    const tile = await backend.renderTile({
      docId: doc.docId,
      page: 0,
      scale: 1,
      x: 0,
      y: 0,
      width: 8,
      height: 4,
      requestId: 1,
      withAnnotations: true,
    });

    expect(doc.pageCount).toBeGreaterThan(0);
    expect(tile.rgba.length).toBe(tile.width * tile.height * 4);
  });
});
