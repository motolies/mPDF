// 도구 막대·사이드바에서 쓰는 인라인 SVG 아이콘입니다.
// 모두 16×16 선 아이콘이며 currentColor 로 칠하고, 장식용이므로 보조기기에서는 숨깁니다(이름은 버튼이 가짐).
import type { ReactNode, SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

/** 아이콘 공통 틀입니다. */
function Icon({ children, ...props }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {children}
    </svg>
  );
}

/** 열기(폴더) 아이콘입니다. */
export function OpenIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M1.75 4.25v8a1 1 0 0 0 1 1h10.5a1 1 0 0 0 1-1V6.25a1 1 0 0 0-1-1H8L6.5 3.25H2.75a1 1 0 0 0-1 1Z" />
    </Icon>
  );
}

/** 새 창(창틀 안의 더하기) 아이콘입니다. */
export function NewWindowIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.25" />
      <path d="M1.75 5.5h12.5M8 7.25v4M6 9.25h4" />
    </Icon>
  );
}

/** 탭을 새 창으로 분리(창 밖으로 나가는 화살표) 아이콘입니다. */
export function DetachTabIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M7 3.25H3a1.25 1.25 0 0 0-1.25 1.25v7.25A1.25 1.25 0 0 0 3 13h8.5a1.25 1.25 0 0 0 1.25-1.25V9" />
      <path d="M9.75 2.25h4v4M13.5 2.5 8 8" />
    </Icon>
  );
}

/** 모든 창 합치기(겹친 두 창) 아이콘입니다. */
export function MergeWindowsIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="5.25" width="9" height="8" rx="1.25" />
      <path d="M5.25 5V4c0-.7.55-1.25 1.25-1.25H13c.7 0 1.25.55 1.25 1.25v5.5c0 .7-.55 1.25-1.25 1.25h-2" />
    </Icon>
  );
}

/** 사이드바 열고 닫기 아이콘입니다. */
export function SidebarIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.25" />
      <path d="M6 2.75v10.5" />
    </Icon>
  );
}

/** 축소 아이콘입니다. */
export function ZoomOutIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 8h9" />
    </Icon>
  );
}

/** 확대 아이콘입니다. */
export function ZoomInIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 8h9M8 3.5v9" />
    </Icon>
  );
}

/** 폭 맞춤 아이콘입니다. */
export function FitWidthIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M1.75 3v10M14.25 3v10M4.5 8h7M6 6.25 4.25 8 6 9.75M10 6.25 11.75 8 10 9.75" />
    </Icon>
  );
}

/** 쪽 맞춤 아이콘입니다. */
export function FitPageIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="4" y="1.75" width="8" height="12.5" rx="1" />
      <path d="M6 5.5h4M6 8h4M6 10.5h2.5" />
    </Icon>
  );
}

/** 검색(돋보기) 아이콘입니다. */
export function SearchIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3.5 3.5" />
    </Icon>
  );
}

/** 시스템 설정 테마 아이콘(반쯤 칠한 원)입니다. */
export function ThemeSystemIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 2.25a5.75 5.75 0 0 1 0 11.5Z" fill="currentColor" />
    </Icon>
  );
}

/** 밝은 테마(해) 아이콘입니다. */
export function ThemeLightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06" />
    </Icon>
  );
}

/** 어두운 테마(달) 아이콘입니다. */
export function ThemeDarkIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M13.5 9.6A5.75 5.75 0 1 1 6.4 2.5a4.6 4.6 0 0 0 7.1 7.1Z" />
    </Icon>
  );
}

/** 닫기(X) 아이콘입니다. */
export function CloseIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m4.25 4.25 7.5 7.5M11.75 4.25l-7.5 7.5" />
    </Icon>
  );
}

/** 위쪽 꺾쇠(이전 결과) 아이콘입니다. */
export function ChevronUpIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m4 10 4-4 4 4" />
    </Icon>
  );
}

