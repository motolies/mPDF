// 인앱 업데이트 배지입니다. 새 버전을 받아 두었으면 다시 시작하는 단추를, 직접 설치해야 하면 그 안내를 도구 막대 끝에 보입니다.
// 그 밖의 상태(확인 중·최신·실패)는 읽기를 방해하지 않도록 보이지 않습니다. 직접 확인한 결과는 알림이 맡습니다.
import { useUpdateStore } from '../store';

/** 툴팁에 넣을 변경 안내의 최대 줄 수입니다. */
const MAX_NOTE_LINES = 10;
/** 툴팁에 넣을 변경 안내의 최대 글자 수입니다. */
const MAX_NOTE_CHARS = 400;

const READY_HINT = '새 버전을 받아 두었습니다. 누르면 저장할지 확인한 뒤 앱을 다시 시작합니다. 앱을 종료해도 적용됩니다.';
const BLOCKED_HINT = '앱이 있는 폴더에 쓸 수 없어 스스로 업데이트하지 못합니다. 새 버전을 내려받아 직접 설치해 주세요.';

/** 변경 안내를 툴팁 글자로 줄입니다. 길면 앞부분만 남겨 화면을 덮지 않게 하고, 비어 있으면 기본 설명을 씁니다. */
export function releaseNotesTooltip(notes: string): string {
  const text = notes.trim();
  if (!text) return READY_HINT;
  const short = text.split('\n').slice(0, MAX_NOTE_LINES).join('\n').slice(0, MAX_NOTE_CHARS).trimEnd();
  return short.length < text.length ? `${short}…` : short;
}

/** 업데이트 배지입니다. 나타날 때 읽히도록 `role="status"` 로 감싸고, 단추의 뜻은 그대로 둡니다. */
export function UpdateBadge() {
  const status = useUpdateStore((state) => state.info?.status);
  const restart = useUpdateStore((state) => state.restart);

  if (status?.type === 'ready') {
    return (
      <span role="status" className="update-status">
        <button
          type="button"
          className="update-status__pill update-status__pill--action"
          data-tooltip={releaseNotesTooltip(status.notes)}
          tabIndex={-1}
          onClick={() => void restart()}
        >
          다시 시작하면 {status.version}
        </button>
      </span>
    );
  }
  if (status?.type === 'blocked') {
    return (
      <span role="status" className="update-status">
        <span className="update-status__pill" data-tooltip={BLOCKED_HINT} data-toolbar-item tabIndex={-1}>
          {status.version} 직접 설치 필요
          <span className="visually-hidden">. {BLOCKED_HINT}</span>
        </span>
      </span>
    );
  }
  return null;
}
