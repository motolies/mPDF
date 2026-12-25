import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CropBoxes, PageInsets } from '../ipc';
import { CROP_VERSION } from '../viewer/crop-plan';
import type { CropDetectionOptions } from '../viewer/crop-runner';

/** 가짜 내용 상자 계산기의 실행 기록입니다. */
const cropFake = vi.hoisted(() => ({
  runs: [] as Array<{ options: CropDetectionOptions; cancelled: boolean }>,
}));

vi.mock('../viewer', async () => ({
  ...(await import('../chrome/testing/viewer-double')),
  runCropDetection: (options: CropDetectionOptions) => {
    const run = { options, cancelled: false };
    cropFake.runs.push(run);
    return { cancel: () => void (run.cancelled = true) };
  },
  // 홀수 쪽(0·2·4…)은 oddPages, 짝수 쪽은 evenPages, 예외 쪽은 null 로 펼칩니다.
  expandCropInsets: (crop: CropBoxes, pageCount: number): Array<PageInsets | null> =>
    Array.from({ length: pageCount }, (_, page) =>
      crop.exceptions.includes(page) ? null : page % 2 === 0 ? crop.oddPages : crop.evenPages,
    ),
}));

import { EMPTY_DOC_SETTINGS, setBackend, type Backend, type DocSettings, type DocumentInfo } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import type { DocTab, DocView } from './contract';
import { clearLegacyBookPageStart, docViewOf, followsDefaultLayout, resetDocViewStore, useDocViewStore } from './doc-view';
import { resetDocsStore, useDocsStore } from './docs';
import { createMemoryStorage, setPrefStorage } from './prefs';
import { useSettingsStore } from './settings';

const INSETS: PageInsets = { left: 0.1, top: 0.05, right: 0.1, bottom: 0.05 };

/** 내용 상자 계산 결과를 만듭니다. */
function cropOf(pageCount: number, complete: boolean, exceptions: number[] = []): CropBoxes {
  return { pageCount, oddPages: INSETS, evenPages: { ...INSETS, left: 0.2 }, exceptions, complete, version: CROP_VERSION };
}

/** 잘라 낼 여백이 거의 없는 계산 결과입니다. */
function nothingOf(pageCount: number): CropBoxes {
  const zero: PageInsets = { left: 0, top: 0, right: 0, bottom: 0 };
  return { pageCount, oddPages: zero, evenPages: zero, exceptions: [], complete: true, version: CROP_VERSION };
}

/** 그 탭의 여백 잘라 보기 안내 알림 문구입니다(같은 key 는 바꿔 끼우므로 많아야 하나). */
function cropNotices(tabId: string): string[] {
  return useDocsStore
    .getState()
    .notices.filter((notice) => notice.key === `crop:${tabId}`)
    .map((notice) => notice.message);
}

/** 책 설정 호출을 기록하는 목 백엔드를 끼웁니다. */
function docSettingsBackend() {
  const mock = createMockBackend();
  const writes: Array<{ path: string; settings: DocSettings }> = [];
  const calls: string[] = [];
  let holdWrites: Promise<void> | null = null;
  let releaseWrites: (() => void) | null = null;
  let holdReads: Promise<void> | null = null;
  let releaseReads: (() => void) | null = null;
  const backend: Backend = {
    ...mock,
    openDocument: async (path) => {
      calls.push('openDocument');
      return mock.openDocument(path);
    },
    touchRecent: async (path) => {
      calls.push('touchRecent');
      return mock.touchRecent(path);
    },
    docSettings: async (path) => {
      calls.push('docSettings');
      if (holdReads) await holdReads;
      return mock.docSettings(path);
    },
    setDocSettings: async (path, settings) => {
      if (holdWrites) await holdWrites;
      writes.push({ path, settings });
      await mock.setDocSettings(path, settings);
    },
  };
  setBackend(backend);
  return {
    mock,
    writes,
    calls,
    /** 책 설정을 미리 넣어 둡니다(쓰기 기록에는 남기지 않음). */
    store: (path: string, settings: Partial<DocSettings>) => mock.setDocSettings(path, { ...EMPTY_DOC_SETTINGS, ...settings }),
    /** 쓰기를 테스트가 풀 때까지 붙잡습니다. */
    holdWrites: () => {
      holdWrites = new Promise<void>((resolve) => (releaseWrites = resolve));
      return () => {
        holdWrites = null;
        releaseWrites?.();
      };
    },
    /** 읽기를 테스트가 풀 때까지 붙잡습니다. */
    holdReads: () => {
      holdReads = new Promise<void>((resolve) => (releaseReads = resolve));
      return () => {
        holdReads = null;
        releaseReads?.();
      };
    },
  };
}

