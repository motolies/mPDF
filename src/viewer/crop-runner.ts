// 여백 잘라 보기의 내용 상자 계산을 차례로 실행합니다.
//
// 흐름
// 1. 전에 끝낸 값(`previous` 가 쓸 수 있는 값이고 complete)이 있으면 아무것도 하지 않습니다.
//    쓸 수 있는 값은 쪽 수와 판정 기준 번호(`CROP_VERSION`)가 맞는 값입니다(`usableCrop`). 아니면 없는 것으로 봅니다.
// 2. 표본 쪽을 판정해 홀·짝 공통 상자를 만들고 알립니다(complete: false).
//    전에 하다 만 값이면 표본 단계를 건너뛰고 그 공통 상자를 그대로 씁니다.
// 알리는 결과에는 늘 판정 기준 번호가 들어 있습니다.
// 3. 남은 쪽을 마저 판정하며 (통일한) 공통 상자를 벗어나는 쪽과 종이가 아닌 쪽(어두운 표지·사진)을 예외에 더하고,
//    너무 잦지 않게 묶어 알립니다. 빈 쪽은 공통 상자를 따릅니다.
// 4. 끝나면 complete: true 로 알립니다.
// 화면 타일보다 덜 급한 일이므로 썸네일을 한 번에 한 장씩만 요청합니다. 요청이 실패한 쪽은 건너뜁니다(공통 상자를 따름).
import type { Backend, CropBoxes, DocId, PageSize } from '../ipc';
import { detectPage, type PageDetection } from './crop-detect';
import {
  boxForPage,
  cropsNothing,
  exceedsBox,
  pickSamplePages,
  planCropBoxes,
  sizeExceptions,
  usableCrop,
} from './crop-plan';

/**
 * 판정에 쓰는 썸네일 크기(긴 변, 장치 픽셀)입니다. 사이드바 썸네일 패널과 같은 크기를 요청해 디스크 캐시를 같이 씁니다.
 * 출처: `src/chrome/ThumbnailPanel.tsx`(기본 사이드바 폭 300px → 칸 폭 180px, A4 세로의 긴 변 약 255px)와
 * `src/chrome/thumbnail-layout.ts` 의 `thumbnailRequestSize`(화소 비율 2 → 510px → 묶음 512). chrome 을 import 하지 않으려고 값만 맞춥니다.
 */
export const CROP_THUMBNAIL_SIZE = 512;
/** 남은 쪽을 검사하는 동안 예외가 바뀌었으면 최소 이만큼 쪽을 검사한 뒤에 한 번 알립니다. */
export const CROP_UPDATE_EVERY_PAGES = 20;

/** `runCropDetection` 의 인자입니다. */
export interface CropDetectionOptions {
  docId: DocId;
  pageSizes: readonly PageSize[];
  backend: Pick<Backend, 'renderThumbnail'>;
  /**
   * 전에 계산한 값입니다. 쓸 수 있는 값(`usableCrop`: 쪽 수·판정 기준 번호가 맞음)이고 `complete` 면 아무 일도 하지 않습니다
   * (onUpdate 도 부르지 않음). 쓸 수 없는 값(옛 번호·쪽 수 다름)은 없는 것으로 보고 처음부터 잽니다.
   */
  previous: CropBoxes | null;
  /** 값이 정해지거나 바뀔 때마다 불립니다(처음은 표본 결과 `complete: false`, 끝은 `complete: true`). */
  onUpdate: (crop: CropBoxes) => void;
}

/**
 * 내용 상자 계산을 시작합니다. 표본으로 공통 상자를 먼저 알리고, 남은 쪽을 마저 검사하며 갱신합니다.
 * 모든 쪽이 표본이면(쪽 수가 적으면) 한 번만 `complete: true` 로 알립니다.
 * `cancel()` 뒤에는 더 요청하지 않고 `onUpdate` 도 부르지 않습니다.
 */
