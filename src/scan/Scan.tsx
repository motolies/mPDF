import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { open, save, confirm } from '@tauri-apps/plugin-dialog';
import { describeNavFocus, navKeyOf, shouldHandleNavKey } from '../chrome/nav-keys';
import { releasePreviews } from './preview-cache';
import { command, useProgress } from './bridge';
import {
  fresh,
  layout,
  original,
  outputOptions,
  resetEdits,
  type ReviewSummary,
  type Analysis,
  type Box,
  type Edit,
  type Page,
  type Project,
  type Source,
} from './model';
import { Review } from './Review';
import { Preview, usePrefetch } from './Preview';
import { Thumbnails, stride } from './Thumbnails';
import { movePages, removeBlanks } from './page-order';
import './scan.css';

const labels = {
  front: '앞표지',
  back: '뒤표지',
  body: '전체 본문',
  odd: '홀수',
  even: '짝수',
  current: '현재 쪽',
  selected: '선택한 쪽',
};
const steps = ['쪽 관리', '분석·보정', '용지·배치', 'PDF 만들기', 'OCR 검토'];
const presets: Record<string, [number, number]> = { A4: [210, 297], A5: [148, 210], 'B5 (JIS)': [182, 257] };
type Summary = Pick<Project, 'id' | 'name'> & { pending?: boolean };
type Launch = { path: string; quick: boolean };
const mb = (bytes: number) => (bytes / 1048576).toFixed(2) + ' MB';
const round = (n: number) => +n.toFixed(2);
function Numeric({
  label,
  value,
  set,
  min = -999,
  max = 999,
  step = 0.1,
}: {
  label: string;
  value: number;
  set: (n: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        key={value}
        defaultValue={round(value)}
        min={min}
        max={max}
        step={step}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        onBlur={(e) => {
          const n = e.target.valueAsNumber;
          if (n !== round(value) && Number.isFinite(n) && n >= min && n <= max) set(n);
          else e.target.value = String(round(value));
        }}
      />
    </label>
  );
}
function Options({ values, value, set }: { values: string[]; value: string; set: (v: string) => void }) {
  return (
    <select value={value} onChange={(e) => set(e.target.value)}>
      {values.map((v) => (
        <option key={v}>{v}</option>
      ))}
    </select>
  );
}
function newPage(source: Source, order: number): Page {
  return {
    id: crypto.randomUUID(),
    source,
    originalDpi: source.dpi,
    originalEstimated: source.estimated,
    order,
    rotation: 0,
    edit: {},
  };
}
export function Scan() {
  const [p, put] = useState(fresh),
    [projects, list] = useState<Summary[]>([]);
  const [step, go] = useState(0),
    [index, select] = useState(0),
    [scope, scopeTo] = useState<keyof typeof labels>('current');
  const [selected, mark] = useState<string[]>([]),
    [filter, filterBy] = useState('전체'),
    [sort, sortBy] = useState('쪽 순서');
  const [zoom, scale] = useState(100),
    [view, show] = useState('결과'),
    [position, insertAt] = useState('현재 쪽 뒤'),
    [completed, finish] = useState(''),
    [mode, tool] = useState('이동');
  const [busy, lock] = useState(false),
    [notice, say] = useState(''),
    [saved, note] = useState(''),
    [estimate, estimateSize] = useState(0);
  const [scroll, offset] = useState(0),
    rail = useRef<HTMLDivElement>(null);
  const past = useRef<Project[]>([]),
    future = useRef<Project[]>([]),
    queue = useRef(Promise.resolve()),
    running = useRef(false);
  const status = useProgress();
  const panel = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [step, p.id]);
  const { width, height, rows, valid } = useMemo(() => layout(p), [p]);
  usePrefetch(p.id, rows, index);
  const r = rows[index],
    page = r?.page,
    edit =
      scope === 'current' || scope === 'selected'
        ? (r?.edit ?? original)
        : { ...original, ...(scope === 'odd' || scope === 'even' ? p.groups.body : {}), ...p.groups[scope] };
  const active = rows.filter((i) => !i.page.excluded),
    review = rows.filter((i) => i.review),
    pdf = rows.some((i) => i.page.source.pdf);
  const targetIds = new Set(selected.length ? selected : page ? [page.id] : []);
  const targets = rows.filter((i) => targetIds.has(i.page.id));
  const bodyRows = active.filter((i) => !i.page.cover && i.page.source.path && !i.page.analysis?.blank);
  const neighbor = bodyRows.find((i) => i.index > index);
  const paired = view === '두 쪽' && !!neighbor && !!r && bodyRows.includes(r);
  function enterStep(next: number) {
    go(next);
    tool(next === 1 ? '자르기' : next === 3 && p.ocr === 'region' ? 'OCR 영역' : '이동');
    if (next === 3) show('결과');
    if (next === 4 && (!r || r.page.excluded || !r.page.source.path)) {
      select(active.find((i) => i.page.source.path)?.index ?? index);
    }
  }
  const targetLabel = selected.length ? '선택한 ' + targets.length + '쪽' : '현재 쪽';
  const blank = rows.filter((i) => !i.page.source.path || i.page.analysis?.blank);
  const counts: Record<string, number> = {
    전체: rows.length,
    표지: rows.filter((i) => i.page.cover).length,
    '빈 쪽': blank.length,
    제외: rows.length - active.length,
    '보정 확인': review.length,
    'OCR 확인': rows.filter((i) => i.needsOcr).length,
  };
  const matchesFilter = (i: (typeof rows)[number], key: string) => {
    switch (key) {
      case 'OCR 확인':
        return i.needsOcr;
      case '보정 확인':
        return i.review;
      case '빈 쪽':
        return !i.page.source.path || i.page.analysis?.blank;
      case '표지':
        return i.page.cover;
      case '제외':
        return i.page.excluded;
      case '정상':
        return !i.review && !i.needsOcr && !i.page.excluded && !i.page.analysis?.blank;
      case '전체':
        return true;
      default:
        return labels[i.group] === key;
    }
  };
  const visible = rows.filter((i) => matchesFilter(i, filter));
  /** 필터를 바꾸면 숨겨진 선택이 남아 다른 쪽에 적용되는 일을 막습니다. */
  function switchFilter(key: string) {
    if (key === filter) return;
    filterBy(key);
    mark([]);
    if (!r || !matchesFilter(r, key)) select(rows.find((i) => matchesFilter(i, key))?.index ?? index);
  }
  if (sort === '기울기')
    visible.sort(
      (a, b) => Math.abs(b.page.analysis?.angle ?? b.edit.angle) - Math.abs(a.page.analysis?.angle ?? a.edit.angle),
    );
  if (sort === '본문 차이') visible.sort((a, b) => Math.abs(b.cw - width) - Math.abs(a.cw - width));
  const start = Math.max(0, Math.floor(scroll / stride) - 2);
  const ordered = filter === '전체' && sort === '쪽 순서';
  const block = busy || !!status;
  const latestSave = useRef<Project | undefined>(undefined);
  function persist(next: Project) {
    latestSave.current = next;
    put(next);
    estimateSize(0);
    note('저장 중');
    queue.current = queue.current
      .then(async () => {
        if (latestSave.current?.id === next.id && latestSave.current !== next) return;
        await command('save', next);
        if (latestSave.current === next) note('자동 저장됨');
        list((all) => [{ id: next.id, name: next.name }, ...all.filter((x) => x.id !== next.id)]);
      })
      .catch((e) => {
        note('저장 실패');
        say(String(e));
      });
  }
  function change(patch: Partial<Project>) {
    if (block || running.current) return;
    past.current = [...past.current.slice(-39), p];
    future.current = [];
    persist({ ...p, ...patch });
  }
  function history(undo: boolean) {
    if (block || running.current) return;
    const from = undo ? past : future,
      to = undo ? future : past,
      next = from.current.pop();
    if (next) {
      to.current.push(p);
      const summaries = new Map(p.pages.map((q) => [q.id, q.reading]));
      persist({
        ...next,
        pages: next.pages.map((q) => {
          const reading = summaries.get(q.id);
          return reading && reading !== q.reading ? { ...q, reading } : q;
        }),
      });
      const current = next.pages.findIndex((q) => q.id === page?.id);
      select(current >= 0 ? current : Math.max(0, Math.min(index, next.pages.length - 1)));
      const ids = new Set(next.pages.map((q) => q.id));
      mark(selected.filter((id) => ids.has(id)));
    }
  }
  function replace({ pending, ...next }: Project & { pending?: { action: string; target?: string } }) {
    past.current = [];
    future.current = [];
    put(next);
    select(0);
    mark([]);
    filterBy('전체');
    go(pending?.action === 'output' ? 3 : pending ? 1 : 0);
    note('');
    say(
      pending
        ? pending.action === 'output'
          ? '이전 출력이 중단되었습니다. PDF 만들기에서 새 경로를 선택하면 완료한 인식 결과를 재사용합니다.'
          : '분석을 다시 시작하면 완료한 쪽부터 복원합니다.'
        : '',
    );
    estimateSize(0);
    scopeTo('current');
    tool('이동');
    scale(100);
    show('결과');
    finish('');
    insertAt('현재 쪽 뒤');
    sortBy('쪽 순서');
  }
  async function task(fn: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    lock(true);
    say('');
    try {
      await queue.current;
      await fn();
    } catch (e) {
      say(String(e));
    } finally {
      running.current = false;
      lock(false);
    }
  }
  function update(patch: Partial<Page>, many = false) {
    change({
      pages: p.pages.map((q, i) =>
        (many && selected.length ? selected.includes(q.id) : i === index) ? { ...q, ...patch } : q,
      ),
    });
  }
  const removable = targets.filter((i) => !i.page.source.path);
  function deleteBlanks() {
    if (!removable.length || block || running.current) return;
    const next = removeBlanks(
      p.pages,
      removable.map((i) => i.page.id),
      index,
    );
    change({ pages: next.pages });
    mark([]);
    select(next.index);
    if (filter === '빈 쪽') {
      const nextBlank = next.pages.findIndex((q) => !q.source.path || q.analysis?.blank);
      if (nextBlank < 0) filterBy('전체');
      else if (next.pages[next.index]?.source.path && !next.pages[next.index]?.analysis?.blank) select(nextBlank);
    }
  }
  function insertBlank() {
    if (!page || block || running.current) return;
    const at =
      position === '맨 처음'
        ? 0
        : position === '맨 마지막'
          ? rows.length
          : position === '현재 쪽 앞'
            ? index
            : index + 1;
    const pages = p.pages.slice();
    pages.splice(at, 0, {
      ...newPage({ ...page.source, path: '', bytes: 0, error: undefined }, pages.length),
      analysis: { blank: true },
    });
    change({ pages });
    mark([]);
    filterBy('전체');
    sortBy('쪽 순서');
    select(at);
  }
  function apply(patch: Partial<Edit>, clear = false) {
    if (scope === 'selected' && !selected.length) {
      say('왼쪽에서 적용할 쪽을 선택하세요.');
      return;
    }
    if (scope === 'current' || scope === 'selected') {
      change({
        pages: p.pages.map((q, i) =>
          (scope === 'current' ? i === index : selected.includes(q.id))
            ? { ...q, edit: clear ? {} : { ...q.edit, ...patch }, reviewed: false }
            : q,
        ),
      });
    } else {
      change({ groups: { ...p.groups, [scope]: clear ? {} : { ...p.groups[scope], ...patch } } });
    }
  }
  /** 한 번의 이동을 실행 취소 한 건으로 기록하고, 끌었던 쪽을 계속 표시합니다. */
  function move(id: string, gap: number, checked: string[]) {
    if (block || !ordered || running.current) return;
    const pages = movePages(p.pages, id, checked, gap);
    if (pages === p.pages) return;
    change({ pages });
    select(pages.findIndex((q) => q.id === id));
  }
  async function add(paths: string[], launch?: Launch, relink = false) {
    const sources = await command<Source[]>('import', { paths });
    if (relink && page) {
      if (sources.some((s) => s.error)) throw Error(sources.find((s) => s.error)?.error);
      const pages = p.pages.map((q) => {
        if (q.source.path !== page.source.path) return q;
        const source = sources[q.source.frame];
        if (!source) throw Error('원본의 쪽 수가 다릅니다');
        return {
          ...q,
          source,
          originalDpi: source.dpi,
          originalEstimated: source.estimated,
          analysis: undefined,
          reviewed: false,
          uncertain: false,
        };
      });
      persist({ ...p, pages });
      return;
    }
    const base = launch ? fresh() : p;
    if (!sources.length) throw Error('가져올 쪽이 없습니다.');
    const first = sources[0]!;
    if ((sources.some((s) => s.pdf) && (base.pages.length || paths.length > 1)) || base.pages.some((q) => q.source.pdf))
      throw Error('PDF는 새 프로젝트에서 한 파일씩 열어 주세요.');
    const pages = [...base.pages, ...sources.map((s, i) => newPage(s, i + base.pages.length))];
    const name =
      paths[0]
        ?.split('/')
        .pop()
        ?.replace(/\.[^.]+$/, '') || '새 책';
    const next = {
      ...base,
      pages,
      ...(!base.pages.length ? { name, dpi: first.pdf ? 0 : 300, auto: !first.pdf } : {}),
    };
    if (launch) replace(next);
    else if (base.pages.length) {
      past.current.push(p);
      future.current = [];
    }
    persist(next);
    select(base.pages.length);
    go(launch?.quick ? 3 : 0);
    if (first.error) say(first.error);
    else if (first.pdf) say('디스크에 저장된 PDF를 사용합니다. 뷰어의 미저장 변경은 포함되지 않습니다.');
  }
  function pick(folder = false, relink = false) {
    void task(async () => {
      const files = await open({
        directory: folder,
        multiple: !folder && !relink,
        filters: folder ? [] : [{ name: '스캔 원본', extensions: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'pdf'] }],
      });
      if (files) await add(Array.isArray(files) ? files : [files], undefined, relink);
    });
  }
  const receive = useEffectEvent(async () => {
    if (running.current) return;
    const launch = await command<Launch | null>('launch');
    if (launch) {
      if (p.pages[0]?.source.path === launch.path) {
        if (launch.quick) go(3);
        return;
      }
      await task(() => add([launch.path], launch));
    }
  });
  const drop = useEffectEvent((paths: string[]) => void task(() => add(paths)));
  const key = useEffectEvent((e: KeyboardEvent) => {
    if (step === 4 && running.current) return;
    const k = navKeyOf(e);
    if ((e.metaKey || e.ctrlKey) && e.code === 'KeyZ' && describeNavFocus(e.target).place !== 'text') {
      e.preventDefault();
      history(!e.shiftKey);
      return;
    }
    if (
      !k ||
      !rows.length ||
      !shouldHandleNavKey({ ...describeNavFocus(e.target), modalOpen: false, menuOpen: false, overviewOpen: false }, k)
    )
      return;
    e.preventDefault();
    select(
      k === 'Home'
        ? 0
        : k === 'End'
          ? rows.length - 1
          : Math.max(
              0,
              Math.min(
                rows.length - 1,
                index + (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(k) || (k === ' ' && e.shiftKey) ? -1 : 1),
              ),
            ),
    );
  });
  const menu = useEffectEvent((cmd: string) => {
    if (cmd === 'undo' || cmd === 'redo') {
      if (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement)
        document.execCommand(cmd);
      else history(cmd === 'undo');
    }
  });
  useEffect(() => {
    let alive = true;
    void command<Summary[]>('list')
      .then((v) => {
        if (alive) list(v);
      })
      .catch((e) => say(String(e)));
    const check = () => {
      if (alive) void receive().catch((e) => say(String(e)));
    };
    const launch = listen('mpdf://scan-open', check);
    void launch.then(check);
    const off = getCurrentWindow().onDragDropEvent((e) => {
      if (e.payload.type === 'drop') drop(e.payload.paths);
    });
    const events = listen<string>('mpdf://menu-command', (e) => menu(e.payload));
    const handler = (e: KeyboardEvent) => key(e);
    window.addEventListener('keydown', handler);
    return () => {
      alive = false;
      void launch.then((f) => f());
      window.removeEventListener('keydown', handler);
      void off.then((f) => f());
      void events.then((f) => f());
    };
  }, []);
  const pos = visible.findIndex((i) => i.index === index);
  useEffect(() => {
    const el = rail.current;
    if (!el) return;
    const top = Math.max(0, pos) * stride;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + stride > el.scrollTop + el.clientHeight)
      el.scrollTop = Math.min(top, top + stride - el.clientHeight);
  }, [pos, filter, sort, step]);
  function analyze() {
    void task(async () => {
      const results = await command<Analysis[]>('analyze', { id: p.id, pages: p.pages.map((q) => q.source) });
      past.current = [...past.current.slice(-39), p];
      future.current = [];
      persist({ ...p, pages: p.pages.map((q, i) => ({ ...q, analysis: results[i], reviewed: false })) });
      tool('자르기');
      go(1);
    });
  }
  function output(test: boolean, corrected = false) {
    void task(async () => {
      if (!valid || !active.length) throw Error('읽기 실패 쪽과 용지·자르기 크기를 확인하세요.');
      if (!test && active.some((i) => i.clipped) && !(await confirm('용지 밖으로 나간 부분은 잘립니다. 계속할까요?')))
        return;
      if (!test && p.ocr === 'region' && !active.some((i) => i.page.region))
        throw Error('미리보기에서 OCR 영역을 드래그하세요.');
      const target = test
        ? null
        : await save({
            defaultPath: p.name + (corrected ? '-수정본.pdf' : '-완성.pdf'),
            filters: [{ name: 'PDF', extensions: ['pdf'] }],
          });
      if (!test && !target) return;
      const result = await command<
        number | { path: string; uncertain: number[]; summaries: Record<number, ReviewSummary> }
      >(corrected ? 'corrected' : 'output', {
        ...outputOptions(p, active, width, height),
        target,
      });
      if (typeof result === 'number') estimateSize(result);
      else {
        finish(result.path);
        const uncertain = new Set(result.uncertain.map((i) => active[i]?.page.id));
        const pages = p.pages.slice();
        if (p.ocr !== 'skip')
          active.forEach((item, i) => {
            const summary = result.summaries[i];
            pages[item.index] = {
              ...item.page,
              uncertain: uncertain.has(item.page.id),
              reading: summary ? { ...summary, layout: item.signature } : undefined,
            };
          });
        persist({ ...p, pages });
        say(uncertain.size ? 'OCR 우선 확인 ' + uncertain.size + '쪽' : '');
      }
    });
  }
  function jump(dir: number) {
    const candidates = dir > 0 ? review : review.slice().reverse();
    select((candidates.find((i) => dir * (i.index - index) > 0) ?? candidates[0])?.index ?? index);
  }
  const actions = (
    <>
      <button className="primary" onClick={() => pick(true)}>
        이미지 폴더 열기
      </button>
      <button onClick={() => pick()}>이미지·PDF 추가…</button>
    </>
  );
  const inputBytes = [...new Map(p.pages.map((q) => [q.source.path, q.source.bytes])).values()].reduce(
    (a, b) => a + b,
    0,
  );
  const preview = (item: NonNullable<typeof r>, raw = false) => (
    <Preview
      project={p.id}
      row={item}
      width={width}
      height={height}
      mode={mode}
      zoom={zoom}
      original={raw}
      resizeImage={step === 2 && item === r && !raw && !!item.page.source.path}
      apply={(patch) => {
        if (item === r) apply(patch);
      }}
      region={(region) => {
        if (item === r) update({ region });
      }}
    />
  );
  return (
    <main className="scan">
      <header>
        <strong>북스캔 작업</strong>
        <select
          disabled={block}
          aria-label="프로젝트"
          value={projects.some((q) => q.id === p.id) ? p.id : ''}
          onChange={(e) => {
            const id = e.target.value;
            if (id) void task(async () => replace(await command<Project>('load', { id })));
          }}
        >
          <option value="">프로젝트 이어하기</option>
          {projects.map((q) => (
            <option key={q.id} value={q.id}>
              {q.pending ? '이어하기 · ' : ''}
              {q.name}
            </option>
          ))}
        </select>
        <button disabled={block} onClick={() => replace(fresh())}>
          ＋ 새 책
        </button>
        <span className="fill" />
        <small>{saved}</small>
        <button disabled={block || !past.current.length} onClick={() => history(true)}>
          실행 취소
        </button>
        <button disabled={block || !future.current.length} onClick={() => history(false)}>
          다시 실행
        </button>
        <button onClick={() => void command('background').catch((e) => say(String(e)))}>백그라운드 ↗</button>
      </header>
      <nav>
        {steps.map((title, i) => (
          <button
            key={title}
            tabIndex={-1}
            aria-pressed={step === i}
            disabled={block || (!r && i !== 0)}
            onClick={() => {
              enterStep(i);
            }}
          >
            {i + 1}　{title}
          </button>
        ))}
      </nav>
      {notice && (
        <div role="alert" onClick={() => say('')}>
          {notice}　×
        </div>
      )}
      {completed && (
        <div className="scan-tools">
          <strong title={completed}>PDF 저장 완료</strong>
          <button onClick={() => void command('openResult', { path: completed }).catch((e) => say(String(e)))}>
            PDF 열기
          </button>
          <button onClick={() => void command('revealResult', { path: completed }).catch((e) => say(String(e)))}>
            Finder에서 보기
          </button>
          <button disabled={block} onClick={() => enterStep(4)}>
            OCR 검토하기
          </button>
          <button onClick={() => finish('')}>닫기</button>
        </div>
      )}
      {step === 4 && r ? (
        <Review
          p={p}
          row={r}
          rows={rows}
          width={width}
          height={height}
          select={select}
          task={task}
          busy={block}
          save={() => output(false, true)}
          record={(item, summary) => {
            persist({
              ...p,
              pages: p.pages.map((q) =>
                q.id === item.page.id
                  ? { ...q, uncertain: summary.priority > 0, reading: { ...summary, layout: item.signature } }
                  : q,
              ),
            });
          }}
        />
      ) : (
        <div className="scan-work">
          <aside>
            <select aria-label="쪽 필터" value={filter} onChange={(e) => switchFilter(e.target.value)}>
              {[...Object.keys(counts), '정상', '홀수', '짝수'].map((v) => (
                <option key={v} value={v}>
                  {v} {counts[v] ?? ''}
                </option>
              ))}
            </select>
            <div className="scan-counts">
              {Object.entries(counts).map(([key, n]) => (
                <button key={key} aria-pressed={filter === key} onClick={() => switchFilter(key)}>
                  {key} <b>{n}</b>
                </button>
              ))}
            </div>
            <Options value={sort} set={sortBy} values={['쪽 순서', '기울기', '본문 차이']} />
            <div className="scan-selection">
              <small>
                {visible.length}쪽 · 선택 {selected.length}
              </small>
              {selected.length > 0 && <button onClick={() => mark([])}>해제</button>}
            </div>
            <div className="scan-rail" ref={rail} onScroll={(e) => offset(e.currentTarget.scrollTop)}>
              <Thumbnails
                key={p.id}
                project={p.id}
                rows={visible}
                start={start}
                index={index}
                labels={labels}
                selected={selected}
                mark={mark}
                select={select}
                move={ordered && !block ? (id, gap) => move(id, gap, selected) : undefined}
              />
            </div>
          </aside>
          <section className="scan-stage">
            {r && r.cw > 0 && r.ch > 0 && r.k > 0 && Number.isFinite(r.k) && width > 0 && height > 0 ? (
              <>
                <div className="scan-pair">
                  {(view === '비교' || view === '원본') && preview(r, true)}
                  {view !== '원본' && preview(r)}
                  {paired && preview(neighbor)}
                </div>
                <div className="scan-tools">
                  {['원본', '결과', '비교', '두 쪽'].map((v) => (
                    <button
                      tabIndex={-1}
                      key={v}
                      disabled={v === '두 쪽' && (!neighbor || !bodyRows.includes(r))}
                      aria-pressed={
                        v === '두 쪽' ? paired : view === v || (v === '결과' && view === '두 쪽' && !paired)
                      }
                      onClick={() => show(v)}
                    >
                      {v}
                    </button>
                  ))}
                  <Options
                    value={mode}
                    set={(v) => {
                      tool(v);
                      if (view === '원본') show('결과');
                    }}
                    values={['이동', '자르기', '기준선', 'OCR 영역']}
                  />
                  <button onClick={() => scale(Math.max(25, zoom - 25))}>−</button>
                  <button onClick={() => scale(100)}>{zoom}%</button>
                  <button onClick={() => scale(Math.min(500, zoom + 25))}>＋</button>
                </div>
              </>
            ) : (
              <div className="scan-empty">
                {r ? (
                  '읽기 실패 쪽을 다시 연결하거나 제외하고, 용지와 자르기 크기를 확인하세요.'
                ) : (
                  <>
                    <h2>스캔한 책을 가져오세요</h2>
                    <p>
                      이미지 폴더나 PDF를 이곳에 놓으세요.
                      <br />
                      원본은 그대로 두고 새 PDF로 저장합니다.
                    </p>
                    <fieldset disabled={block}>{actions}</fieldset>
                    {projects.length > 0 && (
                      <>
                        <h3>작업 이어하기</h3>
                        {projects.slice(0, 4).map((q) => (
                          <button
                            key={q.id}
                            disabled={block}
                            onClick={() => void task(async () => replace(await command<Project>('load', q)))}
                          >
                            {q.pending ? '이어하기 · ' : ''}
                            {q.name}　→
                          </button>
                        ))}
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </section>
          <fieldset ref={panel} className="scan-panel" disabled={block}>
            <h3>{steps[step]}</h3>
            {page && (
              <small title={page.source.path}>
                {index + 1} / {rows.length}쪽 ·{' '}
                {!page.source.path
                  ? '직접 추가한 빈 쪽'
                  : page.source.pdf
                    ? 'PDF'
                    : page.source.w + ' × ' + page.source.h + ' px'}
                <br />
                {page.source.path && page.source.path.split('/').pop() + ' · '}
                {labels[r!.group]}
                <br />
                {r?.issues.join(' · ')} {r?.stale && 'OCR 재인식 필요'}
              </small>
            )}
            {step === 0 && (
              <>
                {!!removable.length && (
                  <button className="remove-blanks" onClick={deleteBlanks}>
                    {selected.length ? '선택한 빈 쪽 ' + removable.length + '장 삭제' : '이 빈 쪽 삭제'}
                  </button>
                )}
                {!page && actions}
                {page && (
                  <>
                    <label>
                      쪽 종류
                      <Options
                        values={['본문', '앞표지', '뒤표지']}
                        value={targets[0]?.page.cover ? labels[targets[0].page.cover] : '본문'}
                        set={(v) => {
                          if (v !== '본문' && targets.length !== 1) {
                            say('표지로 지정할 한 쪽만 선택하세요.');
                            return;
                          }
                          const cover = v === '본문' ? undefined : v === '앞표지' ? 'front' : 'back';
                          change({
                            pages: p.pages.map((q) =>
                              targetIds.has(q.id)
                                ? { ...q, cover }
                                : cover && q.cover === cover
                                  ? { ...q, cover: undefined }
                                  : q,
                            ),
                          });
                        }}
                      />
                    </label>
                    <div className="scan-move">
                      <button
                        disabled={!ordered || targets[0]?.index === 0}
                        onClick={() => move(targets[0]!.page.id, targets[0]!.index - 1, selected)}
                      >
                        ↑ 한 칸 위로
                      </button>
                      <button
                        disabled={!ordered || targets.at(-1)?.index === rows.length - 1}
                        onClick={() => move(targets[0]!.page.id, targets.at(-1)!.index + 2, selected)}
                      >
                        ↓ 한 칸 아래로
                      </button>
                    </div>
                    {!ordered && <small>순서를 바꾸려면 전체 · 쪽 순서를 선택하세요.</small>}
                    {!pdf && (
                      <div className="blank-controls">
                        <label>
                          추가 위치
                          <Options
                            values={['현재 쪽 뒤', '현재 쪽 앞', '맨 처음', '맨 마지막']}
                            value={position}
                            set={insertAt}
                          />
                        </label>
                        <button onClick={insertBlank}>＋ 빈 쪽 추가</button>
                      </div>
                    )}
                    {!pdf && (
                      <>
                        {!!page.source.path && (
                          <Numeric
                            label="원본 dpi"
                            value={page.source.dpi}
                            min={1}
                            max={9600}
                            step={1}
                            set={(dpi) =>
                              change({
                                pages: p.pages.map((q) =>
                                  (selected.length ? selected.includes(q.id) : q === page)
                                    ? { ...q, source: { ...q.source, dpi, estimated: false } }
                                    : q,
                                ),
                              })
                            }
                          />
                        )}
                        {targets.some((i) => !i.page.excluded) && (
                          <button onClick={() => update({ excluded: true }, true)}>{targetLabel} 출력에서 제외</button>
                        )}
                        {targets.some((i) => i.page.excluded) && (
                          <button onClick={() => update({ excluded: false }, true)}>
                            {targetLabel} 출력에 다시 포함
                          </button>
                        )}
                        <small>제외한 쪽도 원본과 설정은 유지됩니다.</small>
                      </>
                    )}
                    {!!page.source.path && (
                      <button
                        onClick={() =>
                          change({
                            pages: p.pages.map((q) =>
                              q.source.path && targetIds.has(q.id) ? { ...q, rotation: (q.rotation + 90) % 360 } : q,
                            ),
                          })
                        }
                      >
                        {targetLabel} 90° 회전
                      </button>
                    )}
                    {page.source.path && <button onClick={() => pick(false, true)}>원본 다시 연결…</button>}
                    <details className="scan-book-options">
                      <summary>책 설정 및 원본 추가</summary> {actions}
                      <label>
                        책 이름
                        <input value={p.name} onChange={(e) => change({ name: e.target.value })} />
                      </label>
                      <label>
                        첫 본문
                        <Options
                          values={['홀수', '짝수']}
                          value={p.even ? '짝수' : '홀수'}
                          set={(s) => change({ even: s === '짝수' })}
                        />
                      </label>
                    </details>
                    <button
                      onClick={() => {
                        void confirm(
                          '모든 쪽의 회전·자르기·배치·용지와 DPI를 초기화합니다. 쪽 순서, 빈 쪽, 표지와 제외 상태는 유지합니다.',
                        ).then((ok) => {
                          if (ok) change(resetEdits(p));
                        });
                      }}
                    >
                      전체 보정 초기화…
                    </button>
                    <button
                      onClick={() =>
                        void task(async () => {
                          if (await confirm('프로젝트만 삭제합니다. 원본과 완성된 PDF는 유지됩니다.')) {
                            await command('delete', { id: p.id });
                            releasePreviews(p.id);
                            list(projects.filter((q) => q.id !== p.id));
                            replace(fresh());
                          }
                        })
                      }
                    >
                      프로젝트 삭제…
                    </button>
                  </>
                )}
              </>
            )}
            {step === 1 && (
              <>
                <small>
                  기울기 {rows.filter((i) => !!i.page.analysis?.angle).length} · 본문 경계{' '}
                  {rows.filter((i) => !!i.page.analysis?.crop).length} · 크기 차이{' '}
                  {rows.filter((i) => i.issues.includes('크기·해상도 차이')).length} · 중복{' '}
                  {rows.filter((i) => i.issues.includes('중복 후보')).length} · 빈 쪽 {blank.length}
                </small>
                <p>기울기, 본문 경계, 빈 쪽과 중복 후보를 찾습니다. 표지와 불확실한 쪽은 직접 검수하세요.</p>
                <label>
                  <input type="checkbox" checked={p.auto} onChange={(e) => change({ auto: e.target.checked })} /> 자동
                  보정 적용
                </label>
                <small>ScanTailor 또는 ABBYY로 이미 보정한 문서는 자동 보정을 꺼 두세요.</small>
                <button className="primary" onClick={analyze}>
                  전체 {rows.length}쪽 분석
                </button>
              </>
            )}
            {step === 2 && r && (
              <>
                <h4>공통 용지</h4>
                <label>
                  크기
                  <Options
                    values={['자동', 'A4', 'A5', 'B5 (JIS)', '현재 쪽', '직접 입력']}
                    value={p.paper}
                    set={(paper) =>
                      change({ paper, size: presets[paper] ?? (paper === '현재 쪽' ? [r.cw, r.ch] : [width, height]) })
                    }
                  />
                </label>
                <Numeric
                  label="가로 mm"
                  value={width}
                  min={1}
                  set={(w) => change({ paper: '직접 입력', size: [w, height] })}
                />
                <Numeric
                  label="세로 mm"
                  value={height}
                  min={1}
                  set={(h) => change({ paper: '직접 입력', size: [width, h] })}
                />
                {!pdf && (
                  <>
                    <small>
                      자동 용지는 보정된 홀짝 본문 기준입니다. 원본 {r.page.source.dpi} dpi{' '}
                      {r.page.source.estimated === true
                        ? '· 추정값'
                        : r.page.source.estimated === undefined
                          ? '· 출처 미확인'
                          : ''}
                    </small>
                    <Numeric
                      label="전체 본문 dpi"
                      min={1}
                      max={9600}
                      step={1}
                      value={bodyRows[0]?.page.source.dpi ?? 400}
                      set={(dpi) =>
                        change({
                          pages: p.pages.map((q) =>
                            q.cover || !q.source.path ? q : { ...q, source: { ...q.source, dpi, estimated: false } },
                          ),
                        })
                      }
                    />
                  </>
                )}
                <details>
                  <summary>추가 여백 mm</summary>
                  {['왼쪽', '위', '오른쪽', '아래'].map((v, i) => (
                    <Numeric
                      key={v}
                      label={v}
                      value={p.margins[i]!}
                      min={0}
                      set={(n) => change({ margins: p.margins.map((m, j) => (i === j ? n : m)) as Box })}
                    />
                  ))}
                </details>
              </>
            )}
            {(step === 1 || step === 2) && r && (
              <>
                <h4>{step === 1 ? '수동 보정' : '이미지 배치'}</h4>
                <label>
                  적용 대상
                  <select
                    value={scope}
                    onChange={(e) => {
                      const key = e.target.value as keyof typeof labels;
                      scopeTo(key);
                      const match = rows.find((i) =>
                        key === 'selected'
                          ? selected.includes(i.page.id)
                          : key === 'body'
                            ? !i.page.cover
                            : i.group === key,
                      );
                      if (match) select(match.index);
                    }}
                  >
                    {Object.entries(labels).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                {!!Object.keys(r.page.edit).length && (
                  <>
                    <small>현재 쪽 개별 설정 우선 적용 · 배율 {r.edit.scale}%</small>
                    <button onClick={() => update({ edit: {} })}>개별 설정 해제</button>
                  </>
                )}
                {step === 1 && (
                  <>
                    <Numeric label="기울기 °" value={edit.angle} min={-45} max={45} set={(angle) => apply({ angle })} />
                    <small>분석값 {page?.analysis?.angle ?? '—'}° · 각 변의 위치 (%)</small>
                    {['왼쪽', '위', '오른쪽', '아래'].map((v, i) => (
                      <Numeric
                        key={v}
                        label={v}
                        value={edit.crop[i]! * 100}
                        min={0}
                        max={100}
                        set={(n) => apply({ crop: edit.crop.map((m, j) => (i === j ? n / 100 : m)) as Box })}
                      />
                    ))}
                    <button onClick={() => apply({ angle: 0 })}>기울기 초기화</button>
                    <button onClick={() => apply({ crop: original.crop })}>자르기 초기화</button>
                    <button onClick={() => update({ reviewed: true })}>검수 완료</button>
                  </>
                )}
                {step === 2 && (
                  <>
                    <label>
                      맞춤
                      <select value={edit.fit} onChange={(e) => apply({ fit: e.target.value as Edit['fit'] })}>
                        {Object.entries({
                          contain: '전체 맞춤',
                          cover: '용지 채우기',
                          width: '가로 맞춤',
                          height: '세로 맞춤',
                          actual: '실제 크기',
                        }).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Numeric
                      label="이미지 배율 %"
                      value={edit.scale}
                      min={0.1}
                      set={(scale) => apply({ scale: +scale.toFixed(1) })}
                    />
                    <div className="scan-move">
                      <button onClick={() => apply({ scale: Math.max(0.1, +(edit.scale - 0.1).toFixed(1)) })}>−</button>
                      <input
                        aria-label="이미지 배율"
                        type="range"
                        min="0.1"
                        max={Math.max(200, edit.scale)}
                        step="0.1"
                        value={edit.scale}
                        onChange={(e) => apply({ scale: e.target.valueAsNumber })}
                      />
                      <button onClick={() => apply({ scale: Math.min(999, +(edit.scale + 0.1).toFixed(1)) })}>
                        ＋
                      </button>
                    </div>
                    <Numeric label="가로 위치 mm" value={edit.x} set={(x) => apply({ x })} />
                    <Numeric label="세로 위치 mm" value={edit.y} set={(y) => apply({ y })} />
                    <button onClick={() => apply({ x: 0, y: 0 })}>가운데 정렬</button>
                    <button onClick={() => apply({ x: 0, y: 0, scale: 100, fit: 'contain' })}>용지에 맞춤</button>
                  </>
                )}
                <button onClick={() => apply({}, true)}>대상 설정 해제</button>
                <button onClick={() => apply(original)}>대상을 원본으로 초기화</button>
              </>
            )}
            {step === 3 && (
              <>
                <p>
                  전체 {rows.length}쪽 · 출력 {active.length}쪽 · 제외 {rows.length - active.length}쪽 · 빈 쪽{' '}
                  {blank.length}쪽<br /> {round(width)} × {round(height)} mm
                  <br />
                  입력 {mb(inputBytes)} · 확인 필요 {review.length}쪽
                </p>
                <h4>글자 인식</h4>
                <label>
                  한·영 OCR
                  <select
                    value={p.ocr}
                    onChange={(e) => {
                      change({ ocr: e.target.value });
                      tool(e.target.value === 'region' ? 'OCR 영역' : '이동');
                    }}
                  >
                    <option value="auto">누락 영역 보완</option>
                    <option value="missing">누락된 쪽만</option>
                    <option value="region">선택 영역만</option>
                    <option value="skip">생략</option>
                  </select>
                </label>
                {p.ocr !== 'skip' && (
                  <details>
                    <summary>성능 설정</summary>
                    <label>
                      OCR 해상도
                      <select value={p.ocrDpi ?? 0} onChange={(e) => change({ ocrDpi: Number(e.target.value) })}>
                        <option value={0}>자동 · 300 dpi</option>
                        <option value={300}>300 dpi</option>
                        <option value={400}>400 dpi</option>
                      </select>
                    </label>
                    <label>
                      OCR 동시 처리
                      <select value={p.workers ?? 0} onChange={(e) => change({ workers: Number(e.target.value) })}>
                        {[0, 1, 2, 3, 4, 6, 8].map((n) => (
                          <option value={n} key={n}>
                            {n || '자동 (권장)'}
                          </option>
                        ))}
                      </select>
                    </label>
                    <small>
                      동시 처리 수가 높으면 메모리 사용량이 늘거나 느려질 수 있습니다. 다음 작업부터 적용합니다.
                    </small>
                  </details>
                )}
                {p.ocr === 'region' && (
                  <>
                    <small>인식할 쪽마다 영역을 드래그하세요. 지정하지 않은 쪽은 건너뜁니다.</small>
                    <button onClick={() => update({ region: undefined })}>현재 영역 해제</button>
                  </>
                )}
                {pdf ? (
                  <small>기존 PDF의 이미지와 글자층을 유지합니다.</small>
                ) : (
                  <>
                    <h4>이미지 압축</h4>
                    <label>
                      압축 방식
                      <select
                        value={
                          p.dpi === 0
                            ? 'keep'
                            : p.dpi === 300 && p.quality === 90
                              ? 'balanced'
                              : p.dpi === 200 && p.quality === 80
                                ? 'mobile'
                                : 'custom'
                        }
                        onChange={(e) => {
                          const v = e.target.value;
                          change({
                            dpi: v === 'keep' ? 0 : v === 'mobile' ? 200 : v === 'custom' ? 250 : 300,
                            quality: v === 'mobile' ? 80 : 90,
                          });
                        }}
                      >
                        <option value="keep">원본 보존</option>
                        <option value="balanced">균형</option>
                        <option value="mobile">모바일</option>
                        <option value="custom">직접 설정</option>
                      </select>
                    </label>
                    {!!p.dpi && (
                      <>
                        <Numeric
                          label="최대 dpi"
                          value={p.dpi}
                          min={50}
                          max={1200}
                          step={1}
                          set={(dpi) => change({ dpi: Math.round(dpi) })}
                        />
                        <Numeric
                          label="JPEG 품질"
                          value={p.quality}
                          min={1}
                          max={100}
                          step={1}
                          set={(quality) => change({ quality: Math.round(quality) })}
                        />
                      </>
                    )}
                  </>
                )}
                <button onClick={() => output(true)}>용량 예상</button>
                {estimate > 0 && (
                  <small>
                    약 {mb(estimate * 0.9)} ~ {mb(estimate * 1.1)} (OCR 제외)
                  </small>
                )}
                <button className="primary" onClick={() => output(false)}>
                  PDF 만들기…
                </button>
              </>
            )}
          </fieldset>
        </div>
      )}
      <footer>
        {status ? (
          <>
            {status.phase === '이미지 압축 · 글자 인식' ? (
              <div className="scan-progress">
                <span>이미지 처리</span>
                <progress max={active.length} value={Math.max(0, status.done - status.ocrDone)} />
                <span>
                  {Math.max(0, status.done - status.ocrDone)} / {active.length}
                </span>
                <span>글자 인식</span>
                <progress max={active.length} value={status.ocrDone} />
                <span>
                  {status.ocrDone} / {active.length} · 동시 {p.workers || 2}개
                </span>
                <small>글자층 기록 · 결과 검사 대기 중</small>
              </div>
            ) : (
              <>
                <strong>{status.phase}</strong>
                <progress value={status.done} max={status.total || 1} />
                {status.done} / {status.total}
              </>
            )}
            <span>
              {status.elapsed}초 경과{' '}
              {status.done > 0 &&
                ' · 약 ' +
                  Math.ceil((status.stageSeconds * Math.max(0, status.total - status.done)) / status.done) +
                  '초 남음'}
            </span>
            <span className="fill" />
            <button onClick={() => void command(status.paused ? 'resume' : 'pause')}>
              {status.paused ? '계속' : '일시정지'}
            </button>
            <button onClick={() => void command('cancel')}>작업 취소</button>
          </>
        ) : (
          <>
            {r ? index + 1 : 0} / {rows.length}쪽 · 출력 {active.length}쪽 · 제외 {rows.length - active.length}쪽{' '}
            <span className="fill" />
            {step !== 4 && (
              <>
                <button disabled={!review.length} onClick={() => jump(-1)}>
                  ‹ 이전 확인 필요 쪽
                </button>
                <button disabled={!review.length} onClick={() => jump(1)}>
                  다음 확인 필요 쪽 ›
                </button>
              </>
            )}
            <span className="fill" />
            <button disabled={!step || block} onClick={() => enterStep(step - 1)}>
              ← 이전
            </button>
            {step < 4 && (
              <button
                className="primary"
                disabled={!r || block}
                onClick={() => {
                  enterStep(step + 1);
                }}
              >
                {step === 3 ? 'OCR 검토 →' : '다음 →'}
              </button>
            )}
          </>
        )}
      </footer>
    </main>
  );
}
