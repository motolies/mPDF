// 설정 화면이 다루는 값의 계약입니다. 설정 스토어(`src/store/settings.ts`, 크롬 트랙)가 구현하고
// 뷰어·주석·쪽 개요 트랙은 이 타입만 보고 값을 읽습니다.
// 값은 `prefs` 저장소에 기억하며, 저장된 값에 빠진 필드는 `DEFAULT_SETTINGS` 로 채웁니다.
import type { AnnotKind, AnnotStyle, ZoomMode } from '../ipc';
import type { PageLayoutMode, PaperTone, TurnSensitivity } from '../viewer/contract';

/** 테마 선택입니다. 'system' 은 OS 설정을 따릅니다. */
export type ThemeSetting = 'system' | 'light' | 'dark';

/** 보기 설정입니다. */
export interface ViewSettings {
  /**
   * 쪽 배치 방식의 기본값입니다. 책(파일)마다 따로 바꾼 값(`DocSettings.layoutMode`)이 있으면 그것이 우선입니다.
   * 도구 막대·메뉴·단축키로 바꾸면 그 책의 값만 바뀌고, 이 값은 설정 화면에서만 바뀝니다.
   */
  layoutMode: PageLayoutMode;
  /** 문서를 처음 열 때의 확대 방식입니다. 문서별로 기억한 보기 상태가 있으면 그것이 우선입니다. */
  zoomMode: Exclude<ZoomMode, 'custom'>;
  /** 문서를 열 때 갈 곳입니다. 'last' 는 마지막으로 읽던 위치, 'first' 는 항상 첫 쪽입니다. */
  openAt: 'last' | 'first';
  /** 넘김 전환(미끄러짐)을 쓸지 여부입니다. */
  pageTurnAnimation: boolean;
  /** 확대를 멈췄을 때 맞춤 배율에 붙일지 여부입니다. */
  snapToFit: boolean;
  /** 넘김 민감도입니다. */
  turnSensitivity: TurnSensitivity;
  /** 종이색입니다. */
  paperTone: PaperTone;
  /**
   * 두 쪽 펼쳐 보기에서 첫 쪽(표지)을 혼자 둘지 여부의 기본값입니다(true 면 표지가 오른쪽에 혼자, false 면 1·2쪽이 나란히).
   * 책마다 따로 바꾼 값(`DocSettings.coverAlone`)이 있으면 그것이 우선입니다.
   */
  spreadCoverAlone: boolean;
  /**
   * 여백 잘라 보기의 기본값입니다(true 면 새로 여는 문서를 여백을 자른 채로 엶).
   * 책마다 따로 바꾼 값(`DocSettings.cropMargins`)이 있으면 그것이 우선입니다.
   */
  cropMargins: boolean;
}

/** 화면 설정입니다. */
export interface AppearanceSettings {
  theme: ThemeSetting;
  /** 앱을 시작할 때 사이드바를 열어 둘지 여부입니다. */
  sidebarOpen: boolean;
  /** 사이드바의 기본 패널 id 입니다('thumbnails', 'outline', 'bookmarks', 'annotations', 'search'). */
  sidebarPanel: string;
  /** 툴팁을 보일지 여부입니다. */
  tooltips: boolean;
  /** 포인터를 올린 뒤 툴팁이 뜨기까지의 시간(밀리초)입니다. 0~2000 범위입니다. */
  tooltipDelayMs: number;
  /** 읽기 진행률(현재 쪽/전체)을 보일지 여부입니다. */
  showProgress: boolean;
  /**
   * 탭 줄을 언제 보일지입니다. 'auto' 는 탭이 둘 이상일 때만, 'always' 는 탭이 하나여도 보입니다.
   * 숨긴 동안 문서 이름과 저장 안 됨 표시는 창 제목(`Backend.setDocumentTitle`)에 보입니다.
   */
  tabBar: 'auto' | 'always';
  /**
   * 사이드바를 여는 방식입니다. 'docked' 는 문서 옆에 붙여 문서 영역을 줄이고, 'overlay' 는 문서 위에 겹쳐 띄웁니다
   * (문서를 누르거나 Esc 로 닫힘). 'auto' 는 창이 좁을 때만 겹쳐 띄웁니다.
   */
  sidebarMode: 'auto' | 'docked' | 'overlay';
  /** 시작 화면(열린 문서가 없을 때)의 최근 파일 모양입니다. 'grid' 는 표지 격자, 'list' 는 조밀한 목록입니다. */
  startView: 'grid' | 'list';
}

/** 주석 설정입니다. */
export interface AnnotationSettings {
  /** 도구 유지 모드의 기본값입니다(주석을 만든 뒤에도 같은 도구 유지). */
  keepTool: boolean;
  /**
   * 기본 도구입니다. 앱을 시작할 때, 주석을 만든 뒤(도구 유지가 꺼져 있을 때), Esc 의 마지막 단계에서 이 도구가 됩니다.
   * 'hand' 는 주석을 건드리지 않는 읽기 전용 도구, 'select' 는 주석을 고르고 옮기는 도구입니다.
   */
  defaultTool: 'hand' | 'select';
  /**
   * 종류별 기본 모양입니다. 설정에서 정한 값이 없으면 키가 없고 앱 기본 모양을 씁니다.
   * '마지막에 쓴 모양' 과는 별개이며, 설정의 '기본 모양으로 되돌리기' 가 이 값으로 되돌립니다.
   */
  defaultStyles: Partial<Record<AnnotKind, AnnotStyle>>;
  /** 저장하지 않은 변경이 있을 때 닫기 전에 물을지 여부입니다. false 면 묻지 않고 저장합니다. */
  confirmOnClose: boolean;
}

/** 설정 전체입니다. */
export interface Settings {
  view: ViewSettings;
  appearance: AppearanceSettings;
  annotation: AnnotationSettings;
}

/** 기본 설정입니다. */
export const DEFAULT_SETTINGS: Settings = {
  view: {
    layoutMode: 'continuous',
    zoomMode: 'fit-width',
    openAt: 'last',
    pageTurnAnimation: true,
    snapToFit: true,
    turnSensitivity: 'normal',
    paperTone: 'none',
    spreadCoverAlone: true,
    cropMargins: false,
  },
  appearance: {
    theme: 'system',
    sidebarOpen: true,
    sidebarPanel: 'thumbnails',
    tooltips: true,
    tooltipDelayMs: 500,
    showProgress: true,
    tabBar: 'auto',
    sidebarMode: 'auto',
    startView: 'grid',
  },
  annotation: {
    keepTool: false,
    defaultTool: 'hand',
    defaultStyles: {},
    confirmOnClose: true,
  },
};

/** 설정 스토어의 상태와 동작입니다. `useSettingsStore` 로 내보냅니다. */
export interface SettingsStore {
  settings: Settings;
  /** 한 묶음의 일부 값을 바꾸고 기억합니다. */
  update<K extends keyof Settings>(section: K, patch: Partial<Settings[K]>): void;
  /** 한 묶음(또는 전체)을 기본값으로 되돌립니다. */
  reset(section?: keyof Settings): void;
}