/** 문서를 엽니다. */
async function openTab(path = '/a.pdf'): Promise<string> {
  return (await useDocsStore.getState().openPath(path)) ?? '';
}

/** 탭의 문서 정보입니다. */
function docOf(tabId: string): DocumentInfo {
  const tab = useDocsStore.getState().tabs.find((item) => item.id === tabId);
  if (!tab) throw new Error(`탭이 없습니다: ${tabId}`);
  return tab.doc;
}

beforeEach(() => {
  setPrefStorage(createMemoryStorage());
  useSettingsStore.getState().reload();
  resetDocsStore();
  resetDocViewStore();
  cropFake.runs.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  setBackend(null);
});

describe('책 설정 읽기', () => {
  it('문서를 열면 탭이 생기기 전에 그 경로의 책 설정을 읽어, 탭이 보일 때부터 그 값을 씁니다', async () => {
    const env = docSettingsBackend();
    await env.store('/a.pdf', { layoutMode: 'spread', coverAlone: false, bookPageStart: 4 });
    let seen: DocView | null = null;
    const off = useDocsStore.subscribe((state, previous) => {
      const added = state.tabs.find((tab) => !previous.tabs.includes(tab));
      if (added) seen = docViewOf(added.id);
    });
    try {
      await openTab('/a.pdf');
    } finally {
      off();
    }
    expect(seen).toMatchObject({ layoutMode: 'spread', coverAlone: false, bookPageStart: 4, cropMargins: false });
    expect(env.calls).toEqual(['openDocument', 'docSettings', 'touchRecent']);
    expect(env.writes).toEqual([]);
  });

  it('따로 정하지 않은 항목은 설정의 기본값을 따라가고, 기본값이 바뀌면 함께 바뀝니다', async () => {
    docSettingsBackend();
    const a = await openTab('/a.pdf');
    const b = await openTab('/b.pdf');
    useDocViewStore.getState().setLayoutMode(a, 'single');

    useSettingsStore.getState().update('view', { layoutMode: 'spread', spreadCoverAlone: false });

    expect(docViewOf(a)).toMatchObject({ layoutMode: 'single', coverAlone: false });
    expect(docViewOf(b)).toMatchObject({ layoutMode: 'spread', coverAlone: false });
    expect(followsDefaultLayout(a)).toBe(false);
    expect(followsDefaultLayout(b)).toBe(true);
    // 탭 id 가 없으면 설정의 기본값입니다.
    expect(docViewOf(null)).toMatchObject({ layoutMode: 'spread', coverAlone: false, cropInsets: null, viewRotation: 0 });
  });

  it('탭을 만드는 다른 길(뷰어가 붙은 뒤 읽기)에서는 읽기 전에 바꾼 값을 읽은 값 위에 겹쳐 씁니다', async () => {
    const env = docSettingsBackend();
    await env.store('/x.pdf', { layoutMode: 'spread', bookPageStart: 2 });
    const info = await env.mock.openDocument('/x.pdf');
    const release = env.holdReads();
    const tab: DocTab = { id: 'tab-x', doc: info, title: 'x.pdf', pageSizes: await env.mock.pageSizes(info.docId), dirty: false };
    useDocsStore.setState({ tabs: [tab], activeTabId: tab.id });

    useDocViewStore.getState().setCoverAlone(tab.id, false);
    expect(docViewOf(tab.id)).toMatchObject({ coverAlone: false, layoutMode: 'continuous' });
    expect(env.writes).toEqual([]);

    release();
    await vi.waitFor(() => expect(env.writes).toHaveLength(1));
    expect(env.writes[0]).toEqual({
      path: '/x.pdf',
      settings: { ...EMPTY_DOC_SETTINGS, layoutMode: 'spread', bookPageStart: 2, coverAlone: false },
    });
    expect(docViewOf(tab.id)).toMatchObject({ layoutMode: 'spread', coverAlone: false, bookPageStart: 2 });
  });

  it('읽지 못하면 알림을 남기고 기본값으로 엽니다', async () => {
    setBackend({
      ...createMockBackend(),
      docSettings: async () => {
        throw new Error('읽기 실패');
      },
    });
    const tabId = await openTab('/a.pdf');
    expect(tabId).not.toBe('');
    expect(docViewOf(tabId)).toMatchObject({ layoutMode: 'continuous', cropMargins: false });
    expect(useDocsStore.getState().notices[0]?.message).toContain('이 문서에 기억한 보기 설정을 읽지 못했습니다. 이 문서에서는 보기 설정과');
  });
});

