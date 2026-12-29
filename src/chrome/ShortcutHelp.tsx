import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { formatCombo, getShortcutManager, useShortcut, type ShortcutDefinition } from './shortcuts';

const useHelp = create(() => ({ open: false }));

/** 메뉴와 F1에서 같은 도움말을 엽니다. */
export function openShortcutHelp() {
  useHelp.setState({ open: true });
}

const groups = ['파일', '문서 이동', '보기', '주석', '편집', '검색', '탭·창', '쪽 관리'] as const;
type Group = (typeof groups)[number];

/** 등록 설명에서 공통 동작을 분류합니다. */
function groupFor(label: string): Group {
  if (/검색/.test(label)) return '검색';
  if (/탭|새 창/.test(label)) return '탭·창';
  if (/쪽 개요/.test(label)) return '쪽 관리';
  if (/주석|도구/.test(label)) return '주석';
  if (/실행 취소|다시 실행/.test(label)) return '편집';
  if (/열기|저장|인쇄|설정|도움말/.test(label)) return '파일';
  if (/이동|책갈피|뒤로|앞으로|돌아가기/.test(label)) return '문서 이동';
  return '보기';
}

// 각 화면이 직접 받는 키와 쪽 넘김의 세부 동작입니다.
const localKeys: [Group, string, string[]][] = [
  ['문서 이동', '이전·다음 쪽 또는 가로 스크롤', ['ArrowLeft', 'ArrowRight']],
  ['문서 이동', '위·아래로 스크롤', ['ArrowUp', 'ArrowDown']],
  ['문서 이동', '이전 화면', ['PageUp', 'Shift+Space']],
  ['문서 이동', '다음 화면', ['PageDown', 'Space']],
  ['문서 이동', '처음·끝', ['Home', 'End']],
  ['문서 이동', '책갈피 목록에서 이름 바꾸기', ['F2']],
  ['검색', '다음 결과', ['Enter']],
  ['검색', '이전 결과', ['Shift+Enter']],
  ['쪽 관리', '개요에서 전체 선택', ['Mod+A']],
  ['쪽 관리', '개요에서 왼쪽·오른쪽으로 회전', ['[', ']']],
  ['쪽 관리', '개요에서 삭제 표시·복원', ['Delete', 'Backspace']],
  ['쪽 관리', '개요에서 선택한 쪽 옮기기', ['Alt+ArrowLeft', 'Alt+ArrowRight', 'Alt+ArrowUp', 'Alt+ArrowDown']],
];

/** 창에 등록된 단축키와 화면별 키를 기능명·표시 키·키 조합으로 찾습니다. */
export function shortcutGroups(definitions: readonly ShortcutDefinition[], query: string, mac?: boolean) {
  const rows = definitions.flatMap(({ description, keys }): typeof localKeys => {
    if (!description || description === '쪽 넘김') return [];
    return [[groupFor(description), description, typeof keys === 'string' ? [keys] : [...keys]]];
  });
  const term = query.trim().toLowerCase();
  const all = [...rows, ...localKeys];
  return groups.map((group) => {
    const items = all.filter(([section]) => section === group).flatMap(([, label, keys]) => {
      const combos = [...new Set(keys.map((key) => formatCombo(key, mac)))];
      const text = [group, label, ...combos, ...keys].join(' ').toLowerCase();
      return text.includes(term) ? [{ label, combos }] : [];
    });
    return { group, items };
  }).filter((section) => section.items.length);
}

/** 도움말을 연 시점의 키 목록을 보여 줍니다. */
export function ShortcutHelp() {
  useShortcut('F1', openShortcutHelp, { allowInInput: true, description: '단축키 도움말' });
  return useHelp((state) => state.open) ? <HelpDialog /> : null;
}

/** 기본 모달의 초점 복귀와 Esc 닫기를 사용합니다. */
function HelpDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLElement>(null);
  const [query, setQuery] = useState('');
  const [definitions] = useState(() => getShortcutManager().list());
  const sections = shortcutGroups(definitions, query);
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} className="confirm-dialog shortcut-help" aria-labelledby="help-title" onClose={() => useHelp.setState({ open: false })}>
      <h1 id="help-title" className="confirm-dialog__title">단축키 도움말</h1>
      <input
        aria-label="단축키 검색"
        placeholder="기능 이름이나 단축키로 검색"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          list.current?.scrollTo(0, 0);
        }}
      />
      <section ref={list} aria-label="단축키 목록" tabIndex={0}>
        {!sections.length && <p role="status">일치하는 단축키가 없습니다.</p>}
        {sections.map(({ group, items }) => (
          <div key={group}>
            <h2>{group}</h2>
            <dl>{items.map(({ label, combos }) => (
              <div key={label}><dt>{label}</dt><dd>{combos.map((combo) => <kbd key={combo}>{combo}</kbd>)}</dd></div>
            ))}</dl>
          </div>
        ))}
      </section>
      <button className="dialog-button dialog-button--primary" onClick={() => ref.current?.close()}>닫기</button>
    </dialog>
  );
}
