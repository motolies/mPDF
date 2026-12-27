import { invoke } from '@tauri-apps/api/core';
import type { Source } from './model';

type Entry = { image: HTMLImageElement; cost: number };
const memory = new Map<string, Entry>();
const pending = new Map<string, Promise<string>>();
let used = 0;

export function previewKey(project: string, s: Source, size: number) {
  return JSON.stringify([project, s.path, s.frame, s.stamp, size]);
}
export function cached(key: string) {
  return memory.get(key)?.image.src;
}

/** 프로젝트 삭제 뒤에는 뒤늦게 완료된 미리보기도 보관하지 않습니다. */
export function releasePreviews(project: string) {
  const prefix = '[' + JSON.stringify(project) + ',';
  for (const key of pending.keys()) if (key.startsWith(prefix)) pending.delete(key);
  for (const [key, entry] of memory) {
    if (!key.startsWith(prefix)) continue;
    memory.delete(key);
    used -= entry.cost;
    URL.revokeObjectURL(entry.image.src);
  }
}

/** 디코딩 완료 후에만 교체하고 같은 크기의 동시 요청은 공유합니다. */
export function loadPreview(project: string, source: Source, size: number): Promise<string> {
  const key = previewKey(project, source, size);
  const hit = memory.get(key);
  if (hit) {
    memory.delete(key);
    memory.set(key, hit);
    return Promise.resolve(hit.image.src);
  }
  const existing = pending.get(key);
  if (existing) return existing;
  const request = invoke<ArrayBuffer>('scan_preview', { project, source, small: size === 160, large: size > 1600 })
    .then(async (bytes) => {
      const image = new Image();
      image.src = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      try {
        await image.decode();
      } catch (error) {
        URL.revokeObjectURL(image.src);
        throw error;
      }
      if (pending.get(key) !== request) {
        URL.revokeObjectURL(image.src);
        throw new Error('미리보기 요청이 취소되었습니다.');
      }
      const cost = image.naturalWidth * image.naturalHeight * 4;
      used += cost;
      memory.set(key, { image, cost });
      for (const [id, entry] of memory) {
        if (used <= 128 * 1024 * 1024) break;
        memory.delete(id);
        used -= entry.cost;
        URL.revokeObjectURL(entry.image.src);
      }
      return image.src;
    })
    .finally(() => {
      if (pending.get(key) === request) pending.delete(key);
    });
  pending.set(key, request);
  return request;
}
