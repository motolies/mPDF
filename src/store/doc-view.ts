// 탭별 보기 상태 스토어입니다(`DocViewStore` 구현). 책(파일)마다 보기 방식·표지·여백 잘라 보기·책 쪽 번호를 기억합니다.
// - 책 설정은 PDF 가 아니라 앱 데이터에 파일 경로별로 보관합니다(`Backend.docSettings`/`setDocSettings`).
// - 새 탭은 뷰어가 붙기 전에(`onTabOpening`) 책 설정을 읽어 둡니다. 그 밖의 길로 생긴 탭은 붙은 뒤에 읽고,
//   읽기 전에 바꾼 값은 늦게 온 읽기 결과 위에 겹칩니다.
// - 값을 바꾸면 그 탭의 책 설정 전체를 씁니다(탭마다 순서대로, 아직 보내지 않은 쓰기는 마지막 값 하나로 합침).
// - 다른 이름으로 저장해 탭의 경로가 바뀌면 지금 값을 새 경로에도 씁니다(원래 파일의 값은 그대로 둠, 책갈피와 같은 규칙).
// - 설정 화면의 값은 기본값입니다. 책에 따로 정하지 않은 항목(null)은 설정의 기본값을 따라갑니다.
//   여백 잘라 보기도 같아서, 기본값이 바뀌면 따로 정하지 않은 열린 탭의 계산을 시작하거나 멈춥니다.
// - 보기 회전은 기억하지 않고 탭을 닫으면 사라집니다.
// - 여백 잘라 보기가 켜져 있으면 내용 상자 계산(`runCropDetection`)을 돌리고, 결과를 책 설정(`crop`)에 보관하며
//   뷰어에 넘길 쪽별 값(`cropInsets`)으로 펼칩니다. 쪽 편집 뒤에는 보관한 결과를 버리고 다시 계산합니다.
//   보관한 결과는 쪽 수와 판정 기준 번호가 맞을 때만 씁니다(`usableCrop`). 옛 번호의 결과는 재는 중으로 시작해 다시 잽니다.
// - 여백에 단 주석이 잘리지 않게, 화면이 알려 준 쪽(`setCropGuard`)은 `cropInsets` 에서 자르지 않습니다(null).
// - 사용자가 켜고 끌 때(`setCropMargins`)만 안내 알림을 띄웁니다. 문서를 열 때나 기본값을 따라 켜질 때는 띄우지 않습니다.
import { create } from 'zustand';

import {
  EMPTY_DOC_SETTINGS,
  getBackend,
  type CropBoxes,
  type DocId,
  type DocSettings,
  type PageInsets,
  type PageSize,
  type ViewRotation,
} from '../ipc';
import { cropsNothing, expandCropInsets, runCropDetection, usableCrop } from '../viewer';
import type { PageLayoutMode } from '../viewer/contract';
import type { CropState, DocTab, DocView, DocViewStore } from './contract';
import { onTabOpening, onTabRefreshed, useDocsStore } from './docs';
import { useSettingsStore } from './settings';

/** 탭 하나의 상태입니다. */
export interface DocViewTab {
  /** 책에 기억한 값입니다. */
  settings: DocSettings;
  /** 보기 회전입니다(기억하지 않음). */
  viewRotation: ViewRotation;
  /** `settings.crop` 을 쪽별로 펼치고 보호할 쪽을 null 로 둔 값입니다. 계산 결과가 없거나 꺼져 있으면 null 입니다. */
  cropInsets: ReadonlyArray<PageInsets | null> | null;
}

export interface DocViewState extends DocViewStore {
  /** 탭 id → 상태입니다. 열린 탭마다 있고 탭이 닫히면 지웁니다. */
  tabs: ReadonlyMap<string, DocViewTab>;
}

/** 아직 보내지 않은 쓰기입니다. 같은 경로면 보내기 전까지 마지막 값으로 바꿉니다. */
interface QueuedWrite {
  path: string;
  settings: DocSettings;
}

