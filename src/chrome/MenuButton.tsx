// popover 메뉴와, 그것을 여는 두 가지 단추입니다.
// - MenuButton: 아이콘 단추 하나로 메뉴를 엽니다(보기 방식 선택, 더보기 메뉴).
// - SplitMenuButton: 주 동작 단추 + 작은 ▾ 단추로 메뉴를 엽니다(저장 ▾, 형광펜·도형 종류).
// 항목은 실행(menuitem)·하나 고르기(menuitemradio)·켜고 끄기(menuitemcheckbox)·구분선·묶음 이름이며,
// 고르면 메뉴를 닫습니다. 포커스는 브라우저가 메뉴를 연 단추로 돌려주고, 포인터로 연 메뉴였으면 도구 막대의 위임 처리
// (`focus-document.ts` 의 bindToolbarFocusReturn)가 문서로 보냅니다. 키보드로 연 메뉴는 단추에 남깁니다.
// 대상 웹뷰(Safari 18)에 앵커 위치·focusgroup·invoker 명령이 없으므로 popovertarget 으로 열고 위치는 스크립트로 잡습니다.
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject, type ToggleEvent } from 'react';

import { KEEP_FOCUS_ATTRIBUTE } from './focus-document';
import { CaretDownIcon, ChevronLeftIcon, ChevronRightIcon } from './icons';
import { focusMenuItem, moveMenuFocus, placeMenu, placeMenuBeforeOpen } from './popover-menu';
import { formatCombo } from './shortcuts';
import { tooltipText } from './tooltip';

/** 실행 항목입니다. `checked` 가 있으면 하나 고르기(기본) 또는 켜고 끄기(`role: 'checkbox'`) 항목입니다. */
export interface MenuItemEntry {
  kind: 'item';
  id: string;
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  checked?: boolean;
  /** `checked` 의 뜻입니다. 'radio' 는 여럿 중 하나, 'checkbox' 는 켜고 끄기입니다. 기본은 'radio' 입니다. */
  role?: 'radio' | 'checkbox';
  disabled?: boolean;
  /**
   * 고른 뒤 포커스를 스스로 옮기는 항목이면 true 입니다(대화상자·이름 입력란을 여는 항목).
   * `data-keep-focus` 를 붙여, 메뉴가 닫힐 때 도구 막대가 포커스를 문서로 보내지 않게 합니다.
   */
  keepsFocus?: boolean;
  onSelect: () => void;
}

/** 메뉴 항목입니다. */
export type MenuEntry = MenuItemEntry | { kind: 'separator'; id: string } | { kind: 'group-label'; id: string; label: string };

/** 하위 묶음에는 일반 메뉴 항목만 넣어 한 단계까지만 이동합니다. */
export interface MenuSection {
  kind: 'section';
  id: string;
  label: string;
  icon: ReactNode;
  entries: readonly MenuEntry[];
}

/** 메뉴 항목의 접근성 역할입니다. */
function itemRole(entry: MenuItemEntry): 'menuitem' | 'menuitemradio' | 'menuitemcheckbox' {
  if (entry.checked === undefined) return 'menuitem';
  return entry.role === 'checkbox' ? 'menuitemcheckbox' : 'menuitemradio';
}

export interface MenuPopoverProps {
  id: string;
  menuRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
  /** 메뉴의 접근 가능한 이름입니다. */
  label: string;
  entries: readonly (MenuEntry | MenuSection)[];
  /** 열림·닫힘이 바뀔 때 부릅니다. */
  onOpenChange: (open: boolean) => void;
  /** 열 때 고른 항목 대신 첫 항목에 포커스를 줄지입니다(여러 종류가 섞인 더보기 메뉴). */
  focusFirst?: boolean;
}

