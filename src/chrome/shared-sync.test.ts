import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { setBackend, type Backend, type SharedTopic } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import {
  ANNOT_STYLES_PREF_KEY,
  DEFAULT_SETTINGS,
  DEFAULT_STYLES,
  SETTINGS_PREF_KEY,
  createMemoryStorage,
  resetAnnotStore,
  resetDocsStore,
  setPrefStorage,
  useAnnotStore,
  useDocsStore,
  useSettingsStore,
  type PrefStorage,
} from '../store';
import { bindAnnotationSettings } from './settings-sync';
import { connectOtherWindows } from './shared-sync';

let storage: PrefStorage;
let notifyWindows: ReturnType<typeof vi.fn<Backend['notifyWindows']>>;
let backend: Backend;
let shared: (topic: SharedTopic) => void;
let activate: (docId: number) => void;
let storageListener: ((event: Pick<StorageEvent, 'key'>) => void) | null;
const offShared = vi.fn();
const offs: Array<() => void> = [];

/** `storage` 이벤트를 직접 보낼 수 있는 가짜 창입니다. */
const target = {
  addEventListener: (_type: string, listener: typeof storageListener) => void (storageListener = listener),
  removeEventListener: () => void (storageListener = null),
} as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>;

/** 다른 창이 어두운 테마와 도구 유지를 켜서 저장한 것처럼 저장소만 바꿉니다. */
function writeFromOtherWindow(): void {
  storage.setItem(
    SETTINGS_PREF_KEY,
    JSON.stringify({
      ...DEFAULT_SETTINGS,
      appearance: { ...DEFAULT_SETTINGS.appearance, theme: 'dark' },
      annotation: { ...DEFAULT_SETTINGS.annotation, keepTool: true },
    }),
  );
}

beforeEach(async () => {
  storage = createMemoryStorage();
  setPrefStorage(storage);
  notifyWindows = vi.fn<Backend['notifyWindows']>(async () => {});
  offShared.mockClear();
  backend = {
    ...createMockBackend(),
    notifyWindows,
    onSharedChanged: async (handler) => {
      shared = handler;
      return offShared;
    },
    onActivateDoc: async (handler) => {
      activate = handler;
      return () => {};
    },
  };
  setBackend(backend);
  useSettingsStore.getState().reload();
  resetDocsStore();
  resetAnnotStore();
  offs.push(connectOtherWindows(backend, target));
  await Promise.resolve();
});

afterEach(() => {
  while (offs.length) offs.pop()?.();
  setBackend(null);
  setPrefStorage(null);
});

describe('설정', () => {
  it('바꾸거나 되돌리면 저장한 뒤 다른 창에 알립니다', () => {
    notifyWindows.mockImplementationOnce(async () => {
      expect(storage.getItem(SETTINGS_PREF_KEY)).toContain('"theme":"dark"');
    });
    useSettingsStore.getState().update('appearance', { theme: 'dark' });
    useSettingsStore.getState().reset('appearance');
    expect(notifyWindows.mock.calls).toEqual([['settings'], ['settings']]);
  });

  it('알림을 받으면 다시 읽고(도구 유지까지 이어짐), 다시 알리지 않습니다', () => {
    offs.push(bindAnnotationSettings());
    writeFromOtherWindow();
    shared('settings');
    expect(useSettingsStore.getState().settings.appearance.theme).toBe('dark');
    expect(useAnnotStore.getState().toolSticky).toBe(true);
    expect(notifyWindows).not.toHaveBeenCalled();
  });

  it('알림이 새 값보다 먼저 와도 storage 이벤트로 따라가고, 값이 같으면 아무것도 바꾸지 않습니다', () => {
    const before = useSettingsStore.getState().settings;
    shared('settings');
    expect(useSettingsStore.getState().settings).toBe(before);

    writeFromOtherWindow();
    storageListener?.({ key: SETTINGS_PREF_KEY });
    const after = useSettingsStore.getState().settings;
    expect(after.appearance.theme).toBe('dark');
    // 바뀌지 않은 묶음은 같은 객체라 그 묶음만 읽는 화면은 다시 그리지 않습니다.
    expect(after.view).toBe(before.view);
    shared('settings');
    expect(useSettingsStore.getState().settings).toBe(after);
    expect(notifyWindows).not.toHaveBeenCalled();
  });
});