/** 탭별 내부 자료입니다. */
interface TabData {
  path: string;
  docId: DocId;
  pageSizes: readonly PageSize[];
  /** 책 설정을 읽었는지 여부입니다. 읽기 전에는 쓰지 않습니다. */
  loaded: boolean;
  /** 읽기 전에 바꾼 항목입니다. 읽은 값 위에 겹친 뒤 씁니다. */
  early: Partial<DocSettings>;
  /** 읽기 전에 경로가 바뀌었으면 true 입니다(읽은 값을 새 경로에 씀). */
  movedBeforeLoad: boolean;
  /** 쓰기를 순서대로 잇는 사슬입니다. */
  writes: Promise<void>;
  queued: QueuedWrite | null;
  /** 지금 돌고 있는 내용 상자 계산입니다. */
  crop: { cancel(): void } | null;
  /** 지금 계산의 표식입니다. 취소된 계산이 늦게 알려 온 값을 버리는 데 씁니다. */
  cropToken: object | null;
  /** 계산 결과를 쪽별로 펼친 값(보호를 입히기 전)입니다. 없으면 null 입니다. */
  expanded: ReadonlyArray<PageInsets | null> | null;
  /** 자르지 않고 둘 쪽(그 쪽의 주석이 잘라 낼 범위에 걸침, `setCropGuard`)입니다. */
  guard: Set<number>;
  /** '재는 중' 알림을 띄운 계산의 표식입니다. 그 계산의 첫 결과가 오면 결과 알림을 한 번 띄우고 지웁니다. */
  noticeToken: object | null;
  /** 읽기 전에 사용자가 켜거나 껐으면 true 입니다. 읽은 뒤 그 결과를 알립니다. */
  announceOnLoad: boolean;
}

const tabData = new Map<string, TabData>();
/** 탭을 목록에 넣기 전에 읽어 둔 책 설정입니다(탭 id → 값). 탭이 생기면 옮기고 지웁니다. */
const prepared = new Map<string, DocSettings>();

const EMPTY_TAB: DocViewTab = { settings: EMPTY_DOC_SETTINGS, viewRotation: 0, cropInsets: null };

/** 여백 잘라 보기 안내 알림의 문구입니다. */
const CROP_NOTICE = {
  on: '여백 잘라 보기를 켰습니다.',
  off: '여백 잘라 보기를 껐습니다.',
  nothing: '이 문서는 잘라 낼 여백이 거의 없습니다.',
  measuring: '여백을 재는 중입니다…',
} as const;

/** 각도를 0·90·180·270 으로 맞춥니다. */
function normalizeRotation(degrees: number): ViewRotation {
  return (((degrees % 360) + 360) % 360) as ViewRotation;
}

/** 두 책 설정이 같은지 봅니다(계산 결과는 같은 객체인지로). null(기본값을 따름)과 false 는 다른 값입니다. */
function sameSettings(a: DocSettings, b: DocSettings): boolean {
  return (
    a.layoutMode === b.layoutMode &&
    a.coverAlone === b.coverAlone &&
    a.cropMargins === b.cropMargins &&
    a.crop === b.crop &&
    a.bookPageStart === b.bookPageStart
  );
}

/** 아무것도 정하지 않은 책 설정인지 봅니다(여백 잘라 보기도 null 이어야 함). */
function isEmptySettings(settings: DocSettings): boolean {
  return sameSettings(settings, EMPTY_DOC_SETTINGS);
}

/** 백엔드에서 읽은 값을 빠진 필드 없이 맞춥니다. */
function completeSettings(raw: DocSettings): DocSettings {
  return { ...EMPTY_DOC_SETTINGS, ...raw };
}

/** 설정 화면의 여백 잘라 보기 기본값입니다. */
function defaultCropMargins(): boolean {
  return useSettingsStore.getState().settings.view.cropMargins;
}

/** 책 설정에 정한 값, 없으면 설정의 기본값으로 정한 실제 여백 잘라 보기 켜짐 여부입니다. */
function cropOn(settings: DocSettings): boolean {
  return settings.cropMargins ?? defaultCropMargins();
}

/** 열린 탭의 상태 하나를 바꿉니다. 목록에 없는 탭이면 아무 일도 하지 않습니다. */
function patchTab(tabId: string, patch: (tab: DocViewTab) => DocViewTab): void {
  useDocViewStore.setState((state) => {
    const current = state.tabs.get(tabId);
    if (!current) return state;
    const next = patch(current);
    if (next === current) return state;
    const tabs = new Map(state.tabs);
    tabs.set(tabId, next);
    return { tabs };
  });
}

