// 뷰어의 조절 값입니다. 숫자를 바꿀 때는 아래 근거(M0 측정)를 함께 고칩니다.
//
// M0 측정(Apple M1 Pro, 958쪽 502MB 스캔 책, Rust 단독): 쪽을 처음 그릴 때(cold)
//   512² 21ms, 1024² 51ms, 2048² 109ms / 같은 쪽을 다시 그릴 때(warm) 0.5ms, 1.5ms, 5.9ms.
//   쪽 전체 cold 렌더는 폭 300px 23ms, 600px 51ms, 1190px 119ms.
// 첫 요청이 스캔 이미지 디코딩 비용을 거의 다 치르고, 같은 쪽의 다음 타일은 매우 쌉니다.
// 코어는 최근 쪽 핸들 6개를 열어 두므로(page_cache.rs) 같은 쪽 타일을 몰아서 요청합니다.
// 코어는 한 장 4096×4096 픽셀을 넘는 요청을 거부합니다. 타일·미리보기 모두 그보다 작게 둡니다.

/** 선명한 타일 한 변의 장치 픽셀 수입니다. 1024 는 요청 수(IPC 왕복)와 화면 밖 낭비의 절충입니다(상한 4096 이하). */
export const TILE_SIZE = 1024;

/**
 * 저해상도 미리보기의 긴 변 장치 픽셀 수입니다. 배율·DPR 과 무관하게 쪽마다 한 장만 받아 늘려 씁니다.
 * A4 세로면 폭 약 283px 로, 폭 300px 수준(cold 약 23ms)에서 첫 표시가 가장 빠르다는 측정에 맞춘 값입니다.
 * 긴 변으로 묶으므로 큰 판형에서도 코어의 한 장 상한(4096px)을 넘지 않습니다.
 */
export const PREVIEW_LONG_EDGE = 400;

/** 실제 배율이 미리보기 배율의 이 배수 이하면 선명한 타일을 받지 않고 미리보기로 충분하다고 봅니다. */
export const PREVIEW_SUFFICIENT_RATIO = 1.05;

/**
 * 동시에 백엔드에 걸어 두는 렌더 요청 수입니다.
 * 백엔드 워커가 1개라 "처리 중 1 + 대기 1" 이면 워커가 쉬지 않고, 취소할 수 없는(이미 시작한) 요청을 최소로 둡니다.
 */
export const MAX_IN_FLIGHT = 2;

/** 보관하는 선명한 타일의 총 픽셀 상한입니다(RGBA 기준 약 128MB). 화면에 보이는 타일은 상한을 넘어도 지우지 않습니다. */
export const TILE_CACHE_MAX_PIXELS = 32 * 1024 * 1024;

/** 보관하는 미리보기의 총 픽셀 상한입니다(약 32MB, A4 미리보기 약 74장). */
export const PREVIEW_CACHE_MAX_PIXELS = 8 * 1024 * 1024;

/** DOM 에 올려 둔 쪽 범위 밖으로 이 쪽 수보다 멀어지면 그 쪽의 선명한 타일을 해제합니다. */
export const SHARP_KEEP_PAGES = 2;

/** 실패한 렌더 요청을 다시 시도하기까지 기다리는 시간입니다. */
export const RENDER_RETRY_MS = 3000;

/** 배율 범위와 단계입니다(1 = 100%). */
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;
export const ZOOM_STEPS: readonly number[] = [
  0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6.4, 8,
];

/** 쪽 사이 간격과 문서 가장자리 여백(CSS 픽셀)입니다. */
export const PAGE_GAP = 16;
export const PAGE_PADDING = 16;

/** 화면 높이의 이 배수만큼 위·아래 쪽을 DOM 에 미리 올려 둡니다(미리보기도 이 범위에서 받습니다). */
export const OVERSCAN_VIEWPORTS = 1;

/** 화면 높이의 이 배수만큼 위·아래 영역의 선명한 타일을 미리 받습니다(화면 안 타일보다 나중에). */
export const SHARP_PREFETCH_VIEWPORTS = 0.5;

/**
 * 빠른 스크롤 판정 값(CSS 픽셀/ms)입니다. 들어갈 때와 나올 때 값을 달리해 경계에서 요청·취소가 반복되지 않게 합니다.
 * 읽으며 넘기는 속도는 대략 0.3~1px/ms, 튕겨 넘기기는 5px/ms 이상입니다.
 */
export const FAST_SCROLL_ENTER = 2.5;
export const FAST_SCROLL_EXIT = 1;

/** 스크롤 이벤트가 이 시간 동안 없으면 멈춘 것으로 보고 선명한 타일을 요청합니다. */
export const SCROLL_SETTLE_MS = 150;

