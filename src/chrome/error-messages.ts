// 백엔드 오류를 사용자 문구로 바꾸는 표입니다(오류 종류 코드 × 하던 일).
// 문구는 "무엇이 잘못됐는지(title) + 무엇을 하면 되는지(hint)" 두 부분이며, 내부 낱말(세션·저널·PDFium 등)은 쓰지 않습니다.
// 원문(`IpcError.message`)은 화면 본문에 넣지 않고 알림의 '자세히'에서만 보여 줍니다.
import { toIpcError, type ErrorCode } from '../ipc';
import type { ErrorSituation } from '../store';

export type { ErrorSituation } from '../store';

/** 오류 문구에 붙일 수 있는 행동입니다. 'save-as' 는 '다른 이름으로 저장…' 단추입니다. */
export type ErrorAction = 'save-as';

/** 사용자 문구입니다. 비어 있는 부분은 화면에 그리지 않습니다. */
export interface ErrorText {
  /** 무엇이 잘못됐는지 한 문장입니다. 원인을 모르면 빈 문자열입니다. */
  title: string;
  /** 무엇을 하면 되는지입니다. 할 일이 없으면 빈 문자열입니다. */
  hint: string;
  /** 알림에 함께 보일 행동 단추입니다. */
  action?: ErrorAction;
}

/** 파일을 쓰는 일인지 확인합니다(권한·공간 문구가 '고른 위치'를 가리킴). */
function writesNewFile(situation: ErrorSituation): boolean {
  return situation === 'save-as' || situation === 'split' || situation === 'merge' || situation === 'export';
}

/** 원인을 모르는 오류('other')의 문구입니다. 하던 일에 맞춰 다시 해 볼 방법만 알려 줍니다. */
function otherText(situation: ErrorSituation): ErrorText {
  switch (situation) {
    case 'open':
    case 'open-recent':
      return { title: '', hint: 'PDF 파일이 맞는지 확인하고 다시 열어 보세요.' };
    case 'save':
      return { title: '', hint: "다시 저장해 보거나 '다른 이름으로 저장'으로 새 파일에 저장해 주세요.", action: 'save-as' };
    case 'save-as':
    case 'split':
    case 'merge':
    case 'export':
      return { title: '', hint: '다른 위치나 이름을 골라 다시 해 보세요.' };
    case 'page-edit':
      return { title: '', hint: "다시 적용하거나 '다른 이름으로 적용…'으로 새 파일에 저장해 보세요." };
    case 'print':
      return { title: '', hint: '다시 인쇄해 보세요.' };
    case 'general':
      return { title: '', hint: '' };
  }
}

/**
 * 오류 종류와 하던 일로 사용자 문구를 고릅니다. 'cancelled' 는 오류로 보이지 않으므로 빈 문구입니다.
 * 알림은 호출한 쪽의 제목(예: '파일을 열 수 없습니다: a.pdf')을 머리로 두고, 이 문구를 본문으로 씁니다.
 */
