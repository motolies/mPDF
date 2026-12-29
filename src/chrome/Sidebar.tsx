// 접이식 사이드바입니다. 패널 목록(`SidebarPanelDef[]`)을 받아 위쪽 아이콘 탭으로 전환합니다.
// 아이콘 탭은 단추마다 Tab 에 멈추고(목록으로 들어가는 입구), 화살표로 탭 사이를 옮기지 않습니다(화살표는 쪽 넘김, 스펙 5.3).
// 너비는 오른쪽 가장자리를 끌거나(마우스) 방향키(키보드)로 조절하며, 접기·패널·너비는 설정에 기억합니다.
// 설정의 사이드바 방식이 '겹쳐 띄우기'(또는 '자동'이고 창이 좁음)이면 문서 영역을 줄이지 않고 문서 위에 띄웁니다.
// 겹쳐 띄운 사이드바는 문서를 누르거나 Esc(`registerSidebarOverlayKeys`)로 닫히며, 열림을 기억하지 않습니다.
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  useSettingsStore,
  useSidebarOpen,
  useSidebarOverlay,
  useUiStore,
  type DocTab,
} from '../store';
import { sidebarTabDomId } from './ids';
import { enteredByKeyboard } from './focus-document';

/**
 * 사이드바 패널 하나의 정의입니다. M2 는 주석 목록 패널을 이 형식으로 만들어 목록에 더합니다.
 * @example
 *   const panels = [...DEFAULT_SIDEBAR_PANELS, { id: 'annotations', label: '주석', icon: <NoteIcon />, render: (tab) => <AnnotationList tab={tab} /> }];
 */
export interface SidebarPanelDef {
  /** 설정에 기억하는 식별자입니다. 바꾸면 사용자의 마지막 패널 선택이 초기화됩니다. */
  id: string;
  /** 탭 버튼의 접근 가능한 이름이자 패널 제목입니다. */
  label: string;
  icon: ReactNode;
  /** 활성 탭에 대한 패널 내용을 그립니다. 탭이 바뀌면 새로 마운트됩니다. */
  render: (tab: DocTab) => ReactNode;
}

/** 키보드로 한 번에 바꾸는 너비입니다. */
const KEYBOARD_STEP = 16;

export interface SidebarProps {
  panels: readonly SidebarPanelDef[];
  tab: DocTab;
}

/**
 * 겹쳐 띄운 사이드바가 열린 동안 문서 영역을 누르면 닫습니다. 누른 동작(끌어서 이동 등)은 그대로 문서가 받습니다.
 * 캡처 단계에서 받으므로 뷰어가 이벤트를 막아도 닫힙니다.
 */