describe('책 설정 쓰기', () => {
  it('바꿀 때마다 그 책의 경로에 설정 전체를 쓰고, 같은 값이면 쓰지 않습니다', async () => {
    const env = docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const store = useDocViewStore.getState();

    store.setLayoutMode(tabId, 'spread');
    await vi.waitFor(() => expect(env.writes).toHaveLength(1));
    store.setCoverAlone(tabId, false);
    await vi.waitFor(() => expect(env.writes).toHaveLength(2));
    store.setLayoutMode(tabId, 'spread');
    await Promise.resolve();

    expect(env.writes).toHaveLength(2);
    expect(env.writes[1]).toEqual({
      path: '/a.pdf',
      settings: { ...EMPTY_DOC_SETTINGS, layoutMode: 'spread', coverAlone: false },
    });
    expect(await env.mock.docSettings('/a.pdf')).toEqual(env.writes[1]?.settings);
  });

  it('책 쪽 번호는 화면 값만 바꾸고, 다른 항목을 쓸 때 앱 데이터에는 읽은 옛 값을 그대로 둡니다', async () => {
    const env = docSettingsBackend();
    await env.store('/a.pdf', { bookPageStart: 4 });
    const tabId = await openTab('/a.pdf');
    const store = useDocViewStore.getState();
    store.setBookPageStart(tabId, 6);
    expect(docViewOf(tabId).bookPageStart).toBe(6);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(env.writes).toEqual([]);

    store.setLayoutMode(tabId, 'single');
    await vi.waitFor(() => expect(env.writes).toHaveLength(1));
    expect(env.writes[0]?.settings).toEqual({ ...EMPTY_DOC_SETTINGS, layoutMode: 'single', bookPageStart: 4 });

    // PDF로 옮긴 뒤에는 옛 값을 비우고 화면 값은 둡니다.
    await clearLegacyBookPageStart(tabId);
    await vi.waitFor(() => expect(env.writes).toHaveLength(2));
    expect(env.writes[1]?.settings).toEqual({ ...EMPTY_DOC_SETTINGS, layoutMode: 'single' });
    expect(docViewOf(tabId).bookPageStart).toBe(6);
  });

  it('쪽 수를 넘는 옛 책 쪽 번호는 보이지 않습니다', async () => {
    const env = docSettingsBackend();
    await env.store('/a.pdf', { bookPageStart: 400 });
    expect(docViewOf(await openTab('/a.pdf')).bookPageStart).toBeNull();
  });

  it('보기 회전은 탭에만 두고 쓰지 않으며, 네 번 돌리면 제자리입니다', async () => {
    const env = docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const store = useDocViewStore.getState();

    store.rotateView(tabId, 90);
    expect(docViewOf(tabId).viewRotation).toBe(90);
    store.rotateView(tabId, -90);
    store.rotateView(tabId, -90);
    expect(docViewOf(tabId).viewRotation).toBe(270);
    store.rotateView(tabId, 90);
    expect(docViewOf(tabId).viewRotation).toBe(0);
    await Promise.resolve();
    expect(env.writes).toEqual([]);
  });

  it('앞 쓰기가 끝나기 전의 변경은 차례를 지키고, 아직 보내지 않은 것은 마지막 값 하나로 씁니다', async () => {
    const env = docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const store = useDocViewStore.getState();
    const release = env.holdWrites();

    store.setLayoutMode(tabId, 'single');
    store.setLayoutMode(tabId, 'spread');
    store.setCoverAlone(tabId, false);
    release();

    await vi.waitFor(() => expect(env.writes.at(-1)?.settings).toMatchObject({ layoutMode: 'spread', coverAlone: false }));
    expect(env.writes.length).toBeLessThanOrEqual(2);
  });

  it('다른 이름으로 저장해 경로가 바뀌면 지금 값을 새 경로에도 쓰고(원래 경로는 그대로), 정한 것이 없으면 쓰지 않습니다', async () => {
    const env = docSettingsBackend();
    const a = await openTab('/a.pdf');
    const b = await openTab('/b.pdf');
    useDocViewStore.getState().setCoverAlone(a, false);
    // 책 쪽 번호만 정한 문서는 앱 데이터에 옮길 것이 없습니다.
    useDocViewStore.getState().setBookPageStart(b, 5);
    await vi.waitFor(() => expect(env.writes).toHaveLength(1));

    await useDocsStore.getState().replaceTabDoc(a, { ...docOf(a), path: '/a-copy.pdf' });
    await useDocsStore.getState().replaceTabDoc(b, { ...docOf(b), path: '/b-copy.pdf' });

    await vi.waitFor(() => expect(env.writes).toHaveLength(2));
    expect(env.writes[1]).toEqual({ path: '/a-copy.pdf', settings: { ...EMPTY_DOC_SETTINGS, coverAlone: false } });
    expect((await env.mock.docSettings('/a.pdf')).coverAlone).toBe(false);

    // 새 경로로 바뀐 뒤의 변경은 새 경로에 씁니다.
    useDocViewStore.getState().setLayoutMode(a, 'single');
    await vi.waitFor(() => expect(env.writes).toHaveLength(3));
    expect(env.writes[2]?.path).toBe('/a-copy.pdf');
  });

  it('탭을 닫으면 그 탭의 상태를 지우고, 닫힌 탭에 대한 변경은 무시합니다', async () => {
    const env = docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    expect(useDocViewStore.getState().tabs.has(tabId)).toBe(true);

    await useDocsStore.getState().closeTab(tabId);
    useDocViewStore.getState().setLayoutMode(tabId, 'spread');

    expect(useDocViewStore.getState().tabs.has(tabId)).toBe(false);
    await Promise.resolve();
    expect(env.writes).toEqual([]);
  });

  it('값이 같으면 같은 객체를 돌려주고, 바뀌면 새 객체입니다', async () => {
    docSettingsBackend();
    const a = await openTab('/a.pdf');
    const b = await openTab('/b.pdf');
    const first = docViewOf(a);

    // 다른 탭이나 상관없는 설정이 바뀌어도 같은 객체입니다.
    useDocViewStore.getState().setLayoutMode(b, 'spread');
    useSettingsStore.getState().update('view', { paperTone: 'sepia' });
    expect(docViewOf(a)).toBe(first);

    useDocViewStore.getState().rotateView(a, 90);
    const rotated = docViewOf(a);
    expect(rotated).not.toBe(first);
    expect(docViewOf(a)).toBe(rotated);
  });
});

