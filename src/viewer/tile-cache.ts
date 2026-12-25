// 받은 그림(미리보기·선명한 타일)을 보관하는 캐시입니다.
// 그림 객체(`surface`, 실제로는 캔버스)는 호출자가 만들고, 쫓겨날 때 `release` 로 돌려받아 해제합니다.
// 종류별 총 픽셀 상한을 두고, 고정(pinned)되지 않은 것 중 가장 오래 안 쓴 것부터 내보냅니다.

/** 그림 종류입니다. */
export type TileKind = 'preview' | 'tile';

/** 캐시 항목입니다. */
export interface CachedTile<Surface> {
  key: string;
  kind: TileKind;
  page: number;
  /** 쪽 세대(무효화 번호)입니다. */
  generation: string;
  /** 그린 배율의 키입니다. 미리보기는 배율과 무관하게 같은 값입니다. */
  scaleKey: string;
  pixels: number;
  surface: Surface;
  /** 쪽 상자 대비 배치 비율(0~1)입니다. 배율이 바뀌어도 같은 자리에 늘려 보여 줄 수 있습니다. */
  fraction: { left: number; top: number; width: number; height: number };
  lastUsed: number;
}

/** 쪽별 색인과 종류별 픽셀 합계를 유지하는 캐시입니다. */
export class TileCache<Surface> {
  private readonly entries = new Map<string, CachedTile<Surface>>();
  private readonly byPage = new Map<number, Set<string>>();
  private readonly totals: Record<TileKind, number> = { preview: 0, tile: 0 };
  private clock = 0;

  constructor(private readonly release: (entry: CachedTile<Surface>) => void) {}

  /** 키로 항목을 찾습니다. */
  get(key: string): CachedTile<Surface> | undefined {
    return this.entries.get(key);
  }

  /** 키가 있는지 확인합니다. */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** 항목을 넣습니다. 같은 키가 있으면 이전 것을 해제하고 바꿉니다. */
  add(entry: Omit<CachedTile<Surface>, 'lastUsed'>): CachedTile<Surface> {
    this.delete(entry.key);
    const stored: CachedTile<Surface> = { ...entry, lastUsed: ++this.clock };
    this.entries.set(stored.key, stored);
    let keys = this.byPage.get(stored.page);
    if (!keys) {
      keys = new Set();
      this.byPage.set(stored.page, keys);
    }
    keys.add(stored.key);
    this.totals[stored.kind] += stored.pixels;
    return stored;
  }

  /** 방금 썼다고 표시합니다(내보내기 순서를 뒤로 미룸). */
  touch(key: string): void {
    const entry = this.entries.get(key);
    if (entry) entry.lastUsed = ++this.clock;
  }

  /** 항목을 지우고 해제합니다. */
  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    const keys = this.byPage.get(entry.page);
    keys?.delete(key);
    if (keys && keys.size === 0) this.byPage.delete(entry.page);
    this.totals[entry.kind] -= entry.pixels;
    this.release(entry);
    return true;
  }

  /** 한 쪽의 항목들입니다. */
  forPage(page: number): CachedTile<Surface>[] {
    const keys = this.byPage.get(page);
    if (!keys) return [];
    const result: CachedTile<Surface>[] = [];
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) result.push(entry);
    }
    return result;
  }

  /** 항목이 있는 쪽 번호들입니다. */
  pages(): number[] {
    return [...this.byPage.keys()];
  }

  /** 종류별 총 픽셀 수입니다. */
  totalPixels(kind: TileKind): number {
    return this.totals[kind];
  }

  /** 조건에 맞는 항목을 모두 지웁니다. 지운 개수를 돌려줍니다. */
  deleteWhere(page: number, predicate: (entry: CachedTile<Surface>) => boolean): number {
    let removed = 0;
    for (const entry of this.forPage(page)) {
      if (predicate(entry) && this.delete(entry.key)) removed += 1;
    }
    return removed;
  }

  /**
   * 종류별 총 픽셀이 `maxPixels` 이하가 될 때까지 가장 오래 안 쓴 항목부터 지웁니다.
   * `pinned` 에 든 키(지금 화면에 필요한 것)는 지우지 않으므로, 그것만으로 상한을 넘으면 넘은 채로 둡니다.
   */
  evictToBudget(kind: TileKind, maxPixels: number, pinned: ReadonlySet<string>): number {
    if (this.totals[kind] <= maxPixels) return 0;
    const candidates = [...this.entries.values()]
      .filter((entry) => entry.kind === kind && !pinned.has(entry.key))
      .sort((a, b) => a.lastUsed - b.lastUsed);
    let removed = 0;
    for (const entry of candidates) {
      if (this.totals[kind] <= maxPixels) break;
      this.delete(entry.key);
      removed += 1;
    }
    return removed;
  }

  /** 모두 지우고 해제합니다. */
  clear(): void {
    for (const key of [...this.entries.keys()]) this.delete(key);
  }

  /** 항목 수입니다. */
  get size(): number {
    return this.entries.size;
  }
}