/** 탭의 지금 책 설정입니다. */
function settingsOf(tabId: string): DocSettings | null {
  return useDocViewStore.getState().tabs.get(tabId)?.settings ?? null;
}

/**
 * 펼친 값에 보호할 쪽을 입힙니다(그 쪽은 null). 실제로 바뀌는 쪽이 없으면 받은 배열을 그대로 돌려줘,
 * 뷰어가 배열 정체성 변화로 배치를 다시 만들지 않게 합니다.
 */
function guardInsets(
  expanded: ReadonlyArray<PageInsets | null> | null,
  guard: ReadonlySet<number>,
): ReadonlyArray<PageInsets | null> | null {
  if (!expanded) return null;
  let result: Array<PageInsets | null> | null = null;
  for (const page of guard) {
    if (!expanded[page]) continue;
    result ??= [...expanded];
    result[page] = null;
  }
  return result ?? expanded;
}

/** 펼친 값을 바꾸고 보호를 입혀 뷰어에 넘기는 값으로 둡니다. */
function setExpanded(tabId: string, data: TabData, expanded: ReadonlyArray<PageInsets | null> | null): void {
  data.expanded = expanded;
  const cropInsets = guardInsets(expanded, data.guard);
  patchTab(tabId, (tab) => (tab.cropInsets === cropInsets ? tab : { ...tab, cropInsets }));
}

/** 이 탭의 여백 잘라 보기 안내 알림을 띄웁니다. 같은 탭의 앞 안내는 바꿔 끼웁니다(`key`). */
function pushCropNotice(tabId: string, message: string): void {
  useDocsStore.getState().pushNotice(message, undefined, { tone: 'info', key: `crop:${tabId}`, tabId });
}

/** 계산 결과를 알리는 문구입니다. */
function cropResultMessage(crop: CropBoxes): string {
  return cropsNothing(crop) ? CROP_NOTICE.nothing : CROP_NOTICE.on;
}

/**
 * 책 설정을 탭의 경로에 씁니다. 같은 탭의 앞 쓰기가 끝난 뒤에 보내고, 아직 보내지 않은 쓰기가 같은 경로에 있으면
 * 그 값을 바꿔 한 번만 보냅니다(내용 상자 계산이 값을 자주 알려 와도 파일을 그만큼 쓰지 않게). 실패하면 알림만 남깁니다.
 */
function persist(data: TabData, settings: DocSettings, failure = '보기 설정을 저장하지 못했습니다.'): void {
  if (data.queued && data.queued.path === data.path) {
    data.queued.settings = settings;
    return;
  }
  const item: QueuedWrite = { path: data.path, settings };
  data.queued = item;
  data.writes = data.writes.then(async () => {
    if (data.queued === item) data.queued = null;
    try {
      await getBackend().setDocSettings(item.path, { ...item.settings });
    } catch (error) {
      useDocsStore.getState().pushNotice(failure, error);
    }
  });
}

/** 책 설정 일부를 바꾸고 씁니다. 읽기 전이면 바꾼 항목을 모아 두었다가 읽은 뒤 씁니다. 바뀌었으면 true 입니다. */
function changeSettings(tabId: string, patch: Partial<DocSettings>): boolean {
  const data = tabData.get(tabId);
  const current = settingsOf(tabId);
  if (!data || !current) return false;
  const next: DocSettings = { ...current, ...patch };
  if (sameSettings(current, next)) return false;
  patchTab(tabId, (tab) => ({ ...tab, settings: next }));
  if (data.loaded) persist(data, next);
  else Object.assign(data.early, patch);
  return true;
}

/** 내용 상자 계산을 멈추고 뷰어에 넘기는 값을 지웁니다. 기다리던 결과 알림도 버립니다. */
function stopCrop(tabId: string, data: TabData): void {
  data.crop?.cancel();
  data.crop = null;
  data.cropToken = null;
  data.noticeToken = null;
  setExpanded(tabId, data, null);
}