describe('여백 잘라 보기', () => {
  it('켜면 계산을 시작하고, 알려 온 값을 책 설정에 보관하며 쪽별 값으로 펼칩니다', async () => {
    const env = docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const pageCount = docOf(tabId).pageCount;

    useDocViewStore.getState().setCropMargins(tabId, true);
    expect(cropFake.runs).toHaveLength(1);
    expect(cropFake.runs[0]?.options).toMatchObject({ docId: docOf(tabId).docId, previous: null });
    expect(cropFake.runs[0]?.options.pageSizes).toHaveLength(pageCount);
    expect(docViewOf(tabId)).toMatchObject({ cropMargins: true, cropInsets: null });

    const sample = cropOf(pageCount, false);
    cropFake.runs[0]?.options.onUpdate(sample);
    const insets = docViewOf(tabId).cropInsets;
    expect(insets).toHaveLength(pageCount);
    expect(insets?.[0]).toEqual(INSETS);
    expect(insets?.[1]).toMatchObject({ left: 0.2 });

    const done = cropOf(pageCount, true, [3]);
    cropFake.runs[0]?.options.onUpdate(done);
    expect(docViewOf(tabId).cropInsets?.[3]).toBeNull();
    await vi.waitFor(() => expect(env.writes.at(-1)?.settings).toMatchObject({ cropMargins: true, crop: done }));
  });

  it('끄면 계산을 취소하고 자르지 않으며, 다시 켜면 보관한 결과로 바로 자르고 이어서 계산합니다', async () => {
    docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const pageCount = docOf(tabId).pageCount;
    const store = useDocViewStore.getState();
    store.setCropMargins(tabId, true);
    const sample = cropOf(pageCount, false);
    cropFake.runs[0]?.options.onUpdate(sample);

    store.setCropMargins(tabId, false);
    expect(cropFake.runs[0]?.cancelled).toBe(true);
    expect(docViewOf(tabId)).toMatchObject({ cropMargins: false, cropInsets: null });
    // 취소된 계산이 늦게 알려 온 값은 버립니다.
    cropFake.runs[0]?.options.onUpdate(cropOf(pageCount, true));
    expect(docViewOf(tabId).cropInsets).toBeNull();
    expect(useDocViewStore.getState().tabs.get(tabId)?.settings.crop).toBe(sample);

    store.setCropMargins(tabId, true);
    expect(cropFake.runs).toHaveLength(2);
    expect(cropFake.runs[1]?.options.previous).toBe(sample);
    expect(docViewOf(tabId).cropInsets).toHaveLength(pageCount);
  });

  it('켜 둔 책을 열면 보관한 결과를 탭이 보일 때부터 쓰고, 쪽 수가 다르면 쓰지 않고 다시 계산하게 넘깁니다', async () => {
    const env = docSettingsBackend();
    const probe = await env.mock.openDocument('/probe.pdf');
    const pageCount = probe.pageCount;
    await env.store('/a.pdf', { cropMargins: true, crop: cropOf(pageCount, true) });
    await env.store('/b.pdf', { cropMargins: true, crop: cropOf(pageCount + 5, true) });

    const a = await openTab('/a.pdf');
    expect(docViewOf(a).cropInsets).toHaveLength(pageCount);
    expect(cropFake.runs[0]?.options.previous).toMatchObject({ pageCount, complete: true });

    const b = await openTab('/b.pdf');
    expect(docViewOf(b)).toMatchObject({ cropMargins: true, cropInsets: null });
    expect(cropFake.runs[1]?.options.previous).toMatchObject({ pageCount: pageCount + 5 });
  });

  it('판정 기준 번호가 없거나 다른 옛 결과는 쓰지 않고 재는 중으로 시작해, 다시 잰 결과로 바뀝니다', async () => {
    const env = docSettingsBackend();
    const probe = await env.mock.openDocument('/probe.pdf');
    const pageCount = probe.pageCount;
    const { version: _omit, ...unversioned } = cropOf(pageCount, true);
    await env.store('/a.pdf', { cropMargins: true, crop: unversioned });
    await env.store('/b.pdf', { cropMargins: false, crop: { ...cropOf(pageCount, true), version: CROP_VERSION - 1 } });

    // 켜 둔 책: 보관한 옛 결과로 자르지 않고 재는 중이며, 계산기에는 넘겨 표본부터 다시 재게 합니다(열 때라 알리지 않음).
    const a = await openTab('/a.pdf');
    expect(docViewOf(a)).toMatchObject({ cropMargins: true, cropState: 'measuring', cropInsets: null });
    expect(cropFake.runs[0]?.options.previous).toEqual(unversioned);
    expect(cropNotices(a)).toEqual([]);
    const fresh = cropOf(pageCount, false);
    cropFake.runs[0]?.options.onUpdate(fresh);
    expect(docViewOf(a)).toMatchObject({ cropState: 'on' });
    expect(docViewOf(a).cropInsets).toHaveLength(pageCount);
    await vi.waitFor(() => expect(env.writes.at(-1)).toMatchObject({ path: '/a.pdf', settings: { crop: { version: CROP_VERSION } } }));

    // 사용자가 켠 책: 옛 결과만 있으면 바로 '켰습니다'가 아니라 재는 중부터 알립니다.
    const b = await openTab('/b.pdf');
    useDocViewStore.getState().setCropMargins(b, true);
    expect(docViewOf(b).cropState).toBe('measuring');
    expect(cropNotices(b)).toEqual(['여백을 재는 중입니다…']);
    cropFake.runs[1]?.options.onUpdate(cropOf(pageCount, false));
    expect(cropNotices(b)).toEqual(['여백 잘라 보기를 켰습니다.']);
    expect(docViewOf(b).cropState).toBe('on');
  });

  it('쪽 편집 뒤에는 보관한 결과를 버리고, 켜져 있으면 처음부터 다시 계산합니다', async () => {
    const env = docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const pageCount = docOf(tabId).pageCount;
    useDocViewStore.getState().setCropMargins(tabId, true);
    cropFake.runs[0]?.options.onUpdate(cropOf(pageCount, true));

    await useDocsStore.getState().refreshTab(tabId, docOf(tabId));

    expect(cropFake.runs[0]?.cancelled).toBe(true);
    expect(cropFake.runs).toHaveLength(2);
    expect(cropFake.runs[1]?.options.previous).toBeNull();
    expect(docViewOf(tabId).cropInsets).toBeNull();
    await vi.waitFor(() => expect(env.writes.at(-1)?.settings).toMatchObject({ cropMargins: true, crop: null }));
  });

  it('쪽 편집을 다른 이름으로 적용하면 새 경로를 다시 읽지 않고 지금 값을 옮겨 쓰며, 옛 책 쪽 번호는 원래 파일에만 남습니다', async () => {
    const env = docSettingsBackend();
    await env.store('/a.pdf', { bookPageStart: 4 });
    const tabId = await openTab('/a.pdf');
    const store = useDocViewStore.getState();
    store.setCropMargins(tabId, true);
    cropFake.runs[0]?.options.onUpdate(cropOf(docOf(tabId).pageCount, true));
    await vi.waitFor(() => expect(env.writes.at(-1)?.settings.crop).not.toBeNull());
    const reads = env.calls.filter((call) => call === 'docSettings').length;

    // 쪽 작업의 순서: refreshTab(경로 바뀜)을 기다린 뒤 새 쪽 번호로 화면 값을 맞춥니다.
    await useDocsStore.getState().refreshTab(tabId, { ...docOf(tabId), path: '/a-edited.pdf' });
    useDocViewStore.getState().setBookPageStart(tabId, 2);

    await vi.waitFor(() => expect(env.writes.at(-1)).toMatchObject({ path: '/a-edited.pdf', settings: { crop: null } }));
    expect(env.calls.filter((call) => call === 'docSettings')).toHaveLength(reads);
    expect(env.writes.at(-1)).toMatchObject({ path: '/a-edited.pdf', settings: { bookPageStart: null, crop: null, cropMargins: true } });
    expect(docViewOf(tabId).bookPageStart).toBe(2);
    expect(await env.mock.docSettings('/a-edited.pdf')).toMatchObject({ bookPageStart: null, crop: null });
    // 원래 파일의 값은 그대로입니다.
    expect((await env.mock.docSettings('/a.pdf')).bookPageStart).toBe(4);
  });

  it('탭을 닫으면 돌고 있던 계산을 취소합니다', async () => {
    docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    useDocViewStore.getState().setCropMargins(tabId, true);
    await useDocsStore.getState().closeTab(tabId);
    expect(cropFake.runs[0]?.cancelled).toBe(true);
  });
});

