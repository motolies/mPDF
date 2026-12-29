import { Scan } from './scan/Scan';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauri } from '@tauri-apps/api/core';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { provideAnnotStore } from './annot';
import { App } from './App';
import { applyTheme, currentTheme } from './chrome';
import { newAnnotationId, useAnnotStore } from './store';
// 스타일은 index.css 의 @import 대신 파일별로 가져옵니다(순서는 index.css 와 같음).
// Vite 개발 서버가 @import 로 묶은 파일의 변경을 묶음에 다시 반영하지 않는 경우가 있어,
// 파일별 모듈로 두면 바꾼 스타일이 바로 반영됩니다. 하니스(src/*/dev)는 index.css 를 그대로 씁니다.
import './styles/tokens.css';
import './styles/global.css';
import './styles/app.css';
import './styles/chrome.css';
import './styles/panels.css';
import './styles/start.css';
import './styles/help.css';
import './styles/toolbar.css';
import './styles/visual.css';

/**
 * index.html 의 #root 에 앱을 마운트합니다.
 * 첫 화면이 잘못된 테마로 번쩍이지 않도록, 그리기 전에 기억된 테마를 먼저 반영합니다.
 * 주석 오버레이(`src/annot`)가 쓸 주석 스토어도 그리기 전에 연결합니다.
 */
function mount(): void {
  const rootElement = document.getElementById('root');
  if (!rootElement) {
    throw new Error('#root 요소를 찾을 수 없습니다.');
  }
  applyTheme(currentTheme());
  provideAnnotStore(useAnnotStore, newAnnotationId);
  createRoot(rootElement).render(
    <StrictMode>
      {isTauri() && getCurrentWindow().label === 'scan' ? <Scan /> : <App />}
    </StrictMode>,
  );
}

mount();