export function describeError(code: ErrorCode, situation: ErrorSituation): ErrorText {
  switch (code) {
    case 'cancelled':
      return { title: '', hint: '' };

    case 'unsupported':
      return { title: '이 운영체제에서는 지원하지 않는 기능입니다.', hint: '' };

    // 암호 PDF 와, mPDF 가 지원하지 않는 보호 방식(DRM 등)이 함께 들어옵니다.
    case 'password-required':
      if (situation === 'merge') {
        return { title: '합칠 파일 중에 암호나 보호가 걸린 문서가 있습니다.', hint: '보호를 푼 사본으로 바꿔 넣어 주세요.' };
      }
      return {
        title: '암호나 보호가 걸린 문서라 열 수 없습니다.',
        hint: '다른 프로그램에서 보호를 푼 사본을 만들어 다시 열어 주세요. mPDF는 암호 입력을 지원하지 않습니다.',
      };

    case 'invalid-document':
      if (situation === 'open' || situation === 'open-recent') {
        return {
          title: 'PDF 파일이 아니거나 손상되어 열 수 없습니다.',
          hint: '파일을 다시 받거나, 다른 프로그램에서 열리는지 확인해 주세요.',
        };
      }
      if (situation === 'merge') {
        return { title: '합칠 파일 중에 PDF가 아니거나 손상된 파일이 있습니다.', hint: '그 파일을 빼고 다시 합쳐 보세요.' };
      }
      return { title: '문서 구조에 문제가 있어 처리하지 못했습니다.', hint: '다른 프로그램에서 사본을 만든 뒤 다시 해 보세요.' };

    case 'not-found':
      switch (situation) {
        case 'open':
          return { title: '파일을 찾을 수 없습니다.', hint: '옮겼거나 지웠는지 확인해 주세요.' };
        case 'open-recent':
          return {
            title: '파일을 찾을 수 없습니다.',
            hint: "옮겼거나 이름을 바꿨는지 확인해 주세요. 옮긴 파일을 '열기'로 다시 열면 최근 파일 목록에 새로 올라갑니다.",
          };
        case 'save':
          return {
            title: '원래 파일을 찾을 수 없습니다.',
            hint: "옮겼거나 지웠을 수 있습니다. '다른 이름으로 저장'으로 새 파일에 저장해 주세요.",
            action: 'save-as',
          };
        case 'page-edit':
          return { title: '원래 파일을 찾을 수 없습니다.', hint: "'다른 이름으로 적용…'으로 새 파일에 저장해 주세요." };
        case 'merge':
          return { title: '합칠 파일이나 저장할 폴더를 찾을 수 없습니다.', hint: '파일을 옮겼거나 지웠는지 확인해 주세요.' };
        case 'save-as':
        case 'split':
        case 'export':
          return { title: '저장할 폴더를 찾을 수 없습니다.', hint: '다른 위치를 골라 주세요.' };
        default:
          return { title: '파일을 찾을 수 없습니다.', hint: '옮겼거나 지웠는지 확인해 주세요.' };
      }

    case 'permission-denied':
      if (situation === 'open' || situation === 'open-recent') {
        return { title: '이 파일을 읽을 권한이 없습니다.', hint: '파일 권한을 확인하거나, 읽을 수 있는 위치에 복사한 뒤 열어 주세요.' };
      }
      if (situation === 'save') {
        return {
          title: '이 위치에 쓸 권한이 없습니다.',
          hint: "'다른 이름으로 저장'으로 다른 곳에 저장해 주세요.",
          action: 'save-as',
        };
      }
      if (situation === 'page-edit') {
        return { title: '이 파일에 쓸 권한이 없습니다.', hint: "'다른 이름으로 적용…'으로 다른 곳에 저장해 주세요." };
      }
      if (writesNewFile(situation)) return { title: '고른 위치에 쓸 권한이 없습니다.', hint: '다른 폴더를 골라 주세요.' };
      return { title: '파일에 접근할 권한이 없습니다.', hint: '파일과 폴더의 권한을 확인해 주세요.' };

    case 'disk-full':
      if (situation === 'save') {
        return {
          title: '디스크 공간이 부족합니다.',
          hint: "공간을 비운 뒤 다시 저장하거나, '다른 이름으로 저장'으로 다른 디스크에 저장해 주세요.",
          action: 'save-as',
        };
      }
      return { title: '디스크 공간이 부족합니다.', hint: '공간을 비운 뒤 다시 해 주세요.' };

    case 'file-changed':
      if (situation === 'save') {
        return {
          title: '다른 프로그램이 이 파일을 바꿨습니다.',
          hint: "덮어쓰지 않도록 저장을 멈췄습니다. '다른 이름으로 저장'으로 새 파일에 저장해 주세요.",
          action: 'save-as',
        };
      }
      if (situation === 'page-edit') {
        return {
          title: '다른 프로그램이 이 파일을 바꿨습니다.',
          hint: "덮어쓰지 않도록 멈췄습니다. '다른 이름으로 적용…'으로 새 파일에 저장해 주세요.",
        };
      }
      return { title: '다른 프로그램이 이 파일을 바꿨습니다.', hint: '탭을 닫고 다시 열어 주세요.' };

    case 'file-structure-changed':
      // 코어는 이때 다른 이름으로 저장도 하지 않습니다(편집한 쪽과 파일의 쪽이 달라 주석이 엉뚱한 곳에 기록됨).
      return {
        title: '다른 프로그램이 이 파일의 쪽 구성을 바꿨거나 파일이 없어졌습니다.',
        hint: '편집한 쪽과 파일의 쪽이 달라 저장하지 않았습니다. 탭을 닫고 파일을 다시 열어 주세요.',
      };

    case 'ocr-busy':
      return { title: '다른 창에서 문서 글자를 인식하고 있습니다.', hint: '완료 후 다시 시도해 주세요.' };

    case 'target-exists':
      return { title: '이미 있는 파일에는 저장할 수 없습니다.', hint: '새 파일 이름을 골라 주세요.' };

    case 'target-open-elsewhere':
      return { title: '저장하려는 파일이 다른 탭에서 열려 있습니다.', hint: '그 탭을 닫거나 다른 이름을 골라 주세요.' };

    // 아래 둘은 보통 알리지 않고 넘깁니다(그 창이 앞으로 오거나, 사용자가 취소한 것). 알리게 되는 경우를 위한 문구입니다.
    case 'already-open':
      return { title: '이미 열려 있는 파일입니다.', hint: '그 파일이 열린 창에서 이어서 봐 주세요.' };

    case 'close-declined':
      return { title: '닫지 않은 창이 있어 멈췄습니다.', hint: '' };

    case 'engine-unavailable':
      return { title: 'PDF 엔진을 쓸 수 없습니다.', hint: '앱을 다시 시작해 주세요. 계속되면 앱을 다시 설치해 주세요.' };

    case 'other':
      return otherText(situation);
  }
}

/**
 * 임의의 오류 값을 사용자 문구 한 줄로 바꿉니다(대화상자 안의 오류 줄처럼 '자세히'를 둘 수 없는 곳에 씀).
 * 원인을 모르면 하던 일에 맞는 일반 문구이고, 그것도 없으면 '알 수 없는 문제가 생겼습니다.' 입니다.
 */
export function errorText(error: unknown, situation: ErrorSituation = 'general'): string {
  const { title, hint } = describeError(toIpcError(error).code, situation);
  const text = [title, hint].filter(Boolean).join(' ');
  return text || '알 수 없는 문제가 생겼습니다.';
}
