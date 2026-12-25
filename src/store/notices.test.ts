// 알림의 성격(오류·안내)에 따른 동작을 봅니다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IpcFailure } from '../ipc';
import { INFO_NOTICE_MS, resetDocsStore, useDocsStore } from './docs';

describe('안내 알림', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetDocsStore();
  });
  afterEach(() => {
    resetDocsStore();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('안내는 콘솔에 오류로 남기지 않고 잠깐 뒤 저절로 사라집니다', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    useDocsStore.getState().pushNotice('글자 6자를 복사했습니다.', undefined, { tone: 'info' });

    expect(useDocsStore.getState().notices).toMatchObject([{ message: '글자 6자를 복사했습니다.', tone: 'info' }]);
    expect(logged).not.toHaveBeenCalled();

    vi.advanceTimersByTime(INFO_NOTICE_MS - 1);
    expect(useDocsStore.getState().notices).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(useDocsStore.getState().notices).toHaveLength(0);
  });

  it('오류 알림은 닫기 전까지 남습니다', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useDocsStore.getState().pushNotice('주소를 열지 못했습니다.', new IpcFailure('other', '원문'));

    vi.advanceTimersByTime(INFO_NOTICE_MS * 10);
    const notices = useDocsStore.getState().notices;
    expect(notices).toHaveLength(1);
    expect(notices[0]?.tone).toBeUndefined();
  });

  it('원인이 있으면 안내로 요청해도 오류로 띄웁니다', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    useDocsStore.getState().pushNotice('글자를 인식하지 못했습니다.', new IpcFailure('unsupported', '원문'), { tone: 'info' });

    vi.advanceTimersByTime(INFO_NOTICE_MS * 2);
    expect(useDocsStore.getState().notices).toMatchObject([{ code: 'unsupported' }]);
    expect(useDocsStore.getState().notices[0]?.tone).toBeUndefined();
    expect(logged).toHaveBeenCalled();
  });

  it('손으로 닫은 안내는 타이머가 다시 건드리지 않습니다', () => {
    useDocsStore.getState().pushNotice('그림을 복사했습니다.', undefined, { tone: 'info' });
    const id = useDocsStore.getState().notices[0]!.id;
    useDocsStore.getState().dismissNotice(id);
    useDocsStore.getState().pushNotice('오류', new IpcFailure('other', 'x'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.advanceTimersByTime(INFO_NOTICE_MS * 2);
    expect(useDocsStore.getState().notices.map((notice) => notice.message)).toEqual(['오류']);
  });
});

describe('같은 일의 알림(key)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetDocsStore();
  });
  afterEach(() => {
    resetDocsStore();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('같은 key 의 알림이 떠 있으면 그것을 지우고 새 알림을 맨 뒤에 넣으며, 다른 알림은 그대로 둡니다', () => {
    const docs = useDocsStore.getState();
    docs.pushNotice('여백을 재는 중입니다…', undefined, { tone: 'info', key: 'crop:tab-1', tabId: 'tab-1' });
    docs.pushNotice('그림을 복사했습니다.', undefined, { tone: 'info' });
    docs.pushNotice('여백 잘라 보기를 켰습니다.', undefined, { tone: 'info', key: 'crop:tab-1', tabId: 'tab-1' });

    expect(useDocsStore.getState().notices).toMatchObject([
      { message: '그림을 복사했습니다.' },
      { message: '여백 잘라 보기를 켰습니다.', key: 'crop:tab-1', tabId: 'tab-1', tone: 'info' },
    ]);
    // 다른 key(다른 탭)는 바꿔 끼우지 않습니다.
    docs.pushNotice('여백 잘라 보기를 껐습니다.', undefined, { tone: 'info', key: 'crop:tab-2' });
    expect(useDocsStore.getState().notices).toHaveLength(3);
  });

  it('바꿔 끼운 알림의 타이머를 정리해, 새 알림은 자기가 뜬 때부터 다 머뭅니다', () => {
    const docs = useDocsStore.getState();
    docs.pushNotice('여백을 재는 중입니다…', undefined, { tone: 'info', key: 'crop:tab-1' });
    vi.advanceTimersByTime(INFO_NOTICE_MS - 100);
    docs.pushNotice('여백 잘라 보기를 켰습니다.', undefined, { tone: 'info', key: 'crop:tab-1' });

    // 앞 알림의 타이머가 남아 있었다면 여기서 새 알림을 닫았을 것입니다.
    vi.advanceTimersByTime(200);
    expect(useDocsStore.getState().notices.map((notice) => notice.message)).toEqual(['여백 잘라 보기를 켰습니다.']);
    vi.advanceTimersByTime(INFO_NOTICE_MS - 200);
    expect(useDocsStore.getState().notices).toHaveLength(0);
  });

  it('같은 key 면 같은 문구도 다시 띄우고(머무는 시간이 새로 시작), key 가 없으면 같은 문구를 쌓지 않습니다', () => {
    const docs = useDocsStore.getState();
    docs.pushNotice('여백 잘라 보기를 켰습니다.', undefined, { tone: 'info', key: 'crop:tab-1' });
    const first = useDocsStore.getState().notices[0]!.id;
    docs.pushNotice('여백 잘라 보기를 켰습니다.', undefined, { tone: 'info', key: 'crop:tab-1' });
    expect(useDocsStore.getState().notices).toHaveLength(1);
    expect(useDocsStore.getState().notices[0]!.id).not.toBe(first);

    docs.pushNotice('그림을 복사했습니다.', undefined, { tone: 'info' });
    docs.pushNotice('그림을 복사했습니다.', undefined, { tone: 'info' });
    expect(useDocsStore.getState().notices.map((notice) => notice.message)).toEqual(['여백 잘라 보기를 켰습니다.', '그림을 복사했습니다.']);
  });
});
