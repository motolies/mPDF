import { describe, expect, it } from 'vitest';

import type { Backend, Bitmap, CropBoxes, PageSize } from '../ipc';
import { detectContentInsets } from './crop-detect';
import { CROP_VERSION, exceedsBox, pickSamplePages } from './crop-plan';
import { CROP_THUMBNAIL_SIZE, CROP_UPDATE_EVERY_PAGES, runCropDetection } from './crop-runner';
import { blankPage, drawText, photoPage } from './testing/crop-pages';

const A4: PageSize = { width: 595, height: 842 };
const W = 100;
const H = 141;

/** 쪽마다 돌려줄 그림의 종류입니다. */
type PageKind = 'text' | 'wide' | 'mid' | 'blank' | 'dark' | 'photo' | 'fail';

/**
 * 쪽 종류에 맞는 작은 썸네일을 만듭니다. 'wide' 는 내용이 왼쪽 가장자리까지 나간 쪽, 'mid' 는 왼쪽 여백이 10% 인 쪽,
 * 'dark' 는 어두운 표지, 'photo' 는 쪽을 채운 사진(종이가 아닌 쪽)입니다.
 */
function thumbnail(kind: PageKind): Bitmap {
  if (kind === 'photo') return photoPage(W, H);
  const page = blankPage(W, H, kind === 'dark' ? 50 : 255);
  if (kind === 'text') drawText(page, { x: 15, y: 15, width: 70, height: 110 }, 40, 4, 2);
  if (kind === 'wide') drawText(page, { x: 2, y: 15, width: 83, height: 110 }, 40, 4, 2);
  if (kind === 'mid') drawText(page, { x: 10, y: 15, width: 75, height: 110 }, 40, 4, 2);
  if (kind === 'dark') drawText(page, { x: 15, y: 15, width: 70, height: 20 }, 230, 4, 2);
  return page;
}

