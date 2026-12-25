// 쪽 개요 위쪽 막대의 배치 규칙입니다(React·DOM 과 분리해 단위 테스트합니다).
// - 막대는 늘 한 줄입니다. 폭이 모자라면 먼저 문구가 말줄임되고(요약 최소 폭까지), 그래도 모자라면
//   `BAR_FOLD_STEPS` 순서대로 보조 단추를 '더보기' 메뉴로 접습니다. 적용·닫기는 접지 않고, 되돌리기는 맨 마지막에 접습니다.
// - 요약 자리에는 진행 문구 > 잠깐 보이는 안내 > 경고 > 편집 요약 > 사용 안내 순서로 하나를 보여 줍니다.
import type { EditSummary } from './edit-model';

/** 화면에 보인 안내(`announce`)가 요약 자리에 머무는 시간(밀리초)입니다. */
export const NOTICE_VISIBLE_MS = 5000;

/**
 * 폭이 모자랄 때 접는 순서입니다(누적). 단계 n 이면 앞의 n 개를 접습니다.
 * - title: '쪽 개요' 제목을 화면에서 숨깁니다(보조기기 이름은 유지).
 * - sizes: 썸네일 크기 단추 → 더보기
 * - saveAs: '다른 이름으로 적용…' → 더보기
 * - split: '나누기…' → 더보기
 * - edit: 돌리기·삭제 표시·빈 쪽 넣기 → 더보기
 * - history: 실행 취소·다시 실행 → 더보기
 * - compact: 쪽 수 표시를 숨기고 간격·여백을 줄이며 요약 최소 폭을 없앱니다.
 * - revert: '되돌리기' → 더보기(최후 수단)
 */
export const BAR_FOLD_STEPS = ['title', 'sizes', 'saveAs', 'split', 'edit', 'history', 'compact', 'revert'] as const;

/** 접기 단계 하나입니다. */
export type BarFold = (typeof BAR_FOLD_STEPS)[number];

/** 가장 많이 접은 단계입니다. */
export const MAX_BAR_FOLD = BAR_FOLD_STEPS.length;

/** 단계(0 = 하나도 접지 않음)에서 접힌 것들입니다. 범위를 벗어난 값은 잘라 씁니다. */
export function barFoldsAt(level: number): ReadonlySet<BarFold> {
  const count = Math.max(0, Math.min(MAX_BAR_FOLD, Math.floor(level)));
  return new Set(BAR_FOLD_STEPS.slice(0, count));
}

/** 더보기 메뉴 항목입니다. */
export type MoreItemId =
  | 'rotate-left'
  | 'rotate-right'
  | 'delete'
  | 'insert-blank'
  | 'undo'
  | 'redo'
  | 'size-small'
  | 'size-medium'
  | 'size-large'
  | 'revert'
  | 'save-as'
  | 'split';

/** 더보기 메뉴의 묶음입니다. `label` 이 있으면 묶음 제목을 보입니다. */
export interface MoreSection {
  id: string;
  label?: string;
  items: readonly MoreItemId[];
}

/**
 * 접힌 것들로 더보기 메뉴 묶음을 만듭니다. 막대에 보이는 순서(편집 → 기록 → 크기 → 적용 → 문서)를 따릅니다.
 * 빈 배열이면 더보기 단추를 그리지 않습니다.
 */
export function moreMenuSections(folds: ReadonlySet<BarFold>): MoreSection[] {
  const sections: MoreSection[] = [];
  if (folds.has('edit')) sections.push({ id: 'edit', items: ['rotate-left', 'rotate-right', 'delete', 'insert-blank'] });
  if (folds.has('history')) sections.push({ id: 'history', items: ['undo', 'redo'] });
  if (folds.has('sizes')) sections.push({ id: 'sizes', label: '썸네일 크기', items: ['size-small', 'size-medium', 'size-large'] });
  const apply: MoreItemId[] = [];
  if (folds.has('revert')) apply.push('revert');
  if (folds.has('saveAs')) apply.push('save-as');
  if (apply.length > 0) sections.push({ id: 'apply', items: apply });
  if (folds.has('split')) sections.push({ id: 'document', items: ['split'] });
  return sections;
}

/**
 * 다음 접기 단계를 정합니다.
 * - `reset`(폭이 늘었거나 내용이 줄었음)이면 처음(0)부터 다시 맞춥니다.
 * - 넘치면 한 단계 더 접습니다. 넘침 판정은 필요할 때만 부릅니다(배치를 강제로 계산하므로).
 */
export function nextFoldLevel(input: { level: number; max: number; reset: boolean; overflowing: () => boolean }): number {
  if (input.reset && input.level > 0) return 0;
  if (input.level < input.max && input.overflowing()) return input.level + 1;
  return input.level;
}