/** 메뉴 popover 입니다. 단추의 `popoverTarget` 이 이 요소의 id 를 가리켜 엽니다. */
export function MenuPopover({ id, menuRef, triggerRef, label, entries, onOpenChange, focusFirst }: MenuPopoverProps) {
  const [sectionId, setSectionId] = useState<string | null>(null);
  const section = entries.find((item): item is MenuSection => item.kind === 'section' && item.id === sectionId);
  const shown = section?.entries ?? entries;
  const previous = useRef<string | null>(null);

  // 같은 팝오버에서 묶음을 바꾸므로 새 너비와 높이에 맞추고 돌아올 때 원래 항목으로 복귀합니다.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    const from = previous.current;
    previous.current = sectionId;
    if (!menu || !trigger || !menu.matches(':popover-open')) return;
    menu.scrollTop = 0;
    placeMenu(menu, trigger);
    if (sectionId) {
      menu.querySelector<HTMLElement>('[data-back]')?.focus();
    } else if (from) {
      menu.querySelector<HTMLElement>(`[data-section="${CSS.escape(from)}"]`)?.focus();
    }
  }, [sectionId, menuRef, triggerRef]);

  // 체크할 수 있는 항목이 하나라도 있으면 모든 항목이 같은 체크 자리를 두어 아이콘·글자의 시작 위치를 맞춥니다.
  const checkable = shown.some((entry) => entry.kind === 'item' && entry.checked !== undefined);

  /**
   * 열리기 직전에 자리를 잡습니다. toggle 은 열린 뒤 비동기로 와서, 거기서만 잡으면 Chromium 이 첫 프레임을 (0,0)에 그립니다.
   */
  const onBeforeToggle = (event: ToggleEvent<HTMLDivElement>) => {
    if (event.newState === 'open' && menuRef.current && triggerRef.current) placeMenuBeforeOpen(menuRef.current, triggerRef.current);
  };

  /** 열리면 실제 크기로 자리를 한 번 더 맞추고(화면 밖이면 위로) 항목에 포커스를 줍니다. */
  const onToggle = (event: ToggleEvent<HTMLDivElement>) => {
    const isOpen = event.newState === 'open';
    if (!isOpen) setSectionId(null);
    onOpenChange(isOpen);
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!isOpen || !menu || !trigger) return;
    placeMenu(menu, trigger);
    focusMenuItem(menu);
    if (focusFirst) menu.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus();
  };

  /** 메뉴 안의 ↑/↓·Home/End 이동입니다. */
  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (section && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
      event.preventDefault();
      setSectionId(null);
      return;
    }
    const next = (event.target as HTMLElement).dataset.section;
    if (next && event.key === 'ArrowRight') {
      event.preventDefault();
      setSectionId(next);
      return;
    }
    if (menuRef.current) moveMenuFocus(menuRef.current, event);
  };

  /** 항목을 실행하고 메뉴를 닫습니다(포커스 복귀는 도구 막대의 위임 처리가 맡음). */
  const choose = (entry: MenuItemEntry) => {
    if (entry.disabled) return;
    menuRef.current?.hidePopover();
    entry.onSelect();
  };

  return (
    <div
      ref={menuRef}
      id={id}
      popover="auto"
      className="tool-menu"
      data-checkable={checkable || undefined}
      onBeforeToggle={onBeforeToggle}
      onToggle={onToggle}
    >
      <div role="menu" aria-label={section?.label ?? label} onKeyDown={onMenuKeyDown}>
        {section ? (
          <>
            <button type="button" role="menuitem" className="tool-menu__item" data-back tabIndex={-1} onClick={() => setSectionId(null)}>
              <ChevronLeftIcon />
              <span className="tool-menu__label">{label}로 돌아가기</span>
            </button>
            <hr className="tool-menu__sep" />
          </>
        ) : null}
        {shown.map((entry) => {
          if (entry.kind === 'section') {
            return (
              <button
                key={entry.id}
                type="button"
                role="menuitem"
                className="tool-menu__item"
                aria-haspopup="menu"
                data-section={entry.id}
                tabIndex={-1}
                onClick={() => setSectionId(entry.id)}
              >
                <span className="tool-menu__icon" aria-hidden="true">{entry.icon}</span>
                <span className="tool-menu__label">{entry.label}</span>
                <ChevronRightIcon width={12} height={12} />
              </button>
            );
          }
          if (entry.kind === 'separator') return <hr key={entry.id} className="tool-menu__sep" />;
          if (entry.kind === 'group-label') {
            return (
              <div key={entry.id} className="tool-menu__group-label" aria-hidden="true">
                {entry.label}
              </div>
            );
          }
          const role = itemRole(entry);
          return (
            <button
              key={entry.id}
              type="button"
              role={role}
              aria-checked={role === 'menuitem' ? undefined : entry.checked}
              aria-disabled={entry.disabled || undefined}
              className="tool-menu__item"
              tabIndex={-1}
              {...(entry.keepsFocus ? { [KEEP_FOCUS_ATTRIBUTE]: '' } : {})}
              onClick={() => choose(entry)}
            >
              <span className="tool-menu__icon" aria-hidden="true">
                {entry.icon}
              </span>
              <span className="tool-menu__label">{entry.label}</span>
              {entry.shortcut ? (
                <span className="tool-menu__hint" aria-hidden="true">
                  {formatCombo(entry.shortcut)}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface MenuButtonProps {
  /** 단추의 접근 가능한 이름이자 툴팁입니다. */
  label: string;
  icon: ReactNode;
  entries: readonly (MenuEntry | MenuSection)[];
  /** 툴팁에 덧붙일 설명입니다. */
  hint?: string;
  /** 툴팁 글자를 이름과 다르게 할 때 줍니다(이름에 항목 이름이 들어가 길어지는 단추). 없으면 `label` 입니다. */
  tooltip?: string;
  disabled?: boolean;
  /** 메뉴의 접근 가능한 이름입니다. 없으면 단추 이름입니다. */
  menuLabel?: string;
  className?: string;
  /** 열 때 첫 항목에 포커스를 줄지입니다. */
  focusFirst?: boolean;
  /** 메뉴가 열릴 때 부릅니다(항목이 바깥 상태에 따라 달라지면 여기서 다시 읽음). */
  onOpen?: () => void;
}

/** 메뉴 단추입니다. */
export function MenuButton({ label, icon, entries, hint, tooltip, disabled, menuLabel, className, focusFirst, onOpen }: MenuButtonProps) {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`tool-button menu-trigger${className ? ` ${className}` : ''}`}
        aria-label={label}
        data-tooltip={tooltipText(tooltip ?? label, undefined, hint)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        popoverTarget={disabled ? undefined : menuId}
      >
        {icon}
        <CaretDownIcon className="menu-trigger__caret" width={8} height={8} />
      </button>
      <MenuPopover
        id={menuId}
        menuRef={menuRef}
        triggerRef={triggerRef}
        label={menuLabel ?? label}
        entries={entries}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) onOpen?.();
        }}
        {...(focusFirst ? { focusFirst } : {})}
      />
    </>
  );
}

export interface SplitMenuButtonProps {
  /** 왼쪽 주 동작 단추입니다(보통 `ToolButton`). */
  main: ReactNode;
  /** ▾ 단추의 접근 가능한 이름이자 툴팁입니다(예: '형광펜 종류 선택'). */
  triggerLabel: string;
  /** 메뉴의 접근 가능한 이름입니다. */
  menuLabel: string;
  entries: readonly MenuEntry[];
  /** 주 동작 단추가 눌린(켜진) 상태로 보일 때 true 입니다. ▾ 단추도 같은 색으로 묶어 보입니다. */
  active?: boolean;
  /** ▾ 단추를 쓸 수 없을 때 true 입니다. */
  disabled?: boolean;
}

/** 분할 단추입니다. 주 동작 단추와 ▾ 메뉴 단추를 한 덩어리로 보이게 묶습니다. */
export function SplitMenuButton({ main, triggerLabel, menuLabel, entries, active, disabled }: SplitMenuButtonProps) {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  return (
    <div className="split-tool" data-active={active || undefined}>
      {main}
      <button
        ref={triggerRef}
        type="button"
        className="split-tool__more"
        aria-label={triggerLabel}
        data-tooltip={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        popoverTarget={disabled ? undefined : menuId}
      >
        <CaretDownIcon width={10} height={10} />
      </button>
      <MenuPopover id={menuId} menuRef={menuRef} triggerRef={triggerRef} label={menuLabel} entries={entries} onOpenChange={setOpen} />
    </div>
  );
}
