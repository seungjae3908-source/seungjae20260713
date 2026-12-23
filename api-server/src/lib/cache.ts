// Two-tier TTL cache.
//
// Tier 1: in-memory Map — always on, keeps hot values across requests and
// protects strict free-tier rate limits (e.g. Alpha Vantage ~25 req/day).
// Tier 2: Supabase `market_cache` table (jsonb payload + expires_at) — used
// only for entries with TTL >= 5 min (disclosures, listings, signals, ...) so
// short-lived quote keys don't churn the table. Survives server restarts.
//
// Concurrent misses for the same key share one in-flight promise. This avoids
// request bursts stampeding the same upstream provider while preserving the
// existing TTL and error semantics: loader failures are never cached.
//
// The persistent tier is best-effort: if Supabase is unconfigured, the table
// is missing, a call fails, or a persistent read exceeds its small latency
// budget, the request falls through to the live loader. A cache tier must never
// hold a user-visible market-data request open indefinitely.
import { getSupabase, hasSupabaseServerKey } from './supabase';

interface Entry<T> {
  value: T;
  expires: number;
}

const store = new Map<string, Entry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
const inFlightStartedAt = new Map<string, number>();
// 한 번 멈춘 로더(닫힌 keep-alive 소켓·응답 없는 업스트림)가 같은 키의 모든 요청을
// 영구히 붙잡지 않도록 공유 대기 상한을 둔다. 이 시간이 지난 in-flight 는 버리고
// 새 로더를 시작한다(실측: /api/quotes 국내 시세가 이 상태로 25초+ 멈춤).
export const IN_FLIGHT_STALE_MS = 12_000;

const PERSIST_TABLE = 'market_cache';
const PERSIST_MIN_TTL_MS = 5 * 60 * 1000;
export const PERSIST_READ_BUDGET_MS = 750;

let persistWarned = false;
// Supabase persistent tier 서킷브레이커: 한 번 읽기가 예산(750ms)을 넘기거나 실패하면
// 쿨다운 동안 persistent 조회를 건너뛴다. 매 요청마다 750ms 를 버리거나 느린 DB 연결을
// 반복 호출하지 않고, 쿨다운이 끝나면 자동으로 다시 시도한다(영구 비활성 아님).
export const PERSIST_FAILURE_COOLDOWN_MS = 60_000;
let persistSkipUntil = 0;

export function __resetPersistCircuitForTest(): void {
  persistSkipUntil = 0;
  persistWarned = false;
}

function persistCircuitOpen(): boolean {
  if (persistSkipUntil === 0) return false;
  if (Date.now() >= persistSkipUntil) {
    persistSkipUntil = 0;
    return false;
  }
  return true;
}

function openPersistCircuit(): void {
  persistSkipUntil = Date.now() + PERSIST_FAILURE_COOLDOWN_MS;
}

function warnPersistOnce(action: string, error: unknown): void {
  if (persistWarned) return;
  persistWarned = true;
  const message = error instanceof Error ? error.message : String(error);
  console.warn(
    `[cache] Supabase persistent tier disabled for this issue (${action}): ${message}`,
  );
}

function persistable(ttlMs: number): boolean {
  return ttlMs >= PERSIST_MIN_TTL_MS && hasSupabaseServerKey();
}

