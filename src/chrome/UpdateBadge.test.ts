import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { UpdateStatus } from '../ipc';
import { useUpdateStore } from '../store';
import { UpdateSection, updateStatusText } from './SettingsDialog';
import { UpdateBadge, releaseNotesTooltip } from './UpdateBadge';

const initial = useUpdateStore.getInitialState();
const original = { ...initial };

/** 스토어를 이 상태로 두고 그린 HTML 입니다. 서버 렌더는 스토어의 처음 상태를 읽으므로 그 값을 잠시 바꿉니다. */
function render(component: () => ReactNode, status: UpdateStatus | null, checking = false): string {
  Object.assign(initial, {
    info: status ? { currentVersion: '1.0.0', status, autoCheck: true } : null,
    checking,
  });
  return renderToStaticMarkup(createElement(component));
}

afterEach(() => {
  Object.assign(initial, original);
});

describe('UpdateBadge', () => {
  it('받아 두었으면 Tab 이 건너뛰는 다시 시작 단추를 보입니다', () => {
    const html = render(UpdateBadge, { type: 'ready', version: '1.1.0', notes: '- 새 기능' });
    expect(html).toContain('role="status"');
    expect(html).toMatch(/<button[^>]*tabindex="-1"[^>]*>다시 시작하면 1\.1\.0<\/button>/i);
    expect(html).toContain('data-tooltip="- 새 기능"');
  });

  it('직접 설치해야 하면 누를 수 없는 안내와 이유를 보입니다', () => {
    const html = render(UpdateBadge, { type: 'blocked', version: '1.1.0' });
    expect(html).toContain('role="status"');
    expect(html).toContain('1.1.0 직접 설치 필요');
    expect(html).toMatch(/data-tooltip="[^"]*쓸 수 없어/);
    expect(html).not.toContain('<button');
  });

  it('그 밖의 상태에서는 아무것도 그리지 않습니다', () => {
    const quiet: Array<UpdateStatus | null> = [
      null,
      { type: 'disabled' },
      { type: 'idle' },
      { type: 'checking' },
      { type: 'downloading', version: '1.1.0' },
      { type: 'failed', message: 'x', detail: 'y' },
    ];
    for (const status of quiet) expect(render(UpdateBadge, status)).toBe('');
  });

  it('변경 안내가 없으면 기본 설명을, 길면 앞부분만 툴팁에 넣습니다', () => {
    expect(releaseNotesTooltip(' \n')).toMatch(/다시 시작.*종료해도 적용/);
    expect(releaseNotesTooltip('- a\n- b\n')).toBe('- a\n- b');
    const long = releaseNotesTooltip(Array.from({ length: 30 }, (_, i) => `- ${i}`).join('\n'));
    expect(long.split('\n')).toHaveLength(10);
    expect(long.endsWith('…')).toBe(true);
    expect(releaseNotesTooltip('가'.repeat(1000))).toHaveLength(401);
  });
});

describe('설정의 업데이트 구획', () => {
  it('스스로 업데이트하지 않는 빌드면 그렇게 알리고 조작을 끕니다', () => {
    const html = render(UpdateSection, { type: 'disabled' });
    expect(html).toContain('이 빌드는 스스로 업데이트하지 않습니다.');
    expect(html).toMatch(/<input[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*aria-disabled="true"[^>]*>지금 확인/);
  });

  it('켜진 빌드면 지금 버전과 자동 확인 값을 보이고, 확인하는 동안만 단추를 끕니다', () => {
    const html = render(UpdateSection, { type: 'idle' });
    expect(html).toContain('<dd>1.0.0</dd>');
    expect(html).toMatch(/<input[^>]*checked=""/);
    expect(html).not.toMatch(/<input[^>]*disabled/);
    expect(html).not.toContain('aria-disabled');
    expect(render(UpdateSection, { type: 'idle' }, true)).toMatch(/aria-disabled="true"[^>]*>지금 확인/);
  });

  it('실패는 화면 문구만 보이고 원문은 넣지 않습니다', () => {
    const status: UpdateStatus = { type: 'failed', message: '받지 못했습니다.', detail: '원문' };
    expect(updateStatusText({ currentVersion: '1.0.0', status, autoCheck: true }, false)).toBe('받지 못했습니다.');
  });

  it('받아 둔 버전은 다시 시작하거나 종료할 때 적용된다고 알립니다', () => {
    const status: UpdateStatus = { type: 'ready', version: '1.1.0', notes: '' };
    expect(updateStatusText({ currentVersion: '1.0.0', status, autoCheck: true }, false)).toMatch(/1\.1\.0.*다시 시작하거나 종료하면/);
  });
});
