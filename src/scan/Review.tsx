import { useEffect, useState } from 'react';
import { command } from './bridge';
import { Preview } from './Preview';
import { outputOptions, type Box, type Project, type ReviewSummary, type Row } from './model';

interface Line {
  id: string;
  text: string;
  confidence: number;
  split: boolean;
  bounds: Box;
  automatic: string | null;
  retry: string | null;
  edit?: { text: string | null; checked: boolean; original?: boolean };
}
interface Reading {
  lines: Line[];
  summary: ReviewSummary;
}
const filters = {
  total: '전체',
  priority: '우선 확인',
  split: '영문 분리',
  low: '낮은 신뢰도',
  modified: '수정 완료',
  checked: '확인 완료',
};
type Filter = keyof typeof filters;
function matches(line: Line, f: Filter) {
  if (f === 'total') return true;
  if (f === 'checked') return line.edit?.checked;
  if (f === 'modified') return line.edit?.text != null;
  if (line.edit) return false;
  if (f === 'split') return line.split && !line.automatic;
  if (f === 'low') return line.confidence < 0.65;
  return (
    line.confidence < 0.5 || (!line.automatic && (line.split || (line.retry !== null && line.retry !== line.text)))
  );
}
interface Props {
  p: Project;
  row: Row;
  rows: Row[];
  width: number;
  height: number;
  select: (i: number) => void;
  save: () => void;
  busy: boolean;
  task: (f: () => Promise<void>) => Promise<void>;
  record: (row: Row, summary: ReviewSummary) => void;
}

