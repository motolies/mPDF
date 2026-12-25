// 읽기 진행률입니다. 문서 영역 아래에 얇은 막대와 "N / 전체 (P%)" 를 보입니다.
// 책 쪽 번호를 맞췄으면 앞에 책 쪽 번호를 붙여 "12쪽 · 28 / 520 (5%)" 처럼 보입니다(백분율은 PDF 쪽 수 기준).
// 설정 `appearance.showProgress` 로 끄며, 집중 모드에서도 보입니다.
import { useDocView, useSettingsStore } from '../store';
import { useViewerState } from '../viewer';
import { pageLabelText } from './page-labels';

/** 현재 쪽(0부터)과 전체 쪽 수로 백분율(0~100)을 셉니다. 마지막 쪽이면 100 입니다. */
export function readingPercent(page: number, pageCount: number): number {
  if (pageCount <= 0) return 0;
  const current = Math.min(pageCount, Math.max(1, page + 1));
  return Math.round((current / pageCount) * 100);
}

/**
 * 진행률 글자입니다. 맞춤이 없으면 "28 / 520 (5%)", 있으면 "12쪽 · 28 / 520 (5%)" 입니다.
 * 가운데 숫자는 PDF 순번이고 백분율도 PDF 쪽 수 기준입니다.
 */
export function readingProgressText(page: number, pageCount: number, bookPageStart: number | null): string {
  const current = Math.min(pageCount, Math.max(1, page + 1));
  const base = `${current} / ${pageCount} (${readingPercent(page, pageCount)}%)`;
  return bookPageStart === null ? base : `${pageLabelText(current - 1, bookPageStart)} · ${base}`;
}

/** 활성 탭의 읽기 진행률입니다. 뷰어 상태가 없으면 그리지 않습니다. */
export function ReadingProgress({ tabId }: { tabId: string }) {
  const show = useSettingsStore((state) => state.settings.appearance.showProgress);
  const state = useViewerState(tabId);
  const bookPageStart = useDocView(tabId).bookPageStart;
  if (!show || !state || state.pageCount === 0) return null;
  const percent = readingPercent(state.page, state.pageCount);
  return (
    <div className="reading-progress" role="group" aria-label="읽기 진행률">
      <div className="reading-progress__track" aria-hidden="true">
        <div className="reading-progress__fill" style={{ inlineSize: `${percent}%` }} />
      </div>
      <span className="reading-progress__text">{readingProgressText(state.page, state.pageCount, bookPageStart)}</span>
    </div>
  );
}