describe('여백 잘라 보기의 상태와 설정의 기본값', () => {
  it('상태는 꺼짐 → 재는 중(결과 없음) → 켜짐, 결과가 잘라 낼 것이 없으면 none 이고, 상태가 바뀌면 새 객체입니다', async () => {
    docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const pageCount = docOf(tabId).pageCount;
    expect(docViewOf(tabId).cropState).toBe('off');

    useDocViewStore.getState().setCropMargins(tabId, true);
    const measuring = docViewOf(tabId);
    expect(measuring).toMatchObject({ cropMargins: true, cropState: 'measuring', cropInsets: null });

    cropFake.runs[0]?.options.onUpdate(cropOf(pageCount, false));
    expect(docViewOf(tabId).cropState).toBe('on');
    expect(docViewOf(tabId)).not.toBe(measuring);

    cropFake.runs[0]?.options.onUpdate(nothingOf(pageCount));
    expect(docViewOf(tabId).cropState).toBe('none');

    useDocViewStore.getState().setCropMargins(tabId, false);
    expect(docViewOf(tabId)).toMatchObject({ cropMargins: false, cropState: 'off', cropInsets: null });
  });

  it('책에 정하지 않은 탭은 설정의 기본값을 따르고, 책에 정한 값(끔)이 기본값보다 우선합니다', async () => {
    const env = docSettingsBackend();
    await env.store('/b.pdf', { cropMargins: false });
    useSettingsStore.getState().update('view', { cropMargins: true });

    const a = await openTab('/a.pdf');
    const b = await openTab('/b.pdf');

    expect(docViewOf(a)).toMatchObject({ cropMargins: true, cropState: 'measuring' });
    expect(docViewOf(b)).toMatchObject({ cropMargins: false, cropState: 'off' });
    expect(cropFake.runs).toHaveLength(1);
    expect(cropFake.runs[0]?.options.docId).toBe(docOf(a).docId);
    // 문서를 열 때는 알리지 않고, 기본값을 따르는 값은 책에 쓰지 않습니다.
    expect(cropNotices(a)).toEqual([]);
    await Promise.resolve();
    expect(env.writes).toEqual([]);
    expect(useDocViewStore.getState().tabs.get(a)?.settings.cropMargins).toBeNull();

    // 기본값을 따르는 탭에서 끄면 책에 '끔'을 정합니다.
    useDocViewStore.getState().setCropMargins(a, false);
    await vi.waitFor(() => expect(env.writes.at(-1)).toMatchObject({ path: '/a.pdf', settings: { cropMargins: false } }));
    expect(await env.mock.docSettings('/a.pdf')).toMatchObject({ cropMargins: false });
  });

  it('기본값이 바뀌면 따로 정하지 않은 열린 탭만 계산을 시작하거나 멈추고, 알림은 띄우지 않습니다', async () => {
    docSettingsBackend();
    const follower = await openTab('/a.pdf');
    const on = await openTab('/b.pdf');
    const off = await openTab('/c.pdf');
    useDocViewStore.getState().setCropMargins(on, true);
    useDocViewStore.getState().setCropMargins(off, true);
    useDocViewStore.getState().setCropMargins(off, false);
    expect(cropFake.runs).toHaveLength(2);

    useSettingsStore.getState().update('view', { cropMargins: true });
    expect(cropFake.runs).toHaveLength(3);
    expect(cropFake.runs[2]?.options.docId).toBe(docOf(follower).docId);
    expect(docViewOf(follower)).toMatchObject({ cropMargins: true, cropState: 'measuring' });
    expect(docViewOf(off).cropMargins).toBe(false);

    useSettingsStore.getState().update('view', { cropMargins: false });
    expect(cropFake.runs[2]?.cancelled).toBe(true);
    expect(docViewOf(follower)).toMatchObject({ cropMargins: false, cropState: 'off' });
    // 책에 켬을 정한 탭은 그대로 돕니다.
    expect(cropFake.runs[0]?.cancelled).toBe(false);
    expect(docViewOf(on).cropMargins).toBe(true);
    expect(cropNotices(follower)).toEqual([]);

    // 설정을 기본값으로 되돌려도 같은 길로 따라갑니다.
    useSettingsStore.getState().update('view', { cropMargins: true });
    expect(cropFake.runs).toHaveLength(4);
    useSettingsStore.getState().reset('view');
    expect(cropFake.runs[3]?.cancelled).toBe(true);
  });

  it('설정의 기본값과 같은 값을 책에 정하면 쓰기만 하고 계산을 다시 시작하지 않습니다', async () => {
    const env = docSettingsBackend();
    useSettingsStore.getState().update('view', { cropMargins: true });
    const tabId = await openTab('/a.pdf');
    expect(cropFake.runs).toHaveLength(1);

    useDocViewStore.getState().setCropMargins(tabId, true);
    await vi.waitFor(() => expect(env.writes.at(-1)?.settings.cropMargins).toBe(true));
    expect(cropFake.runs).toHaveLength(1);
    expect(cropNotices(tabId)).toEqual([]);
  });
});

