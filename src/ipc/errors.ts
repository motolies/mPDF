// 백엔드 오류를 화면이 쓰는 `IpcError`(`{ code, message }`) 모양으로 맞추는 도구입니다.
// Rust 명령은 `{ code, message }` 객체로 거절하고(`src-tauri/src/error.rs`), Tauri 백엔드(`tauri.ts`)와
// 목 백엔드(`mock.ts`)는 그 값을 `IpcFailure`(Error 하위 클래스)로 던집니다.
// 화면은 `toIpcError(error).code` 로 사용자 문구를 고르고, `message` 는 '자세히' 로만 보여 줍니다.
import { CANCELLED, type ErrorCode, type IpcError } from './types';

/** 알려진 오류 종류 표입니다. `ErrorCode` 에 값을 더하면 여기서 타입 오류가 나 함께 고치게 됩니다. */
const ERROR_CODES: Record<ErrorCode, true> = {
  'password-required': true,
  'invalid-document': true,
  'not-found': true,
  'permission-denied': true,
  'disk-full': true,
  'file-changed': true,
  'file-structure-changed': true,
  'target-open-elsewhere': true,
  'already-open': true,
  'close-declined': true,
  'ocr-busy': true,
  'target-exists': true,
  cancelled: true,
  'engine-unavailable': true,
  unsupported: true,
  other: true,
};

/** 값이 알려진 오류 종류인지 확인합니다. */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value);
}

/**
 * 백엔드가 거절한 오류입니다. `Error` 라서 기존 `error.message` 사용처와 `message === CANCELLED` 비교가
 * 그대로 동작하고, `code` 로 오류 종류를 함께 실어 나릅니다. `message` 는 백엔드 원문입니다.
 */
export class IpcFailure extends Error implements IpcError {
  readonly code: ErrorCode;

  /** 종류와 원문 메시지로 오류를 만듭니다. */
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'IpcFailure';
    this.code = code;
  }
}

/** 값이 속성을 읽을 수 있는 객체인지 확인합니다(`Error` 포함). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 거절 값의 메시지를 꺼냅니다. 문자열은 그대로, `message` 가 문자열인 객체(`Error` 포함)는 그 값,
 * 그 밖은 JSON 문자열(만들 수 없으면 `String`)입니다. 예전 `toError` 와 같은 규칙입니다.
 */
function messageOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.message === 'string') return value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * 임의의 거절 값을 `IpcError` 로 바꿉니다.
 * - `code` 가 알려진 종류인 객체(Rust 가 보낸 `{ code, message }`, `IpcFailure`)는 그 종류를 씁니다.
 * - 문자열·`Error`·모르는 `code` 는 `'other'` 입니다. 단 메시지가 정확히 `CANCELLED` 면 `'cancelled'` 로
 *   봅니다(옛 거절 형태 `new Error(CANCELLED)` 호환, `isCancelled` 와 같은 판정).
 */
export function toIpcError(value: unknown): IpcError {
  const message = messageOf(value);
  if (isRecord(value) && isErrorCode(value.code)) return { code: value.code, message };
  return { code: message === CANCELLED ? 'cancelled' : 'other', message };
}

/**
 * 취소로 거절된 값인지 확인합니다. 종류가 `'cancelled'` 이거나, 문자열·메시지가 `CANCELLED` 와 같으면 참입니다.
 * 취소는 오류로 보여 주지 않습니다.
 */
export function isCancelled(value: unknown): boolean {
  return toIpcError(value).code === 'cancelled' || messageOf(value) === CANCELLED;
}
