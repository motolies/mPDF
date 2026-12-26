// 창을 다루는 메뉴 항목입니다(더보기 메뉴, 탭 우클릭 메뉴). 창을 하나만 띄우는 환경(브라우저, 목)에서는 탭을 옮기는 항목을 넣지 않습니다.
import type { WindowInfo } from '../ipc';
import { useDocsStore } from '../store';
import { NEW_WINDOW_SHORTCUT } from './app-actions';
import { runCommand } from './commands';
import { CloseIcon, DetachTabIcon, MergeWindowsIcon, NewWindowIcon } from './icons';
import type { MenuEntry, MenuItemEntry } from './MenuButton';
import { detachTab, moveTabToWindow } from './tab-transfer';

/** 메뉴에 보일 문서 이름의 최대 글자 수입니다. */
const MAX_NAME_LENGTH = 32;

/** 그 창으로 옮기는 항목의 이름입니다. 창은 보이는 문서로 구별하고, 긴 문서 이름은 메뉴 폭에 맞게 줄입니다. */
function moveLabel({ document }: WindowInfo): string {
  if (document === null) return '빈 창으로 옮기기';
  const letters = [...document];
  const name = letters.length > MAX_NAME_LENGTH ? `${letters.slice(0, MAX_NAME_LENGTH - 1).join('')}…` : document;
  return `'${name}' 창으로 옮기기`;
}

/** 더보기 메뉴의 '새 창' 항목입니다. 새 창이 포커스를 가져가므로 이 창의 포커스는 메뉴 규칙대로 문서로 돌아갑니다. */
export function newWindowEntry(): MenuItemEntry {
  return {
    kind: 'item',
    id: 'new-window',
    label: '새 창',
    icon: <NewWindowIcon />,
    shortcut: NEW_WINDOW_SHORTCUT,
    onSelect: () => runCommand('new-window', 'ui'),
  };
}

/** 창 항목을 만드는 데 쓰는 상태입니다. */
export interface WindowMenuState {
  /** 창을 여러 개 띄울 수 있는 환경인지입니다(`Backend.supportsWindows`). */
  supported: boolean;
  /** 보이는 탭을 분리할 수 있는지입니다(보이는 탭이 있고 창에 탭이 둘 이상). */
  canDetach: boolean;
  /** 떠 있는 창의 수입니다. */
  windowCount: number;
}

/**
 * 더보기 메뉴의 창 항목입니다. 지금 쓸 수 없는 항목은 숨기지 않고 흐리게 둡니다(메뉴를 연 뒤 창 목록을 받아 항목의 자리가
 * 바뀌지 않게).
 */
export function windowMenuEntries({ supported, canDetach, windowCount }: WindowMenuState): MenuItemEntry[] {
  if (!supported) return [newWindowEntry()];
  return [
    newWindowEntry(),
    {
      kind: 'item',
      id: 'detach-tab',
      label: '탭을 새 창으로 분리',
      icon: <DetachTabIcon />,
      disabled: !canDetach,
      onSelect: () => runCommand('detach-tab', 'ui'),
    },
    {
      kind: 'item',
      id: 'merge-windows',
      label: '모든 창 합치기',
      icon: <MergeWindowsIcon />,
      disabled: windowCount < 2,
      onSelect: () => runCommand('merge-windows', 'ui'),
    },
  ];
}

/** 탭 우클릭 메뉴의 항목입니다. `windows` 는 이 창을 포함한 창 목록입니다. */
export function tabMenuEntries(tabId: string, options: { supported: boolean; tabCount: number; windows: readonly WindowInfo[] }): MenuEntry[] {
  const close: MenuItemEntry = {
    kind: 'item',
    id: 'close-tab',
    label: '탭 닫기',
    icon: <CloseIcon />,
    onSelect: () => void useDocsStore.getState().closeTab(tabId),
  };
  if (!options.supported) return [close];
  return [
    {
      kind: 'item',
      id: 'detach',
      label: '새 창으로 분리',
      icon: <DetachTabIcon />,
      disabled: options.tabCount < 2,
      onSelect: () => void detachTab(tabId),
    },
    ...options.windows
      .filter((other) => !other.current)
      .map(
        (other): MenuItemEntry => ({
          kind: 'item',
          id: `move-${other.label}`,
          label: moveLabel(other),
          onSelect: () => void moveTabToWindow(tabId, other.label),
        }),
      ),
    { kind: 'separator', id: 'sep-close' },
    close,
  ];
}
