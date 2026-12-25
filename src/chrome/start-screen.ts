// 시작 화면의 순수 계산입니다: 묶음 나누기, 읽기 진행률, 상대 시각, 상위 폴더. 그리기는 `StartScreen.tsx` 가 맡습니다.
import type { RecentFile } from '../ipc';
import { readingPercent } from './ReadingProgress';

/** 시작 화면의 묶음입니다. */
export interface RecentGroups {
  /** 이어 읽기: 가장 최근에 연 문서 하나입니다. 기록이 없으면 null 입니다. */
  resume: RecentFile | null;
  /** 즐겨찾기 전부입니다(이어 읽기와 겹쳐도 둠). */
  pinned: RecentFile[];
  /** 최근 파일: 즐겨찾기도 이어 읽기도 아닌 나머지입니다. */
  others: RecentFile[];
}

/** 최근 순 목록을 묶음으로 나눕니다. 묶음 안의 순서는 받은 순서를 따릅니다. */
export function groupRecents(files: readonly RecentFile[]): RecentGroups {
  const [resume = null, ...rest] = files;
  return { resume, pinned: files.filter((file) => file.pinned), others: rest.filter((file) => !file.pinned) };
}

/** 읽기 진행률(0~100)입니다. 읽던 자리나 쪽 수를 모르면 null 입니다. */
export function recentPercent(file: RecentFile): number | null {
  return file.view && file.pageCount ? readingPercent(file.view.page, file.pageCount) : null;
}

/** 카드·목록의 짧은 진행률 글자입니다: "27%", 쪽 수를 모르면 "132쪽부터", 읽던 자리가 없으면 null 입니다. */
export function shortProgress(file: RecentFile): string | null {
  const percent = recentPercent(file);
  if (percent !== null) return `${percent}%`;
  return file.view ? `${file.view.page + 1}쪽부터` : null;
}

/** 이어 읽기의 긴 진행률 글자입니다: "132 / 480쪽 · 27%", 읽던 자리가 없으면 "480쪽", 둘 다 모르면 null 입니다. */
export function longProgress(file: RecentFile): string | null {
  const percent = recentPercent(file);
  if (file.view && file.pageCount && percent !== null) {
    return `${Math.min(file.pageCount, file.view.page + 1)} / ${file.pageCount}쪽 · ${percent}%`;
  }
  return shortProgress(file) ?? (file.pageCount ? `${file.pageCount}쪽` : null);
}

/** 경로에서 상위 폴더 부분만 떼어 냅니다. macOS(`/`)와 Windows(`\`) 구분자를 모두 처리합니다. */
export function parentFolder(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index > 0 ? path.slice(0, index) : '';
}

const relativeFormat = new Intl.RelativeTimeFormat('ko', { numeric: 'auto' });

/** 그 시각이 든 날의 자정입니다(현지 시각). */
function startOfDay(timestamp: number): number {
  return new Date(timestamp).setHours(0, 0, 0, 0);
}

/**
 * 열었던 시각을 "방금", "3시간 전", "어제" 처럼 표시합니다. 24시간이 지나면 날짜 차이로 세고,
 * 30일이 지나면 날짜를 보입니다. 앞선 시각(시계가 바뀐 경우)은 "방금" 입니다.
 */
export function formatRelativeTime(timestamp: number, now: number = Date.now()): string {
  const seconds = Math.floor((now - timestamp) / 1000);
  if (seconds < 60) return '방금';
  if (seconds < 3600) return relativeFormat.format(-Math.floor(seconds / 60), 'minute');
  if (seconds < 86400) return relativeFormat.format(-Math.floor(seconds / 3600), 'hour');
  // 서머타임이 끼면 하루가 23·25시간일 수 있어 반올림합니다.
  const days = Math.round((startOfDay(now) - startOfDay(timestamp)) / 86400000);
  if (days <= 30) return relativeFormat.format(-days, 'day');
  return new Date(timestamp).toLocaleDateString('ko');
}