describe('여백 잘라 보기 안내 알림', () => {
  it('켜서 재야 하면 재는 중을 알리고, 그 계산의 첫 결과가 오면 한 번만 결과로 바꿔 끼웁니다', async () => {
    docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const pageCount = docOf(tabId).pageCount;

    useDocViewStore.getState().setCropMargins(tabId, true);
    expect(cropNotices(tabId)).toEqual(['여백을 재는 중입니다…']);
    expect(useDocsStore.getState().notices.at(-1)).toMatchObject({ tone: 'info', tabId, key: `crop:${tabId}` });

    cropFake.runs[0]?.options.onUpdate(cropOf(pageCount, false));
    expect(cropNotices(tabId)).toEqual(['여백 잘라 보기를 켰습니다.']);
    const shown = useDocsStore.getState().notices.at(-1)?.id;
    cropFake.runs[0]?.options.onUpdate(cropOf(pageCount, true));
    expect(useDocsStore.getState().notices.at(-1)?.id).toBe(shown);

    useDocViewStore.getState().setCropMargins(tabId, false);
    expect(cropNotices(tabId)).toEqual(['여백 잘라 보기를 껐습니다.']);
  });

  it('쓸 수 있는 결과가 이미 있으면 바로 결과를 알리고, 잘라 낼 것이 없는 결과면 그렇게 알립니다', async () => {
    const env = docSettingsBackend();
    const probe = await env.mock.openDocument('/probe.pdf');
    await env.store('/a.pdf', { cropMargins: false, crop: cropOf(probe.pageCount, true) });
    await env.store('/b.pdf', { cropMargins: false, crop: nothingOf(probe.pageCount) });
    const a = await openTab('/a.pdf');
    const b = await openTab('/b.pdf');

    useDocViewStore.getState().setCropMargins(a, true);
    expect(cropNotices(a)).toEqual(['여백 잘라 보기를 켰습니다.']);
    useDocViewStore.getState().setCropMargins(b, true);
    expect(cropNotices(b)).toEqual(['이 문서는 잘라 낼 여백이 거의 없습니다.']);
    expect(docViewOf(b).cropState).toBe('none');
  });

  it('재는 중에 끄면 늦게 온 결과를 알리지 않고, 재는 중의 첫 결과가 잘라 낼 것이 없으면 그렇게 알립니다', async () => {
    docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const pageCount = docOf(tabId).pageCount;
    const store = useDocViewStore.getState();

    store.setCropMargins(tabId, true);
    store.setCropMargins(tabId, false);
    cropFake.runs[0]?.options.onUpdate(cropOf(pageCount, true));
    expect(cropNotices(tabId)).toEqual(['여백 잘라 보기를 껐습니다.']);

    store.setCropMargins(tabId, true);
    expect(cropNotices(tabId)).toEqual(['여백을 재는 중입니다…']);
    cropFake.runs[1]?.options.onUpdate(nothingOf(pageCount));
    expect(cropNotices(tabId)).toEqual(['이 문서는 잘라 낼 여백이 거의 없습니다.']);
  });

  it('켜 둔 책을 열 때는 알리지 않고, 재는 중에 쪽을 편집하면 새 계산의 첫 결과를 알립니다', async () => {
    const env = docSettingsBackend();
    await env.store('/a.pdf', { cropMargins: true });
    const opened = await openTab('/a.pdf');
    expect(cropFake.runs).toHaveLength(1);
    expect(cropNotices(opened)).toEqual([]);

    const tabId = await openTab('/b.pdf');
    useDocViewStore.getState().setCropMargins(tabId, true);
    await useDocsStore.getState().refreshTab(tabId, docOf(tabId));
    const run = cropFake.runs.at(-1);
    expect(run?.options.docId).toBe(docOf(tabId).docId);
    run?.options.onUpdate(cropOf(docOf(tabId).pageCount, false));
    expect(cropNotices(tabId)).toEqual(['여백 잘라 보기를 켰습니다.']);
  });

  it('책 설정을 읽기 전에 켜면 읽은 뒤 알리고, 결과가 오면 결과로 바꿔 끼웁니다', async () => {
    const env = docSettingsBackend();
    const info = await env.mock.openDocument('/x.pdf');
    const release = env.holdReads();
    const tab: DocTab = { id: 'tab-x', doc: info, title: 'x.pdf', pageSizes: await env.mock.pageSizes(info.docId), dirty: false };
    useDocsStore.setState({ tabs: [tab], activeTabId: tab.id });

    useDocViewStore.getState().setCropMargins(tab.id, true);
    expect(docViewOf(tab.id)).toMatchObject({ cropMargins: true, cropState: 'measuring' });
    expect(cropFake.runs).toHaveLength(0);
    expect(cropNotices(tab.id)).toEqual([]);

    release();
    await vi.waitFor(() => expect(cropFake.runs).toHaveLength(1));
    expect(cropNotices(tab.id)).toEqual(['여백을 재는 중입니다…']);
    cropFake.runs[0]?.options.onUpdate(cropOf(info.pageCount, true));
    expect(cropNotices(tab.id)).toEqual(['여백 잘라 보기를 켰습니다.']);
  });
});

