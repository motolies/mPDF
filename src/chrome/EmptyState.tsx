// 열린 문서가 없을 때의 화면입니다. 열기 안내와 최근 파일 목록을 보여 줍니다.
// 최근 파일을 열면 기억된 보기 상태(마지막 읽던 쪽)를 뷰어의 initialView 로 넘깁니다.
import type { RecentFile } from '../ipc';
import { useDocsStore } from '../store';
import { DocumentIcon, OpenIcon } from './icons';
import { formatCombo } from './shortcuts';

/** 최근 파일을 몇 개까지 보여 줄지입니다. */
const MAX_RECENT = 12;

/** 경로에서 상위 폴더 부분만 떼어 냅니다. */
function parentOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index > 0 ? path.slice(0, index) : '';
}

const relativeFormat = new Intl.RelativeTimeFormat('ko', { numeric: 'auto' });

/** 열었던 시각을 "방금", "3시간 전", "어제" 처럼 표시합니다. */
function formatRelativeTime(timestamp: number, now: number = Date.now()): string {
  const seconds = Math.round((timestamp - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 60) return '방금';
  if (abs < 3600) return relativeFormat.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return relativeFormat.format(Math.round(seconds / 3600), 'hour');
  if (abs < 86400 * 30) return relativeFormat.format(Math.round(seconds / 86400), 'day');
  return new Date(timestamp).toLocaleDateString('ko');
}

/** 빈 화면입니다. */
export function EmptyState() {
  const recentFiles = useDocsStore((state) => state.recentFiles);
  const pickAndOpen = useDocsStore((state) => state.pickAndOpen);

  return (
    <div className="empty-state">
      <div className="empty-state__inner">
        <p className="empty-state__lead">PDF 파일을 열거나 창에 끌어다 놓으세요.</p>
        <button type="button" className="primary-button" onClick={() => void pickAndOpen()}>
          <OpenIcon />
          <span>PDF 열기</span>
          <kbd className="primary-button__kbd">{formatCombo('Mod+O')}</kbd>
        </button>
        {recentFiles.length > 0 ? <RecentList files={recentFiles.slice(0, MAX_RECENT)} /> : null}
      </div>
    </div>
  );
}

/** 최근 파일 목록입니다. */
function RecentList({ files }: { files: RecentFile[] }) {
  const openPath = useDocsStore((state) => state.openPath);
  return (
    <section className="recent" aria-labelledby="recent-heading">
      <h2 id="recent-heading" className="recent__heading">
        최근 파일
      </h2>
      <ul className="recent__list">
        {files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              className="recent-item"
              data-tooltip={file.path}
              onClick={() => void openPath(file.path, { initialView: file.view, fromRecent: true })}
            >
              <DocumentIcon className="recent-item__icon" />
              <span className="recent-item__name">{file.name}</span>
              <span className="recent-item__meta">
                {file.view ? `${file.view.page + 1}쪽부터 · ` : ''}
                {formatRelativeTime(file.lastOpened)}
              </span>
              <span className="recent-item__path">{parentOf(file.path)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