/** 연속 확대(핀치·Ctrl+휠·창 크기 변경)가 이 시간 동안 없으면 새 배율의 타일을 요청합니다. */
export const ZOOM_SETTLE_MS = 180;

/** 화면 갱신 예약이 이 시간보다 늦게 실행되면 웹뷰가 멈췄다 돌아온 것으로 보고 요청을 새로 짭니다. */
export const RESUME_GAP_MS = 1000;

/** 방향키 한 번에 움직이는 거리(CSS 픽셀)입니다. 쪽 넘김 때 겹쳐 남기는 거리로도 씁니다. */
export const SCROLL_LINE_PX = 48;

/** 검색 결과로 이동할 때 사각형 주변에 남기는 여백(CSS 픽셀)입니다. */
export const REVEAL_MARGIN_PX = 32;

/**
 * 손 도구(`dragToPan`)에서 누른 자리로부터 이만큼(CSS 픽셀) 움직여야 끌기로 봅니다.
 * 그보다 덜 움직이고 떼면 단순 클릭으로 두어 문서 영역에 포커스만 줍니다(손떨림으로 화면이 밀리지 않게).
 */
export const PAN_START_THRESHOLD_PX = 4;

// ───────────── 한 쪽씩 보기('single') ─────────────

/** 한 쪽씩·두 쪽 보기에서 미리 받아 두는 앞뒤 단위(쪽·펼침) 수입니다(넘김 직후 빈 화면 방지). */
export const SINGLE_NEIGHBOR_PAGES = 1;

/** 트랙패드 가로 쓸기가 이만큼(CSS 픽셀) 쌓이면 한 쪽 넘깁니다. */
export const SWIPE_TURN_THRESHOLD_PX = 60;

/**
 * 쪽 위·아래 끝에서 세로로 이만큼(CSS 픽셀) 더 밀면 이웃 쪽으로 넘깁니다.
 * 마우스 휠 한 칸(약 100px) 정도이며, 끝에 닿은 뒤 새로 시작한 휠 동작만 셉니다(관성으로 끝에 닿은 경우 제외).
 */
export const EDGE_TURN_THRESHOLD_PX = 100;

/** 휠 이벤트 사이가 이 시간(ms)보다 벌어지면 새 동작으로 봅니다(관성 구간을 한 동작으로 묶기 위함). */
export const WHEEL_GESTURE_GAP_MS = 160;

/** 쪽 넘김 가로 미끄러짐 전환 시간(ms)입니다. 움직임 줄이기 설정이면 생략합니다. */
export const PAGE_TURN_MS = 200;

/**
 * 두 쪽 보기에서 이동 직후 도착한 쪽의 테두리를 강조하는 시간(ms)입니다(펼침의 어느 쪽인지 알림).
 * `viewer.css` 의 `.mpdf-page__cue` 애니메이션 길이와 같게 둡니다.
 */
export const ARRIVAL_CUE_MS = 1200;

/** 핀치·Ctrl/Cmd+휠 확대가 멈췄을 때 맞춤 배율의 이 비율(±) 안이면 그 맞춤 모드로 붙입니다. */
export const ZOOM_SNAP_TOLERANCE = 0.04;

// ───────────── 두 쪽 펼쳐 보기('spread')·옵션 ─────────────

/** 펼침 안 두 쪽 사이 간격(CSS 픽셀)입니다. 책처럼 거의 붙여 둡니다. */
export const SPREAD_GAP = 4;

/**
 * 여백 잘라 보기에서 한 변을 잘라 낼 수 있는 최대 비율입니다. 손상된 값이 와도 쪽이 사라지지 않게 절반보다 작게 둡니다
 * (판정 쪽은 한 변 25% 까지만 자름).
 */
export const MAX_CROP_INSET = 0.45;

/** 넘김 민감도별 임계값 배수입니다. 'high' 일수록 덜 밀어도 넘어갑니다. */
export const TURN_SENSITIVITY_SCALE = { low: 1.6, normal: 1, high: 0.6 } as const;

/**
 * 이 간격(ms)보다 빨리 이어서 넘기면 '빠른 넘김'으로 보고, 멈출 때까지 선명한 타일을 받지 않습니다(미리보기만).
 * 실제 창에서 75쪽을 빠르게 넘길 때 지나가는 쪽마다 타일(1024² 한 장 4MB)을 받아 메모리가 크게 오르는 것을 줄입니다.
 */
export const FAST_TURN_INTERVAL_MS = 300;
/** 빠른 넘김이 끝났다고 보는 대기 시간(ms)입니다. */
export const FAST_TURN_SETTLE_MS = 250;
