import { describe, expect, it } from 'vitest';
import { shortcutGroups } from './ShortcutHelp';

describe('단축키 도움말', () => {
  const save = { keys: 'Mod+S', description: '저장', run: () => {} };

  it('같은 등록 정보를 운영체제에 맞게 표시하고 키로 찾습니다', () => {
    expect(shortcutGroups([save], '⌘s', true)).toEqual([{ group: '파일', items: [{ label: '저장', combos: ['⌘S'] }] }]);
    expect(shortcutGroups([save], 'ctrl+s', false)[0]?.items[0]?.label).toBe('저장');
    expect(shortcutGroups([save], '저장', false)[0]?.items[0]?.combos).toEqual(['Ctrl+S']);
  });

  it('화면에서 직접 처리하는 키도 찾고 일치하지 않으면 빈 목록을 반환합니다', () => {
    expect(shortcutGroups([], 'F2')[0]?.items[0]?.label).toContain('책갈피');
    expect(shortcutGroups([], '개요에서 선택한 쪽')[0]?.items[0]?.combos).toHaveLength(4);
    expect(shortcutGroups([], '없는 기능')).toEqual([]);
  });
});