/**
 * 내용 상자 계산을 (다시) 시작합니다. 보관한 결과가 지금 쪽 수와 맞으면 바로 그 값으로 자르고,
 * 계산기는 끝나지 않은 결과를 이어서 검사합니다(끝난 결과면 아무것도 하지 않음). 알려 온 값은 책 설정에 보관하고,
 * 보호할 쪽을 다시 입혀 뷰어에 넘깁니다. '재는 중' 알림을 띄운 계산이면 첫 결과를 한 번 알립니다.
 */
function startCrop(tabId: string, data: TabData): void {
  data.crop?.cancel();
  const settings = settingsOf(tabId);
  if (!settings) return;
  const pageCount = data.pageSizes.length;
  const previous: CropBoxes | null = settings.crop;
  // 쪽 수나 판정 기준 번호가 다른 옛 결과는 쓰지 않습니다(계산기가 표본부터 다시 잼).
  const usable = usableCrop(previous, pageCount);
  setExpanded(tabId, data, usable ? expandCropInsets(usable, pageCount) : null);

  const token = {};
  data.cropToken = token;
  data.crop = null;
  const job = runCropDetection({
    docId: data.docId,
    pageSizes: data.pageSizes,
    backend: getBackend(),
    previous,
    onUpdate: (crop) => {
      // 취소됐거나(끄기·쪽 편집·탭 닫기) 새 계산이 시작됐으면 늦게 온 값을 버립니다.
      if (tabData.get(tabId) !== data || data.cropToken !== token) return;
      const current = settingsOf(tabId);
      if (!current || !cropOn(current)) return;
      const next: DocSettings = { ...current, crop };
      data.expanded = expandCropInsets(crop, data.pageSizes.length);
      const cropInsets = guardInsets(data.expanded, data.guard);
      patchTab(tabId, (tab) => ({ ...tab, settings: next, cropInsets }));
      persist(data, next);
      if (data.noticeToken === token) {
        data.noticeToken = null;
        pushCropNotice(tabId, cropResultMessage(crop));
      }
    },
  });
  // 계산기가 시작하자마자 끝났다면(같은 틱의 알림) 그사이 다른 계산이 시작됐을 수 있으므로 표식이 같을 때만 남깁니다.
  if (data.cropToken === token) data.crop = job;
  else job.cancel();
}

/**
 * 사용자가 켜서 계산을 시작한 직후의 안내입니다. 쓸 수 있는 결과가 이미 있으면(보관한 결과, 같은 틱에 끝난 계산)
 * 결과를 바로 알리고, 없으면 '재는 중'을 알린 뒤 그 계산의 첫 결과를 기다립니다(`startCrop` 의 onUpdate).
 */
function announceCropStart(tabId: string, data: TabData): void {
  const tab = useDocViewStore.getState().tabs.get(tabId);
  const crop = tab?.cropInsets ? usableCrop(tab.settings.crop, data.pageSizes.length) : null;
  if (crop) {
    data.noticeToken = null;
    pushCropNotice(tabId, cropResultMessage(crop));
    return;
  }
  data.noticeToken = data.cropToken;
  pushCropNotice(tabId, CROP_NOTICE.measuring);
}

/**
 * 읽은 책 설정을 탭에 넣습니다. 읽기 전에 바꾼 값을 위에 겹치고, 필요하면 쓰고, 여백 잘라 보기가 켜져 있으면
 * (책 값, 없으면 설정의 기본값) 계산을 시작합니다. 읽기 전에 사용자가 켜고 껐으면 그 결과를 여기서 알립니다.
 */
function applyLoaded(tabId: string, data: TabData, read: DocSettings): void {
  const settings: DocSettings = { ...read, ...data.early };
  const changedBeforeLoad = Object.keys(data.early).length > 0;
  const announce = data.announceOnLoad;
  data.loaded = true;
  data.early = {};
  data.announceOnLoad = false;
  patchTab(tabId, (tab) => ({ ...tab, settings }));
  if (changedBeforeLoad || (data.movedBeforeLoad && !isEmptySettings(settings))) persist(data, settings);
  data.movedBeforeLoad = false;
  if (cropOn(settings)) {
    startCrop(tabId, data);
    if (announce) announceCropStart(tabId, data);
  } else if (announce) {
    pushCropNotice(tabId, CROP_NOTICE.off);
  }
}