/** 아래쪽 꺾쇠(다음 결과) 아이콘입니다. */
export function ChevronDownIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m4 6 4 4 4-4" />
    </Icon>
  );
}

/** 오른쪽 꺾쇠(트리 펼침) 아이콘입니다. */
export function ChevronRightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m6 4 4 4-4 4" />
    </Icon>
  );
}

/** 썸네일 패널 아이콘입니다. */
export function ThumbnailsIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.25" y="1.75" width="4.5" height="5.5" rx="0.75" />
      <rect x="9.25" y="1.75" width="4.5" height="5.5" rx="0.75" />
      <rect x="2.25" y="8.75" width="4.5" height="5.5" rx="0.75" />
      <rect x="9.25" y="8.75" width="4.5" height="5.5" rx="0.75" />
    </Icon>
  );
}

/** 목차 패널 아이콘입니다. */
export function OutlineIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2 3.5h1M5.5 3.5h8.5M2 8h1M5.5 8h8.5M4 12.5h1M7.5 12.5h6.5" />
    </Icon>
  );
}

/** 대소문자 구분 옵션 아이콘입니다. */
export function MatchCaseIcon(props: IconProps) {
  return (
    <Icon {...props} strokeWidth="1.3">
      <path d="M1.5 12 4.5 4l3 8M2.6 9.25h3.8" />
      <path d="M13.75 8.25v3.75M13.75 10.1a1.9 1.9 0 1 1-3.8 0 1.9 1.9 0 0 1 3.8 0Z" />
    </Icon>
  );
}

/** 단어 단위 옵션 아이콘입니다. */
export function WholeWordIcon(props: IconProps) {
  return (
    <Icon {...props} strokeWidth="1.3">
      <path d="M1.75 10.5v2h12.5v-2" />
      <path d="M6.25 6.75v3.5M6.25 8.5a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0ZM9 4.75v5.5M9 8.5a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 0 0-3.2 0Z" />
    </Icon>
  );
}

/** PDF 문서 아이콘입니다. */
export function DocumentIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M9.25 1.75H4.25a1 1 0 0 0-1 1v10.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1v-8Z" />
      <path d="M9.25 1.75v3.5h3.5" />
    </Icon>
  );
}

/** 경고 아이콘입니다. */
export function WarningIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 2 1.5 13.5h13Z" />
      <path d="M8 6.5v3M8 11.5v.25" />
    </Icon>
  );
}

// ----- 주석 도구 (M2) -----

/** 선택 도구(화살표 커서) 아이콘입니다. */
export function SelectToolIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 2.5 12 8.2l-3.9.8 2.3 4.3-1.6.8-2.3-4.3-3 2.6Z" />
    </Icon>
  );
}

/** 손 도구(펼친 손바닥) 아이콘입니다. 손가락 네 개는 둥근 끝, 엄지는 왼쪽 아래로 벌린 모양입니다. */
export function HandToolIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4.75 9V4.5a1 1 0 0 1 2 0V8" />
      <path d="M6.75 4.5V3.25a1 1 0 0 1 2 0V8" />
      <path d="M8.75 4a1 1 0 0 1 2 0V8" />
      <path d="M10.75 5.75a1 1 0 0 1 2 0V10a3.75 3.75 0 0 1-3.75 3.75H8.1a3.6 3.6 0 0 1-2.95-1.55L2.9 9.1a.95.95 0 0 1 .3-1.3 1.05 1.05 0 0 1 1.3.15L4.75 9" />
    </Icon>
  );
}

/** 형광펜 아이콘입니다. */
export function HighlightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m9.5 2.5 4 4-5.5 5.5H4.5L4 9.5Z" />
      <path d="M2 14h6" strokeWidth="2.2" />
    </Icon>
  );
}

/** 밑줄 아이콘입니다. */
export function UnderlineIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4.5 2.5v4.5a3.5 3.5 0 0 0 7 0V2.5M3 14h10" />
    </Icon>
  );
}

