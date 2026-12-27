export type Box = [number, number, number, number];
export interface Source {
  path: string;
  frame: number;
  w: number;
  h: number;
  dpi: number;
  estimated?: boolean;
  stamp: string;
  bytes: number;
  pdf: boolean;
  error?: string;
}
export interface Analysis {
  blank?: boolean;
  review?: boolean;
  fingerprint?: string;
  angle?: number;
  crop?: Box;
  error?: string;
}
export type Group = 'front' | 'back' | 'odd' | 'even' | 'body';
export interface Edit {
  scale: number;
  x: number;
  y: number;
  angle: number;
  crop: Box;
  fit: 'contain' | 'cover' | 'width' | 'height' | 'actual';
}
export const original: Edit = { scale: 100, x: 0, y: 0, angle: 0, crop: [0, 0, 1, 1], fit: 'contain' };
export interface ReviewSummary {
  total: number;
  priority: number;
  low: number;
  split: number;
  modified: number;
  checked: number;
}
export interface Page {
  reading?: ReviewSummary & { layout: string };
  id: string;
  source: Source;
  cover?: 'front' | 'back';
  excluded?: boolean;
  rotation: number;
  edit: Partial<Edit>;
  analysis?: Analysis;
  reviewed?: boolean;
  uncertain?: boolean;
  region?: Box;
  order: number;
  originalDpi?: number;
  originalEstimated?: boolean;
}
export interface Project {
  id: string;
  name: string;
  pages: Page[];
  groups: Partial<Record<Group, Partial<Edit>>>;
  even: boolean;
  auto: boolean;
  paper: string;
  size: [number, number];
  margins: Box;
  dpi: number;
  quality: number;
  workers?: number;
  ocrDpi?: number;
  ocr: string;
}
export const fresh = (): Project => ({
  id: crypto.randomUUID(),
  name: '새 책',
  pages: [],
  groups: {},
  even: false,
  auto: true,
  paper: '자동',
  size: [148, 210],
  margins: [0, 0, 0, 0],
  dpi: 300,
  quality: 90,
  ocr: 'auto',
});
export const pt = 72 / 25.4;
export function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
}
/** 표지와 제외 쪽을 세지 않고, 그룹보다 개별 수정값을 먼저 적용합니다. */
export function layout(p: Project) {
  let body = p.even ? 1 : 0;
  const seen = new Set<string>();
  const items = p.pages.map((page, index) => {
    const { source: s, analysis: a } = page;
    const group: Group = page.cover ?? (body % 2 ? 'even' : 'odd');
    if (!page.cover && !page.excluded) body++;
    const auto = p.auto && !page.cover && !a?.review && !page.rotation;
    const edit: Edit = {
      ...original,
      ...(auto && a?.crop ? { crop: a.crop, angle: a.angle ?? 0 } : {}),
      ...(!page.cover ? p.groups.body : {}),
      ...p.groups[group],
      ...page.edit,
    };
    const rotate = page.rotation % 180 !== 0;
    const w = ((rotate ? s.h : s.w) * 25.4) / s.dpi,
      h = ((rotate ? s.w : s.h) * 25.4) / s.dpi;
    const [l, t, r, b] = edit.crop;
    const issues: string[] = [];
    if (s.error || a?.error) issues.push(s.error || a?.error || '읽기 실패');

    if (!page.cover && a?.review) issues.push('본문·기울기 확인');
    if (a?.fingerprint) {
      if (seen.has(a.fingerprint)) issues.push('중복 후보');
      seen.add(a.fingerprint);
    }
    const number = (v: string) =>
      Number(
        v
          .split('/')
          .pop()
          ?.match(/(\d+)\D*$/)?.[1],
      );
    const prev = p.pages[index - 1];
    if (prev && number(s.path) > number(prev.source.path) + 1) issues.push('파일 번호 누락');
    return { index, page, group, edit, w, h, cw: w * (r - l), ch: h * (b - t), issues };
  });
  const sample = items.filter(
    (i) => !i.page.excluded && !i.page.cover && !i.page.analysis?.blank && i.page.source.path && !i.page.source.error,
  );
  const bodyDpi = median(sample.map((i) => i.page.source.dpi));
  const mw = median(sample.map((i) => i.w)),
    mh = median(sample.map((i) => i.h));
  const common = sample.filter((i) => Math.abs(i.w / mw - 1) < 0.08 && Math.abs(i.h / mh - 1) < 0.08);
  // 홀짝별 본문 경계를 모으고, 예외 쪽은 제 영역을 그대로 둡니다.
  for (const group of ['odd', 'even']) {
    const same = common.filter((i) => i.group === group && i.page.analysis?.crop && !i.page.analysis.review);
    if (same.length < 3) continue;
    const typical = [0, 1, 2, 3].map((k) => median(same.map((i) => i.page.analysis!.crop![k]!))) as Box;
    for (const row of same) {
      const { page } = row;
      const own = page.analysis!.crop!;
      if (own.some((v, k) => (k < 2 ? v < typical[k]! - 0.04 : v > typical[k]! + 0.04))) {
        row.issues.push('공통 영역 초과');
        continue;
      }
      if (!p.auto || page.rotation || page.edit.crop || p.groups[row.group]?.crop || p.groups.body?.crop) continue;
      const crop = own.map((v, k) => (k < 2 ? Math.min(v, typical[k]!) : Math.max(v, typical[k]!))) as Box;
      row.edit.crop = crop;
      row.cw = (crop[2] - crop[0]) * row.w;
      row.ch = (crop[3] - crop[1]) * row.h;
    }
  }
  const [ml, mt, mr, mb] = p.margins;
  const dimension = (key: 'cw' | 'ch') =>
    Math.max(...['odd', 'even'].map((g) => median(common.filter((i) => i.group === g).map((i) => i[key])))) ||
    items[0]?.[key];
  const [width, height] =
    p.paper === '자동' ? [(dimension('cw') || 148) + ml + mr, (dimension('ch') || 210) + mt + mb] : p.size;
  const aw = width - ml - mr,
    ah = height - mt - mb;
  const rows = items.map((i) => {
    const { w, h, cw, ch, page, edit, issues } = i;
    const s = page.source;
    if (
      !page.cover &&
      mw &&
      (Math.abs(w / mw - 1) > 0.08 || Math.abs(h / mh - 1) > 0.08 || Math.abs(s.dpi / bodyDpi - 1) > 0.05)
    )
      issues.push('크기·해상도 차이');
    if (!page.cover && common.length >= 4 && (cw > width * 1.08 || ch > height * 1.08) && p.paper === '자동')
      issues.push('공통 영역 초과');
    const rw = aw / cw,
      rh = ah / ch;
    const k =
      ({ contain: Math.min(rw, rh), cover: Math.max(rw, rh), width: rw, height: rh, actual: 1 }[edit.fit] *
        edit.scale) /
      100;
    const x = ml + (aw - cw * k) / 2 + edit.x,
      y = mt + (ah - ch * k) / 2 + edit.y;
    const cx = x + (0.5 - edit.crop[0]) * w * k,
      cy = y + (0.5 - edit.crop[1]) * h * k;
    const angle = page.rotation + edit.angle;
    const cos = Math.cos((angle * Math.PI) / 180),
      sin = Math.sin((angle * Math.PI) / 180);
    const iw = ((s.w * 25.4) / s.dpi) * k,
      ih = ((s.h * 25.4) / s.dpi) * k;
    const a = iw * cos * pt,
      b = -iw * sin * pt,
      c = ih * sin * pt,
      d = ih * cos * pt;
    const u = s.pdf ? s.w / 1000 : 1,
      v = s.pdf ? s.h / 1000 : 1;
    const placement = {
      matrix: [a / u, b / u, c / v, d / v, cx * pt - (a + c) / 2, (height - cy) * pt - (b + d) / 2],
      clip: [x * pt, (height - y - ch * k) * pt, cw * k * pt, ch * k * pt],
    };
    const clipped = x < -0.001 || y < -0.001 || x + cw * k > width + 0.001 || y + ch * k > height + 0.001;
    if (clipped) issues.push('용지 밖 잘림');
    const limit = p.dpi ? Math.max(1, Math.round((Math.max(iw, ih) * p.dpi) / 25.4)) : 0;
    const signature = JSON.stringify([
      s.path,
      s.frame,
      s.stamp,
      s.dpi,
      placement,
      page.region,
      p.ocr,
      p.ocrDpi || 300,
      width,
      height,
    ]);
    const stale = !!page.reading && (!!s.error || page.reading.layout !== signature);
    const needsOcr = stale || (page.reading ? page.reading.priority > 0 : !!page.uncertain);
    return {
      signature,
      stale,
      needsOcr,
      ...i,
      x,
      y,
      cx,
      cy,
      iw,
      ih,
      angle,
      k,
      clipped,
      review: !!issues.length && !page.reviewed,
      sheet: { id: page.id, source: s, placement, limit, region: page.region },
    };
  });
  return {
    width,
    height,
    rows,
    valid:
      aw > 0 &&
      ah > 0 &&
      rows.every(
        (i) =>
          i.page.excluded ||
          (i.cw > 0 && i.ch > 0 && i.k > 0 && Number.isFinite(i.k) && !i.page.source.error && !i.page.analysis?.error),
      ),
  };
}
export type Row = ReturnType<typeof layout>['rows'][number];

/** 전체 보정 초기화는 쪽 순서와 표지·빈 쪽·제외·OCR 설정을 보존합니다. */
export function resetEdits(p: Project): Project {
  return {
    ...p,
    auto: false,
    groups: {},
    margins: [0, 0, 0, 0],
    paper: '자동',
    pages: p.pages.map((q) => ({
      ...q,
      source: { ...q.source, dpi: q.originalDpi ?? q.source.dpi, estimated: q.originalEstimated },
      rotation: 0,
      edit: {},
      reviewed: false,
    })),
  };
}
export function outputOptions(p: Project, rows: Row[], width: number, height: number) {
  return {
    id: p.id,
    paper: [width * pt, height * pt],
    sheets: rows.map((r) => r.sheet),
    quality: p.quality,
    ocr: p.ocr,
    workers: p.workers ?? 0,
    ocrDpi: p.ocrDpi ?? 0,
  };
}