describe('창마다 두는 설정(사이드바)', () => {
  it('다른 창이 사이드바를 접고 패널을 바꿔도 이 창은 그대로이고, 함께 온 다른 설정은 반영합니다', () => {
    const mine = { sidebarOpen: true, sidebarPanel: 'outline' };
    useSettingsStore.getState().update('appearance', mine);
    const theirs = { ...DEFAULT_SETTINGS.appearance, sidebarOpen: false, sidebarPanel: 'bookmarks' };
    const write = (appearance: object) => storage.setItem(SETTINGS_PREF_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, appearance }));

    write(theirs);
    const before = useSettingsStore.getState().settings;
    shared('settings');
    storageListener?.({ key: SETTINGS_PREF_KEY });
    expect(useSettingsStore.getState().settings).toBe(before);

    write({ ...theirs, theme: 'dark' });
    shared('settings');
    expect(useSettingsStore.getState().settings.appearance).toMatchObject({ ...mine, theme: 'dark' });
  });

  it('사이드바만 바꾸면 저장하되 알리지 않고, 다른 설정과 함께 바꾸면 알립니다', () => {
    useSettingsStore.getState().update('appearance', { sidebarOpen: false, sidebarPanel: 'outline' });
    expect(JSON.parse(storage.getItem(SETTINGS_PREF_KEY) ?? '{}').appearance).toMatchObject({ sidebarOpen: false, sidebarPanel: 'outline' });
    expect(notifyWindows).not.toHaveBeenCalled();

    useSettingsStore.getState().update('appearance', { sidebarOpen: true, theme: 'dark' });
    expect(notifyWindows.mock.calls).toEqual([['settings']]);
  });
});

describe('도구별 마지막 모양', () => {
  it('바꾸면 알리고, 알림을 받으면 다시 읽되 다시 알리지 않습니다', () => {
    useAnnotStore.getState().setStyle('square', { color: '#2f9e44' });
    expect(notifyWindows.mock.calls).toEqual([['annot-styles']]);

    storage.setItem(ANNOT_STYLES_PREF_KEY, JSON.stringify({ square: { ...DEFAULT_STYLES.square, color: '#1971c2' } }));
    shared('annot-styles');
    expect(useAnnotStore.getState().styles.square.color).toBe('#1971c2');
    expect(notifyWindows).toHaveBeenCalledTimes(1);
  });
});

describe('최근 파일과 문서 보이기', () => {
  it('최근 파일 알림을 받으면 목록을 다시 읽고 다시 알리지 않습니다', async () => {
    await backend.touchRecent('/b.pdf');
    shared('recents');
    await vi.waitFor(() => expect(useDocsStore.getState().recentFiles).toMatchObject([{ path: '/b.pdf' }]));
    expect(notifyWindows).not.toHaveBeenCalled();
  });

  it('문서를 보이라는 요청을 받으면 그 탭을 활성화합니다', async () => {
    const first = await useDocsStore.getState().openPath('/a.pdf');
    await useDocsStore.getState().openPath('/b.pdf');
    activate(useDocsStore.getState().tabs[0]!.doc.docId);
    expect(useDocsStore.getState().activeTabId).toBe(first);
  });
});

describe('해제', () => {
  it('구독을 모두 끊고, 구독이 끝나기 전에 해제해도 끊습니다', async () => {
    offs.pop()?.();
    expect(offShared).toHaveBeenCalledTimes(1);
    expect(storageListener).toBeNull();

    connectOtherWindows(backend, target)();
    await vi.waitFor(() => expect(offShared).toHaveBeenCalledTimes(2));
  });
});
