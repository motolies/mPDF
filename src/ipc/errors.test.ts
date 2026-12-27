import { describe, expect, it } from 'vitest';

import { IpcFailure, isCancelled, isErrorCode, toIpcError } from './errors';
import { createMockBackend } from './mock';
import { CANCELLED, type ErrorCode } from './types';

/** 프런트 계약의 모든 오류 종류입니다. Rust `ErrorKind` 의 kebab-case 값과 같아야 합니다. */
const ALL_CODES: ErrorCode[] = [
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
  'unsupported',
  'other',
];

/** 약속의 거부값을 잡아 돌려줍니다. 거부되지 않으면 시험을 실패시킵니다. */
async function rejection(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error('거부돼야 하는데 성공했습니다');
}

describe('isErrorCode', () => {
  it('계약의 종류만 통과시킵니다', () => {
    ALL_CODES.forEach((code) => expect(isErrorCode(code)).toBe(true));
    expect(isErrorCode('ENOENT')).toBe(false);
    expect(isErrorCode('toString')).toBe(false);
    expect(isErrorCode(undefined)).toBe(false);
    expect(isErrorCode(3)).toBe(false);
  });
});

describe('IpcFailure', () => {
  it('Error 이면서 code 와 원문 message 를 가집니다', () => {
    const failure = new IpcFailure('not-found', '입출력 오류: 없음');
    expect(failure).toBeInstanceOf(Error);
    expect(failure.name).toBe('IpcFailure');
    expect(failure.code).toBe('not-found');
    expect(failure.message).toBe('입출력 오류: 없음');
  });
});

describe('toIpcError', () => {
  it('Rust 가 보낸 { code, message } 는 그대로 통과합니다', () => {
    ALL_CODES.forEach((code) => {
      expect(toIpcError({ code, message: `원문 ${code}` })).toEqual({ code, message: `원문 ${code}` });
    });
  });

  it('IpcFailure 는 그 종류와 메시지를 꺼냅니다', () => {
    expect(toIpcError(new IpcFailure('file-changed', '바뀜'))).toEqual({ code: 'file-changed', message: '바뀜' });
  });

  it('모르는 code 는 other 입니다', () => {
    expect(toIpcError({ code: 'ENOSPC', message: '공간' })).toEqual({ code: 'other', message: '공간' });
    expect(toIpcError({ code: 7, message: '숫자' })).toEqual({ code: 'other', message: '숫자' });
  });

  it('문자열과 일반 Error 는 other 입니다', () => {
    expect(toIpcError('대화상자 오류')).toEqual({ code: 'other', message: '대화상자 오류' });
    expect(toIpcError(new Error('던짐'))).toEqual({ code: 'other', message: '던짐' });
  });

  it('옛 취소 형태(CANCELLED 문자열·메시지)는 cancelled 로 봅니다', () => {
    expect(toIpcError(CANCELLED)).toEqual({ code: 'cancelled', message: CANCELLED });
    expect(toIpcError(new Error(CANCELLED))).toEqual({ code: 'cancelled', message: CANCELLED });
  });

  it('message 가 없는 값은 JSON 문자열(만들 수 없으면 String)을 메시지로 씁니다', () => {
    expect(toIpcError({ reason: 'x' })).toEqual({ code: 'other', message: '{"reason":"x"}' });
    expect(toIpcError({ code: 'not-found' })).toEqual({ code: 'not-found', message: '{"code":"not-found"}' });
    expect(toIpcError(null)).toEqual({ code: 'other', message: 'null' });
    expect(toIpcError(undefined)).toEqual({ code: 'other', message: 'undefined' });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(toIpcError(cyclic)).toEqual({ code: 'other', message: '[object Object]' });
  });
});

describe('isCancelled', () => {
  it('code cancelled 이거나 CANCELLED 문자열·메시지면 참입니다', () => {
    expect(isCancelled({ code: 'cancelled', message: CANCELLED })).toBe(true);
    expect(isCancelled(new IpcFailure('cancelled', CANCELLED))).toBe(true);
    expect(isCancelled(CANCELLED)).toBe(true);
    expect(isCancelled(new Error(CANCELLED))).toBe(true);
    expect(isCancelled({ message: CANCELLED })).toBe(true);
    // 종류가 다르게 붙었어도 메시지가 CANCELLED 면 취소입니다(계약: 둘 중 하나).
    expect(isCancelled({ code: 'other', message: CANCELLED })).toBe(true);
  });

  it('그 밖의 오류는 거짓입니다', () => {
    expect(isCancelled({ code: 'not-found', message: '없음' })).toBe(false);
    expect(isCancelled(new Error('cancelled!'))).toBe(false);
    expect(isCancelled('Cancelled')).toBe(false);
    expect(isCancelled(undefined)).toBe(false);
  });
});

describe('목 백엔드의 오류 모양', () => {
  it('mock-error-<종류>.pdf 를 열면 그 종류의 IpcFailure 로 거부합니다', async () => {
    const backend = createMockBackend();
    for (const code of ['password-required', 'invalid-document', 'not-found', 'unsupported'] as const) {
      const error = await rejection(backend.openDocument(`/mock/mock-error-${code}.pdf`));
      expect(error).toBeInstanceOf(IpcFailure);
      expect(toIpcError(error).code).toBe(code);
    }
    // 모르는 종류이거나 규칙에 맞지 않는 이름은 평소처럼 열립니다.
    await expect(backend.openDocument('/mock/mock-error-bogus.pdf')).resolves.toMatchObject({ pageCount: 40 });
    await expect(backend.openDocument('/mock/my-mock-error-not-found.pdf')).resolves.toMatchObject({ pageCount: 40 });
  });

  it('열려 있지 않은 문서·쪽 편집 거절은 other 이고 문구는 그대로입니다', async () => {
    const backend = createMockBackend();
    expect(toIpcError(await rejection(backend.saveAs(99, '/mock/b.pdf')))).toEqual({
      code: 'other',
      message: '열려 있지 않은 문서입니다: 99',
    });
    const doc = await backend.openDocument('/mock/a.pdf');
    expect(toIpcError(await rejection(backend.applyPageEdits(doc.docId, { pages: [] })))).toEqual({
      code: 'other',
      message: '모든 쪽을 지울 수는 없습니다',
    });
  });

  it('취소된 타일은 cancelled 이고 message 는 CANCELLED 입니다', async () => {
    const backend = createMockBackend();
    const doc = await backend.openDocument('/mock/a.pdf');
    const request = {
      docId: doc.docId,
      page: 0,
      scale: 1,
      x: 0,
      y: 0,
      width: 2,
      height: 2,
      requestId: 5,
      withAnnotations: true,
    };
    const pending = rejection(backend.renderTile(request));
    await backend.cancelRenders(doc.docId, [5]);
    const error = await pending;
    expect(isCancelled(error)).toBe(true);
    expect((error as Error).message).toBe(CANCELLED);
    expect(toIpcError(error).code).toBe('cancelled');
  });
});
