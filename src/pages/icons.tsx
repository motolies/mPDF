// 쪽 개요에서만 쓰는 아이콘입니다. 크롬 아이콘(`src/chrome/icons.tsx`)과 같은 16×16 선 아이콘 규칙을 따릅니다.
import type { ReactNode, SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

/** 아이콘 공통 틀입니다(장식용이라 보조기기에서는 숨김). */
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

/** 왼쪽으로(시계 반대 방향) 돌리기 아이콘입니다. */
export function RotateLeftIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 6.5A5 5 0 1 1 4 11" />
      <path d="M3.25 2.75v3.75H7" />
    </Icon>
  );
}

/** 오른쪽으로(시계 방향) 돌리기 아이콘입니다. */
export function RotateRightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M12.5 6.5A5 5 0 1 0 12 11" />
      <path d="M12.75 2.75v3.75H9" />
    </Icon>
  );
}

/** 지운 쪽 되살리기 아이콘입니다. */
export function RestoreIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.6 9h6.3l.6-9" />
      <path d="m6.25 9 1.75-1.75L9.75 9M8 7.25v3.5" />
    </Icon>
  );
}

/** 나누기(가위) 아이콘입니다. */
export function SplitIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="4.25" cy="4.5" r="1.75" />
      <circle cx="4.25" cy="11.5" r="1.75" />
      <path d="M5.75 5.5 13.5 12M5.75 10.5 13.5 4" />
    </Icon>
  );
}

/** 합치기 아이콘입니다(두 쪽이 하나로). */
export function MergeIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="1.75" y="2.25" width="5" height="6.5" rx="0.75" />
      <rect x="9.25" y="2.25" width="5" height="6.5" rx="0.75" />
      <path d="M4.25 8.75v1.5a1.5 1.5 0 0 0 1.5 1.5h4.5a1.5 1.5 0 0 0 1.5-1.5v-1.5M8 11.75v2" />
    </Icon>
  );
}

/** 위로 옮기기 아이콘입니다. */
export function MoveUpIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 13V3.5M4.5 7 8 3.5 11.5 7" />
    </Icon>
  );
}

/** 아래로 옮기기 아이콘입니다. */
export function MoveDownIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 3v9.5M4.5 9 8 12.5 11.5 9" />
    </Icon>
  );
}

/** 더하기 아이콘입니다. */
export function PlusIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 3.5v9M3.5 8h9" />
    </Icon>
  );
}

/** 빈 쪽 넣기 아이콘입니다(종이 한 장과 더하기). */
export function BlankPageIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M9.25 1.75h-5.5a1 1 0 0 0-1 1v10.5a1 1 0 0 0 1 1h4" />
      <path d="M9.25 1.75 12.25 4.75v3.5M9.25 1.75v3h3" />
      <path d="M12 10v4.5M9.75 12.25h4.5" />
    </Icon>
  );
}
