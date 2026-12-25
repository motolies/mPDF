// 사용자에게 보이는 알림입니다. 화면 아래쪽에 쌓입니다. 오류는 닫기 전까지 남고,
// 안내(`tone: 'info'`, 예: '글자 6자를 복사했습니다.')는 경고 모양 없이 잠깐 떴다가 저절로 사라집니다.
// 머리 줄은 하던 일(예: '파일을 열 수 없습니다: a.pdf'), 본문은 오류 종류에 맞춘 원인과 할 일입니다.
// 원문(개발자용 메시지)은 '자세히'를 열었을 때만 보이고, 맞는 행동이 있으면 단추를 붙입니다(예: 다른 이름으로 저장…).
import { useDocsStore, type Notice } from '../store';
import { runCommand } from './commands';
import { describeError, type ErrorText } from './error-messages';
import { CloseIcon, WarningIcon } from './icons';

/** 알림의 사용자 문구입니다. 원인(오류 종류)이 없는 알림이면 null 입니다. */
export function noticeText(notice: Pick<Notice, 'code' | 'situation'>): ErrorText | null {
  return notice.code ? describeError(notice.code, notice.situation ?? 'general') : null;
}

/** 알림 목록입니다. 알림이 없으면 빈 영역만 둡니다(새 알림을 바로 낭독하도록). */
export function Notices() {
  const notices = useDocsStore((state) => state.notices);

  return (
    <div className="notices" aria-label="알림">
      {notices.map((notice) => (
        <NoticeItem key={notice.id} notice={notice} />
      ))}
    </div>
  );
}

/** 알림 한 건입니다. */
function NoticeItem({ notice }: { notice: Notice }) {
  const dismiss = useDocsStore((state) => state.dismissNotice);
  // 행동 단추는 그 탭이 아직 열려 있을 때만 보입니다.
  const tabOpen = useDocsStore((state) => notice.tabId !== undefined && state.tabs.some((tab) => tab.id === notice.tabId));
  const text = noticeText(notice);
  const body = text ? [text.title, text.hint].filter(Boolean).join(' ') : '';
  const saveAs = text?.action === 'save-as' && tabOpen;
  const info = notice.tone === 'info';

  /** 알림의 탭으로 옮긴 뒤 다른 이름으로 저장을 엽니다. */
  const runSaveAs = () => {
    const docs = useDocsStore.getState();
    if (notice.tabId) docs.activateTab(notice.tabId);
    docs.dismissNotice(notice.id);
    runCommand('save-as', 'ui');
  };

  return (
    <div className="notice" role={info ? 'status' : 'alert'} data-tone={info ? 'info' : undefined}>
      {info ? null : <WarningIcon className="notice__icon" />}
      <div className="notice__body">
        <p className="notice__message">{notice.message}</p>
        {body ? <p className="notice__hint">{body}</p> : null}
        {saveAs || notice.detail ? (
          <div className="notice__footer">
            {saveAs ? (
              <button type="button" className="dialog-button notice__action" onClick={runSaveAs}>
                다른 이름으로 저장…
              </button>
            ) : null}
            {notice.detail ? (
              <details className="notice__details">
                <summary className="notice__summary">자세히</summary>
                <p className="notice__detail">{notice.detail}</p>
              </details>
            ) : null}
          </div>
        ) : null}
      </div>
      <button type="button" className="tool-button notice__close" aria-label="알림 닫기" data-tooltip="닫기" onClick={() => dismiss(notice.id)}>
        <CloseIcon />
      </button>
    </div>
  );
}