export async function withCacheReadBudget<T>(
  operation: PromiseLike<T>,
  budgetMs = PERSIST_READ_BUDGET_MS,
): Promise<T> {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw new Error('CACHE_PERSIST_READ_BUDGET_INVALID');
  }

  let timeout: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(
      () => reject(new Error('CACHE_PERSIST_READ_TIMEOUT')),
      budgetMs,
    );
  });

  try {
    return await Promise.race([Promise.resolve(operation), deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function readPersistent<T>(key: string): Promise<Entry<T> | null> {
  if (persistCircuitOpen()) return null;
  try {
    const { data, error } = await withCacheReadBudget(
      getSupabase()
        .from(PERSIST_TABLE)
        .select('payload,expires_at')
        .eq('cache_key', key)
        .maybeSingle(),
    );
    if (error) throw new Error(error.message);
    if (!data) return null;
    const expires = Date.parse(data.expires_at as string);
    if (!Number.isFinite(expires) || expires <= Date.now()) return null;
    return { value: data.payload as T, expires };
  } catch (error) {
    openPersistCircuit();
    warnPersistOnce('read', error);
    return null;
  }
}

function writePersistent(key: string, value: unknown, ttlMs: number, expires: number): void {
  if (persistCircuitOpen()) return;
  void getSupabase()
    .from(PERSIST_TABLE)
    .upsert(
      {
        cache_key: key,
        payload: value,
        ttl_ms: ttlMs,
        expires_at: new Date(expires).toISOString(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'cache_key' },
    )
    .then(
      ({ error }) => {
        if (error) {
          openPersistCircuit();
          warnPersistOnce('write', new Error(error.message));
        }
      },
      (error: unknown) => {
        openPersistCircuit();
        warnPersistOnce('write', error);
      },
    );
}

export interface CachedOptions<T> {
  /** 캐시된 값을 "사용 가능"으로 인정할지 판정한다. false 면 미스로 취급해 loader 를 다시 실행한다. */
  acceptCached?: (value: T) => boolean;
  /**
   * 만료된 캐시도 즉시 돌려주고 갱신은 백그라운드에서 수행한다(SWR).
   * 느린 공급자(섹터·브리핑: 10초 이상)에서 화면이 "확인 중"으로 오래 멈추는 문제를 막는다.
   * acceptCached 판정을 통과한 값만 stale 로 사용한다.
   */
  staleWhileRevalidate?: boolean;
}

export async function cached<T>(
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
  options: CachedOptions<T> = {},
): Promise<T> {
  const accept = options.acceptCached ?? (() => true);
  const now = Date.now();
  const hit = store.get(key) as Entry<T> | undefined;
  if (hit && hit.expires > now && accept(hit.value)) {
    return hit.value;
  }

  const pending = inFlight.get(key) as Promise<T> | undefined;
  if (pending) {
    const startedAt = inFlightStartedAt.get(key) ?? 0;
    if (Date.now() - startedAt <= IN_FLIGHT_STALE_MS) {
      return pending;
    }
    // 오래 멈춘 공유 프라미스는 무효화한다. 기존 프라미스의 finally 는
    // inFlight.get(key) === 자기 자신일 때만 정리하므로 새 항목을 지우지 않는다.
    inFlight.delete(key);
    inFlightStartedAt.delete(key);
  }

  // SWR: 만료됐더라도 쓸 만한 값이 있으면 즉시 반환하고, 갱신은 백그라운드로 넘긴다.
  // (동시 요청은 inFlight 공유로 한 번만 갱신한다.)
  const stale = hit && options.staleWhileRevalidate && accept(hit.value) ? hit.value : null;
  if (stale !== null) {
    const refresh = (async () => {
      const persisted = persistable(ttlMs) ? await readPersistent<T>(key) : null;
      if (persisted && accept(persisted.value)) {
        store.set(key, persisted);
        return persisted.value;
      }
      const value = await loader();
      const expires = Date.now() + ttlMs;
      store.set(key, { value, expires });
      if (persistable(ttlMs) && accept(value)) writePersistent(key, value, ttlMs, expires);
      return value;
    })();
    inFlight.set(key, refresh);
    inFlightStartedAt.set(key, Date.now());
    void refresh.catch(() => undefined).finally(() => {
      if (inFlight.get(key) === refresh) {
        inFlight.delete(key);
        inFlightStartedAt.delete(key);
      }
    });
    return stale;
  }

  const request = (async () => {
    if (persistable(ttlMs)) {
      const persisted = await readPersistent<T>(key);
      if (persisted && accept(persisted.value)) {
        store.set(key, persisted);
        return persisted.value;
      }
    }

    const value = await loader();
    const expires = Date.now() + ttlMs;
    store.set(key, { value, expires });
    if (persistable(ttlMs) && accept(value)) {
      writePersistent(key, value, ttlMs, expires);
    }
    return value;
  })();

  inFlight.set(key, request);
  inFlightStartedAt.set(key, Date.now());
  try {
    return await request;
  } finally {
    if (inFlight.get(key) === request) {
      inFlight.delete(key);
      inFlightStartedAt.delete(key);
    }
  }
}

export const TTL = {
  quote: 60 * 1000, // 1 min
  news: 15 * 60 * 1000, // 15 min
  financials: 24 * 60 * 60 * 1000, // 24 h (rate-limit friendly)
  signals: 12 * 60 * 60 * 1000, // 12 h
  risk: 6 * 60 * 60 * 1000, // 6 h
  profile: 24 * 60 * 60 * 1000, // 24 h
  mapping: 24 * 60 * 60 * 1000, // 24 h (CIK / corp_code maps)
  market: 6 * 60 * 60 * 1000, // 6 h (full market listings)
} as const;
