// 설정 대화상자입니다(Cmd+, · 메뉴 'settings' · 도구 막대 더보기 메뉴).
// 왼쪽 세로 탭(보기 / 화면 / 주석 / 저장 공간 / 업데이트)과 오른쪽 내용으로 나눕니다. 값은 바꾸는 즉시 적용·기억하고,
// 보기·화면·주석 묶음에는 '기본값으로 되돌리기' 가 있습니다. 모달은 `showModal()` 로 열어 포커스 가두기·Esc 닫기를 브라우저에 맡깁니다.
// 보기 방식·두 쪽 보기의 첫 쪽·여백 잘라 보기는 기본값이고, 책마다 따로 바꾼 값이 있으면 그것이 우선합니다.
// 내용 칸이 넘치면 위·아래 가장자리에 그림자를 보여 더 있음을 알립니다(chrome.css 의 .settings-panel).
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { getBackend, toIpcError, type AnnotKind, type AnnotStyle, type UpdateInfo } from '../ipc';
import type { PaperTone, TurnSensitivity } from '../viewer/contract';
import {
  ALL_KINDS,
  TOOLTIP_DELAY_RANGE,
  announceSharedChange,
  useAnnotStore,
  useDocsStore,
  useSettingsStore,
  useUiStore,
  useUpdateStore,
  type AnnotationSettings,
  type AppearanceSettings,
  type ThemeSetting,
  type ViewSettings,
} from '../store';
import { KIND_LABELS } from './annot-meta';
import { runCommand } from './commands';
import { askConfirm } from './dialogs';
import { describeError } from './error-messages';
import { nextIndexForKey } from './roving';
import { defaultStyleFor, resetToolStyles } from './settings-sync';
import { setTheme } from './theme';
import { LAYOUT_LABELS, LAYOUT_MODES, resetViewSettings, setDefaultLayoutMode } from './view-commands';

type SectionId = 'view' | 'appearance' | 'annotation' | 'storage' | 'update';

const SECTIONS: ReadonlyArray<{ id: SectionId; label: string }> = [
  { id: 'view', label: '보기' },
  { id: 'appearance', label: '화면' },
  { id: 'annotation', label: '주석' },
  { id: 'storage', label: '저장 공간' },
  { id: 'update', label: '업데이트' },
];

/** 기본 도구 선택지입니다. 읽기(손)와 주석 편집(선택) 중 하나입니다. */
const DEFAULT_TOOL_CHOICES: ReadonlyArray<{ value: AnnotationSettings['defaultTool']; label: string }> = [
  { value: 'hand', label: '손(읽기)' },
  { value: 'select', label: '선택(주석 편집)' },
];

/** 두 쪽 보기의 첫 쪽 선택지입니다('alone' 이면 표지를 오른쪽에 따로). */
type CoverChoice = 'alone' | 'paired';
const COVER_CHOICES: ReadonlyArray<{ value: CoverChoice; label: string }> = [
  { value: 'alone', label: '표지로 오른쪽에 따로' },
  { value: 'paired', label: '1·2쪽을 나란히' },
];

/** 탭 줄 선택지입니다. */
const TAB_BAR_CHOICES: ReadonlyArray<{ value: AppearanceSettings['tabBar']; label: string }> = [
  { value: 'auto', label: '탭이 둘 이상일 때만 보이기' },
  { value: 'always', label: '항상 보이기' },
];

/** 사이드바 여는 방식 선택지입니다. */
const SIDEBAR_MODE_CHOICES: ReadonlyArray<{ value: AppearanceSettings['sidebarMode']; label: string }> = [
  { value: 'auto', label: '자동(창이 좁으면 겹쳐 띄움)' },
  { value: 'docked', label: '문서 옆에 붙이기' },
  { value: 'overlay', label: '문서 위에 겹쳐 띄우기' },
];

/** 사이드바 기본 패널 선택지입니다(사이드바 패널 id 와 같음). */
const SIDEBAR_PANEL_CHOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'thumbnails', label: '썸네일' },
  { value: 'outline', label: '목차' },
  { value: 'bookmarks', label: '책갈피' },
  { value: 'annotations', label: '주석' },
  { value: 'search', label: '검색 결과' },
];

