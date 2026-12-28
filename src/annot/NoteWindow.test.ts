import { expect, it } from 'vitest';

import { notePlacement } from './NoteWindow';

const pane = { x: 250, y: 50, width: 800, height: 600 };
const size = { width: 360, height: 240 };

it('메모는 아이콘 오른쪽에 두고 아래쪽 공간이 부족하면 올립니다', () => {
  const icon = { x: 300, y: 600, width: 20, height: 20 };
  expect(notePlacement(icon, pane, size)).toEqual({ left: 326, top: 410, ...size });
});

it('오른쪽 끝에서는 아이콘 왼쪽에 둡니다', () => {
  const icon = { x: 1010, y: 80, width: 20, height: 20 };
  expect(notePlacement(icon, pane, size)).toEqual({ left: 644, top: 80, ...size });
});

it('분할 화면이 작아져도 기억한 크기는 바꾸지 않습니다', () => {
  const icon = { x: 390, y: 150, width: 20, height: 20 };
  const small = { ...pane, width: 200, height: 160 };
  expect(notePlacement(icon, small, size)).toEqual({ left: 250, top: 50, width: 200, height: 160 });
  expect(notePlacement(icon, pane, size)).toMatchObject({ width: 360, height: 240 });
});