/** 요청 순서와 동시 요청 수를 기록하는 가짜 백엔드입니다. */
function fakeBackend(kindOf: (page: number) => PageKind, onRequest?: (page: number, count: number) => void) {
  const requested: number[] = [];
  const sizes: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const backend: Pick<Backend, 'renderThumbnail'> = {
    renderThumbnail: async (_docId, page, maxSize) => {
      requested.push(page);
      sizes.push(maxSize);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      onRequest?.(page, requested.length);
      await Promise.resolve();
      inFlight -= 1;
      const kind = kindOf(page);
      if (kind === 'fail') throw new Error('렌더 실패');
      return thumbnail(kind);
    },
  };
  return {
    backend,
    requested,
    sizes,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

/** 대기 중인 마이크로태스크(가짜 요청의 연쇄)를 모두 흘려보냅니다. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 같은 크기의 쪽 목록입니다. */
function sizes(count: number): PageSize[] {
  return Array.from({ length: count }, () => A4);
}

describe('runCropDetection', () => {
  it('전에 끝낸 값의 쪽 수가 맞으면 아무것도 요청하지 않고 알리지도 않습니다', async () => {
    const fake = fakeBackend(() => 'text');
    const updates: CropBoxes[] = [];
    const previous: CropBoxes = {
      pageCount: 10,
      oddPages: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1 },
      evenPages: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1 },
      exceptions: [],
      complete: true,
      version: CROP_VERSION,
    };
    runCropDetection({ docId: 1, pageSizes: sizes(10), backend: fake.backend, previous, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toEqual([]);
    expect(updates).toEqual([]);
  });

  it('쪽 수가 적으면 모든 쪽을 한 장씩 차례로 판정하고 한 번만 complete 로 알립니다', async () => {
    const fake = fakeBackend((page) => (page === 3 ? 'wide' : 'text'));
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(10), backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(fake.sizes.every((size) => size === CROP_THUMBNAIL_SIZE)).toBe(true);
    expect(fake.maxInFlight).toBe(1);
    expect(updates).toHaveLength(1);
    const crop = updates[0]!;
    expect(crop.complete).toBe(true);
    expect(crop.pageCount).toBe(10);
    expect(crop.oddPages.left).toBeGreaterThan(0.1);
    // 내용이 넓은 3쪽은 같은 홀짝 다섯 쪽 가운데 하나(20%)라, 상자를 넓히는 대신 자르지 않는 쪽이 됩니다.
    expect(crop.evenPages.left).toBeGreaterThan(0.1);
    expect(crop.exceptions).toEqual([3]);
  });

  it('많은 쪽은 표본 → 공통 상자 알림 → 남은 쪽 검사(예외 묶음 알림) → complete 순입니다', async () => {
    const pageCount = 200;
    const samples = pickSamplePages(pageCount);
    const sampleSet = new Set(samples);
    const rest = Array.from({ length: pageCount }, (_, page) => page).filter((page) => !sampleSet.has(page));
    // 남은 쪽 가운데 몇 쪽은 내용이 공통 상자 밖으로 나갑니다.
    const wide = new Set(rest.filter((_, index) => index % 7 === 0));
    const fake = fakeBackend((page) => (wide.has(page) ? 'wide' : 'text'));
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(pageCount), backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();

    expect(fake.requested).toEqual([...samples, ...rest]);
    expect(fake.maxInFlight).toBe(1);
    expect(updates[0]).toMatchObject({ pageCount, complete: false, exceptions: [] });
    const last = updates.at(-1)!;
    expect(last.complete).toBe(true);
    expect(last.exceptions).toEqual([...wide].sort((a, b) => a - b));
    expect(last.oddPages).toEqual(updates[0]!.oddPages);
    // 중간 알림은 묶어서 보내므로 예외 수보다 훨씬 적고, 예외는 늘기만 합니다.
    const middle = updates.slice(1, -1);
    expect(middle.length).toBeLessThanOrEqual(Math.ceil(rest.length / CROP_UPDATE_EVERY_PAGES));
    expect(middle.length).toBeLessThan(wide.size);
    for (const update of middle) expect(update.complete).toBe(false);
    for (let i = 1; i < updates.length; i += 1) {
      expect(updates[i]!.exceptions.length).toBeGreaterThanOrEqual(updates[i - 1]!.exceptions.length);
    }
  });

  it('요청이 실패한 쪽은 건너뛰고 끝까지 갑니다', async () => {
    const fake = fakeBackend((page) => (page % 3 === 0 ? 'fail' : 'text'));
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(12), backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toHaveLength(12);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.complete).toBe(true);
    expect(updates[0]!.oddPages.left).toBeGreaterThan(0.1);
    expect(updates[0]!.exceptions).toEqual([]);
  });

  it('표본 검사 중에 취소하면 더 요청하지 않고 알리지도 않습니다', async () => {
    const updates: CropBoxes[] = [];
    let handle: { cancel(): void } | null = null;
    const fake = fakeBackend(
      () => 'text',
      (_page, count) => {
        if (count === 5) handle?.cancel();
      },
    );
    handle = runCropDetection({ docId: 1, pageSizes: sizes(200), backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toHaveLength(5);
    expect(updates).toEqual([]);
  });

  it('남은 쪽 검사 중에 취소하면 그 뒤로는 알리지 않습니다', async () => {
    const updates: CropBoxes[] = [];
    let handle: { cancel(): void } | null = null;
    const fake = fakeBackend(
      () => 'text',
      (_page, count) => {
        if (count === 70) handle?.cancel();
      },
    );
    handle = runCropDetection({ docId: 1, pageSizes: sizes(200), backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toHaveLength(70);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.complete).toBe(false);
  });

  it('하다 만 값을 이어 할 때는 공통 상자를 유지하고 남은 쪽만 검사합니다', async () => {
    const pageCount = 100;
    const samples = new Set(pickSamplePages(pageCount));
    const previous: CropBoxes = {
      pageCount,
      oddPages: { left: 0.12, top: 0.08, right: 0.12, bottom: 0.08 },
      evenPages: { left: 0.12, top: 0.08, right: 0.12, bottom: 0.08 },
      exceptions: [1],
      complete: false,
      version: CROP_VERSION,
    };
    const fake = fakeBackend((page) => (page === 99 ? 'wide' : 'text'));
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(pageCount), backend: fake.backend, previous, onUpdate: (c) => updates.push(c) });
    await settle();
    const expected = Array.from({ length: pageCount }, (_, page) => page).filter((page) => !samples.has(page) && page !== 1);
    expect(fake.requested).toEqual(expected);
    // 값이 그대로라 처음 알림은 없고, 끝에 한 번 알립니다.
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({ ...previous, exceptions: samples.has(99) ? [1] : [1, 99], complete: true });
  });

  it('판정 기준 번호가 없거나 다른 옛 결과는 끝났어도 버리고 표본부터 다시 잽니다', async () => {
    const old: CropBoxes = {
      pageCount: 10,
      oddPages: { left: 0.2, top: 0.2, right: 0.2, bottom: 0.2 },
      evenPages: { left: 0.2, top: 0.2, right: 0.2, bottom: 0.2 },
      exceptions: [4],
      complete: true,
    };
    for (const previous of [old, { ...old, version: CROP_VERSION - 1 }, { ...old, complete: false, version: 1 }]) {
      const fake = fakeBackend((page) => (page === 3 ? 'wide' : 'text'));
      const updates: CropBoxes[] = [];
      runCropDetection({ docId: 1, pageSizes: sizes(10), backend: fake.backend, previous, onUpdate: (c) => updates.push(c) });
      await settle();
      expect(fake.requested).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(updates).toHaveLength(1);
      // 옛 상자·예외는 쓰지 않고 새로 잰 값입니다.
      expect(updates[0]).toMatchObject({ pageCount: 10, complete: true, exceptions: [3], version: CROP_VERSION });
      expect(updates[0]!.oddPages.left).toBeLessThan(0.2);
    }
  });

  it('알리는 모든 결과에 판정 기준 번호가 들어 있습니다(처음부터 잴 때·이어 할 때)', async () => {
    const pageCount = 200;
    const samples = new Set(pickSamplePages(pageCount));
    const rest = Array.from({ length: pageCount }, (_, page) => page).filter((page) => !samples.has(page));
    const wide = new Set(rest.filter((_, index) => index % 7 === 0));
    const fresh = fakeBackend((page) => (wide.has(page) ? 'wide' : 'text'));
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(pageCount), backend: fresh.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(updates.length).toBeGreaterThan(2);
    for (const update of updates) expect(update.version).toBe(CROP_VERSION);

    // 중간 결과(하다 만 값)를 이어 하면 남은 쪽만 보고, 끝 결과에도 번호가 남습니다.
    const partial = updates[0]!;
    expect(partial.complete).toBe(false);
    const resumed = fakeBackend((page) => (wide.has(page) ? 'wide' : 'text'));
    const resumedUpdates: CropBoxes[] = [];
    runCropDetection({
      docId: 1,
      pageSizes: sizes(pageCount),
      backend: resumed.backend,
      previous: partial,
      onUpdate: (c) => resumedUpdates.push(c),
    });
    await settle();
    expect(resumed.requested).toEqual(rest);
    expect(resumedUpdates.at(-1)).toEqual(updates.at(-1));
    for (const update of resumedUpdates) expect(update.version).toBe(CROP_VERSION);
  });

  it('쪽 수가 다른 이전 값은 버리고 처음부터 계산합니다', async () => {
    const fake = fakeBackend(() => 'text');
    const updates: CropBoxes[] = [];
    const previous: CropBoxes = {
      pageCount: 3,
      oddPages: { left: 0, top: 0, right: 0, bottom: 0 },
      evenPages: { left: 0, top: 0, right: 0, bottom: 0 },
      exceptions: [],
      complete: true,
      version: CROP_VERSION,
    };
    runCropDetection({ docId: 1, pageSizes: sizes(5), backend: fake.backend, previous, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toEqual([0, 1, 2, 3, 4]);
    expect(updates.at(-1)).toMatchObject({ pageCount: 5, complete: true });
  });

  it('크기가 다른 쪽은 남은 쪽 검사에서 요청하지 않고 예외로 둡니다', async () => {
    const pageCount = 100;
    const samples = new Set(pickSamplePages(pageCount));
    const odd = Array.from({ length: pageCount }, (_, page) => page).find((page) => !samples.has(page))!;
    const pageSizes = sizes(pageCount);
    pageSizes[odd] = { width: 842, height: 595 };
    const fake = fakeBackend(() => 'text');
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes, backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).not.toContain(odd);
    expect(updates[0]!.exceptions).toEqual([odd]);
    expect(updates.at(-1)!.exceptions).toEqual([odd]);
  });

  it('자를 것이 없으면(빈 쪽뿐) 표본만 보고 끝냅니다', async () => {
    const fake = fakeBackend(() => 'blank');
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(100), backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toHaveLength(60);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ complete: true, oddPages: { left: 0, top: 0, right: 0, bottom: 0 } });
  });

  it('표본의 종이가 아닌 쪽(어두운 표지·사진)은 상자에 넣지 않고 예외로 돌립니다', async () => {
    const plain = fakeBackend(() => 'text');
    const plainUpdates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(10), backend: plain.backend, previous: null, onUpdate: (c) => plainUpdates.push(c) });
    const fake = fakeBackend((page) => (page === 0 ? 'dark' : page === 5 ? 'photo' : 'text'));
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(10), backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(updates).toHaveLength(1);
    expect(updates[0]!.exceptions).toEqual([0, 5]);
    // 공통 상자는 글자 쪽만으로 만든 것과 같습니다.
    expect(updates[0]!.oddPages).toEqual(plainUpdates[0]!.oddPages);
    expect(updates[0]!.evenPages).toEqual(plainUpdates[0]!.evenPages);
  });

  it('남은 쪽의 종이가 아닌 쪽은 예외이고, 빈 쪽은 공통 상자를 따릅니다', async () => {
    const pageCount = 200;
    const sampleSet = new Set(pickSamplePages(pageCount));
    const rest = Array.from({ length: pageCount }, (_, page) => page).filter((page) => !sampleSet.has(page));
    const dark = new Set(rest.filter((_, index) => index % 11 === 0));
    const blank = new Set(rest.filter((_, index) => index % 11 === 5));
    const fake = fakeBackend((page) => (dark.has(page) ? 'dark' : blank.has(page) ? 'blank' : 'text'));
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(pageCount), backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(updates[0]!.exceptions).toEqual([]);
    expect(updates.at(-1)).toMatchObject({ complete: true, exceptions: [...dark].sort((a, b) => a - b) });
  });

  it('남은 쪽의 예외 판정은 홀·짝 크기를 통일한 상자 기준입니다', async () => {
    const pageCount = 100;
    const samples = new Set(pickSamplePages(pageCount));
    // 홀수 쪽 상자는 좌우 0.12, 짝수 쪽은 좌우 0.05 → 홀수 쪽 상자가 좌우 0.05 로 넓어집니다.
    const previous: CropBoxes = {
      pageCount,
      oddPages: { left: 0.12, top: 0.08, right: 0.12, bottom: 0.08 },
      evenPages: { left: 0.05, top: 0.08, right: 0.05, bottom: 0.08 },
      exceptions: [],
      complete: false,
      version: CROP_VERSION,
    };
    // 'mid' 쪽은 원래 홀수 쪽 상자로는 벗어나지만 넓힌 상자 안입니다.
    const mid = detectContentInsets(thumbnail('mid'))!;
    expect(exceedsBox(mid, previous.oddPages)).toBe(true);
    const fake = fakeBackend((page) => (page % 2 === 0 ? 'mid' : 'text'));
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(pageCount), backend: fake.backend, previous, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested.filter((page) => !samples.has(page)).length).toBeGreaterThan(0);
    expect(updates).toEqual([{ ...previous, complete: true }]);
  });

  it('통일한 상자에 자를 것이 없으면 이어 할 때도 남은 쪽을 보지 않습니다', async () => {
    const previous: CropBoxes = {
      pageCount: 100,
      oddPages: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1 },
      evenPages: { left: 0.003, top: 0.002, right: 0.001, bottom: 0.004 },
      exceptions: [],
      complete: false,
      version: CROP_VERSION,
    };
    const fake = fakeBackend(() => 'text');
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: sizes(100), backend: fake.backend, previous, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toEqual([]);
    expect(updates).toEqual([{ ...previous, complete: true }]);
  });

  it('쪽이 없으면 아무것도 하지 않습니다', async () => {
    const fake = fakeBackend(() => 'text');
    const updates: CropBoxes[] = [];
    runCropDetection({ docId: 1, pageSizes: [], backend: fake.backend, previous: null, onUpdate: (c) => updates.push(c) });
    await settle();
    expect(fake.requested).toEqual([]);
    expect(updates).toEqual([]);
  });
});
