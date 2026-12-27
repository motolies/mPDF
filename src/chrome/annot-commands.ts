// 주석 편집의 명령과 단축키(스펙 5.2)입니다.
// - 명령(메뉴·단축키·버튼 공통): save, save-as, undo, redo — 명령 표(`commands.ts`)에 등록합니다.
// - 단축키: G/V/H/T/R/O/L/A/P/N/E 도구, Esc(텍스트 편집 종료 → 선택 해제 → 쉬는 도구로), Delete/Backspace(선택 주석 삭제,
//   손 도구에서는 받지 않음), Cmd/Ctrl+S, Cmd/Ctrl+Shift+S, Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z.
// 선택이 풀려 주석 포커스 자리(`.annot-focus`)가 사라지면 포커스는 body 로 떨어지며, 그때도 전역 쪽 넘김 키가 동작합니다.
// 입력란에 포커스가 있으면 글자 단축키·Delete·Cmd+Z 는 발동하지 않아 입력란 기본 동작(실행 취소 포함)이 그대로 됩니다.
// 쪽 개요가 열린 동안에는 도구 글자·Esc·Delete 를 끕니다(undo/redo 는 쪽 작업 화면이 명령을 덮어 받음).
// macOS 메뉴로 undo/redo 가 와도 포커스가 입력란이면 주석 대신 입력란의 기본 실행 취소를 실행합니다.
import type { Tool } from '../annot/contract';
import { useAnnotStore, useDocsStore, useUiStore } from '../store';
import { getActivePane, subscribePanes } from '../viewer/panes';
import { TOOL_META } from './annot-meta';
import { endTextEditing, nextFrame } from './close-flow';
import { registerCommand, runCommand } from './commands';
import { getShortcutManager, isEditingText, isModalOpen, type ShortcutManager } from './shortcuts';

/** 활성 탭 id 입니다. */
function activeTabId(): string | null {
  return useDocsStore.getState().activeTabId;
}

/** 입력란의 기본 실행 취소·다시 실행을 실행합니다(메뉴가 Cmd+Z 를 가져간 경우). */
function nativeEdit(command: 'undo' | 'redo'): void {
  // execCommand 는 낡은 API 지만 입력란의 실행 취소 기록을 다룰 수 있는 유일한 방법입니다.
  document.execCommand(command);
}

/**
 * 텍스트 편집을 끝낸 뒤(초안이 commit 될 시간을 두고) 저장합니다.
 * 사용자가 직접 누른 저장이므로 `explicit` 을 넘겨, 바뀐 것이 읽던 자리뿐이어도 파일에 기록하게 합니다.
 */
async function saveTab(tabId: string, mode: 'save' | 'save-as'): Promise<boolean> {
  if (endTextEditing([tabId])) await nextFrame();
  const store = useAnnotStore.getState();
  return mode === 'save' ? store.save(tabId, { explicit: true }) : store.saveAs(tabId);
}

/** 주석 명령을 명령 표에 등록하고, 해제 함수를 돌려줍니다. 모달 대화상자가 떠 있으면 명령을 무시합니다. */
export function registerAnnotCommands(): () => void {
  const offs = [
    // 기본 화면의 편집기는 편집 대상 해제를 감지해 입력한 글을 확정합니다.
    subscribePanes(() => {
      const tabId = activeTabId();
      if (!tabId || getActivePane(tabId) !== 'reference') return;
      const store = useAnnotStore.getState();
      endTextEditing([tabId]);
      store.cancelPreview(tabId);
      store.select(tabId, null);
    }),
    registerCommand('save', () => {
      const tabId = activeTabId();
      if (tabId && !isModalOpen()) void saveTab(tabId, 'save');
    }),
    registerCommand('save-as', () => {
      const tabId = activeTabId();
      if (tabId && !isModalOpen()) void saveTab(tabId, 'save-as');
    }),
    registerCommand('undo', () => {
      if (isModalOpen()) return;
      if (isEditingText()) return nativeEdit('undo');
      const tabId = activeTabId();
      if (tabId && getActivePane(tabId) === 'primary') useAnnotStore.getState().undo(tabId);
    }),
    registerCommand('redo', () => {
      if (isModalOpen()) return;
      if (isEditingText()) return nativeEdit('redo');
      const tabId = activeTabId();
      if (tabId && getActivePane(tabId) === 'primary') useAnnotStore.getState().redo(tabId);
    }),
  ];
  return () => offs.forEach((off) => off());
}

/**
 * Esc 한 번에 한 단계씩 풉니다: 텍스트 편집 종료 → 선택 해제 → 쉬는 도구(설정의 기본 도구)로.
 * 푼 것이 있으면 true 입니다.
 */