function useCloseOnDocumentPress(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const onPointerDown = (event: Event) => {
      const target = event.target as Element | null;
      if (target && typeof target.closest === 'function' && target.closest('.document-area') && !target.closest('.document-bars')) {
        useUiStore.getState().toggleSidebar(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [active]);
}

/** 사이드바입니다. 닫혀 있으면 그리지 않습니다. */
export function Sidebar({ panels, tab }: SidebarProps) {
  const open = useSidebarOpen();
  const overlay = useSidebarOverlay();
  const panelId = useSettingsStore((state) => state.settings.appearance.sidebarPanel);
  const storedWidth = useUiStore((state) => state.sidebarWidth);
  const showPanel = useUiStore((state) => state.showSidebarPanel);
  const setWidth = useUiStore((state) => state.setSidebarWidth);
  // 끄는 동안에는 화면만 바꾸고, 놓을 때 한 번 저장합니다.
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  useCloseOnDocumentPress(open && overlay);

  const width = dragWidth ?? storedWidth;
  const sidebar = useRef<HTMLElement>(null);
  // 겹쳐 띄운 동안만 형제인 문서 영역에 끌고 있는 실제 너비를 전달합니다.
  useLayoutEffect(() => {
    const workspace = sidebar.current?.parentElement;
    if (!workspace || !open || !overlay) return;
    workspace.style.setProperty('--sidebar-overlap', `${width}px`);
    return () => {
      workspace.style.removeProperty('--sidebar-overlap');
    };
  }, [open, overlay, width]);

  if (!open || panels.length === 0) return null;
  const active = panels.find((panel) => panel.id === panelId) ?? panels[0];
  if (!active) return null;

  return (
    <aside
      ref={sidebar}
      className="sidebar"
      aria-label="사이드바"
      data-overlay={overlay || undefined}
      style={{ '--sidebar-width': `${width}px` } as CSSProperties}
    >
      <div className="sidebar__header">
        <SidebarTabs panels={panels} activeId={active.id} onSelect={showPanel} />
        <span className="sidebar__title" aria-hidden="true">
          {active.label}
        </span>
      </div>
      <div role="tabpanel" aria-labelledby={sidebarTabDomId(active.id)} className="sidebar__panel">
        {/* 탭·패널이 바뀌면 key 로 새로 마운트해 이전 문서의 패널 상태가 섞이지 않게 합니다. */}
        <Fragment key={`${active.id}:${tab.id}`}>{active.render(tab)}</Fragment>
      </div>
      <SidebarResizer
        width={width}
        onPreview={setDragWidth}
        onCommit={(next) => {
          setDragWidth(null);
          setWidth(next);
        }}
      />
    </aside>
  );
}

/**
 * 사이드바 패널 전환 단추 줄입니다. 단추마다 Tab 에 멈추고(tabindex=0), 누르면(Enter·Space 포함) 그 패널로 바꿉니다.
 * 화살표로 단추 사이를 옮기지 않아 화살표는 전역 쪽 넘김 키가 받습니다(키보드로 들어간 단추의 Space 는 단추 누르기).
 * 대상 웹뷰(WKWebView)는 tabindex 를 명시하지 않은 단추를 Tab 순서에 넣지 않으므로 0 을 명시합니다.
 */
export function SidebarTabs({
  panels,
  activeId,
  onSelect,
}: {
  panels: readonly SidebarPanelDef[];
  activeId: string;
  onSelect: (panelId: string) => void;
}) {
  return (
    <div role="tablist" aria-label="사이드바 패널" className="sidebar__tabs">
      {panels.map((panel) => (
        <button
          key={panel.id}
          type="button"
          role="tab"
          id={sidebarTabDomId(panel.id)}
          aria-selected={panel.id === activeId}
          aria-label={panel.label}
          data-tooltip={panel.label}
          tabIndex={0}
          className="sidebar__tab"
          onClick={() => onSelect(panel.id)}
        >
          {panel.icon}
        </button>
      ))}
    </div>
  );
}

interface ResizerProps {
  width: number;
  /** 끄는 중의 너비입니다. null 이면 미리보기를 끝냅니다. */
  onPreview: (width: number | null) => void;
  onCommit: (width: number) => void;
}

/** 사이드바 오른쪽 가장자리의 너비 조절 구분선입니다. 두 번 누르면 기본 너비로 돌아갑니다. */
function SidebarResizer({ width, onPreview, onCommit }: ResizerProps) {
  const drag = useRef<{ startX: number; startWidth: number; latest: number } | null>(null);

  // 끄는 도중 컴포넌트가 사라지면 미리보기 상태를 남기지 않습니다.
  useEffect(() => () => onPreview(null), [onPreview]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startX: event.clientX, startWidth: width, latest: width };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    state.latest = clampSidebarWidth(state.startWidth + event.clientX - state.startX);
    onPreview(state.latest);
  };

  const finish = () => {
    const state = drag.current;
    drag.current = null;
    if (state) onCommit(state.latest);
  };

  /** 키보드로 너비를 바꿉니다. 끌기를 마친 뒤 포커스만 남았으면(포인터) 방향키를 전역 쪽 넘김 키에 넘깁니다. */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!enteredByKeyboard(event.currentTarget)) return;
    const delta = { ArrowLeft: -KEYBOARD_STEP, ArrowRight: KEYBOARD_STEP }[event.key];
    let next: number | null = delta === undefined ? null : width + delta;
    if (event.key === 'Home') next = SIDEBAR_MIN_WIDTH;
    if (event.key === 'End') next = SIDEBAR_MAX_WIDTH;
    if (next === null) return;
    event.preventDefault();
    onCommit(clampSidebarWidth(next));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="사이드바 너비"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      tabIndex={0}
      className="sidebar__resizer"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={finish}
      onDoubleClick={() => onCommit(SIDEBAR_DEFAULT_WIDTH)}
      onKeyDown={onKeyDown}
    />
  );
}