describe('여백의 주석 보호', () => {
  /** 켜고 결과를 받은 탭을 준비합니다. 3쪽은 예외(자르지 않음)입니다. */
  async function croppedTab() {
    const env = docSettingsBackend();
    const tabId = await openTab('/a.pdf');
    const pageCount = docOf(tabId).pageCount;
    useDocViewStore.getState().setCropMargins(tabId, true);
    cropFake.runs[0]?.options.onUpdate(cropOf(pageCount, true, [3]));
    return { env, tabId, pageCount };
  }

  it('보호한 쪽은 자르지 않고(null), 모음이 그대로거나 원래 자르지 않는 쪽이면 같은 배열을 둡니다', async () => {
    const { tabId } = await croppedTab();
    const store = useDocViewStore.getState();
    const before = docViewOf(tabId).cropInsets;
    expect(before?.[1]).not.toBeNull();

    store.setCropGuard(tabId, 1, true);
    const guarded = docViewOf(tabId).cropInsets;
    expect(guarded).not.toBe(before);
    expect(guarded?.[1]).toBeNull();
    expect(guarded?.[0]).toBe(before?.[0]);
    expect(guarded?.[2]).toBe(before?.[2]);

    store.setCropGuard(tabId, 1, true);
    expect(docViewOf(tabId).cropInsets).toBe(guarded);
    // 예외 쪽(이미 null)을 보호해도 보이는 값이 같으므로 배열을 바꾸지 않습니다.
    store.setCropGuard(tabId, 3, true);
    expect(docViewOf(tabId).cropInsets).toBe(guarded);

    store.setCropGuard(tabId, 1, false);
    expect(docViewOf(tabId).cropInsets?.[1]).not.toBeNull();
  });

  it('새 계산 결과가 와도 보호를 다시 입히고, 끄고 다시 켜도 보호는 남습니다', async () => {
    const { tabId, pageCount } = await croppedTab();
    const store = useDocViewStore.getState();
    store.setCropGuard(tabId, 2, true);

    cropFake.runs[0]?.options.onUpdate(cropOf(pageCount, true));
    expect(docViewOf(tabId).cropInsets?.[2]).toBeNull();
    expect(docViewOf(tabId).cropInsets?.[4]).not.toBeNull();

    store.setCropMargins(tabId, false);
    expect(docViewOf(tabId).cropInsets).toBeNull();
    store.setCropMargins(tabId, true);
    expect(docViewOf(tabId).cropInsets?.[2]).toBeNull();
  });

  it('쪽 편집 뒤에는 쪽 번호가 달라지므로 보호를 비우고, 탭을 닫으면 지웁니다', async () => {
    const { tabId } = await croppedTab();
    useDocViewStore.getState().setCropGuard(tabId, 2, true);

    await useDocsStore.getState().refreshTab(tabId, docOf(tabId));
    const run = cropFake.runs.at(-1);
    run?.options.onUpdate(cropOf(docOf(tabId).pageCount, true));
    expect(docViewOf(tabId).cropInsets?.[2]).not.toBeNull();

    await useDocsStore.getState().closeTab(tabId);
    expect(() => useDocViewStore.getState().setCropGuard(tabId, 2, true)).not.toThrow();
    expect(useDocViewStore.getState().tabs.has(tabId)).toBe(false);
  });
});
