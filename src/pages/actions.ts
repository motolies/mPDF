// 쪽 작업의 흐름(적용·닫기 확인·인쇄·나누기·합치기)입니다. 화면(React)과 분리해 단위 테스트합니다.
// 백엔드는 `getBackend()` 로만 부르고, 묻는 것은 `askChoice`(쪽 작업 대화상자)로 합니다.
// 새 쪽 번호의 책갈피·책 쪽 번호 맞춤은 쪽 편집과 같은 파일 쓰기(applyPageEdits)에 함께 기록합니다. 따로 쓰면
// 그 사이 '저장 안 함'으로 닫았을 때 파일에 옛 쪽 번호의 책갈피가 남습니다.
// 파일 쓰기가 성공한 뒤의 탭 갱신이 실패하면 파일은 이미 바뀐 상태이므로 알림만 남기고 되돌리지 않습니다
// (다시 열면 파일 기준으로 맞춰짐).
import { errorText } from '../chrome/error-messages';
import { evictThumbnails } from '../chrome/thumbnail-loader';
import { getBackend, type DocState, type DocumentInfo, type PageRange } from '../ipc';
import { adoptWrittenDocState, currentDocState, hasUnsavedAnnotationOps, holdDocState, whenDocStateReady } from '../store';
import { useAnnotStore } from '../store/annots';
import { useBookmarkStore } from '../store/bookmarks';
import { registerCloseGuard } from '../store/close-guard';
import type { DocTab } from '../store/contract';
import { useDocViewStore } from '../store/doc-view';
import { fileNameOf, onTabRefreshed, useDocsStore } from '../store/docs';
import { getViewer } from '../viewer';
import type { PageMapping } from './contract';
import { askChoice } from './dialogs';
import { isEdited, pageMapping, summarizeEdit, toPageEdit } from './edit-model';
import { mapBookPageStart, mapPageAfterEdit, remapBookmarks } from './mapping';
import { hasPendingEdits, usePagesStore } from './pages-store';

/** 적용 방식입니다. 'replace' 는 열린 파일을 바꾸고, 'save-as' 는 새 파일에 씁니다(원본은 그대로). */
export type ApplyMode = 'replace' | 'save-as';

/** 다음 화면 갱신까지 기다립니다(편집을 끝낸 오버레이가 초안을 commit 하거나, 뷰어가 새 배치를 만들 시간). */
export function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

/** 탭을 찾습니다. */
function findTab(tabId: string): DocTab | null {
  return useDocsStore.getState().tabs.find((tab) => tab.id === tabId) ?? null;
}

/** 경로 비교용 값입니다(대소문자를 구분하지 않는 파일 시스템도 있어 소문자로 맞춤). */
function pathKey(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase();
}

