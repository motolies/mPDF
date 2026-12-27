import { useEffect, useRef, useState } from 'react';

import { useModalDialog } from '../pages/use-modal-dialog';
import { registerCloseGuard, useDocsStore } from '../store';
import { cancelOcr, dismissOcr, keepOcrSource, ocrRanges, runOcr, showOcr, useOcr } from './ocr';

/** 창이 닫히거나 원본 탭이 없어지기 전에 백그라운드 작업을 확인합니다. */
export function OcrDialogHost() {
  const visible = useOcr((state) => !!state.tab && !state.background);
  useEffect(() => registerCloseGuard(async (tabs) => !tabs.some((tab) => keepOcrSource(tab.id))), []);
  return visible ? <OcrDialog /> : null;
}

/** 백그라운드 작업의 진행률이나 완료 상태를 도구 막대에 표시합니다. */
export function OcrBadge() {
  const { tab, phase, background, progress } = useOcr();
  if (!tab || !background || !progress) return null;
  const label = phase === 'done' ? '완료' : phase === 'failed' ? '실패' : phase === 'cancelling' ? '취소 중'
    : progress.phase === 'saving' ? '저장 중' : `${Math.floor(100 * progress.processed / progress.total)}%`;
  return (
    <span className="update-status">
      <button type="button" className="update-status__pill update-status__pill--action" tabIndex={-1}
        data-tooltip={`${tab.title} 글자 인식 상태 보기`} onClick={() => showOcr(tab.id)}>
        OCR {label}
      </button>
    </span>
  );
}

/** 1초 단위로 경과 시간과 예상 시간을 표시합니다. */
function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
}

/** 인식 범위와 진행 상태, 결과를 한 대화상자에서 보여 줍니다. */
function OcrDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  useModalDialog(ref);
  const { tab, current, phase, progress, message, started, elapsed, path } = useOcr();
  const [mode, setMode] = useState('all');
  const [range, setRange] = useState('');
  const [now, setNow] = useState(Date.now);
  const running = phase === 'running' || phase === 'cancelling';
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!tab) return null;
  const count = tab.doc.pageCount;
  const parsed = ocrRanges(mode === 'all' ? '1-' : mode === 'current' ? String(current + 1) : range, count);
  const done = phase === 'done';
  const preparing = phase === 'preparing';
  const saving = progress?.phase === 'saving';
  const time = done ? elapsed : Math.max(0, now - started);
  const remaining = running && time >= 1000 && !saving && progress && progress.processed > 0 && progress.processed < progress.total
    ? time * (progress.total - progress.processed) / progress.processed : null;

  return (
    <dialog ref={ref} className="confirm-dialog pages-dialog" aria-labelledby="ocr-title"
      onCancel={(event) => { event.preventDefault(); dismissOcr(); }}>
      <h1 id="ocr-title" className="confirm-dialog__title">
        {done ? '글자 인식을 마쳤습니다' : phase === 'failed' ? '글자 인식 실패' : '문서 글자 인식(OCR)'}
      </h1>
      <div className="confirm-dialog__body">
        <p className="pages-dialog__lead">{tab.title} · 한국어 + 영어</p>
        {phase === 'edit' || preparing ? (
          <>
            <fieldset className="pages-dialog__choices" disabled={preparing || tab.doc.encrypted}>
              <legend className="visually-hidden">인식 범위</legend>
              {Object.entries({ all: `전체 문서 (${count}쪽)`, current: `현재 쪽 (${current + 1}쪽)`, range: '지정 범위' }).map(([id, label]) => (
                <label key={id} className="pages-dialog__choice">
                  <input type="radio" name="ocr-mode" checked={mode === id} onChange={() => setMode(id)} />
                  {label}
                </label>
              ))}
              <div className="pages-dialog__field">
                <input className="pages-dialog__input" aria-label="인식할 쪽 범위" placeholder="예: 1-100, 150-200"
                  value={range} onFocus={() => setMode('range')} onChange={(event) => setRange(event.target.value)} />
                {mode === 'range' && <p className="pages-dialog__hint" data-error={!parsed.ok || undefined} aria-live="polite">
                  {parsed.ok ? `${parsed.total}쪽을 인식합니다.` : parsed.error}
                </p>}
              </div>
              <label className="pages-dialog__choice"><input type="checkbox" checked disabled />이미 글자가 있는 쪽 건너뛰기</label>
            </fieldset>
            <p className="pages-dialog__note">{tab.doc.encrypted ? '암호화된 문서는 지원하지 않습니다.'
              : '이 Mac에서 처리합니다. 모든 쪽이 담긴 PDF 사본을 저장할 새 파일 이름을 선택해 주세요.'}</p>
          </>
        ) : null}
        {progress && (running || done) ? (
          <>
            <progress style={{ width: '100%' }} value={progress.processed} max={progress.total} aria-label="글자 인식 진행률" />
            <p>{progress.processed} / {progress.total}쪽 · 경과 {duration(time)}{remaining !== null && ` · 약 ${duration(Math.max(1000, remaining))} 남음`}</p>
            <p>인식 {progress.recognized}쪽 · 기존 글자 {progress.skipped}쪽 · 글자 없음 {progress.processed - progress.recognized - progress.skipped}쪽</p>
            <p role="status" className="pages-dialog__note">
              {done ? (progress.recognized ? `저장 위치 · ${path}` : '새로 인식된 글자가 없어 사본을 만들지 않았습니다.')
                : phase === 'cancelling' ? '취소하는 중…' : saving ? '사본을 저장하는 중…' : '글자를 인식하는 중…'}
            </p>
          </>
        ) : null}
        {message && <p className="pages-dialog__error" role="alert">{message}</p>}
      </div>
      <div className="confirm-dialog__actions">
        <div className="confirm-dialog__separate" />
        <div className="confirm-dialog__main">
          <button className="dialog-button" disabled={preparing} onClick={dismissOcr}>
            {running ? '백그라운드로' : done || phase === 'failed' ? '닫기' : '취소'}
          </button>
          {running ? (
            <button className="dialog-button" disabled={phase === 'cancelling'} onClick={() => void cancelOcr()}>인식 취소</button>
          ) : done && progress?.recognized ? (
            <button className="dialog-button dialog-button--primary" onClick={() => {
              dismissOcr();
              void useDocsStore.getState().openPath(path);
            }}>사본 열기</button>
          ) : phase === 'edit' || preparing ? (
            <button className="dialog-button dialog-button--primary" disabled={!parsed.ok || preparing || tab.doc.encrypted}
              onClick={() => parsed.ok && void runOcr(parsed.ranges, parsed.total)}>저장 위치 선택 후 인식…</button>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}