/** 취소선 아이콘입니다. */
export function StrikeoutIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M11 4.2C10.4 3.2 9.3 2.5 8 2.5c-1.7 0-3 1-3 2.4 0 1 .6 1.7 2 2.1M5 11.6c.6 1.1 1.7 1.9 3.1 1.9 1.8 0 3.1-1 3.1-2.6 0-.6-.2-1.1-.6-1.5M2.5 8h11" />
    </Icon>
  );
}

/** 텍스트 상자 아이콘입니다. */
export function TextBoxIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1" strokeDasharray="2 1.6" />
      <path d="M5.5 5.5h5M8 5.5v5" />
    </Icon>
  );
}

/** 사각형 아이콘입니다. */
export function SquareIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.5" y="3.5" width="11" height="9" rx="0.5" />
    </Icon>
  );
}

/** 타원 아이콘입니다. */
export function CircleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <ellipse cx="8" cy="8" rx="5.75" ry="4.75" />
    </Icon>
  );
}

/** 선 아이콘입니다. */
export function LineIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m3 13 10-10" />
    </Icon>
  );
}

/** 화살표 아이콘입니다. */
export function ArrowIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m3 13 10-10M7.5 3H13v5.5" />
    </Icon>
  );
}

/** 펜(자유 곡선) 아이콘입니다. */
export function PenIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2 12.5c1.5-3 3-3.5 4-2s2.5 1 3.5-.5 2-4 4.5-6.5" />
    </Icon>
  );
}

/** 메모 아이콘입니다. */
export function NoteIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 2.5h11v8h-6l-3 3v-3h-2Z" />
      <path d="M5 5.5h6M5 8h4" />
    </Icon>
  );
}

/** 도구 유지(압정) 아이콘입니다. */
export function PinIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M6 2.5h4l-.5 4 2.5 2.5H4L6.5 6.5ZM8 9v4.5" />
    </Icon>
  );
}

/** 실행 취소 아이콘입니다. */
export function UndoIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M5.5 3 2.5 6l3 3" />
      <path d="M2.75 6H10a3.5 3.5 0 0 1 0 7H6" />
    </Icon>
  );
}

/** 다시 실행 아이콘입니다. */
export function RedoIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m10.5 3 3 3-3 3" />
      <path d="M13.25 6H6a3.5 3.5 0 0 0 0 7h4" />
    </Icon>
  );
}

/** 저장 아이콘입니다. */
export function SaveIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 2.5h8.5l2.5 2.5v8.5h-11Z" />
      <path d="M5 2.5v3.5h5V2.5M5 13.5V9.5h6v4" />
    </Icon>
  );
}

/** 아래쪽 작은 꺾쇠(드롭다운 표시) 아이콘입니다. */
export function CaretDownIcon(props: IconProps) {
  return (
    <Icon {...props} strokeWidth="1.6">
      <path d="m5 6.5 3 3 3-3" />
    </Icon>
  );
}

/** 주석 목록 패널 아이콘입니다. */
export function AnnotationsIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 2.5h11v8h-6l-3 3v-3h-2Z" />
    </Icon>
  );
}

// ----- 책갈피·보기 방식 -----

/** 책갈피(리본) 아이콘입니다. `filled` 면 채운 모양입니다(켜짐 표시). */
export function BookmarkIcon({ filled, ...props }: IconProps & { filled?: boolean }) {
  return (
    <Icon {...props}>
      <path d="M4.5 2.25h7v11.5L8 11 4.5 13.75Z" fill={filled ? 'currentColor' : 'none'} />
    </Icon>
  );
}

/** 한 쪽씩 보기 아이콘입니다(쪽 하나와 좌우 화살표). */
export function SinglePageIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="5" y="2.25" width="6" height="11.5" rx="0.75" />
      <path d="m2.75 6.5-1.5 1.5 1.5 1.5M13.25 6.5l1.5 1.5-1.5 1.5" />
    </Icon>
  );
}

