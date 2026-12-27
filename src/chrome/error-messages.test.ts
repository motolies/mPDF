import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { setBackend, type ErrorCode } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { createMemoryStorage, resetDocsStore, setPrefStorage, useDocsStore, useSettingsStore } from '../store';
import type { ErrorSituation } from '../store/docs';
import { describeError, errorText } from './error-messages';
import { noticeText } from './Notices';

const ALL_CODES: readonly ErrorCode[] = [
  'password-required',
  'invalid-document',
  'not-found',
  'permission-denied',
  'disk-full',
  'file-changed',
  'file-structure-changed',
  'target-open-elsewhere',
  'already-open',
  'close-declined',
  'ocr-busy',
  'target-exists',
  'cancelled',
  'engine-unavailable',
  'other',
];
const ALL_SITUATIONS: readonly ErrorSituation[] = [
  'open',
  'open-recent',
  'save',
  'save-as',
  'page-edit',
  'split',
  'merge',
  'print',
  'export',
  'general',
];

/** 사용자 문구에 들어가면 안 되는 내부 낱말입니다. */
const JARGON = /세션|저널|PDFium|작업 스레드|텍스트 레이어|IPC|invoke|panic/i;

describe('오류 문구 표', () => {
  it('모든 종류·상황에서 내부 낱말 없이 문구를 돌려주고, 취소만 빈 문구입니다', () => {
    for (const code of ALL_CODES) {
      for (const situation of ALL_SITUATIONS) {
        const { title, hint } = describeError(code, situation);
        expect(`${title} ${hint}`).not.toMatch(JARGON);
        if (code === 'cancelled') expect(`${title}${hint}`).toBe('');
        // 원인을 아는 오류는 무엇이 잘못됐는지 말합니다.
        if (code !== 'cancelled' && code !== 'other') expect(title).not.toBe('');
      }
    }
  });

  it('암호·보호가 걸린 문서를 열면 보호를 푼 사본을 만들라고 하고, 암호 입력을 지원하지 않는다고 알립니다', () => {
    const text = describeError('password-required', 'open');
    expect(text.title).toBe('암호나 보호가 걸린 문서라 열 수 없습니다.');
    expect(text.hint).toContain('보호를 푼 사본');
    expect(text.hint).toContain('암호 입력을 지원하지 않습니다');
  });

  it('손상·없는 파일은 열기와 최근 파일 열기에서 안내가 다릅니다', () => {
    expect(describeError('invalid-document', 'open').title).toBe('PDF 파일이 아니거나 손상되어 열 수 없습니다.');
    expect(describeError('not-found', 'open').hint).toBe('옮겼거나 지웠는지 확인해 주세요.');
    expect(describeError('not-found', 'open-recent').hint).toContain('최근 파일 목록');
  });

  it('제자리 저장이 권한·외부 변경·공간 부족으로 실패하면 다른 이름으로 저장을 권하고 단추를 붙입니다', () => {
    for (const code of ['permission-denied', 'file-changed', 'disk-full', 'not-found'] as const) {
      const text = describeError(code, 'save');
      expect(text.hint).toContain("'다른 이름으로 저장'");
      expect(text.action).toBe('save-as');
    }
    expect(describeError('permission-denied', 'save').title).toBe('이 위치에 쓸 권한이 없습니다.');
    expect(describeError('file-changed', 'save').title).toBe('다른 프로그램이 이 파일을 바꿨습니다.');
  });

  it('쪽 구성이 바뀐 경우는 다른 이름으로 저장도 권하지 않고 다시 열라고 합니다', () => {
    const text = describeError('file-structure-changed', 'save');
    expect(text.action).toBeUndefined();
    expect(text.hint).toContain('다시 열어');
  });

  it('새 파일을 쓰는 일(다른 이름으로 저장·나누기·합치기)의 권한 오류는 다른 폴더를 고르라고 하고 단추는 없습니다', () => {
    for (const situation of ['save-as', 'split', 'merge', 'export'] as const) {
      const text = describeError('permission-denied', situation);
      expect(text.title).toBe('고른 위치에 쓸 권한이 없습니다.');
      expect(text.action).toBeUndefined();
    }
  });

  it('원인을 모르는 오류는 일반 상황에서 머리 줄만 남기고, 하던 일이 있으면 다시 해 볼 방법을 알립니다', () => {
    expect(describeError('other', 'general')).toEqual({ title: '', hint: '' });
    expect(describeError('other', 'open').hint).not.toBe('');
    expect(describeError('other', 'save').action).toBe('save-as');
  });
});