/** 막대 한 줄의 치수입니다(CSS 픽셀). */
export interface RowMetrics {
  /** 화면에 자리를 차지하는 자식들의 폭입니다. */
  widths: readonly number[];
  /** 자식 사이 간격입니다. */
  gap: number;
  /** 양쪽 안쪽 여백의 합입니다. */
  padding: number;
  /** 막대의 안쪽 폭(여백 포함, 테두리 제외)입니다. */
  available: number;
}

/** 자식들이 한 줄에 들어가지 않으면 true 입니다. 소수점 반올림 차이(0.5px)는 넘침으로 보지 않습니다. */
export function rowOverflows(metrics: RowMetrics): boolean {
  const count = metrics.widths.length;
  if (count === 0) return false;
  const total = metrics.widths.reduce((sum, width) => sum + width, 0) + metrics.gap * (count - 1) + metrics.padding;
  return total - metrics.available > 0.5;
}

/** 편집 요약을 화면 문구로 만듭니다. */
export function summaryText(summary: EditSummary): string {
  const parts: string[] = [];
  if (summary.reordered) parts.push('순서 바뀜');
  if (summary.rotated > 0) parts.push(`${summary.rotated}쪽 회전`);
  if (summary.inserted > 0) parts.push(`빈 쪽 ${summary.inserted}개 추가`);
  if (summary.deleted > 0) parts.push(`${summary.deleted}쪽 삭제 예정`);
  return parts.join(' · ');
}

/** 폭이 모자랄 때 쓸 짧은 편집 요약입니다. 되돌리기 어려운 것(삭제)부터 적습니다. */
export function shortSummaryText(summary: EditSummary): string {
  const parts: string[] = [];
  if (summary.deleted > 0) parts.push(`삭제 ${summary.deleted}`);
  if (summary.rotated > 0) parts.push(`회전 ${summary.rotated}`);
  if (summary.inserted > 0) parts.push(`빈 쪽 ${summary.inserted}`);
  if (summary.reordered) parts.push('순서');
  return parts.join(' · ');
}

/** 여러 문장으로 된 안내의 첫 문장입니다. 한 문장이면 undefined 입니다. */
export function firstSentence(text: string): string | undefined {
  const end = text.search(/[.!?。]\s/);
  return end < 0 ? undefined : text.slice(0, end + 1);
}

/** 요약 자리의 종류입니다. 화면 강조(색·굵기)를 정합니다. */
export type SummaryTone = 'progress' | 'notice' | 'warning' | 'edits' | 'hint';

/** 요약 자리에 보일 것입니다. `short` 는 전체 문구가 잘릴 때 대신 보일 짧은 문구입니다. */
export interface SummaryView {
  text: string;
  short?: string;
  tone: SummaryTone;
}

/** 요약 자리를 고를 재료입니다. */
export interface SummaryInput {
  /** 적용 흐름의 진행 문구입니다(없으면 null). */
  progress: string | null;
  /** 잠깐 보이는 안내입니다(없거나 시간이 지났으면 null). */
  notice: string | null;
  /** 모든 쪽을 지우려 하고 있으면 true 입니다. */
  allDeleted: boolean;
  /** 편집 요약입니다. 편집이 없으면 null 입니다. */
  edits: EditSummary | null;
  /** 편집이 없을 때의 사용 안내입니다. */
  hint: SummaryView;
}

/** 요약 자리에 보일 문구를 고릅니다. 진행 > 안내 > 경고 > 편집 요약 > 사용 안내 순서입니다. */
export function overviewSummary(input: SummaryInput): SummaryView {
  if (input.progress) return { text: input.progress, tone: 'progress' };
  if (input.notice) return { text: input.notice, short: firstSentence(input.notice), tone: 'notice' };
  if (input.allDeleted) return { text: '모든 쪽을 지울 수는 없습니다', tone: 'warning' };
  if (input.edits) {
    const text = summaryText(input.edits);
    if (text) return { text, short: shortSummaryText(input.edits), tone: 'edits' };
  }
  return input.hint;
}

/** 보조기기 안내 값입니다(`pages-store` 의 `TabEditor.status`). */
export interface StatusLike {
  id: number;
  text: string;
  visible: boolean;
}

/**
 * 요약 자리에 지금 보일 안내입니다. 화면에 보일 안내이고, 시간이 지났다고 표시한 번호(`expiredId`)가 아니면 그 문구입니다.
 * 개요를 다시 열 때 예전 안내가 다시 뜨지 않도록, 열 때의 안내 번호를 `expiredId` 로 넘깁니다.
 */
export function visibleNotice(status: StatusLike | null | undefined, expiredId: number): string | null {
  if (!status || !status.visible || status.id === expiredId) return null;
  return status.text;
}
