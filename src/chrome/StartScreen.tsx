// 활성 탭이 없을 때(열린 문서가 없거나, 문서를 둔 채 도구 막대의 시작 화면 단추로 켰을 때)의 시작 화면입니다. 이어 읽기(가장 최근 문서), 즐겨찾기, 최근 파일을 표지와 함께 보여 줍니다.
// - 항목 전체가 여는 단추이고, 별·더 보기 단추는 그 형제입니다(단추 안에 단추를 넣지 않음).
// - 항목 사이는 Tab 으로 옮깁니다. 화살표로 옮기는 동작은 넣지 않습니다(스펙 5.4 화살표 키 원칙).
// - 뜰 때 포커스를 화면 자신(tabindex=-1)에 두어 화살표·PageDown 이 이 화면을 스크롤합니다.
// - 열린 문서를 덮고 있으면 머리줄에 돌아가는 단추를 둡니다(Esc 와 같음).
// - 별·제거로 항목이 다른 묶음으로 가거나 사라지면 포커스를 이어지는 자리로 돌려줍니다.
import { useEffect, useId, useRef, type ReactNode } from 'react';

import appIcon from '../../src-tauri/icons/128x128.png';
import type { RecentFile } from '../ipc';
import { isStartCovering, useDocsStore, useSettingsStore, type AppearanceSettings } from '../store';
import { CoverThumb } from './CoverThumb';
import { focusStartScreen, lastInputKind } from './focus-document';
import { openScan } from '../scan/bridge';
import { BackIcon, CloseIcon, ListViewIcon, MoreIcon, OpenIcon, StarIcon, ThumbnailsIcon } from './icons';
import { MenuButton, type MenuEntry } from './MenuButton';
import { formatCombo, isMacPlatform } from './shortcuts';
import { formatRelativeTime, groupRecents, longProgress, parentFolder, recentPercent, shortProgress } from './start-screen';
import { ToolButton } from './ToolButton';

type StartView = AppearanceSettings['startView'];

/** 항목의 모양입니다. 'resume' 은 이어 읽기의 가로 카드입니다. */
type EntryVariant = 'resume' | StartView;

/** 항목 안에서 포커스를 돌려줄 단추입니다. */
type EntryControl = 'open' | 'star' | 'more';

const CONTROL_SELECTORS: Record<EntryControl, string> = {
  open: '.start-entry__open',
  star: '.start-entry__star',
  more: '.menu-trigger--more',
};

/** 항목에서 할 수 있는 일입니다. */
interface EntryActions {
  open(file: RecentFile): void;
  /** 즐겨찾기를 켜고 끕니다. `from` 은 누른 단추입니다(항목이 옮겨 가면 같은 단추로 포커스를 돌려줌). */
  togglePin(file: RecentFile, from: 'star' | 'more'): void;
  /** 기록에서 지웁니다. `entry` 는 누른 항목의 요소입니다(다음 항목을 찾는 데 씀). */
  remove(file: RecentFile, entry: HTMLElement | null): void;
  reveal(file: RecentFile): void;
}

