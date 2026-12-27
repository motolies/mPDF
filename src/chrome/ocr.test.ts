import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { IpcFailure, setBackend, type Backend, type OcrProgress } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { createMemoryStorage, resetDocsStore, setPrefStorage, useDocsStore } from '../store';
import { resetDialogs, settleDialog, useDialogStore } from './dialogs';
import { cancelOcr, dismissOcr, keepOcrSource, ocrRanges, runOcr, showOcr, useOcr } from './ocr';

const ranges = [{ first: 0, last: 2 }];
const progress: OcrProgress = { processed: 3, total: 3, recognized: 2, skipped: 1, phase: 'saving' };
let backend: Backend;
let tabId: string;

beforeEach(async () => {
  setPrefStorage(createMemoryStorage());
  resetDocsStore();
  resetDialogs();
  backend = createMockBackend();
  setBackend(backend);
  tabId = (await useDocsStore.getState().openPath('/문서/책.pdf'))!;
  showOcr(tabId);
});

afterEach(() => {
  setBackend(null);
  useOcr.setState(useOcr.getInitialState());
  vi.restoreAllMocks();
});

describe('문서 글자 인식', () => {
  it('범위 순서를 맞추고 중복과 연속 쪽을 합칩니다', () => {
    expect(ocrRanges('3-5, 1-3, 6, 9-', 10)).toEqual({
      ok: true, ranges: [{ first: 0, last: 5 }, { first: 8, last: 9 }], total: 8,
    });
    expect(ocrRanges('1-11', 10).ok).toBe(false);
  });

  it('대상 파일 선택을 취소하거나 원본을 고르면 인식하지 않습니다', async () => {
    vi.spyOn(backend, 'pickSavePath').mockResolvedValueOnce(null).mockResolvedValueOnce('/문서/책.pdf');
    const start = vi.spyOn(backend, 'startDocumentOcr');
    await runOcr(ranges, 3);
    await runOcr(ranges, 3);
    expect(start).not.toHaveBeenCalled();
    expect(useOcr.getState().phase).toBe('edit');
  });

  it('이미 있는 파일은 새 이름을 고르도록 입력 화면으로 돌아갑니다', async () => {
    vi.spyOn(backend, 'startDocumentOcr').mockRejectedValue(new IpcFailure('target-exists', 'file exists'));
    await runOcr(ranges, 3);
    expect(useOcr.getState()).toMatchObject({ phase: 'edit', progress: null });
    expect(useOcr.getState().message).toContain('새 파일 이름');
  });

  it('변경 사항 저장 확인을 취소하면 인식하지 않습니다', async () => {
    useDocsStore.getState().setTabDirty(tabId, true);
    const start = vi.spyOn(backend, 'startDocumentOcr');
    const run = runOcr(ranges, 3);
    await vi.waitFor(() => expect(useDialogStore.getState().queue.length).toBe(1));
    settleDialog(useDialogStore.getState().queue[0]!.id, 'cancel');
    await run;
    expect(start).not.toHaveBeenCalled();
    expect(useOcr.getState().phase).toBe('edit');
  });

  it('백그라운드 진행 중에는 원본만 닫기를 막고 완료 후 늦은 진행 통지를 무시합니다', async () => {
    let notify!: (value: OcrProgress) => void;
    let finish!: (value: OcrProgress) => void;
    backend.startDocumentOcr = (_doc, _path, _ranges, _id, report) => new Promise((resolve) => {
      notify = report;
      finish = resolve;
    });
    const run = runOcr(ranges, 3);
    await vi.waitFor(() => expect(useOcr.getState().phase).toBe('running'));
    dismissOcr();
    expect(useOcr.getState().background).toBe(true);
    expect(keepOcrSource('other')).toBe(false);
    expect(keepOcrSource(tabId)).toBe(true);
    expect(useOcr.getState().background).toBe(false);
    finish(progress);
    await run;
    notify({ ...progress, processed: 1 });
    expect(useOcr.getState()).toMatchObject({ phase: 'done', progress, path: '/mock/책-OCR.pdf' });
    expect(keepOcrSource(tabId)).toBe(false);
  });

  it('취소 요청을 보낸 뒤 셸이 작업을 끝냈을 때만 상태를 비웁니다', async () => {
    let fail!: (error: unknown) => void;
    backend.startDocumentOcr = () => new Promise((_, reject) => { fail = reject; });
    const cancel = vi.spyOn(backend, 'cancelDocumentOcr');
    const run = runOcr(ranges, 3);
    await vi.waitFor(() => expect(useOcr.getState().phase).toBe('running'));
    await cancelOcr();
    expect(cancel).toHaveBeenCalledWith(useOcr.getState().jobId);
    expect(useOcr.getState().phase).toBe('cancelling');
    fail(new IpcFailure('cancelled', 'cancelled'));
    await run;
    expect(useOcr.getState().tab).toBeNull();
  });
});
