import { describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { failureText, formatBytes, formatDelay } from './SettingsDialog';

describe('failureText (설정 화면의 실패 문구)', () => {
  it('오류 종류를 알면 설명을 덧붙이고, 원문 오류는 넣지 않습니다', () => {
    const text = failureText('썸네일 캐시를 비우지 못했습니다.', {
      code: 'permission-denied',
      message: 'Os { code: 13, kind: PermissionDenied }',
    });
    expect(text.startsWith('썸네일 캐시를 비우지 못했습니다. ')).toBe(true);
    expect(text).not.toContain('Os {');
  });

  it('원인을 모르면 머리 문구만 씁니다', () => {
    expect(failureText('최근 파일 기록을 지우지 못했습니다.', new Error('IoError(Unknown)'))).toBe('최근 파일 기록을 지우지 못했습니다.');
  });
});

describe('표시 글자', () => {
  it('바이트 수와 툴팁 지연을 읽기 쉬운 글자로 바꿉니다', () => {
    expect(formatBytes(0)).toBe('0 KB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatDelay(0)).toBe('바로');
    expect(formatDelay(500)).toBe('0.5초');
  });
});
