// 앱 명령 표입니다. 명령 이름 → 처리기로 두고, 앱 메뉴(`Backend.onMenuCommand`)와 화면 단축키가 같은 명령을 부릅니다.
// macOS 는 메뉴가 단축키를 먼저 가져가므로 메뉴와 겹치는 단축키(Cmd+W 등)는 메뉴 경로로 오고,
// 메뉴가 없는 환경(Windows 웹뷰, 브라우저)에서는 화면 단축키 경로로 옵니다.
// 한 번의 키 입력이 두 경로로 모두 들어오는 경우를 대비해, 짧은 시간 안에 다른 경로에서 온 같은 명령은 한 번만 실행합니다.
import type { MenuCommand } from '../ipc';

/** 명령이 들어온 경로입니다. */
export type CommandSource = 'menu' | 'shortcut' | 'ui';

/** 다른 경로에서 온 같은 명령을 한 번의 입력으로 묶는 시간 창입니다. */
export const DUPLICATE_WINDOW_MS = 250;

/** 명령 표입니다. */
export interface CommandBus {
  /**
   * 명령의 처리기를 등록하고, 해제 함수를 돌려줍니다.
   * 같은 명령에 나중에 등록한 처리기가 앞의 것을 가리고, 해제하면 앞의 처리기가 다시 쓰입니다.
   */
  register(command: MenuCommand, handler: () => void): () => void;
  /** 명령을 실행합니다. 실행했으면 true, 처리기가 없거나 중복으로 걸렀으면 false 입니다. */
  run(command: MenuCommand, source: CommandSource): boolean;
}

/** 마지막으로 실행한 명령입니다. `paired` 는 다른 경로의 중복 하나를 이미 걸렀는지입니다. */
interface LastRun {
  command: MenuCommand;
  source: CommandSource;
  at: number;
  paired: boolean;
}

/** 명령 표를 만듭니다. 시계는 테스트에서 바꿔 끼웁니다. */
export function createCommandBus(now: () => number = () => performance.now()): CommandBus {
  const handlers = new Map<MenuCommand, Array<() => void>>();
  let last: LastRun | null = null;

  return {
    register(command, handler) {
      const stack = handlers.get(command) ?? [];
      stack.push(handler);
      handlers.set(command, stack);
      return () => {
        const index = stack.lastIndexOf(handler);
        if (index >= 0) stack.splice(index, 1);
      };
    },

    run(command, source) {
      const at = now();
      // 직전 실행과 같은 명령이 다른 경로에서 곧바로 왔으면 같은 키 입력의 중복으로 보고 한 번만 거릅니다.
      // 같은 경로에서 다시 온 것(키를 두 번 누름)은 실행합니다.
      if (
        last &&
        !last.paired &&
        last.command === command &&
        last.source !== source &&
        at - last.at < DUPLICATE_WINDOW_MS
      ) {
        last.paired = true;
        return false;
      }
      const handler = handlers.get(command)?.at(-1);
      if (!handler) {
        console.warn(`처리기가 없는 명령입니다: ${command} (${source})`);
        return false;
      }
      last = { command, source, at, paired: false };
      handler();
      return true;
    },
  };
}

let globalBus = createCommandBus();

/**
 * 앱 전역 명령 표에 처리기를 등록합니다. 반환값을 호출하면 해제합니다.
 * M2 예: `MenuCommand` 에 'save' 를 더한 뒤 `registerCommand('save', () => void saveActiveTab())`,
 *        화면 단축키는 `useShortcut('Mod+S', () => runCommand('save', 'shortcut'))`.
 */
export function registerCommand(command: MenuCommand, handler: () => void): () => void {
  return globalBus.register(command, handler);
}

/** 앱 전역 명령 표의 명령을 실행합니다. */
export function runCommand(command: MenuCommand, source: CommandSource): boolean {
  return globalBus.run(command, source);
}

/** 전역 명령 표를 새로 만듭니다(테스트용). */
export function resetCommands(now?: () => number): void {
  globalBus = createCommandBus(now);
}
