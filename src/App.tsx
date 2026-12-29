import { ShortcutHelp } from './chrome/ShortcutHelp';
import { useState } from 'react';

import { renderAnnotationOverlay } from './annot';
import {
  AnnotationTools,
  BookPageDialogHost,
  DEFAULT_SIDEBAR_PANELS,
  DialogHost,
  DocumentArea,
  EngineBadge,
  FocusReveal,
  Notices,
  SettingsDialog,
  Sidebar,
  TabBar,
  Toolbar,
  TooltipLayer,
  UpdateBadge,
  useAppBootstrap,
} from './chrome';
import { ScanBadge } from './scan/bridge';
import { OcrBadge, OcrDialogHost } from './chrome/OcrDialog';
import { PagesDialogHost } from './pages';
import { selectActiveTab, useDocsStore, useUiStore } from './store';

/**
 * 앱 최상위 레이아웃입니다.
 * 도구 막대(1줄, 주석 도구 포함) → 탭 막대(탭이 둘 이상일 때, 설정에 따라 늘) → [사이드바 | 문서 영역] 순서로 쌓고,
 * 문서 영역을 최대한 넓게 둡니다. 창이 좁으면(설정에 따라) 사이드바는 문서 위에 겹쳐 뜹니다.
 * 쪽 위에는 주석 오버레이(`src/annot`)를 겹치고, PDFium 상태는 문제가 있을 때만 도구 막대 끝에 경고로 보입니다.
 * 받아 둔 새 버전이 있으면 그 옆에 다시 시작하는 단추가 보입니다.
 * 집중 모드에서는 도구 막대·탭·사이드바를 숨기고, 위쪽 가장자리에 포인터를 대면 도구 막대가 잠깐 나타납니다.
 */
export function App() {
  useAppBootstrap();
  const activeTab = useDocsStore(selectActiveTab);
  const focusMode = useUiStore((state) => state.focusMode);
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="app-shell" data-focus={focusMode || undefined} data-reveal={(focusMode && revealed) || undefined}>
      <Toolbar
        toolSlot={<AnnotationTools />}
        endSlot={
          <>
            <ScanBadge />
            <OcrBadge />
            <UpdateBadge />
            <EngineBadge />
          </>
        }
      />
      <TabBar />
      <div className="workspace">
        {activeTab ? <Sidebar panels={DEFAULT_SIDEBAR_PANELS} tab={activeTab} /> : null}
        <DocumentArea renderPageOverlay={renderAnnotationOverlay} />
      </div>
      {focusMode ? <FocusReveal onRevealChange={setRevealed} /> : null}
      <Notices />
      <SettingsDialog />
      <ShortcutHelp />
      <DialogHost />
      <PagesDialogHost />
      <OcrDialogHost />
      <BookPageDialogHost />
      <TooltipLayer />
    </div>
  );
}