/** 시작 화면입니다. 최근 파일을 아직 읽지 않았으면 아무것도 그리지 않습니다. */
export function StartScreen() {
  const files = useDocsStore((state) => state.recentFiles);
  const ready = useDocsStore((state) => state.recentReady);
  const covering = useDocsStore(isStartCovering);
  const view = useSettingsStore((state) => state.settings.appearance.startView);
  const rootRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  // 최근 파일을 읽기 전·기록 없음·목록은 같은 자리의 div 라 요소가 이어지므로, 처음 한 번만 옮기면 됩니다.
  useEffect(() => {
    if (rootRef.current) focusStartScreen(rootRef.current);
  }, []);

  /** 이 문서의 항목들입니다(이어 읽기와 즐겨찾기에 함께 있을 수 있음). */
  const entriesOf = (path: string): HTMLElement[] =>
    [...(rootRef.current?.querySelectorAll<HTMLElement>('.start-entry') ?? [])].filter((entry) => entry.dataset.path === path);

  /**
   * 목록이 바뀌며 포커스를 잃었으면 `find` 가 고른 요소로 보냅니다. 새 목록이 그려진 뒤인 다음 화면 갱신에 판정합니다.
   * 포인터로 연 메뉴가 닫히면 WebKit 은 이때까지 숨은 메뉴 항목을 포커스 자리로 두므로, 닫힌 메뉴 안도 잃은 것으로 봅니다.
   * 누른 단추가 포커스를 받지 않는 WebKit 은 화면 자신에 포커스를 두므로 그것도 잃은 것으로 봅니다.
   * 포인터로 눌렀으면 화면이 튀지 않게 스크롤하지 않습니다.
   */
  const restoreFocus = (find: () => HTMLElement | null | undefined) => {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body && active !== rootRef.current && !active.closest('[popover]:not(:popover-open)')) return;
      find()?.focus({ preventScroll: lastInputKind() === 'pointer' });
    });
  };

  const actions: EntryActions = {
    open: (file) => void useDocsStore.getState().openPath(file.path, { initialView: file.view, fromRecent: true }),
    togglePin: (file, from) => {
      void useDocsStore
        .getState()
        .setRecentPinned(file.path, !file.pinned)
        .then(() => restoreFocus(() => entriesOf(file.path)[0]?.querySelector<HTMLElement>(CONTROL_SELECTORS[from]) ?? primaryRef.current));
    },
    remove: (file, entry) => {
      const all = [...(rootRef.current?.querySelectorAll<HTMLElement>('.start-entry') ?? [])];
      const nextPath = all.slice(entry ? all.indexOf(entry) + 1 : 0).find((item) => item.dataset.path !== file.path)?.dataset.path;
      void useDocsStore
        .getState()
        .removeRecent(file.path)
        .then(() =>
          restoreFocus(() => {
            const next = nextPath === undefined ? undefined : entriesOf(nextPath)[0];
            return next?.querySelector<HTMLElement>(CONTROL_SELECTORS.open) ?? primaryRef.current;
          }),
        );
    },
    reveal: (file) => void useDocsStore.getState().revealRecent(file.path),
  };

  const rootProps = { ref: rootRef, role: 'region', 'aria-label': '시작 화면', tabIndex: -1 } as const;
  if (!ready) return <div {...rootProps} className="start" />;

  const returnButton = covering ? (
    <button type="button" className="start__return" onClick={() => useDocsStore.getState().leaveStart()}>
      <BackIcon />
      <span>읽던 문서로 돌아가기</span>
    </button>
  ) : null;
  const openButton = (
    <button ref={primaryRef} type="button" className="primary-button" onClick={() => void useDocsStore.getState().pickAndOpen()}>
      <OpenIcon />
      <span>PDF 열기</span>
      <kbd className="primary-button__kbd">{formatCombo('Mod+O')}</kbd>
    </button>
  );

  const scanButton = (
    <button type="button" className="start__return" onClick={() => openScan(false, true)}>
      북스캔 작업…
    </button>
  );

  if (files.length === 0) {
    return (
      <div {...rootProps} className="start start--empty">
        <div className="start__welcome">
          <img width="80" height="80" src={appIcon} alt="" draggable={false} />
          <h1>mPDF</h1>
          <p className="start__lead">PDF 파일을 열거나 창에 끌어다 놓으세요.</p>
        </div>
        {openButton}
        <div className="start__scan">
          {scanButton}
          <p className="start__lead">이미지나 PDF로 책을 만듭니다.</p>
        </div>
        {returnButton}
      </div>
    );
  }

  const { resume, pinned, others } = groupRecents(files);
  return (
    <div {...rootProps} className="start">
      <div className="start__inner">
        <div className="start__head">
          {returnButton}
          {openButton}
          {scanButton}
          <p className="start__lead">PDF 파일을 창에 끌어다 놓아도 열립니다.</p>
          <ViewSwitch view={view} />
        </div>
        {resume ? (
          <Section title="이어 읽기" variant="resume">
            <Entry key={resume.path} file={resume} variant="resume" actions={actions} />
          </Section>
        ) : null}
        <FileSection title="즐겨찾기" files={pinned} view={view} actions={actions} />
        <FileSection title="최근 파일" files={others} view={view} actions={actions} />
      </div>
    </div>
  );
}

/** 격자·목록 전환 단추입니다. 고른 값은 설정에 기억합니다. */
function ViewSwitch({ view }: { view: StartView }) {
  const choose = (startView: StartView) => useSettingsStore.getState().update('appearance', { startView });
  return (
    <div className="start__views" role="group" aria-label="보기 모양">
      <ToolButton label="격자로 보기" pressed={view === 'grid'} onClick={() => choose('grid')}>
        <ThumbnailsIcon />
      </ToolButton>
      <ToolButton label="목록으로 보기" pressed={view === 'list'} onClick={() => choose('list')}>
        <ListViewIcon />
      </ToolButton>
    </div>
  );
}

/** 제목이 붙은 묶음입니다. */
function Section({ title, variant, children }: { title: string; variant: EntryVariant; children: ReactNode }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="start__heading">
        {title}
      </h2>
      <ul className={`start-list start-list--${variant}`}>{children}</ul>
    </section>
  );
}