/** 새 탭의 상태를 만들고 책 설정을 넣습니다(미리 읽어 둔 값이 있으면 그것, 없으면 지금 읽음). */
function loadTab(tab: DocTab): void {
  const data: TabData = {
    path: tab.doc.path,
    docId: tab.doc.docId,
    pageSizes: tab.pageSizes,
    loaded: false,
    early: {},
    movedBeforeLoad: false,
    writes: Promise.resolve(),
    queued: null,
    crop: null,
    cropToken: null,
    expanded: null,
    guard: new Set(),
    noticeToken: null,
    announceOnLoad: false,
  };
  tabData.set(tab.id, data);
  useDocViewStore.setState((state) => {
    const tabs = new Map(state.tabs);
    tabs.set(tab.id, EMPTY_TAB);
    return { tabs };
  });

  const ready = prepared.get(tab.id);
  if (ready) {
    prepared.delete(tab.id);
    applyLoaded(tab.id, data, ready);
    return;
  }
  void getBackend()
    .docSettings(tab.doc.path)
    .then(
      (read) => {
        if (tabData.get(tab.id) === data) applyLoaded(tab.id, data, completeSettings(read));
      },
      (error: unknown) => {
        if (tabData.get(tab.id) !== data) return;
        applyLoaded(tab.id, data, EMPTY_DOC_SETTINGS);
        useDocsStore.getState().pushNotice('이 문서에 기억한 보기 설정을 읽지 못했습니다.', error);
      },
    );
}

/** 탭을 목록에 넣기 전에 책 설정을 읽어 둡니다(`onTabOpening`). 실패하면 알림을 남기고 빈 설정으로 엽니다. */
async function prepareTab(tab: DocTab): Promise<void> {
  try {
    prepared.set(tab.id, completeSettings(await getBackend().docSettings(tab.doc.path)));
  } catch (error) {
    prepared.set(tab.id, EMPTY_DOC_SETTINGS);
    useDocsStore.getState().pushNotice('이 문서에 기억한 보기 설정을 읽지 못했습니다.', error);
  }
}

/** 탭의 문서 정보가 바뀐 것을 따라갑니다. 경로가 바뀌었으면(다른 이름으로 저장) 지금 값을 새 경로에도 씁니다. */
function followTab(tab: DocTab, data: TabData): void {
  data.docId = tab.doc.docId;
  data.pageSizes = tab.pageSizes;
  if (data.path === tab.doc.path) return;
  data.path = tab.doc.path;
  if (!data.loaded) {
    data.movedBeforeLoad = true;
    return;
  }
  const settings = settingsOf(tab.id);
  if (settings && !isEmptySettings(settings)) persist(data, settings, '보기 설정을 새 파일로 옮기지 못했습니다.');
}

/** 열린 탭에 맞춰 상태를 만들고, 지우고(돌던 계산 취소, 보호할 쪽도 함께), 문서 정보 변경을 따라갑니다. */
function syncWithDocs(tabs: readonly DocTab[]): void {
  const open = new Set(tabs.map((tab) => tab.id));
  for (const tab of tabs) {
    const data = tabData.get(tab.id);
    if (data) followTab(tab, data);
    else loadTab(tab);
  }
  const closed = [...tabData.keys()].filter((tabId) => !open.has(tabId));
  if (closed.length === 0) return;
  for (const tabId of closed) {
    tabData.get(tabId)?.crop?.cancel();
    tabData.delete(tabId);
    prepared.delete(tabId);
    viewCache.delete(tabId);
  }
  useDocViewStore.setState((state) => {
    const next = new Map(state.tabs);
    for (const tabId of closed) next.delete(tabId);
    return { tabs: next };
  });
}

/**
 * 쪽 편집 뒤 보관한 내용 상자를 버리고, 여백 잘라 보기가 켜져 있으면 새 쪽으로 다시 계산합니다.
 * 쪽 번호가 달라졌으므로 보호할 쪽도 비웁니다(화면이 새 쪽 번호로 다시 알려 줌).
 * '재는 중' 알림을 띄우고 결과를 기다리던 중이었으면 새 계산의 첫 결과를 알립니다.
 */
