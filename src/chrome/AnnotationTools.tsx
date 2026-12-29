// 도구 막대의 주석 도구 슬롯(M2)입니다.
// [손] [선택] [꺼내기] [형광펜▾] [텍스트 상자] [도형▾] [펜] [메모] [지우개] [도구 유지] | [실행 취소] [다시 실행] [저장▾]
// 꺼내기는 주석을 만들지 않고 끌어서 고른 글자·영역을 복사하는 읽기 도구라 손·선택 옆에 둡니다.
// 얇은 1줄을 지키려고 밑줄·취소선은 형광펜 메뉴, 타원·선·화살표는 사각형 메뉴로 묶고, 저장 ▾ 에 '다른 이름으로 저장…'을 둡니다.
// 창이 좁으면 도구 막대가 손·선택·지금 고른 도구를 뺀 도구를 뒤에서부터 '더보기' 메뉴로 접습니다(`toolbar-overflow.ts`).
// 쪽 개요가 열린 동안에는 주석 도구를 쓸 수 없습니다(개요가 문서를 덮고 있어 그릴 곳이 없음).
import type { Tool } from '../annot/contract';
import { useAnnotStore, useDocsStore, useUiStore } from '../store';
import { useActivePane } from '../viewer/panes';
import { MARKUP_TOOLS, SHAPE_TOOLS, TOOL_META } from './annot-meta';
import { runCommand } from './commands';
import { PinIcon, RedoIcon, SaveIcon, UndoIcon } from './icons';
import { SplitMenuButton, type MenuEntry } from './MenuButton';
import type { FoldId } from './toolbar-overflow';
import { Fold } from './ToolbarFold';
import { ToolButton } from './ToolButton';
import { ToolMenuButton } from './ToolMenuButton';

/** 다른 이름으로 저장 단축키입니다(`annot-commands.ts` 의 등록과 같음). */
export const SAVE_AS_SHORTCUT = 'Mod+Shift+S';

/** 한 번에 하나만 보이는 단독 도구입니다. 손 도구가 맨 앞입니다(기본 도구). */
const SINGLE_TOOLS_BEFORE: readonly Tool[] = ['hand', 'select', 'extract'];
const SINGLE_TOOLS_MIDDLE: readonly Tool[] = ['freeText'];
const SINGLE_TOOLS_AFTER: readonly Tool[] = ['ink', 'note', 'eraser'];

/** 접을 수 있는 단독 도구의 접기 항목입니다. 손·선택은 접지 않습니다. */
const SINGLE_FOLD: Partial<Record<Tool, FoldId>> = {
  extract: 'tool-extract',
  freeText: 'tool-freeText',
  ink: 'tool-ink',
  note: 'tool-note',
  eraser: 'tool-eraser',
};

/** 주석 도구 묶음입니다. 열린 문서가 없거나 쪽 개요가 열려 있으면 도구는 쓸 수 없는 상태로 보입니다. */
export function AnnotationTools() {
  const activeTabId = useDocsStore((state) => state.activeTabId);
  const overviewOpen = useUiStore((state) => state.overviewOpen);
  const tool = useAnnotStore((state) => state.tool);
  const sticky = useAnnotStore((state) => state.toolSticky);
  const setTool = useAnnotStore((state) => state.setTool);
  const setSticky = useAnnotStore((state) => state.setToolSticky);
  const tab = useAnnotStore((state) => (activeTabId ? state.tabs.get(activeTabId) : undefined));
  // 저장 단추는 주석뿐 아니라 책갈피·책 쪽 번호 맞춤의 변경에도 켜집니다.
  const unsaved = useDocsStore((state) => state.tabs.find((item) => item.id === activeTabId)?.dirty ?? false);
  const hasDoc = activeTabId !== null;
  const reference = useActivePane(activeTabId) === 'reference';
  const toolsDisabled = !hasDoc || overviewOpen || reference;

  const single = (item: Tool) => {
    const meta = TOOL_META[item];
    const button = (
      <ToolButton
        key={item}
        label={meta.label}
        shortcut={meta.shortcut}
        hint={meta.hint}
        pressed={tool === item}
        disabled={toolsDisabled}
        onClick={() => setTool(item)}
      >
        {meta.icon}
      </ToolButton>
    );
    const fold = SINGLE_FOLD[item];
    return fold ? (
      <Fold key={item} id={fold}>
        {button}
      </Fold>
    ) : (
      button
    );
  };

  const saveEntries: MenuEntry[] = [
    {
      kind: 'item',
      id: 'save-as',
      label: '다른 이름으로 저장…',
      icon: <SaveIcon />,
      shortcut: SAVE_AS_SHORTCUT,
      disabled: !hasDoc || tab?.saving,
      // 저장 대화상자가 뜨므로 포커스를 문서로 보내지 않습니다.
      keepsFocus: true,
      onSelect: () => runCommand('save-as', 'ui'),
    },
  ];

  return (
    <>
      <div role="group" aria-label="주석 도구" className="toolbar__group toolbar__tools">
        {SINGLE_TOOLS_BEFORE.map(single)}
        <Fold id="tool-markup">
          <ToolMenuButton groupLabel="형광펜 종류" tools={MARKUP_TOOLS} current={tool} disabled={toolsDisabled} onSelect={setTool} />
        </Fold>
        {SINGLE_TOOLS_MIDDLE.map(single)}
        <Fold id="tool-shapes">
          <ToolMenuButton groupLabel="도형 종류" tools={SHAPE_TOOLS} current={tool} disabled={toolsDisabled} onSelect={setTool} />
        </Fold>
        {SINGLE_TOOLS_AFTER.map(single)}
        <Fold id="pin">
          <ToolButton
            label="도구 유지"
            hint="— 켜면 주석을 만든 뒤에도 같은 도구가 남습니다"
            pressed={sticky}
            disabled={toolsDisabled}
            onClick={() => setSticky(!sticky)}
          >
            <PinIcon />
          </ToolButton>
        </Fold>
      </div>
      <span role="separator" aria-orientation="vertical" className="toolbar__separator" />
      <div role="group" aria-label="편집" className="toolbar__group">
        <ToolButton label="실행 취소" shortcut="Mod+Z" disabled={reference || !tab?.canUndo} onClick={() => runCommand('undo', 'ui')}>
          <UndoIcon />
        </ToolButton>
        <ToolButton label="다시 실행" shortcut="Mod+Shift+Z" disabled={reference || !tab?.canRedo} onClick={() => runCommand('redo', 'ui')}>
          <RedoIcon />
        </ToolButton>
        <SplitMenuButton
          main={
            <ToolButton
              label={tab?.saving ? '저장 중' : unsaved ? '저장 (저장하지 않은 변경 있음)' : '저장'}
              shortcut="Mod+S"
              busy={tab?.saving}
              disabled={!unsaved || tab?.saving}
              onClick={() => runCommand('save', 'ui')}
              className={unsaved ? 'tool-button--attention' : undefined}
            >
              <SaveIcon />
            </ToolButton>
          }
          triggerLabel="저장 방법 선택"
          menuLabel="저장"
          entries={saveEntries}
          disabled={!hasDoc}
        />
      </div>
    </>
  );
}