/** 이름 바꾸기(연필) 아이콘입니다. */
export function PencilIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M10.5 2.75 13.25 5.5 6 12.75H3.25V10Z" />
    </Icon>
  );
}

/** 삭제(휴지통) 아이콘입니다. */
export function TrashIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.6 9h6.3l.6-9M6.75 6.75v4M9.25 6.75v4" />
    </Icon>
  );
}

/** 왼쪽 꺾쇠(이전 쪽) 아이콘입니다. */
export function ChevronLeftIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m10 4-4 4 4 4" />
    </Icon>
  );
}

// ----- 설정·보기·쪽 작업 (M3) -----

/** 연속 보기 아이콘입니다(위아래로 이어진 쪽). */
export function ContinuousIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="4.5" y="1.75" width="7" height="5.5" rx="0.75" />
      <rect x="4.5" y="8.75" width="7" height="5.5" rx="0.75" />
    </Icon>
  );
}

/** 두 쪽 펼쳐 보기 아이콘입니다. */
export function SpreadIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="3" width="6" height="10" rx="0.75" />
      <rect x="8.25" y="3" width="6" height="10" rx="0.75" />
    </Icon>
  );
}

/** 설정(톱니) 아이콘입니다. */
export function GearIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="2.25" />
      <path d="M8 1.75v1.6M8 12.65v1.6M14.25 8h-1.6M3.35 8h-1.6M12.42 3.58l-1.13 1.13M4.71 11.29l-1.13 1.13M12.42 12.42l-1.13-1.13M4.71 4.71 3.58 3.58" />
    </Icon>
  );
}

/** 즐겨찾기(별) 아이콘입니다. `filled` 면 채운 모양입니다(켜짐 표시). */
export function StarIcon({ filled, ...props }: IconProps & { filled?: boolean }) {
  return (
    <Icon {...props}>
      <path
        d="m8 1.9 1.85 3.85 4.2.55-3.08 2.92.77 4.18L8 11.35 4.26 13.4l.77-4.18L1.95 6.3l4.2-.55Z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </Icon>
  );
}

/** 목록으로 보기(작은 그림이 든 줄) 아이콘입니다. */
export function ListViewIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="2.25" width="3" height="3" rx="0.5" />
      <rect x="1.75" y="6.5" width="3" height="3" rx="0.5" />
      <rect x="1.75" y="10.75" width="3" height="3" rx="0.5" />
      <path d="M7.5 3.75h6.75M7.5 8h6.75M7.5 12.25h6.75" />
    </Icon>
  );
}

/** 쪽 개요(격자) 아이콘입니다. */
export function OverviewIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="1.75" width="3.5" height="4.5" rx="0.5" />
      <rect x="6.25" y="1.75" width="3.5" height="4.5" rx="0.5" />
      <rect x="10.75" y="1.75" width="3.5" height="4.5" rx="0.5" />
      <rect x="1.75" y="9.75" width="3.5" height="4.5" rx="0.5" />
      <rect x="6.25" y="9.75" width="3.5" height="4.5" rx="0.5" />
    </Icon>
  );
}

/** 집중 모드(네 모서리) 아이콘입니다. */
export function FocusIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5" />
    </Icon>
  );
}

/** 더보기(가로 점 세 개) 아이콘입니다. */
export function MoreIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth="2.4" />
    </Icon>
  );
}

/** 인쇄 아이콘입니다. */
export function PrintIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4.5 5.5V2h7v3.5M4.5 11.5h-2v-6h11v6h-2" />
      <rect x="4.5" y="9.5" width="7" height="4.5" />
    </Icon>
  );
}

/** 나누기 아이콘입니다. */
export function SplitIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="2.5" width="5" height="11" rx="0.75" />
      <rect x="9.25" y="2.5" width="5" height="11" rx="0.75" strokeDasharray="2 1.5" />
    </Icon>
  );
}