/** 바이트 수를 읽기 쉬운 글자로 바꿉니다. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * 실패 문구를 만듭니다. 오류 종류를 알면(권한·디스크 공간 등) 그 설명을 덧붙이고, 모르면 머리 문구만 씁니다.
 * 원문 오류(내부 문자열)는 넣지 않습니다.
 */
export function failureText(head: string, error: unknown): string {
  const { title, hint } = describeError(toIpcError(error).code, 'general');
  return [head, title, hint].filter(Boolean).join(' ');
}

/** 툴팁 지연을 초 단위 글자로 바꿉니다. */
export function formatDelay(ms: number): string {
  return ms === 0 ? '바로' : `${(ms / 1000).toFixed(1)}초`;
}

/**
 * 업데이트 구획의 상태 글자입니다. 설정 창(모달) 뒤의 알림은 누를 수 없으므로 확인 결과를 여기에도 보입니다.
 * 실패의 원문은 넣지 않습니다(알림의 '자세히'에서 봄).
 */
export function updateStatusText(info: UpdateInfo | null, checking: boolean): string {
  if (!info) return '업데이트 상태를 아직 읽지 못했습니다.';
  const { status } = info;
  if (status.type === 'disabled') return '이 빌드는 스스로 업데이트하지 않습니다.';
  if (checking) return '확인하는 중입니다. 새 버전이 있으면 받아 둡니다.';
  switch (status.type) {
    case 'idle':
      return '';
    case 'checking':
      return '확인하는 중입니다.';
    case 'downloading':
      return `${status.version} 버전을 받는 중입니다.`;
    case 'ready':
      return `${status.version} 버전을 받아 두었습니다. 앱을 다시 시작하거나 종료하면 적용됩니다.`;
    case 'blocked':
      return `${status.version} 버전이 있지만 앱이 있는 폴더에 쓸 수 없습니다. 새 버전을 직접 설치해 주세요.`;
    case 'failed':
      return status.message;
  }
}

/** 설정 대화상자 자리입니다. 열려 있을 때만 그립니다. */
export function SettingsDialog() {
  const open = useUiStore((state) => state.settingsOpen);
  return open ? <SettingsDialogBody /> : null;
}