function handleRefresh(tabId: string): void {
  const data = tabData.get(tabId);
  const settings = settingsOf(tabId);
  if (!data || !settings) return;
  const waiting = data.noticeToken !== null;
  stopCrop(tabId, data);
  data.guard.clear();
  if (settings.crop !== null) changeSettings(tabId, { crop: null });
  if (!data.loaded || !cropOn(settings)) return;
  startCrop(tabId, data);
  if (waiting) data.noticeToken = data.cropToken;
}

/**
 * 설정의 여백 잘라 보기 기본값이 바뀐 것을 따라갑니다. 책에 따로 정하지 않은(null) 읽은 탭만 계산을 시작하거나 멈추고,
 * 사용자가 그 탭에서 켜고 끈 것이 아니므로 알림은 띄우지 않습니다.
 */
function followCropDefault(on: boolean): void {
  for (const [tabId, data] of tabData) {
    const settings = settingsOf(tabId);
    if (!data.loaded || !settings || settings.cropMargins !== null) continue;
    if (on) startCrop(tabId, data);
    else stopCrop(tabId, data);
  }
}

export const useDocViewStore = create<DocViewState>()(() => ({
  tabs: new Map(),
  setLayoutMode: (tabId, mode: PageLayoutMode) => void changeSettings(tabId, { layoutMode: mode }),
  setCoverAlone: (tabId, on) => void changeSettings(tabId, { coverAlone: on }),
  setCropMargins: (tabId, on) => {
    const before = settingsOf(tabId);
    if (!before) return;
    const wasOn = cropOn(before);
    if (!changeSettings(tabId, { cropMargins: on })) return;
    // 기본값과 같은 값을 책에 정한 것뿐이면 켜짐 여부가 그대로이므로 계산도 알림도 그대로 둡니다.
    if (wasOn === on) return;
    const data = tabData.get(tabId);
    if (!data) return;
    // 읽기 전이면 읽은 뒤(applyLoaded) 보관한 결과로 시작하고 그때 알립니다.
    if (!data.loaded) {
      data.announceOnLoad = true;
      return;
    }
    if (on) {
      startCrop(tabId, data);
      announceCropStart(tabId, data);
    } else {
      stopCrop(tabId, data);
      pushCropNotice(tabId, CROP_NOTICE.off);
    }
  },
  setCropGuard: (tabId, page, on) => {
    const data = tabData.get(tabId);
    if (!data || data.guard.has(page) === on) return;
    if (on) data.guard.add(page);
    else data.guard.delete(page);
    // 원래 자르지 않는 쪽(예외·결과 없음)이면 뷰어에 넘기는 값이 그대로이므로 같은 배열을 둡니다.
    if (!data.expanded?.[page]) return;
    setExpanded(tabId, data, data.expanded);
  },
  rotateView: (tabId, by) =>
    patchTab(tabId, (tab) => ({ ...tab, viewRotation: normalizeRotation(tab.viewRotation + by) })),
  setBookPageStart: (tabId, start) => void changeSettings(tabId, { bookPageStart: start }),
}));

/** 설정의 기본값입니다(책에 따로 정하지 않은 항목이 따라감). */
interface ViewDefaults {
  layoutMode: PageLayoutMode;
  coverAlone: boolean;
  cropMargins: boolean;
}

/**
 * 여백 잘라 보기의 상태를 정합니다. 켜져 있고 쓸 수 있는 결과(뷰어에 넘기는 값, 그리고 쪽 수·판정 기준 번호가 맞는
 * 보관 결과 `usableCrop`)가 없으면 재는 중, 결과가 잘라 낼 것이 거의 없으면 'none'(모든 쪽 null), 아니면 'on' 입니다.
 * 뷰어에 넘기는 값의 길이가 쪽 수입니다.
 */
function cropStateOf(tab: DocViewTab, on: boolean): CropState {
  if (!on) return 'off';
  const crop = tab.cropInsets ? usableCrop(tab.settings.crop, tab.cropInsets.length) : null;
  if (!crop) return 'measuring';
  return cropsNothing(crop) ? 'none' : 'on';
}