export function runCropDetection(options: CropDetectionOptions): { cancel(): void } {
  const { docId, pageSizes, backend, previous, onUpdate } = options;
  const pageCount = pageSizes.length;
  let cancelled = false;
  const handle = {
    cancel() {
      cancelled = true;
    },
  };
  if (pageCount === 0) return handle;
  const resume = usableCrop(previous, pageCount);
  if (resume?.complete) return handle;

  /** 한 쪽의 썸네일을 받아 판정합니다. 요청이 실패하면 판정하지 못한 쪽(null)으로 봅니다. */
  const detect = async (page: number): Promise<PageDetection | null> => {
    try {
      return detectPage(await backend.renderThumbnail(docId, page, CROP_THUMBNAIL_SIZE));
    } catch {
      return null;
    }
  };

  /** 알림을 보냅니다. 취소된 뒤면 보내지 않습니다. */
  const notify = (crop: CropBoxes) => {
    if (!cancelled) onUpdate(crop);
  };

  const run = async () => {
    const samples = pickSamplePages(pageCount);
    let crop: CropBoxes;
    if (resume) {
      // 하다 만 값: 공통 상자를 유지하고, 크기가 다른 쪽만 지금 쪽 크기로 다시 맞춥니다.
      crop = { ...resume, exceptions: mergeExceptions(resume.exceptions, sizeExceptions(pageSizes)) };
    } else {
      const detections = new Map<number, PageDetection | null>();
      for (const page of samples) {
        const detection = await detect(page);
        if (cancelled) return;
        detections.set(page, detection);
      }
      crop = planCropBoxes(pageSizes, detections);
    }

    const sampled = new Set(samples);
    const exceptions = new Set(crop.exceptions);
    // 자를 것이 없으면(통일한 상자 기준) 남은 쪽을 볼 필요가 없습니다.
    const remaining = cropsNothing(crop)
      ? []
      : Array.from({ length: pageCount }, (_, page) => page).filter((page) => !sampled.has(page) && !exceptions.has(page));
    if (remaining.length === 0) {
      notify({ ...crop, complete: true });
      return;
    }
    // 하다 만 값을 이어 할 때는 부른 쪽이 이미 그 값을 알고 있으므로, 예외가 늘었을 때만 다시 알립니다.
    if (!resume || crop.exceptions.length !== resume.exceptions.length) notify({ ...crop, complete: false });

    let changed = false;
    let sinceUpdate = 0;
    for (const page of remaining) {
      const detection = await detect(page);
      if (cancelled) return;
      sinceUpdate += 1;
      if (isException(detection, crop, page)) {
        exceptions.add(page);
        changed = true;
      }
      if (changed && sinceUpdate >= CROP_UPDATE_EVERY_PAGES) {
        crop = { ...crop, exceptions: sortedPages(exceptions) };
        notify(crop);
        changed = false;
        sinceUpdate = 0;
      }
    }
    notify({ ...crop, exceptions: sortedPages(exceptions), complete: true });
  };

  run().catch((error: unknown) => {
    // onUpdate 가 던진 오류 등입니다. 여백 잘라 보기가 멈출 뿐 읽기에는 지장이 없습니다.
    console.warn('[viewer] 여백 판정을 끝내지 못했습니다', error);
  });
  return handle;
}

/**
 * 남은 쪽 하나가 예외(자르지 않는 쪽)인지 봅니다. 종이가 아닌 쪽이거나, 내용이 그 쪽의 통일한 공통 상자를 벗어나면 예외입니다.
 * 빈 쪽과 판정하지 못한 쪽(null)은 공통 상자를 따릅니다.
 */
function isException(detection: PageDetection | null, crop: CropBoxes, page: number): boolean {
  if (!detection || detection.kind === 'blank') return false;
  if (detection.kind === 'opaque') return true;
  return exceedsBox(detection.insets, boxForPage(crop, page));
}

/** 두 쪽 번호 목록을 겹치지 않게 합쳐 오름차순으로 돌려줍니다. */
function mergeExceptions(a: readonly number[], b: readonly number[]): number[] {
  return sortedPages(new Set([...a, ...b]));
}

/** 쪽 번호 모음을 오름차순 배열로 바꿉니다. */
function sortedPages(pages: Iterable<number>): number[] {
  return [...pages].sort((x, y) => x - y);
}