/** 설정 대화상자 본문입니다. */
function SettingsDialogBody() {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const baseId = useId();
  const [section, setSection] = useState<SectionId>('view');
  const tabRefs = useRef(new Map<SectionId, HTMLButtonElement>());

  // 정리 단계에서 close() 를 부르지 않습니다(StrictMode 이중 실행 때 바로 닫힘). 요소가 빠지면 최상위 층에서 내려갑니다.
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
      tabRefs.current.get('view')?.focus();
    }
  }, []);

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = SECTIONS.findIndex((item) => item.id === section);
    const next = nextIndexForKey(event.key, index, SECTIONS.length, 'vertical');
    if (next === null) return;
    event.preventDefault();
    const target = SECTIONS[next];
    if (!target) return;
    setSection(target.id);
    tabRefs.current.get(target.id)?.focus();
  };

  return (
    <dialog
      ref={ref}
      className="settings-dialog"
      aria-labelledby={titleId}
      onClose={() => useUiStore.getState().setSettingsOpen(false)}
    >
      <header className="settings-dialog__header">
        <h1 id={titleId} className="settings-dialog__title">
          설정
        </h1>
      </header>
      <div className="settings-dialog__layout">
        <div role="tablist" aria-orientation="vertical" aria-label="설정 묶음" className="settings-tabs" onKeyDown={onTabKeyDown}>
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              ref={(node) => {
                if (node) tabRefs.current.set(item.id, node);
                else tabRefs.current.delete(item.id);
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${item.id}`}
              aria-selected={section === item.id}
              aria-controls={`${baseId}-panel`}
              tabIndex={section === item.id ? 0 : -1}
              className="settings-tabs__tab"
              onClick={() => setSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div
          key={section}
          role="tabpanel"
          id={`${baseId}-panel`}
          aria-labelledby={`${baseId}-tab-${section}`}
          className="settings-panel"
        >
          {section === 'view' ? <ViewSection /> : null}
          {section === 'appearance' ? <AppearanceSection /> : null}
          {section === 'annotation' ? <AnnotationSection /> : null}
          {section === 'storage' ? <StorageSection /> : null}
          {section === 'update' ? <UpdateSection /> : null}
        </div>
      </div>
      <form method="dialog" className="settings-dialog__actions">
        <button className="dialog-button dialog-button--primary" value="close">
          닫기
        </button>
      </form>
    </dialog>
  );
}

// ----- 보기 -----

/** 보기 묶음입니다. */
function ViewSection() {
  const view = useSettingsStore((state) => state.settings.view);
  const update = (patch: Partial<ViewSettings>) => useSettingsStore.getState().update('view', patch);
  return (
    <SettingsGroup title="보기" onReset={resetViewSettings}>
      <div>
        <h2>문서 기본값</h2>
        <p className="settings-field__hint">문서별로 저장한 보기 방식과 배율, 여백 설정이 우선합니다.</p>
      </div>
      {/* 기본값을 바꾸면 따로 바꾼 적 없는 열린 문서가 따라가고, 배율 규칙(연속은 폭 맞춤, 한 쪽·두 쪽은 쪽 맞춤)도 함께 적용합니다. */}
      <ChoiceField
        legend="보기 방식"
        value={view.layoutMode}
        choices={LAYOUT_MODES.map((mode) => ({ value: mode, label: LAYOUT_LABELS[mode] }))}
        onChange={setDefaultLayoutMode}
      />
      <ChoiceField<CoverChoice>
        legend="두 쪽 보기의 첫 쪽"
        value={view.spreadCoverAlone ? 'alone' : 'paired'}
        choices={COVER_CHOICES}
        onChange={(choice) => update({ spreadCoverAlone: choice === 'alone' })}
      />
      {/* 기본값을 바꾸면 따로 바꾼 적 없는 열린 문서도 따라 켜지거나 꺼집니다(doc-view 스토어가 설정을 구독). */}
      <CheckField
        label="여백 잘라 보기"
        hint="새로 여는 문서에 적용합니다."
        checked={view.cropMargins}
        onChange={(cropMargins) => update({ cropMargins })}
      />
      <SelectField
        label="처음 열 때 배율"
        value={view.zoomMode}
        choices={[
          { value: 'fit-width', label: '폭 맞춤' },
          { value: 'fit-page', label: '쪽 맞춤' },
        ]}
        onChange={(zoomMode) => update({ zoomMode })}
      />
      <ChoiceField
        legend="문서를 열 때"
        value={view.openAt}
        choices={[
          { value: 'last', label: '마지막으로 읽던 곳' },
          { value: 'first', label: '항상 첫 쪽' },
        ]}
        onChange={(openAt) => update({ openAt })}
      />
      <h2>읽기 환경</h2>
      <PaperToneField />
      <SelectField<TurnSensitivity>
        label="넘김 민감도"
        hint="한 쪽·두 쪽 보기에서 휠·트랙패드로 쪽을 넘기는 감도입니다."
        value={view.turnSensitivity}
        choices={[
          { value: 'low', label: '낮음' },
          { value: 'normal', label: '보통' },
          { value: 'high', label: '높음' },
        ]}
        onChange={(turnSensitivity) => update({ turnSensitivity })}
      />
      <CheckField
        label="쪽을 넘길 때 미끄러지는 전환"
        hint="동작 줄이기 설정이 켜져 있으면 전환하지 않습니다."
        checked={view.pageTurnAnimation}
        onChange={(pageTurnAnimation) => update({ pageTurnAnimation })}
      />
      <CheckField
        label="확대를 멈추면 맞춤 배율에 붙이기"
        checked={view.snapToFit}
        onChange={(snapToFit) => update({ snapToFit })}
      />
    </SettingsGroup>
  );
}

// ----- 화면 -----

/** 보기와 화면 양쪽에서 동일한 종이색을 읽고 저장합니다. */
function PaperToneField() {
  const value = useSettingsStore((state) => state.settings.view.paperTone);
  return (
    <SelectField<PaperTone>
      label="종이색"
      hint="화면에서만 바뀌며 원본 PDF에는 영향을 주지 않습니다."
      value={value}
      choices={[
        { value: 'none', label: '원래 색' },
        { value: 'sepia', label: '세피아' },
        { value: 'night', label: '야간(어둡게)' },
      ]}
      onChange={(paperTone) => useSettingsStore.getState().update('view', { paperTone })}
    />
  );
}

/** 화면 묶음입니다. */
function AppearanceSection() {
  const appearance = useSettingsStore((state) => state.settings.appearance);
  const update = useSettingsStore((state) => state.update);
  return (
    <SettingsGroup title="화면" resetHint="종이색은 보기 설정을 되돌릴 때 초기화됩니다." onReset={() => useSettingsStore.getState().reset('appearance')}>
      <h2>색상</h2>
      <ChoiceField<ThemeSetting>
        legend="테마"
        value={appearance.theme}
        choices={[
          { value: 'system', label: '시스템 설정 따르기' },
          { value: 'light', label: '밝게' },
          { value: 'dark', label: '어둡게' },
        ]}
        onChange={setTheme}
      />
      <PaperToneField />
      <h2>도구와 진행률</h2>
      <CheckField
        label="툴팁 보이기"
        checked={appearance.tooltips}
        onChange={(tooltips) => update('appearance', { tooltips })}
      />
      <RangeField
        label="툴팁이 뜨기까지"
        value={appearance.tooltipDelayMs}
        min={TOOLTIP_DELAY_RANGE.min}
        max={TOOLTIP_DELAY_RANGE.max}
        step={100}
        disabled={!appearance.tooltips}
        format={formatDelay}
        onChange={(tooltipDelayMs) => update('appearance', { tooltipDelayMs })}
      />
      <CheckField
        label="읽기 진행률 보이기"
        hint="문서 아래에 현재 쪽과 전체 쪽, 백분율을 보입니다."
        checked={appearance.showProgress}
        onChange={(showProgress) => update('appearance', { showProgress })}
      />
      <h2>탭과 사이드바</h2>
      <ChoiceField<AppearanceSettings['tabBar']>
        legend="탭 줄"
        hint="탭 줄이 없을 때는 문서 이름과 저장 안 됨 표시가 창 제목에 보입니다."
        value={appearance.tabBar}
        choices={TAB_BAR_CHOICES}
        onChange={(tabBar) => update('appearance', { tabBar })}
      />
      <ChoiceField<AppearanceSettings['sidebarMode']>
        legend="사이드바 여는 방식"
        hint="겹쳐 띄운 사이드바는 문서를 누르거나 Esc를 누르면 닫힙니다."
        value={appearance.sidebarMode}
        choices={SIDEBAR_MODE_CHOICES}
        onChange={(sidebarMode) => update('appearance', { sidebarMode })}
      />
      <CheckField
        label="사이드바 열어 두기"
        hint="문서 옆에 붙인 사이드바를 앱을 켤 때 열어 둘지입니다."
        checked={appearance.sidebarOpen}
        onChange={(sidebarOpen) => update('appearance', { sidebarOpen })}
      />
      <SelectField
        label="사이드바 패널"
        value={SIDEBAR_PANEL_CHOICES.some((choice) => choice.value === appearance.sidebarPanel) ? appearance.sidebarPanel : 'thumbnails'}
        choices={SIDEBAR_PANEL_CHOICES}
        onChange={(sidebarPanel) => update('appearance', { sidebarPanel })}
      />
    </SettingsGroup>
  );
}

// ----- 주석 -----

/** 주석 묶음입니다. */
function AnnotationSection() {
  const annotation = useSettingsStore((state) => state.settings.annotation);
  const update = useSettingsStore((state) => state.update);
  const [status, setStatus] = useState('');
  const stylesLabelId = useId();
  return (
    <SettingsGroup title="주석" onReset={() => useSettingsStore.getState().reset('annotation')}>
      <h2>도구와 저장</h2>
      <ChoiceField<AnnotationSettings['defaultTool']>
        legend="기본 도구"
        hint="주석을 만든 뒤와 Esc를 눌렀을 때 이 도구로 돌아갑니다."
        value={annotation.defaultTool}
        choices={DEFAULT_TOOL_CHOICES}
        onChange={(defaultTool) => update('annotation', { defaultTool })}
      />
      <CheckField
        label="도구 유지"
        hint="주석을 만든 뒤에도 같은 도구를 계속 씁니다. 끄면 한 번 쓰고 기본 도구로 돌아갑니다."
        checked={annotation.keepTool}
        onChange={(keepTool) => update('annotation', { keepTool })}
      />
      <CheckField
        label="닫기 전에 저장할지 묻기"
        hint="끄면 저장하지 않은 주석·책갈피 변경이 있을 때 묻지 않고 저장한 뒤 닫습니다."
        checked={annotation.confirmOnClose}
        onChange={(confirmOnClose) => update('annotation', { confirmOnClose })}
      />
      <h2>주석 모양</h2>
      <div className="settings-field settings-styles" role="group" aria-labelledby={stylesLabelId}>
        <span id={stylesLabelId} className="settings-field__label">
          종류별 기본 색
        </span>
        <p className="settings-field__hint">
          바꾸면 다음에 만드는 주석부터 그 색을 씁니다. ‘지금 모양으로’는 마지막에 쓴 색·굵기·불투명도를 기본으로 삼습니다.
        </p>
        <ul className="settings-styles__list">
          {ALL_KINDS.map((kind) => (
            <StyleRow key={kind} kind={kind} customized={annotation.defaultStyles[kind] !== undefined} />
          ))}
        </ul>
        <div className="settings-field__row">
          <button
            type="button"
            className="dialog-button"
            onClick={() => {
              resetToolStyles();
              setStatus('모든 도구의 모양을 기본 모양으로 되돌렸습니다.');
            }}
          >
            도구 모양을 기본 모양으로 되돌리기
          </button>
          <span role="status" className="settings-field__status">
            {status}
          </span>
        </div>
      </div>
    </SettingsGroup>
  );
}

/** 한 종류의 기본 색 줄입니다. */
function StyleRow({ kind, customized }: { kind: AnnotKind; customized: boolean }) {
  const colorId = useId();
  const style = useSettingsStore((state) => state.settings.annotation.defaultStyles[kind]) ?? defaultStyleFor(kind);
  const label = KIND_LABELS[kind];

  /** 기본 모양을 바꾸고 지금 도구 모양에도 바로 적용합니다. */
  const setDefault = (next: AnnotStyle | undefined) => {
    const settings = useSettingsStore.getState();
    const defaultStyles = { ...settings.settings.annotation.defaultStyles };
    if (next) defaultStyles[kind] = next;
    else delete defaultStyles[kind];
    settings.update('annotation', { defaultStyles });
    useAnnotStore.getState().setStyle(kind, defaultStyleFor(kind));
  };

  return (
    <li className="settings-styles__row">
      <label htmlFor={colorId} className="settings-styles__name">
        {label}
      </label>
      <input
        id={colorId}
        type="color"
        className="settings-styles__color"
        value={style.color}
        onChange={(event) => setDefault({ ...style, color: event.currentTarget.value.toLowerCase() })}
      />
      <button
        type="button"
        className="settings-link-button"
        aria-label={`${label}: 지금 모양을 기본으로`}
        onClick={() => setDefault({ ...useAnnotStore.getState().styles[kind] })}
      >
        지금 모양으로
      </button>
      <button
        type="button"
        className="settings-link-button"
        aria-label={`${label}: 앱 기본값으로`}
        aria-disabled={!customized || undefined}
        onClick={customized ? () => setDefault(undefined) : undefined}
      >
        앱 기본값
      </button>
    </li>
  );
}

// ----- 저장 공간 -----

/** 저장 공간 묶음입니다. 썸네일 캐시 크기와 비우기, 최근 파일 기록 지우기. */
function StorageSection() {
  const [cacheBytes, setCacheBytes] = useState<number | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const recentCount = useDocsStore((state) => state.recentFiles.filter((file) => !file.pinned).length);

  useEffect(() => {
    let alive = true;
    getBackend()
      .cacheInfo()
      .then(
        (info) => {
          if (alive) setCacheBytes(info.thumbnailBytes);
        },
        (error: unknown) => {
          if (alive) setStatus(failureText('캐시 크기를 읽지 못했습니다.', error));
        },
      );
    return () => {
      alive = false;
    };
  }, []);

  /** 썸네일 캐시를 비웁니다. */
  const clearCache = async () => {
    setBusy(true);
    try {
      const freed = await getBackend().clearThumbnailCache();
      setCacheBytes(0);
      setStatus(`썸네일 캐시 ${formatBytes(freed)}를 비웠습니다.`);
    } catch (error) {
      setStatus(failureText('썸네일 캐시를 비우지 못했습니다.', error));
    } finally {
      setBusy(false);
    }
  };

  /** 확인을 받은 뒤 최근 파일 기록을 지웁니다. */
  const clearRecent = async () => {
    const confirmed = await askConfirm({
      title: '최근 파일 기록을 지울까요?',
      message: '최근 파일 목록과 이 컴퓨터에 기억한 읽던 위치가 지워집니다. 즐겨찾기는 남습니다. 책갈피와 파일도 그대로입니다.',
      confirmLabel: '기록 지우기',
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      await getBackend().clearRecent();
      announceSharedChange('recents');
      await useDocsStore.getState().loadRecent();
      setStatus('최근 파일 기록을 지웠습니다.');
    } catch (error) {
      setStatus(failureText('최근 파일 기록을 지우지 못했습니다.', error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-group" aria-label="저장 공간">
      <dl className="settings-storage">
        <div className="settings-storage__row">
          <dt>썸네일 캐시</dt>
          <dd>{cacheBytes === null ? '확인하는 중…' : formatBytes(cacheBytes)}</dd>
          <dd>
            <button
              type="button"
              className="dialog-button"
              aria-disabled={busy || cacheBytes === 0 || undefined}
              onClick={busy || cacheBytes === 0 ? undefined : () => void clearCache()}
            >
              비우기
            </button>
          </dd>
        </div>
        <div className="settings-storage__row">
          <dt>최근 파일 기록</dt>
          <dd>{recentCount === 0 ? '없음' : `문서 ${recentCount}개`}</dd>
          <dd>
            <button
              type="button"
              className="dialog-button dialog-button--danger"
              aria-disabled={busy || recentCount === 0 || undefined}
              onClick={busy || recentCount === 0 ? undefined : () => void clearRecent()}
            >
              기록 지우기…
            </button>
          </dd>
        </div>
      </dl>
      <p className="settings-field__hint">썸네일 캐시는 비워도 문서를 다시 볼 때 새로 만듭니다.</p>
      <p role="status" className="settings-field__status">
        {status}
      </p>
    </section>
  );
}

// ----- 업데이트 -----

/** 업데이트 묶음입니다. 지금 버전과 지금 확인하기, 자동 확인 켜고 끄기. 스스로 업데이트하지 않는 빌드면 조작을 끕니다. */
export function UpdateSection() {
  const info = useUpdateStore((state) => state.info);
  const checking = useUpdateStore((state) => state.checking);
  const [checked, setChecked] = useState(false);
  const [saveError, setSaveError] = useState('');
  const disabled = info === null || info.status.type === 'disabled';

  // 자동 확인은 화면에 보이지 않게 돌므로, 열 때 지금 상태를 다시 읽습니다.
  useEffect(() => {
    void useUpdateStore.getState().load();
  }, []);

  /** 자동 확인 설정을 저장합니다. */
  const saveAutoCheck = async (enabled: boolean) => {
    try {
      await useUpdateStore.getState().setAutoCheck(enabled);
      setSaveError('');
    } catch (error) {
      setSaveError(failureText('업데이트 설정을 저장하지 못했습니다.', error));
    }
  };

  /** 앱 메뉴와 같은 명령으로 지금 확인합니다. */
  const checkNow = () => {
    setSaveError('');
    setChecked(true);
    runCommand('check-update', 'ui');
  };

  const upToDate = checked && !checking && info?.status.type === 'idle';
  return (
    <section className="settings-group" aria-label="업데이트">
      <dl className="settings-storage">
        <div className="settings-storage__row">
          <dt>지금 버전</dt>
          <dd>{info?.currentVersion ?? '확인하는 중…'}</dd>
          <dd>
            <button
              type="button"
              className="dialog-button"
              aria-disabled={disabled || checking || undefined}
              onClick={disabled || checking ? undefined : checkNow}
            >
              지금 확인
            </button>
          </dd>
        </div>
      </dl>
      <CheckField
        label="업데이트 자동 확인"
        hint="앱을 켠 뒤와 6시간마다 새 버전을 확인해 받아 둡니다. 앱을 다시 시작하거나 종료할 때 적용됩니다."
        checked={info?.autoCheck ?? false}
        disabled={disabled}
        onChange={(enabled) => void saveAutoCheck(enabled)}
      />
      <p role="status" className="settings-field__status">
        {saveError || (upToDate ? '최신 버전입니다.' : updateStatusText(info, checking))}
      </p>
    </section>
  );
}

// ----- 공용 항목 -----

/** 설정 묶음 틀입니다. 아래에 '기본값으로 되돌리기' 단추가 붙습니다. */
function SettingsGroup({ title, onReset, resetHint, children }: { title: string; onReset: () => void; resetHint?: string; children: ReactNode }) {
  return (
    <section className="settings-group" aria-label={title}>
      {children}
      <div className="settings-group__footer">
        {resetHint ? <p className="settings-field__hint">{resetHint}</p> : null}
        <button type="button" className="dialog-button" onClick={onReset}>
          {title} 설정을 기본값으로 되돌리기
        </button>
      </div>
    </section>
  );
}

/** 켜고 끄는 항목입니다. */
function CheckField({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  const id = useId();
  const hintId = useId();
  return (
    <div className="settings-field settings-field--check">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-describedby={hint ? hintId : undefined}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <label htmlFor={id} className="settings-field__label">
        {label}
      </label>
      {hint ? (
        <p id={hintId} className="settings-field__hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * 하나 고르기(라디오) 항목입니다. `hint` 를 주면 묶음 아래에 한 줄 설명을 붙이고 묶음 설명으로 읽힙니다.
 * legend 는 격자 항목이 아니라 `gap` 이 듣지 않으므로, fieldset 대신 역할과 이름을 붙인 묶음을 씁니다(다른 항목과 간격을 맞춤).
 */
function ChoiceField<T extends string>({
  legend,
  hint,
  value,
  choices,
  onChange,
}: {
  legend: string;
  hint?: string;
  value: T;
  choices: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  const name = useId();
  const legendId = useId();
  const hintId = useId();
  return (
    <div className="settings-field" role="radiogroup" aria-labelledby={legendId} aria-describedby={hint ? hintId : undefined}>
      <span id={legendId} className="settings-field__label">
        {legend}
      </span>
      {hint ? (
        <p id={hintId} className="settings-field__hint">
          {hint}
        </p>
      ) : null}
      <div className="settings-field__choices">
        {choices.map((choice) => (
          <label key={choice.value} className="settings-choice">
            <input
              type="radio"
              name={name}
              value={choice.value}
              checked={value === choice.value}
              onChange={() => onChange(choice.value)}
            />
            {choice.label}
          </label>
        ))}
      </div>
    </div>
  );
}

/** 목록에서 고르기 항목입니다. */
function SelectField<T extends string>({
  label,
  hint,
  value,
  choices,
  onChange,
}: {
  label: string;
  hint?: string;
  value: T;
  choices: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  const id = useId();
  const hintId = useId();
  return (
    <div className="settings-field settings-field--inline">
      <label htmlFor={id} className="settings-field__label">
        {label}
      </label>
      <select
        id={id}
        className="settings-select"
        value={value}
        aria-describedby={hint ? hintId : undefined}
        onChange={(event) => {
          const next = choices.find((choice) => choice.value === event.currentTarget.value);
          if (next) onChange(next.value);
        }}
      >
        {choices.map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.label}
          </option>
        ))}
      </select>
      {hint ? (
        <p id={hintId} className="settings-field__hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** 범위 값 항목입니다(값을 글자로 함께 보임). */
function RangeField({
  label,
  value,
  min,
  max,
  step,
  disabled,
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  format: (value: number) => string;
  onChange: (value: number) => void;
}) {
  const id = useId();
  return (
    <div className="settings-field settings-field--inline">
      <label htmlFor={id} className="settings-field__label">
        {label}
      </label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-valuetext={format(value)}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
      <output htmlFor={id} className="settings-field__value">
        {format(value)}
      </output>
    </div>
  );
}