/** 탭 상태와 설정의 기본값으로 적용할 보기 상태를 만듭니다. */
function resolveView(tab: DocViewTab | undefined, defaults: ViewDefaults): DocView {
  const current = tab ?? EMPTY_TAB;
  const cropMargins = current.settings.cropMargins ?? defaults.cropMargins;
  return {
    layoutMode: current.settings.layoutMode ?? defaults.layoutMode,
    coverAlone: current.settings.coverAlone ?? defaults.coverAlone,
    cropMargins,
    cropState: cropStateOf(current, cropMargins),
    cropInsets: cropMargins ? current.cropInsets : null,
    viewRotation: current.viewRotation,
    bookPageStart: current.settings.bookPageStart,
  };
}

/** 두 보기 상태가 같은지 봅니다(쪽별 잘라 내기 값은 같은 배열인지로). */
function sameView(a: DocView, b: DocView): boolean {
  return (
    a.layoutMode === b.layoutMode &&
    a.coverAlone === b.coverAlone &&
    a.cropMargins === b.cropMargins &&
    a.cropState === b.cropState &&
    a.cropInsets === b.cropInsets &&
    a.viewRotation === b.viewRotation &&
    a.bookPageStart === b.bookPageStart
  );
}

/** 탭 id('' 는 탭 없음) → 마지막으로 돌려준 보기 상태입니다. 값이 같으면 이 객체를 다시 돌려줍니다. */
const viewCache = new Map<string, DocView>();

/** 값이 같으면 전에 돌려준 객체를, 다르면 새 객체를 기억해 돌려줍니다. 열린 탭과 '탭 없음'만 기억합니다. */
function stableView(tabId: string | null | undefined, tab: DocViewTab | undefined, next: DocView): DocView {
  if (tabId && !tab) return next;
  const key = tabId ?? '';
  const previous = viewCache.get(key);
  if (previous && sameView(previous, next)) return previous;
  viewCache.set(key, next);
  return next;
}

/** 탭에 지금 적용된 보기 상태를 돌려줍니다(훅 밖에서 씀). 탭 id 가 없으면 설정의 기본값입니다. */
export function docViewOf(tabId: string | null | undefined): DocView {
  const tab = tabId ? useDocViewStore.getState().tabs.get(tabId) : undefined;
  const view = useSettingsStore.getState().settings.view;
  return stableView(
    tabId,
    tab,
    resolveView(tab, { layoutMode: view.layoutMode, coverAlone: view.spreadCoverAlone, cropMargins: view.cropMargins }),
  );
}

/** 탭에 지금 적용된 보기 상태를 구독합니다. 값이 같으면 같은 객체를 돌려줍니다(뷰어 옵션 memo 가 흔들리지 않게). */
export function useDocView(tabId: string | null | undefined): DocView {
  const tab = useDocViewStore((state) => (tabId ? state.tabs.get(tabId) : undefined));
  const layoutMode = useSettingsStore((state) => state.settings.view.layoutMode);
  const coverAlone = useSettingsStore((state) => state.settings.view.spreadCoverAlone);
  const cropMargins = useSettingsStore((state) => state.settings.view.cropMargins);
  return stableView(tabId, tab, resolveView(tab, { layoutMode, coverAlone, cropMargins }));
}

/** 책에 보기 방식을 따로 정했는지 봅니다(정하지 않았으면 설정의 기본값을 따라감). */
export function followsDefaultLayout(tabId: string): boolean {
  return (useDocViewStore.getState().tabs.get(tabId)?.settings.layoutMode ?? null) === null;
}

/** 스토어와 내부 자료를 처음으로 되돌립니다(테스트용). 돌고 있던 계산은 취소합니다. */
export function resetDocViewStore(): void {
  for (const data of tabData.values()) data.crop?.cancel();
  tabData.clear();
  prepared.clear();
  viewCache.clear();
  useDocViewStore.setState({ tabs: new Map() });
  syncWithDocs(useDocsStore.getState().tabs);
}

useDocsStore.subscribe((state, previous) => {
  if (state.tabs !== previous.tabs) syncWithDocs(state.tabs);
});
useSettingsStore.subscribe((state, previous) => {
  const on = state.settings.view.cropMargins;
  if (on !== previous.settings.view.cropMargins) followCropDefault(on);
});
onTabOpening(prepareTab);
onTabRefreshed(handleRefresh);
