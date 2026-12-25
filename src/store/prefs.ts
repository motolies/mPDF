// 사용자 설정(테마·사이드바)을 브라우저 저장소에 보관하는 작은 도우미입니다.
// localStorage 를 쓸 수 없는 환경(테스트, 저장소 차단)에서는 메모리 저장소로 대신합니다.

/** 설정 저장소가 따라야 하는 최소 인터페이스입니다(`Storage` 의 부분집합). */
export interface PrefStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

let storage: PrefStorage | null = null;

/** 프로세스 메모리에만 값을 두는 저장소를 만듭니다. */
export function createMemoryStorage(): PrefStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

/**
 * 사용할 저장소를 돌려줍니다.
 * localStorage 가 없거나 접근이 거부되면(사이트 데이터 차단 등) 메모리 저장소를 씁니다.
 * 이 경우 설정은 기억되지 않지만 화면 동작은 그대로입니다.
 */
export function getPrefStorage(): PrefStorage {
  if (storage) return storage;
  try {
    const local = globalThis.localStorage;
    if (local) {
      const probe = '__mpdf_probe__';
      local.setItem(probe, '1');
      local.removeItem(probe);
      storage = local;
      return storage;
    }
  } catch {
    // 접근 자체가 예외를 던지는 환경입니다. 아래에서 메모리 저장소로 대신합니다.
  }
  storage = createMemoryStorage();
  return storage;
}

/** 저장소를 바꿔 끼웁니다(테스트용). `null` 이면 다음 호출 때 다시 고릅니다. */
export function setPrefStorage(next: PrefStorage | null): void {
  storage = next;
}

/** JSON 으로 저장한 값을 읽습니다. 없거나 형식이 틀리면 null 입니다. */
export function readPref(key: string): unknown {
  try {
    const raw = getPrefStorage().getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    // 손상된 값은 기본값으로 대신합니다. 다음 쓰기 때 올바른 값으로 덮어씁니다.
    return null;
  }
}

/** 값을 JSON 으로 저장합니다. `null` 이면 지웁니다. 저장소가 꽉 찼으면 조용히 포기합니다. */
export function writePref(key: string, value: unknown): void {
  try {
    if (value === null) getPrefStorage().removeItem(key);
    else getPrefStorage().setItem(key, JSON.stringify(value));
  } catch (error) {
    // 설정을 기억하지 못해도 현재 화면 상태는 유지되므로 경고만 남깁니다.
    console.warn(`설정을 저장하지 못했습니다: ${key}`, error);
  }
}