/** 상세 인식 결과는 선택한 한 쪽만 불러오며, 늦게 도착한 응답은 버립니다. */
export function Review({ p, row, rows, width, height, select, save, busy, task, record }: Props) {
  const [filter, setFilter] = useState<Filter>('total');
  const [reading, set] = useState<Reading | null>();
  const [id, choose] = useState('');
  const [error, fail] = useState('');
  const [draft, type] = useState('');
  const eligible = rows.filter((r) => r.page.source.path && !r.page.excluded && (p.ocr !== 'region' || r.page.region));
  const enabled = eligible.includes(row) && p.ocr !== 'skip';
  const current = row.page;
  const pdf = current.source.pdf;
  const request = (retry = false) => ({
    ...outputOptions(p, pdf && retry ? rows.filter((r) => !r.page.excluded) : [row], width, height),
    index: pdf && retry ? rows.filter((r) => !r.page.excluded).indexOf(row) : 0,
  });
  useEffect(() => {
    let alive = true;
    set(undefined);
    fail('');
    choose('');
    if (enabled)
      void command<Reading | null>('reading', request())
        .then((value) => {
          if (alive) set(value);
        })
        .catch((e) => {
          if (alive) fail(String(e));
        });
    return () => {
      alive = false;
    };
  }, [current.id, row.signature, enabled]);
  const pages = eligible.filter((r) => filter === 'total' || (!r.stale && r.page.reading?.[filter]));
  const lines = reading?.lines.filter((l) => matches(l, filter)) ?? [];
  const line = lines.find((l) => l.id === id) ?? lines[0];
  const value = line?.edit?.original ? line.text : (line?.edit?.text ?? line?.automatic ?? line?.text ?? '');
  useEffect(() => {
    type(value);
  }, [line?.id, value]);
  const act = (action: string, edit?: Line['edit'] | null) =>
    void task(async () => {
      const result = await command<Reading>(action, {
        ...request(action === 'retryPage' || action === 'retryLine'),
        line: line?.id,
        edit,
      });
      if (!result) throw Error('이 쪽을 다시 인식하세요.');
      set(result);
      record(row, result.summary);
      if (action === 'retryLine') type(result.lines.find((l) => l.id === line?.id)?.retry ?? value);
      else if (action === 'editLine') type(edit ? (edit.text ?? value) : (line?.text ?? ''));
    });
  function next() {
    const other = reading?.lines.find((l, i) => i > reading.lines.indexOf(line!) && matches(l, 'priority'));
    setFilter('priority');
    if (other) {
      choose(other.id);
      return;
    }
    const issues = eligible.filter((r) => !r.stale && r.page.reading?.priority);
    select((issues.find((r) => r.index > row.index) ?? issues[0] ?? row).index);
    choose('');
  }
  const preview = {
    row,
    project: p.id,
    width,
    height,
    zoom: 100,
    mode: '검토',
    original: false,
    apply: () => {},
    region: () => {},
  };
  const counts = (f: Filter) => eligible.reduce((sum, r) => sum + (r.stale ? 0 : (r.page.reading?.[f] ?? 0)), 0);
  return (
    <div className="scan-work scan-review">
      <aside>
        <strong>OCR 검토</strong>
        {Object.entries(filters).map(([k, title]) => (
          <button
            key={k}
            disabled={busy}
            aria-pressed={filter === k}
            onClick={() => {
              const f = k as Filter;
              if (f !== 'total' && (row.stale || !current.reading?.[f])) {
                const match = eligible.find((r) => !r.stale && r.page.reading?.[f]);
                if (match) select(match.index);
              }
              setFilter(f);
              choose('');
            }}
          >
            {title} · {counts(k as Filter)}
          </button>
        ))}
        <div className="scan-rail">
          {pages.map((r) => (
            <button key={r.page.id} disabled={busy} aria-pressed={r === row} onClick={() => select(r.index)}>
              {r.index + 1}쪽　{r.stale ? '재인식' : (r.page.reading?.[filter] ?? '—')}
            </button>
          ))}
          {!pages.length && <small>해당 쪽이 없습니다.</small>}
        </div>
      </aside>
      <section className="scan-stage">
        <Preview {...preview} highlight={line?.bounds} />
        <div className="scan-tools">
          수정 {counts('modified')}줄 · 확인 {counts('checked')}줄
          <button className="primary" disabled={busy || p.ocr === 'skip'} onClick={save}>
            수정본 PDF 저장…
          </button>
        </div>
      </section>
      <fieldset className="scan-panel" disabled={busy}>
        <h3>
          {row.index + 1}쪽 {line && '· ' + ((reading?.lines.indexOf(line) ?? 0) + 1) + '번째 줄'}
        </h3>
        {!enabled ? (
          <p>출력에 포함된 OCR 대상 쪽을 선택하세요.</p>
        ) : error ? (
          <p>{error}</p>
        ) : reading === undefined ? (
          <p>불러오는 중…</p>
        ) : !reading ? (
          <p>{row.stale ? '배치 또는 원본이 변경되었습니다. ' : ''}이 쪽을 다시 인식하면 상세 검토할 수 있습니다.</p>
        ) : !line ? (
          <p>이 필터에 해당하는 줄이 없습니다.</p>
        ) : (
          <>
            <div className="line-list">
              {lines.map((l) => (
                <button key={l.id} aria-pressed={l === line} onClick={() => choose(l.id)}>
                  {matches(l, 'priority') ? '⚠ ' : ''}
                  {l.edit?.text ?? (l.edit?.original ? l.text : (l.automatic ?? l.text))}
                </button>
              ))}
            </div>
            <div
              className="line-strip"
              key={line.id}
              ref={(el) => {
                if (el) el.scrollLeft = Math.max(0, line.bounds[0] * 900 - 12);
              }}
            >
              <div style={{ width: 900, height: (900 * height) / width, position: 'relative' }}>
                <div
                  style={{
                    position: 'absolute',
                    left: -24,
                    top: 6 - ((line.bounds[1] + line.bounds[3]) * 450 * height) / width,
                    width: 948,
                    height: (900 * height) / width + 48,
                  }}
                >
                  <Preview {...preview} />
                </div>
              </div>
            </div>
            <small>
              인식 결과 · 신뢰도 {Math.round(line.confidence * 100)}%{' '}
              {matches(line, 'priority') ? '· 우선 확인' : line.confidence < 0.65 ? '· 참고' : ''}
            </small>
            <div className="ocr-text">{line.text}</div>
            {line.retry !== null && (
              <small>
                {line.automatic ? '자동 보정' : '재인식'} · {line.retry || '인식된 글자 없음'}
              </small>
            )}
            <textarea
              aria-label="수정 내용"
              rows={4}
              value={draft}
              onChange={(e) => type(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  act('editLine', { text: draft, checked: false });
                }
              }}
            />
            <div className="scan-move">
              <button onClick={() => act('retryLine')}>줄 재인식</button>
              <button className="primary" onClick={() => act('editLine', { text: draft, checked: false })}>
                수정 적용
              </button>
            </div>
            <div className="scan-move">
              <button onClick={() => act('editLine', { ...line.edit, text: line.edit?.text ?? null, checked: true })}>
                정상 확인
              </button>
              <button onClick={() => act('editLine', null)}>원래 결과 복원</button>
            </div>
          </>
        )}
        <button onClick={next}>다음 문제 →</button>
        {enabled && (
          <button disabled={!!reading?.summary.modified || !!reading?.summary.checked} onClick={() => act('retryPage')}>
            이 쪽 다시 인식
          </button>
        )}
      </fieldset>
    </div>
  );
}
