// PDF 엔진(PDFium) 연결 상태 배지입니다. 정상이면 아무것도 보이지 않고, 문제가 있을 때만 도구 막대에 경고를 띄웁니다.
// 원문 오류는 개발자용이라 콘솔에만 남기고, 화면에는 할 일만 보여 줍니다.
import { useEffect, useState } from 'react';

import { getBackend, type PdfiumVersion } from '../ipc';
import { describeError } from './error-messages';
import { WarningIcon } from './icons';

/** 엔진 연결 확인 상태입니다. */
type EngineStatus = { state: 'loading' } | { state: 'ready'; info: PdfiumVersion } | { state: 'error' };

/** 마운트 시 한 번 `pdfiumVersion` 을 호출해 엔진 상태를 돌려줍니다. */
function useEngineStatus(): EngineStatus {
  const [status, setStatus] = useState<EngineStatus>({ state: 'loading' });

  useEffect(() => {
    let cancelled = false;
    getBackend()
      .pdfiumVersion()
      .then((info) => {
        if (!cancelled) setStatus({ state: 'ready', info });
      })
      .catch((error: unknown) => {
        console.error('PDF 엔진 연결 확인에 실패했습니다', error);
        if (!cancelled) setStatus({ state: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return status;
}

/** 엔진 상태 배지입니다. 오류일 때만 보이며, 할 일은 툴팁으로 보여 줍니다. */
export function EngineBadge() {
  const status = useEngineStatus();
  if (status.state !== 'error') return null;
  const { hint } = describeError('engine-unavailable', 'general');
  return (
    <span className="engine-status" role="alert" data-tooltip={hint} data-toolbar-item tabIndex={-1}>
      <WarningIcon />
      <span>PDF 엔진을 시작하지 못했습니다</span>
      <span className="visually-hidden">. {hint}</span>
    </span>
  );
}