describe('errorText', () => {
  it('오류 값을 종류에 맞는 한 줄로 바꾸고, 원문은 넣지 않습니다', () => {
    const text = errorText({ code: 'permission-denied', message: 'Os { code: 13, kind: PermissionDenied }' }, 'split');
    expect(text).toBe('고른 위치에 쓸 권한이 없습니다. 다른 폴더를 골라 주세요.');
    expect(text).not.toContain('Os {');
  });

  it('문자열·Error 는 원인을 모르는 오류로 보고 일반 문구를 씁니다', () => {
    expect(errorText(new Error('PdfiumLibraryInternalError(Unknown)'), 'merge')).toBe('다른 위치나 이름을 골라 다시 해 보세요.');
    expect(errorText('boom')).toBe('알 수 없는 문제가 생겼습니다.');
  });
});

describe('알림', () => {
  beforeEach(() => {
    setPrefStorage(createMemoryStorage());
    useSettingsStore.getState().reload();
    resetDocsStore();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setBackend(null);
  });

  it('원인의 종류 코드·하던 일·원문을 담고, 화면 문구는 코드로 고릅니다', () => {
    useDocsStore.getState().pushNotice('저장하지 못했습니다: a.pdf', { code: 'file-changed', message: 'mtime differs' }, {
      situation: 'save',
      tabId: 'tab-9',
    });
    const notice = useDocsStore.getState().notices[0];
    expect(notice).toMatchObject({
      message: '저장하지 못했습니다: a.pdf',
      code: 'file-changed',
      situation: 'save',
      tabId: 'tab-9',
      detail: 'mtime differs',
    });
    expect(notice && noticeText(notice)?.action).toBe('save-as');
  });

  it('취소는 알림을 띄우지 않습니다', () => {
    useDocsStore.getState().pushNotice('열지 못했습니다', { code: 'cancelled', message: 'cancelled' });
    useDocsStore.getState().pushNotice('열지 못했습니다', new Error('cancelled'));
    expect(useDocsStore.getState().notices).toEqual([]);
  });

  it('원인 없이 띄운 알림은 사용자 문구가 없고 머리 줄만 보입니다', () => {
    useDocsStore.getState().pushNotice('닫기 전 확인에 실패했습니다.');
    const notice = useDocsStore.getState().notices[0];
    expect(notice?.code).toBeUndefined();
    expect(notice && noticeText(notice)).toBeNull();
  });

  it('파일을 열지 못하면 열기 상황으로, 최근 파일에서 열었으면 최근 파일 상황으로 남깁니다', async () => {
    const base = createMockBackend();
    setBackend({
      ...base,
      openDocument: (path: string) =>
        path.endsWith('locked.pdf')
          ? Promise.reject({ code: 'password-required', message: 'PdfiumLibraryInternalError(PasswordError)' })
          : Promise.reject({ code: 'not-found', message: 'No such file' }),
    });

    await useDocsStore.getState().openPath('/x/locked.pdf');
    await useDocsStore.getState().openPath('/x/gone.pdf', { initialView: null, fromRecent: true });

    const [locked, gone] = useDocsStore.getState().notices;
    expect(locked).toMatchObject({ message: '파일을 열 수 없습니다: locked.pdf', code: 'password-required', situation: 'open' });
    expect(gone).toMatchObject({ message: '파일을 열 수 없습니다: gone.pdf', code: 'not-found', situation: 'open-recent' });
    expect(locked && noticeText(locked)?.title).toBe('암호나 보호가 걸린 문서라 열 수 없습니다.');
  });
});