/** 파일 여럿을 고른 모양으로 보이는 묶음입니다. 비어 있으면 제목째 그리지 않습니다. */
function FileSection({ title, files, view, actions }: { title: string; files: RecentFile[]; view: StartView; actions: EntryActions }) {
  if (files.length === 0) return null;
  return (
    <Section title={title} variant={view}>
      {files.map((file) => (
        <Entry key={file.path} file={file} variant={view} actions={actions} />
      ))}
    </Section>
  );
}

/** 항목 하나입니다. 여는 단추와, 그 옆(격자는 표지 위)의 별·더 보기 단추로 이루어집니다. */
function Entry({ file, variant, actions }: { file: RecentFile; variant: EntryVariant; actions: EntryActions }) {
  const entryRef = useRef<HTMLLIElement>(null);
  const entries: MenuEntry[] = [
    {
      kind: 'item',
      id: 'pin',
      label: file.pinned ? '즐겨찾기 해제' : '즐겨찾기에 추가',
      icon: <StarIcon filled={file.pinned} />,
      onSelect: () => actions.togglePin(file, 'more'),
    },
    {
      kind: 'item',
      id: 'reveal',
      label: isMacPlatform() ? 'Finder에서 보기' : '파일 탐색기에서 보기',
      icon: <OpenIcon />,
      onSelect: () => actions.reveal(file),
    },
    { kind: 'separator', id: 'sep' },
    { kind: 'item', id: 'remove', label: '목록에서 제거', icon: <CloseIcon />, onSelect: () => actions.remove(file, entryRef.current) },
  ];
  // 글 조각이 붙어 읽히지 않도록 이름을 직접 정합니다(보이는 글과 같은 순서).
  const progress = variant === 'resume' ? longProgress(file) : shortProgress(file);
  const openLabel = [file.name, progress, formatRelativeTime(file.lastOpened)].filter(Boolean).join(', ');
  return (
    <li ref={entryRef} className={`start-entry start-entry--${variant}`} data-path={file.path}>
      <button type="button" className="start-entry__open" aria-label={openLabel} data-tooltip={file.path} onClick={() => actions.open(file)}>
        <CoverThumb file={file} />
        <EntryText file={file} variant={variant} />
      </button>
      <div className="start-entry__actions">
        <ToolButton
          label={`${file.name} 즐겨찾기`}
          tooltip={file.pinned ? '즐겨찾기 해제' : '즐겨찾기에 추가'}
          pressed={file.pinned}
          className="start-entry__star"
          onClick={() => actions.togglePin(file, 'star')}
        >
          <StarIcon filled={file.pinned} />
        </ToolButton>
        <MenuButton label={`${file.name} 더 보기`} tooltip="더 보기" icon={<MoreIcon />} entries={entries} className="menu-trigger--more" />
      </div>
    </li>
  );
}

/** 항목의 글입니다. 모양마다 보이는 것과 자리가 다릅니다. */
function EntryText({ file, variant }: { file: RecentFile; variant: EntryVariant }) {
  const time = formatRelativeTime(file.lastOpened);
  const folder = parentFolder(file.path);
  if (variant === 'grid') {
    return (
      <>
        <ProgressBar file={file} />
        <span className="start-entry__name">{file.name}</span>
        <span className="start-entry__meta">{[shortProgress(file), time].filter(Boolean).join(' · ')}</span>
      </>
    );
  }
  if (variant === 'list') {
    return (
      <>
        <span className="start-entry__name">{file.name}</span>
        <span className="start-entry__progress">{shortProgress(file)}</span>
        <span className="start-entry__time">{time}</span>
        <span className="start-entry__folder">{folder}</span>
      </>
    );
  }
  const progress = longProgress(file);
  return (
    <span className="start-entry__body">
      <span className="start-entry__name">{file.name}</span>
      {progress ? <span className="start-entry__progress">{progress}</span> : null}
      <ProgressBar file={file} />
      <span className="start-entry__meta">{[time, folder].filter(Boolean).join(' · ')}</span>
    </span>
  );
}

/** 얇은 진행률 띠입니다. 쪽 수와 읽던 자리를 아는 기록만 채우고, 격자에서는 모르는 카드도 같은 높이를 비워 줄을 맞춥니다. */
function ProgressBar({ file }: { file: RecentFile }) {
  const percent = recentPercent(file);
  return (
    <span className="start-progress" data-known={percent !== null || undefined} aria-hidden="true">
      {percent === null ? null : <span className="start-progress__fill" style={{ inlineSize: `${percent}%` }} />}
    </span>
  );
}
