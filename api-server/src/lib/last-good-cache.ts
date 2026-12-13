/**
 * LAST GOOD CACHE — 공급자가 잠깐 죽어도 '마지막 정상값'을 계속 보여주기 위한 캐시.
 *
 * 규칙:
 * - 신선한 값은 ttlMs 동안 그대로 쓴다(공급자를 매번 두드리지 않는다).
 * - 같은 키를 동시에 읽으면 한 번만 계산한다(중복 계산 금지).
 * - 새로 받다가 실패하면, 만료된 값이라도 '마지막 정상값'을 stale=true 로 돌려준다.
 * - 한 번도 성공한 적이 없으면 그대로 throw 한다(값을 지어내지 않는다).
 * - 응답에는 stale / cachedAt 을 덧붙인다(필드 추가만 한다 — 기존 계약 유지).
 * - staleWhileRevalidateMs 를 주면, 만료 후에도 그 시간까지는 마지막 정상값을 즉시 주고
 *   새 값은 백그라운드에서 받는다(계산이 수 초 걸리는 목록에서 화면이 멈추지 않게).
 */
export type CachedLoad<T> = {
  value: T;
  /** true 면 지금 값이 아니라 마지막 정상값이다. */
  stale: boolean;
  /** stale 일 때 그 값이 언제 받아온 것인지(ISO). */
  cachedAt: string | null;
};

export type LastGoodOptions = {
  /** 만료 후에도 이 시간까지는 마지막 정상값을 즉시 준다(0 = 사용 안 함). */
  staleWhileRevalidateMs?: number;
};

type Entry = { value: unknown; at: number };

export class LastGoodCache {
  private readonly entries = new Map<string, Entry>();
  private readonly refreshes = new Map<string, Promise<unknown>>();

  constructor(private readonly maxEntries = 64, private readonly now: () => number = Date.now) {}

  private trim(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) return;
      this.entries.delete(oldest);
    }
  }

  private touch(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  /** 같은 키의 동시 로딩은 한 번만 수행한다. */
  private refresh<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const running = this.refreshes.get(key);
    if (running) return running as Promise<T>;
    const started = (async () => {
      try {
        const value = await loader();
        this.entries.set(key, { value, at: this.now() });
        this.trim();
        return value;
      } finally {
        this.refreshes.delete(key);
      }
    })();
    this.refreshes.set(key, started as Promise<unknown>);
    return started;
  }

  async load<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
    options: LastGoodOptions = {},
  ): Promise<CachedLoad<T>> {
    const nowMs = this.now();
    const entry = this.entries.get(key);
    const swrMs = Math.max(0, options.staleWhileRevalidateMs ?? 0);

    if (entry && nowMs - entry.at <= ttlMs) {
      // 삽입 순서를 갱신해 LRU 처럼 동작하게 한다.
      this.touch(key, entry);
      return { value: entry.value as T, stale: false, cachedAt: null };
    }

    if (entry && swrMs > 0 && nowMs - entry.at <= ttlMs + swrMs) {
      // 값은 마지막 정상값(stale=true)이고, 새 값은 백그라운드에서 채운다.
      this.touch(key, entry);
      this.refresh(key, loader).catch(() => undefined);
      return {
        value: entry.value as T,
        stale: true,
        cachedAt: new Date(entry.at).toISOString(),
      };
    }

    try {
      const value = await this.refresh(key, loader);
      return { value, stale: false, cachedAt: null };
    } catch (error) {
      if (entry) {
        this.touch(key, entry);
        return {
          value: entry.value as T,
          stale: true,
          cachedAt: new Date(entry.at).toISOString(),
        };
      }
      throw error;
    }
  }
}

/** 시장 데이터 공용 캐시(프로세스 전역). */
export const marketLastGood = new LastGoodCache(64);