/** 합치기 아이콘입니다. */
export function MergeIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2" y="4" width="5.5" height="8" rx="0.75" />
      <rect x="8.5" y="4" width="5.5" height="8" rx="0.75" />
      <path d="M7.5 8h1" />
    </Icon>
  );
}

/** 지우개 아이콘입니다. */
export function EraserIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m6.5 13.5-3.75-3.75a1 1 0 0 1 0-1.4L8.5 2.6a1 1 0 0 1 1.4 0l3.5 3.5a1 1 0 0 1 0 1.4L7.4 13.5Z" />
      <path d="M5.25 6 10 10.75M6.5 13.5h7" />
    </Icon>
  );
}

/** 검색 결과 목록(돋보기가 든 목록) 아이콘입니다. 목차 아이콘과 구별되도록 돋보기를 겹칩니다. */
export function SearchResultsIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2 3.5h12M2 8h3.5M2 12.5h3.5" />
      <circle cx="10.25" cy="9.25" r="2.75" />
      <path d="m12.25 11.25 2 2" />
    </Icon>
  );
}

/** 내보내기 아이콘입니다. */
export function ExportIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 10V2.25M5 5.25 8 2.25l3 3M3 9.5v4.25h10V9.5" />
    </Icon>
  );
}

// ----- 읽기 편의 -----

/** 뒤로(이동 기록) 아이콘입니다. */
export function BackIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M13 8H3.25M7.25 4 3.25 8l4 4" />
    </Icon>
  );
}

/** 앞으로(이동 기록) 아이콘입니다. */
export function ForwardIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3 8h9.75M8.75 4l4 4-4 4" />
    </Icon>
  );
}

/** 시계 방향으로 돌리기 아이콘입니다. */
export function RotateClockwiseIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M13.25 8a5.25 5.25 0 1 1-1.54-3.71" />
      <path d="M12.25 1.75v2.75H9.5" />
    </Icon>
  );
}

/** 반시계 방향으로 돌리기 아이콘입니다. */
export function RotateCounterClockwiseIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.75 8a5.25 5.25 0 1 0 1.54-3.71" />
      <path d="M3.75 1.75v2.75H6.5" />
    </Icon>
  );
}

/** 여백 잘라 보기(자르기 표시) 아이콘입니다. */
export function CropIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4.5 1.75v9.75h9.75M1.75 4.5h9.75v9.75" />
    </Icon>
  );
}

/** 돋보기(확대해 보기) 아이콘입니다. 검색 아이콘과 구분되게 안에 더하기를 둡니다. */
export function MagnifierIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="7" cy="7" r="4.75" />
      <path d="m10.5 10.5 3.25 3.25M5 7h4M7 5v4" />
    </Icon>
  );
}

/** 전체 화면으로 읽기(바깥으로 펼치는 화살표) 아이콘입니다. */
export function FullscreenIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M9.5 6.5 13.5 2.5M10 2.5h3.5V6M6.5 9.5l-4 4M2.5 10v3.5H6" />
    </Icon>
  );
}

/** 꺼내기 도구(고른 영역을 끌어내기) 아이콘입니다. */
export function ExtractIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2 4.5V2.75A.75.75 0 0 1 2.75 2H4.5M7 2h2M11.5 2h-.01M2 7v2M2 11.5v-.01" />
      <path d="M7.5 7.5 13.75 13.75M13.75 9.75v4h-4" />
    </Icon>
  );
}

/** 책 쪽 번호 맞추기(쪽 번호 표) 아이콘입니다. */
export function PageNumberIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="3" y="1.75" width="10" height="12.5" rx="1" />
      <path d="M6.75 5.5 6 10.5M9.75 5.5 9 10.5M5.25 7h5.5M5 9h5.5" />
    </Icon>
  );
}
