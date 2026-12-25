// 기본 사이드바 패널(썸네일, 목차, 책갈피, 주석 목록, 검색 결과)의 정의입니다.
import { AnnotationListPanel } from './AnnotationListPanel';
import { BookmarksPanel } from './BookmarksPanel';
import { AnnotationsIcon, BookmarkIcon, OutlineIcon, SearchResultsIcon, ThumbnailsIcon } from './icons';
import { OutlinePanel } from './OutlinePanel';
import { SearchResultsPanel } from './SearchResultsPanel';
import type { SidebarPanelDef } from './Sidebar';
import { ThumbnailPanel } from './ThumbnailPanel';

export const THUMBNAILS_PANEL: SidebarPanelDef = {
  id: 'thumbnails',
  label: '썸네일',
  icon: <ThumbnailsIcon />,
  render: (tab) => <ThumbnailPanel tab={tab} />,
};

export const OUTLINE_PANEL: SidebarPanelDef = {
  id: 'outline',
  label: '목차',
  icon: <OutlineIcon />,
  render: (tab) => <OutlinePanel tab={tab} />,
};

export const BOOKMARKS_PANEL: SidebarPanelDef = {
  id: 'bookmarks',
  label: '책갈피',
  icon: <BookmarkIcon />,
  render: (tab) => <BookmarksPanel tab={tab} />,
};

export const ANNOTATIONS_PANEL: SidebarPanelDef = {
  id: 'annotations',
  label: '주석',
  icon: <AnnotationsIcon />,
  render: (tab) => <AnnotationListPanel tab={tab} />,
};

export const SEARCH_PANEL: SidebarPanelDef = {
  id: 'search',
  label: '검색 결과',
  icon: <SearchResultsIcon />,
  render: (tab) => <SearchResultsPanel tab={tab} />,
};

/** 기본 패널 목록입니다. 순서대로 사이드바 위쪽 탭에 놓입니다. */
export const DEFAULT_SIDEBAR_PANELS: readonly SidebarPanelDef[] = [
  THUMBNAILS_PANEL,
  OUTLINE_PANEL,
  BOOKMARKS_PANEL,
  ANNOTATIONS_PANEL,
  SEARCH_PANEL,
];
