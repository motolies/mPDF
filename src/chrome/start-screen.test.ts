import { describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import type { RecentFile } from '../ipc';
import { formatRelativeTime, groupRecents, longProgress, parentFolder, recentPercent, shortProgress } from './start-screen';

/** 최근 파일 고정물입니다. `page` 를 주면 읽던 자리가 있습니다. */
function recent(name: string, options: { pinned?: boolean; page?: number; pageCount?: number } = {}): RecentFile {
  const { pinned = false, page, pageCount } = options;
  return {
    path: `/책/${name}.pdf`,
    name: `${name}.pdf`,
    lastOpened: 1,
    view: page === undefined ? null : { page, pageOffset: 0, zoomMode: 'fit-width', zoom: 1 },
    pinned,
    ...(pageCount === undefined ? {} : { pageCount }),
  };
}

const names = (files: RecentFile[]) => files.map((file) => file.name);

describe('groupRecents', () => {
  it('맨 앞은 이어 읽기, 즐겨찾기는 전부, 최근 파일은 둘 다 아닌 나머지입니다', () => {
    const groups = groupRecents([recent('a'), recent('b', { pinned: true }), recent('c'), recent('d', { pinned: true })]);
    expect(groups.resume?.name).toBe('a.pdf');
    expect(names(groups.pinned)).toEqual(['b.pdf', 'd.pdf']);
    expect(names(groups.others)).toEqual(['c.pdf']);
  });

  it('이어 읽기 문서가 즐겨찾기면 즐겨찾기에도 둡니다', () => {
    const groups = groupRecents([recent('a', { pinned: true }), recent('b')]);
    expect(groups.resume?.name).toBe('a.pdf');
    expect(names(groups.pinned)).toEqual(['a.pdf']);
    expect(names(groups.others)).toEqual(['b.pdf']);
  });

  it('기록이 없으면 모두 빕니다', () => {
    expect(groupRecents([])).toEqual({ resume: null, pinned: [], others: [] });
  });
});

describe('진행률', () => {
  it('쪽 수와 읽던 자리를 알면 백분율을 보입니다', () => {
    const file = recent('a', { page: 131, pageCount: 480 });
    expect(recentPercent(file)).toBe(28);
    expect(shortProgress(file)).toBe('28%');
    expect(longProgress(file)).toBe('132 / 480쪽 · 28%');
  });

  it('쪽 수를 모르면 읽던 쪽만, 읽던 자리가 없으면 쪽 수만 보입니다', () => {
    expect(recentPercent(recent('a', { page: 131 }))).toBeNull();
    expect(shortProgress(recent('a', { page: 131 }))).toBe('132쪽부터');
    expect(longProgress(recent('a', { page: 131 }))).toBe('132쪽부터');
    expect(shortProgress(recent('a', { pageCount: 480 }))).toBeNull();
    expect(longProgress(recent('a', { pageCount: 480 }))).toBe('480쪽');
    expect(longProgress(recent('a'))).toBeNull();
  });

  it('읽던 자리가 쪽 수를 넘으면(파일이 바뀐 경우) 마지막 쪽으로 봅니다', () => {
    expect(longProgress(recent('a', { page: 99, pageCount: 40 }))).toBe('40 / 40쪽 · 100%');
  });
});

describe('parentFolder', () => {
  it('두 구분자를 모두 처리하고, 상위 폴더가 없으면 빈 글자입니다', () => {
    expect(parentFolder('/Users/me/Books/a.pdf')).toBe('/Users/me/Books');
    expect(parentFolder('C:\\책\\a.pdf')).toBe('C:\\책');
    expect(parentFolder('a.pdf')).toBe('');
  });
});

describe('formatRelativeTime', () => {
  const now = new Date(2026, 11, 26, 9, 0, 0).getTime();
  const at = (...args: [number, number, number, number?, number?, number?]) => formatRelativeTime(new Date(...args).getTime(), now);

  it('하루 안은 분·시간으로 내림해 셉니다', () => {
    expect(at(2026, 11, 26, 8, 59, 30)).toBe('방금');
    expect(at(2026, 11, 26, 8, 0, 30)).toBe('59분 전');
    expect(at(2026, 11, 26, 6)).toBe('3시간 전');
    expect(at(2026, 11, 25, 9, 1)).toBe('23시간 전');
  });

  it('하루가 지나면 날짜 차이로 세고, 30일이 지나면 날짜입니다', () => {
    expect(at(2026, 11, 25, 8)).toBe('어제');
    // 47시간 전이지만 날짜로는 그저께입니다.
    expect(at(2026, 11, 24, 10)).toBe('그저께');
    expect(at(2026, 11, 16, 10)).toBe('10일 전');
    expect(at(2026, 9, 1)).toBe('2026. 10. 1.');
  });

  it('앞선 시각은 방금입니다', () => {
    expect(at(2026, 11, 27)).toBe('방금');
  });
});