export function escapeAnnotationStep(): boolean {
  const tabId = activeTabId();
  if (tabId && getActivePane(tabId) === 'reference') return false;
  const store = useAnnotStore.getState();
  const state = tabId ? store.tabs.get(tabId) : undefined;
  if (tabId && state?.editingId) {
    store.setEditing(tabId, null);
    return true;
  }
  if (tabId && state?.selectedId) {
    store.select(tabId, null);
    return true;
  }
  if (store.tool !== store.restTool) {
    store.setTool(store.restTool);
    return true;
  }
  return false;
}

/** Esc 로 풀 것이 있는지 확인합니다. */
function hasEscapeStep(): boolean {
  const tabId = activeTabId();
  const store = useAnnotStore.getState();
  const state = tabId ? store.tabs.get(tabId) : undefined;
  return Boolean(state?.editingId || state?.selectedId || store.tool !== store.restTool);
}

/**
 * Delete 로 지워도 되는 포커스 위치인지 확인합니다.
 * 문서 영역·주석 목록·포커스 없음(body)일 때만 지웁니다. 탭 막대·썸네일 등에서 누른 Delete 는 지우지 않습니다.
 */
function focusAllowsDelete(): boolean {
  if (typeof document === 'undefined') return true;
  const active = document.activeElement;
  if (!active || active === document.body) return true;
  return active.closest('.document-area, .annot-list') !== null;
}

/**
 * 선택한 주석을 지울 수 있는지 확인합니다(손 도구가 아니고, 편집 중이 아니고, 선택이 있음).
 * 손 도구는 주석을 건드리지 않는 읽기 도구라 Delete/Backspace 를 받지 않습니다.
 */
function canDeleteSelection(): boolean {
  const tabId = activeTabId();
  const store = useAnnotStore.getState();
  if (store.tool === 'hand') return false;
  const state = tabId ? store.tabs.get(tabId) : undefined;
  return Boolean(state?.selectedId && !state.editingId && focusAllowsDelete());
}

/** 열린 문서가 있는지 확인합니다. */
const hasActiveTab = () => activeTabId() !== null;

/**
 * 주석 편집 단축키를 받을 수 있는지 확인합니다.
 * 쪽 개요가 문서를 덮고 있는 동안에는 도구 글자·Esc·Delete 가 개요의 키(쪽 선택·삭제)와 겹치지 않게 끕니다.
 */
const annotKeysActive = () => {
  const tabId = activeTabId();
  return tabId !== null && getActivePane(tabId) === 'primary' && !useUiStore.getState().overviewOpen;
};

/** 쪽 개요는 자체 실행 취소를 사용합니다. 참고 화면에서 주석을 되돌리지는 않습니다. */
const historyKeysActive = () => annotKeysActive() || (hasActiveTab() && useUiStore.getState().overviewOpen);

/** 주석 단축키를 등록하고, 해제 함수를 돌려줍니다. */
export function registerAnnotShortcuts(manager: ShortcutManager = getShortcutManager()): () => void {
  const offs: Array<() => void> = [];
  for (const meta of Object.values(TOOL_META)) {
    if (!meta.shortcut) continue;
    const tool: Tool = meta.tool;
    offs.push(
      manager.register({
        keys: meta.shortcut,
        run: () => useAnnotStore.getState().setTool(tool),
        when: annotKeysActive,
        description: `${meta.label} 도구`,
      }),
    );
  }
  offs.push(
    manager.register({
      keys: 'Escape',
      run: () => void escapeAnnotationStep(),
      when: () => annotKeysActive() && hasEscapeStep(),
      description: '편집·선택·도구 해제',
    }),
    manager.register({
      keys: ['Delete', 'Backspace'],
      run: () => {
        const tabId = activeTabId();
        if (tabId) useAnnotStore.getState().deleteSelected(tabId);
      },
      when: () => annotKeysActive() && canDeleteSelection(),
      description: '선택한 주석 삭제',
    }),
    // 저장은 텍스트 상자를 편집하는 중에도 됩니다(편집을 끝내고 저장).
    manager.register({ keys: 'Mod+S', run: () => runCommand('save', 'shortcut'), when: hasActiveTab, allowInInput: true, description: '저장' }),
    manager.register({
      keys: 'Mod+Shift+S',
      run: () => runCommand('save-as', 'shortcut'),
      when: hasActiveTab,
      allowInInput: true,
      description: '다른 이름으로 저장',
    }),
    // 실행 취소는 입력란에서는 발동하지 않아 입력란 기본 실행 취소가 동작합니다.
    manager.register({ keys: 'Mod+Z', run: () => runCommand('undo', 'shortcut'), when: historyKeysActive, allowRepeat: true, description: '실행 취소' }),
    manager.register({
      keys: 'Mod+Shift+Z',
      run: () => runCommand('redo', 'shortcut'),
      when: historyKeysActive,
      allowRepeat: true,
      description: '다시 실행',
    }),
  );
  return () => offs.forEach((off) => off());
}
