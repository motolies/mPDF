// 설정과 주석 스토어를 잇는 곳입니다(주석 스토어 파일은 다른 트랙 소유라 공개 동작만 씁니다).
// - 도구 유지: 설정 `annotation.keepTool` 과 주석 스토어 `toolSticky` 를 양쪽으로 맞춥니다
//   (설정 화면에서 바꾸든 도구 막대의 '도구 유지' 단추로 바꾸든 같은 값이 되고 다음 실행에도 남음).
// - 기본 도구: 설정 `annotation.defaultTool` 을 주석 스토어의 쉬는 도구(`restTool`)로 알려 줍니다(설정 → 스토어 한 방향).
//   스토어는 이 값을 저장하지 않으므로 원본은 설정입니다.
// - 기본 모양: 설정의 종류별 기본 모양(없으면 앱 기본 모양)으로 '마지막에 쓴 모양' 을 되돌립니다.
import type { AnnotKind, AnnotStyle } from '../ipc';
import { ALL_KINDS, DEFAULT_STYLES, useAnnotStore, useSettingsStore } from '../store';

/**
 * 도구 유지 설정을 주석 스토어와 양쪽으로 맞추고, 기본 도구 설정을 쉬는 도구로 알려 줍니다. 해제 함수를 돌려줍니다.
 * 시작할 때 기본 도구를 알려 주면 스토어가 지금 도구도 그 값으로 바꿉니다(앱을 시작할 때의 도구).
 */
export function bindAnnotationSettings(): () => void {
  const keepTool = () => useSettingsStore.getState().settings.annotation.keepTool;
  if (useAnnotStore.getState().toolSticky !== keepTool()) useAnnotStore.getState().setToolSticky(keepTool());
  const defaultTool = useSettingsStore.getState().settings.annotation.defaultTool;
  if (useAnnotStore.getState().restTool !== defaultTool) useAnnotStore.getState().setRestTool(defaultTool);

  const offSettings = useSettingsStore.subscribe((state, previous) => {
    const next = state.settings.annotation.keepTool;
    if (next !== previous.settings.annotation.keepTool && useAnnotStore.getState().toolSticky !== next) {
      useAnnotStore.getState().setToolSticky(next);
    }
    const rest = state.settings.annotation.defaultTool;
    if (rest !== previous.settings.annotation.defaultTool && useAnnotStore.getState().restTool !== rest) {
      useAnnotStore.getState().setRestTool(rest);
    }
  });
  const offAnnots = useAnnotStore.subscribe((state, previous) => {
    if (state.toolSticky !== previous.toolSticky && state.toolSticky !== keepTool()) {
      useSettingsStore.getState().update('annotation', { keepTool: state.toolSticky });
    }
  });
  return () => {
    offSettings();
    offAnnots();
  };
}

/** 종류의 기본 모양입니다. 설정에서 정한 값이 없으면 앱 기본 모양입니다. */
export function defaultStyleFor(kind: AnnotKind): AnnotStyle {
  return useSettingsStore.getState().settings.annotation.defaultStyles[kind] ?? DEFAULT_STYLES[kind];
}

/** '마지막에 쓴 모양' 을 기본 모양으로 되돌립니다. 종류를 주지 않으면 모든 종류입니다. */
export function resetToolStyles(kinds: readonly AnnotKind[] = ALL_KINDS): void {
  const store = useAnnotStore.getState();
  for (const kind of kinds) store.setStyle(kind, defaultStyleFor(kind));
}