/** 확장자를 뺀 파일 이름입니다. */
export function baseNameOf(path: string): string {
  const name = fileNameOf(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** 저장 대화상자에 넣을 이름입니다. 예: `책.pdf` + '발췌' → `책-발췌.pdf`. */
export function suggestedFileName(path: string, suffix: string): string {
  return `${baseNameOf(path)}-${suffix}.pdf`;
}

/** 텍스트 상자·메모를 편집 중이면 끝내고, 초안이 commit 될 때까지 한 화면 기다립니다. */
async function finishTextEditing(tabId: string): Promise<void> {
  const store = useAnnotStore.getState();
  if (!store.tabs.get(tabId)?.editingId) return;
  store.setEditing(tabId, null);
  await nextFrame();
}

/** 탭에 저장하지 않은 변경(주석·책갈피·책 쪽 번호 맞춤)이 있는지 확인합니다. */
function hasUnsavedChanges(tabId: string): boolean {
  return Boolean(findTab(tabId)?.dirty);
}

/** 탭에 저장하지 않은 주석이 있는지 확인합니다. 책갈피가 결과물에 들어가지 않는 일(인쇄·합치기)에서 씁니다. */
function annotationsDirty(tabId: string): boolean {
  return Boolean(useAnnotStore.getState().tabs.get(tabId)?.dirty);
}

/** 쪽 편집 후 복원할 기본 화면의 현재 쪽입니다. 뷰어가 없으면 개요의 포커스 쪽, 그것도 없으면 0 입니다. */
function currentPage(tabId: string): number {
  try {
    const view = getViewer(tabId, 'primary')?.getSavedView();
    if (view) return view.page;
  } catch (error) {
    console.warn('현재 쪽을 읽지 못했습니다', error);
  }
  return usePagesStore.getState().tabs.get(tabId)?.selection.focus ?? 0;
}

/**
 * 쪽 편집과 함께 파일에 쓸 문서 상태 묶음을 새 쪽 번호로 만듭니다. 지운 쪽의 책갈피는 버리고, 맞춘 쪽이 지워졌으면
 * 뒤쪽의 가장 가까운 남은 쪽으로 옮깁니다. 읽던 자리는 옮긴 쪽의 맨 위입니다. 지금 묶음을 알 수 없으면 null 입니다.
 */
function docStateAfterEdit(tabId: string, mapping: PageMapping, oldPage: number): DocState | null {
  const current = currentDocState(tabId);
  if (!current) return null;
  return {
    bookmarks: remapBookmarks(current.bookmarks, mapping),
    bookPageStart: mapBookPageStart(mapping, current.bookPageStart),
    view: { page: mapPageAfterEdit(mapping, current.view?.page ?? oldPage), pageOffset: 0, savedAt: Date.now() },
  };
}

/**
 * 파일에 쓴 묶음을 화면 값으로 삼습니다. 파일에 쓰는 사이 사용자가 바꾼 책갈피·책 쪽 번호 맞춤은 새 쪽 번호로 옮겨
 * 미저장 변경으로 남깁니다. 바뀐 것이 없으면 옮긴 값이 파일의 값과 같아 미저장이 되지 않습니다.
 */
function settleDocState(tabId: string, mapping: PageMapping, written: DocState | null): void {
  const screen = docStateAfterEdit(tabId, mapping, 0);
  adoptWrittenDocState(tabId, written);
  if (!screen) return;
  void useBookmarkStore.getState().replaceAll(tabId, screen.bookmarks);
  useDocViewStore.getState().setBookPageStart(tabId, screen.bookPageStart);
}

/**
 * 쪽 편집을 파일에 적용합니다. 성공하면 true 이고, 취소·실패하면 false 이며 편집 상태는 그대로 남습니다.
 * 순서: (다른 이름이면) 경로 고르기 → (열린 파일에서 쪽을 지우면) 확인 → 책갈피 읽기 기다리기
 *      → (미저장 변경이 있으면) 저장 확인·저장 → applyPageEdits(새 쪽 번호의 문서 상태 묶음 포함)
 *      → 탭 갱신(refreshTab)과 같은 틱에 책갈피·책 쪽 번호 맞춤의 화면 값 맞추기 → 썸네일 캐시 비우기 → 편집 새로 시작
 *      → 현재 쪽 옮기기(이동 기록에 남기지 않음).
 */
export async function applyPageEditsFlow(tabId: string, mode: ApplyMode): Promise<boolean> {
  const pages = usePagesStore.getState();
  const editor = pages.tabs.get(tabId);
  const tab = findTab(tabId);
  if (!editor || !tab || editor.busy) return false;
  const state = editor.present;
  if (!isEdited(state)) return true;
  const summary = summarizeEdit(state);
  if (summary.remaining === 0) {
    pages.announce(tabId, '모든 쪽을 지울 수는 없습니다. 한 쪽 이상 남겨 두세요.');
    return false;
  }

  let releaseDocState: () => void = () => {};
  pages.setBusy(tabId, true);
  try {
    let targetPath: string | undefined;
    if (mode === 'save-as') {
      const picked = await getBackend().pickSavePath(suggestedFileName(tab.doc.path, '편집'));
      if (!picked) return false;
      const other = useDocsStore.getState().tabs.find((item) => item.id !== tabId && pathKey(item.doc.path) === pathKey(picked));
      if (other) {
        useDocsStore.getState().pushNotice(`다른 탭에서 열려 있는 파일에는 쓸 수 없습니다: ${other.title}`);
        return false;
      }
      // 지금 파일과 같은 경로를 고르면 열린 파일을 바꾸는 것과 같으므로 아래 삭제 확인을 거칩니다.
      if (pathKey(picked) !== pathKey(tab.doc.path)) targetPath = picked;
    }

    if (targetPath === undefined && summary.deleted > 0) {
      const choice = await askChoice({
        title: `${summary.deleted}쪽을 지웁니다`,
        paragraphs: [`‘${tab.title}’에서 ${summary.deleted}쪽을 지웁니다. 적용한 뒤에는 되돌릴 수 없습니다.`],
        actions: [
          { value: 'cancel', label: '취소', autoFocus: true },
          { value: 'apply', label: '지우고 적용', tone: 'danger' },
        ],
      });
      if (choice !== 'apply') return false;
    }

    await finishTextEditing(tabId);
    // 묶음 없이 적용하면 책갈피가 옛 쪽 번호로 남으므로, 다 읽기를 기다리고 끝내 읽지 못했으면 적용하지 않습니다.
    if (!(await whenDocStateReady(tabId))) {
      if (findTab(tabId)) {
        useDocsStore
          .getState()
          .pushNotice('책갈피를 읽지 못해 쪽 편집을 적용하지 못했습니다. 문서를 닫았다가 다시 열어 주세요.');
      }
      return false;
    }
    if (hasUnsavedChanges(tabId)) {
      const choice = await askChoice({
        title: '저장하지 않은 변경이 있습니다',
        paragraphs: [
          '쪽 편집을 적용하려면 먼저 주석·책갈피 변경을 저장해야 합니다.',
          targetPath === undefined
            ? `‘${tab.title}’에 변경을 저장한 뒤 쪽 편집을 적용할까요?`
            : `변경은 지금 파일(‘${tab.title}’)에 저장되고, 쪽 편집은 새 파일에만 적용됩니다. 계속할까요?`,
        ],
        actions: [
          { value: 'cancel', label: '취소', autoFocus: true },
          { value: 'save', label: '저장하고 적용', tone: 'primary' },
        ],
      });
      if (choice !== 'save') return false;
      // 저장에 실패하면 주석 스토어가 알림을 띄웁니다.
      usePagesStore.getState().setProgress(tabId, '변경을 저장하는 중…');
      if (!(await useAnnotStore.getState().save(tabId))) return false;
    } else if (hasUnsavedAnnotationOps(tabId)) {
      // 주석이나 책갈피를 바꿨다가 되돌린 경우입니다. 사용자가 보기에는 바뀐 것이 없으므로 묻지 않고,
      // 코어에 남은 변경만 기록해 비웁니다(남아 있으면 쪽 편집이 거절됨).
      usePagesStore.getState().setProgress(tabId, '변경을 정리하는 중…');
      if (!(await useAnnotStore.getState().save(tabId))) return false;
    }

    const oldPage = currentPage(tabId);
    const mapping = pageMapping(state, editor.pageCount);
    // 저장 확인을 거친 뒤에 만들어야 방금 저장한 값이 바탕이 됩니다.
    const docState = docStateAfterEdit(tabId, mapping, oldPage);
    // 묻거나 저장하는 사이 탭이 닫힌 경우입니다.
    if (!docState) return false;
    releaseDocState = holdDocState(tabId);
    let info: DocumentInfo;
    usePagesStore.getState().setProgress(tabId, '쪽 편집을 적용하는 중…');
    try {
      info = await getBackend().applyPageEdits(tab.doc.docId, toPageEdit(state), targetPath, docState);
    } catch (error) {
      useDocsStore.getState().pushNotice('쪽 편집을 적용하지 못했습니다. 편집은 그대로 남아 있습니다.', error, {
        situation: 'page-edit',
        tabId,
      });
      usePagesStore.getState().announce(tabId, '쪽 편집을 적용하지 못했습니다.');
      return false;
    }

    // 여기부터는 파일이 이미 바뀌었습니다. 뒤 단계가 실패해도 알림만 남기고 계속합니다.
    // 탭 갱신이 실패하면(쪽 크기를 다시 못 읽음) 문서 스토어가 알림을 띄우고 false 를 돌려줍니다.
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      settleDocState(tabId, mapping, info.docState ?? null);
    };
    // 새 쪽 구성과 옛 쪽 번호의 책갈피가 함께 보이는 때가 없게, 탭의 문서 정보가 바뀌는 틱에 맞춥니다.
    const offRefreshed = onTabRefreshed((refreshed) => {
      if (refreshed === tabId) settle();
    });
    try {
      await useDocsStore.getState().refreshTab(tabId, info);
    } catch (error) {
      useDocsStore.getState().pushNotice('쪽 편집 뒤 문서를 다시 읽지 못했습니다. 탭을 닫고 다시 열어 주세요.', error);
    } finally {
      offRefreshed();
    }
    evictThumbnails(tab.doc.docId);
    // 갱신이 실패했어도 문서 세션은 이미 새 파일 내용을 가리키므로 파일에 쓴 값으로 맞춥니다
    // (옛 쪽 번호가 남으면 다음 저장 때 그대로 파일에 기록됨).
    settle();
    const newPage = mapPageAfterEdit(mapping, oldPage);
    usePagesStore.getState().restartAfterApply(tabId, info.pageCount, newPage);
    usePagesStore
      .getState()
      .announce(tabId, targetPath ? `쪽 편집을 ‘${fileNameOf(targetPath)}’에 적용했습니다.` : '쪽 편집을 적용했습니다.');
    void moveViewerTo(tabId, newPage);
    return true;
  } finally {
    releaseDocState();
    usePagesStore.getState().setBusy(tabId, false);
  }
}

/**
 * 뷰어가 새 쪽 배치를 만든 뒤(두 화면 뒤) 타일을 모두 버리고 쪽으로 이동합니다.
 * 순서만 바뀌어 쪽 크기가 같으면 쪽 번호로 기억한 타일이 옛 내용일 수 있어 전체를 다시 그리게 합니다.
 * 사용자가 뛴 것이 아닌 자리 맞춤이므로 이동 기록(`jumpTo`)을 거치지 않고 뷰어로 바로 옮깁니다.
 */
async function moveViewerTo(tabId: string, page: number): Promise<void> {
  await nextFrame();
  await nextFrame();
  const viewer = getViewer(tabId, 'primary');
  viewer?.invalidate();
  viewer?.goToPage(page);
}

/** 개요를 닫을 때 적용하지 않은 편집을 어떻게 할지의 답입니다. */
export type CloseChoice = 'close' | 'stay';

/**
 * 개요를 닫아도 되는지 확인합니다. 적용하지 않은 편집이 있으면 버리기·적용·취소를 묻습니다.
 * 버리면 편집을 되돌리고 'close', 적용에 성공하면 'close', 그 밖에는 'stay' 입니다.
 */
export async function confirmCloseOverview(tabId: string): Promise<CloseChoice> {
  if (!hasPendingEdits(tabId)) return 'close';
  const editor = usePagesStore.getState().tabs.get(tabId);
  if (editor?.busy) return 'stay';
  const choice = await askChoice({
    title: '적용하지 않은 쪽 편집이 있습니다',
    paragraphs: ['편집을 파일에 적용할까요? 버리면 되살릴 수 없습니다.'],
    actions: [
      { value: 'discard', label: '버리고 닫기', tone: 'danger', separate: true },
      { value: 'cancel', label: '취소', autoFocus: true },
      { value: 'apply', label: '적용하고 닫기', tone: 'primary' },
    ],
  });
  if (choice === 'discard') {
    usePagesStore.getState().revert(tabId);
    return 'close';
  }
  if (choice === 'apply') return (await applyPageEditsFlow(tabId, 'replace')) ? 'close' : 'stay';
  return 'stay';
}

let closeGuardInstalled = false;

/**
 * 탭·창을 닫을 때 적용하지 않은 쪽 편집이 있으면 버릴지 묻는 가드를 한 번 등록합니다.
 * 개요가 처음 열릴 때 부릅니다(쪽 편집을 쓰지 않는 동안에는 닫기를 늦추지 않도록).
 */
export function installPagesCloseGuard(): void {
  if (closeGuardInstalled) return;
  closeGuardInstalled = true;
  registerCloseGuard(async (tabs) => {
    const pending = tabs.filter((tab) => hasPendingEdits(tab.id));
    if (pending.length === 0) return true;
    const choice = await askChoice({
      title: '적용하지 않은 쪽 편집이 있습니다',
      paragraphs: ['다음 문서의 쪽 편집을 버리고 닫을까요? 버리면 되살릴 수 없습니다.'],
      list: pending.map((tab) => tab.title),
      actions: [
        { value: 'discard', label: '버리고 닫기', tone: 'danger', separate: true },
        { value: 'cancel', label: '취소', autoFocus: true },
      ],
    });
    if (choice !== 'discard') return false;
    for (const tab of pending) usePagesStore.getState().revert(tab.id);
    return true;
  });
}

/** 가드 등록 여부를 처음으로 되돌립니다(테스트용. 가드 자체는 `resetCloseGuards` 로 지움). */
export function resetPagesCloseGuard(): void {
  closeGuardInstalled = false;
}

/**
 * 인쇄합니다. 인쇄는 파일에 저장된 내용만 나오므로, 미저장 주석이 있으면 저장할지 먼저 묻습니다.
 * 책갈피·책 쪽 번호 맞춤은 인쇄물에 나오지 않으므로 그것만 바뀌었으면 묻지 않습니다.
 * 실패하면 알림을 띄웁니다. OS 인쇄 대화상자에서 취소해도 오류가 아닙니다.
 */
export async function printDocumentFlow(tabId: string): Promise<void> {
  const tab = findTab(tabId);
  if (!tab) return;
  await finishTextEditing(tabId);
  if (annotationsDirty(tabId)) {
    const choice = await askChoice({
      title: '저장하지 않은 주석이 있습니다',
      paragraphs: ['인쇄에는 파일에 저장된 내용만 나옵니다. 주석을 저장한 뒤 인쇄할까요?'],
      actions: [
        { value: 'print', label: '저장하지 않고 인쇄', separate: true },
        { value: 'cancel', label: '취소' },
        { value: 'save', label: '저장하고 인쇄', tone: 'primary', autoFocus: true },
      ],
    });
    if (choice === 'save') {
      if (!(await useAnnotStore.getState().save(tabId))) return;
    } else if (choice !== 'print') return;
  }
  try {
    await getBackend().print(tab.doc.docId);
  } catch (error) {
    useDocsStore.getState().pushNotice(`인쇄하지 못했습니다: ${tab.title}`, error, { situation: 'print', tabId });
  }
}

/** 나누기·합치기 결과입니다. */
export type FileJobResult =
  | { status: 'done'; paths: string[]; pageCount: number }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

/** 고른 쪽 범위를 새 파일로 씁니다. 저장 경로를 묻고, 열린 문서는 바꾸지 않습니다. */
export async function extractToFile(tab: DocTab, ranges: readonly PageRange[]): Promise<FileJobResult> {
  const backend = getBackend();
  try {
    const target = await backend.pickSavePath(suggestedFileName(tab.doc.path, '발췌'));
    if (!target) return { status: 'cancelled' };
    if (pathKey(target) === pathKey(tab.doc.path)) return { status: 'error', message: '지금 문서 파일에는 쓸 수 없습니다. 다른 이름을 고르세요.' };
    const pageCount = await backend.extractPages(tab.doc.docId, [...ranges], target);
    return { status: 'done', paths: [target], pageCount };
  } catch (error) {
    // 고른 쪽을 새 파일로 쓰는 일도 나누기 대화상자 안에서 하므로 나누기 상황의 문구를 씁니다(원문은 콘솔에만).
    console.error('고른 쪽을 새 파일로 쓰지 못했습니다', error);
    return { status: 'error', message: errorText(error, 'split') };
  }
}

/** 문서를 `pagesPerFile` 쪽씩 나눠 고른 폴더에 씁니다. */
export async function splitToFolder(tab: DocTab, pagesPerFile: number): Promise<FileJobResult> {
  const backend = getBackend();
  try {
    const folder = await backend.pickFolder();
    if (!folder) return { status: 'cancelled' };
    const paths = await backend.splitEvery(tab.doc.docId, pagesPerFile, folder, baseNameOf(tab.doc.path));
    return { status: 'done', paths, pageCount: tab.doc.pageCount };
  } catch (error) {
    console.error('나누지 못했습니다', error);
    return { status: 'error', message: errorText(error, 'split') };
  }
}

/** 여러 PDF 를 순서대로 합쳐 고른 경로에 씁니다. 합칠 파일 중 하나나 열린 문서의 파일에는 쓰지 않습니다. */
export async function mergeToFile(paths: readonly string[]): Promise<FileJobResult> {
  if (paths.length < 2) return { status: 'error', message: '합칠 파일을 둘 이상 넣으세요.' };
  const backend = getBackend();
  try {
    const target = await backend.pickSavePath(`${baseNameOf(paths[0] ?? '문서')}-합침.pdf`);
    if (!target) return { status: 'cancelled' };
    const key = pathKey(target);
    if (paths.some((path) => pathKey(path) === key)) {
      return { status: 'error', message: '합칠 파일 중 하나에는 쓸 수 없습니다. 다른 이름을 고르세요.' };
    }
    if (useDocsStore.getState().tabs.some((tab) => pathKey(tab.doc.path) === key)) {
      return { status: 'error', message: '열려 있는 문서의 파일에는 쓸 수 없습니다. 다른 이름을 고르세요.' };
    }
    const pageCount = await backend.mergeFiles([...paths], target);
    return { status: 'done', paths: [target], pageCount };
  } catch (error) {
    console.error('합치지 못했습니다', error);
    return { status: 'error', message: `합치지 못했습니다. ${errorText(error, 'merge')}` };
  }
}

/**
 * 합칠 목록 중 미저장 주석이 있는 열린 문서의 제목입니다(저장된 내용만 합쳐진다고 안내).
 * 책갈피는 저장했어도 합친 파일에 들어가지 않으므로, 책갈피만 바뀐 문서는 넣지 않습니다(탭의 `dirty` 를 쓰지 않는 까닭).
 */
export function dirtyOpenTitles(paths: readonly string[]): string[] {
  const keys = new Set(paths.map(pathKey));
  return useDocsStore
    .getState()
    .tabs.filter((tab) => annotationsDirty(tab.id) && keys.has(pathKey(tab.doc.path)))
    .map((tab) => tab.title);
}
