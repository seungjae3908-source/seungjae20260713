import { classifyAssetType, type AssetType } from '../data/asset-type';
import { CATALOG, type CatalogEntry } from '../data/catalog';
import { getKrUniverse } from '../providers/krx';
import { isKiwoomConfigured } from '../providers/kiwoom';
import { getUsUniverse } from '../providers/us-universe';
import { createHash } from 'node:crypto';

export type ScannerListingStatus = 'LISTED' | 'UNKNOWN';
export type ScannerUniverseSource =
  | 'krx-symbol-master'
  | 'finnhub-symbol-master'
  | 'nasdaq-trader-public-directory'
  | 'last-good-cache'
  | 'curated-fallback';

export interface ScannerUniverseEntry extends CatalogEntry {
  sourceAsOf?: string;
  assetType: AssetType;
  exchange: string | null;
  listingStatus: ScannerListingStatus;
  source: ScannerUniverseSource;
}

export type ScannerUniverseExplainedExclusionReason =
  | 'PUBLIC_PROVIDER_UNSUPPORTED_ALPHANUMERIC_KRX_SYMBOL'
  | 'PUBLIC_PROVIDER_UNSUPPORTED_KONEX_EXCHANGE';

export interface ScannerUniverseExplainedExclusion {
  ticker: string;
  name: string;
  exchange: string | null;
  assetType: AssetType;
  reason: ScannerUniverseExplainedExclusionReason;
}

export interface ScannerUniverseResult {
  entries: ScannerUniverseEntry[];
  totalCount: number;
  source: ScannerUniverseSource;
  partial: boolean;
  stale: boolean;
  providerErrorCount: number;
  loadedAt: string;
  rawTotalCount?: number;
  explainedExcludedCount?: number;
  explainedExclusions?: ScannerUniverseExplainedExclusion[];
}

export interface ScannerUniverseBatch extends ScannerUniverseResult {
  entries: ScannerUniverseEntry[];
  cursor: number;
  nextCursor: number | null;
  batchSize: number;
  rosterId: string;
}

type MarketScope = 'KR' | 'US';
type CacheRow = {
  at: number;
  entries: ScannerUniverseEntry[];
  source: ScannerUniverseSource;
  rawTotalCount: number;
  explainedExclusions: ScannerUniverseExplainedExclusion[];
};
const lastGood = new Map<MarketScope, CacheRow>();
const CACHE_MS = 12 * 60 * 60_000;
// These lower bounds are outage/truncation anomaly guards, NOT proof that an
// external source supplied the complete stock exchange universe.
export const SCANNER_PROVIDER_ROSTER_MINIMUM: Readonly<Record<MarketScope, number>> =
  Object.freeze({ KR: 500, US: 1_000 });

export function classifyScannerUniverseSource(
  market: MarketScope,
  entries: readonly ScannerUniverseEntry[],
): Readonly<{ source: ScannerUniverseSource; partial: boolean; stale: boolean; providerErrorCount: number }> {
  const expected: ScannerUniverseSource = market === 'KR' ? 'krx-symbol-master'
    : entries[0]?.source === 'nasdaq-trader-public-directory' ? 'nasdaq-trader-public-directory' : 'finnhub-symbol-master';
  const allExpected = entries.length > 0 && entries.every((row) =>
    row.market === market && row.listingStatus === 'LISTED' && row.source === expected);
  if (allExpected && entries.length >= SCANNER_PROVIDER_ROSTER_MINIMUM[market]) {
    return { source: expected, partial: false, stale: false, providerErrorCount: 0 };
  }
  const cached = entries.length > 0 && entries.every((row) => row.source === 'last-good-cache');
  return {
    source: cached ? 'last-good-cache' : allExpected ? expected : 'curated-fallback',
    partial: true,
    stale: cached || !allExpected,
    providerErrorCount: 1,
  };
}

// A provider outage invalidates the CURRENT listing assertion even if a
// previously verified roster is still useful for cautious symbol lookup.
// Apply identically to failed/partial provider refresh paths.
export function markScannerUniverseFallbackUnknown(
  entries: readonly ScannerUniverseEntry[],
): ScannerUniverseEntry[] {
  return entries.map((entry) => ({
    ...entry,
    listingStatus: 'UNKNOWN' as const,
    source: 'last-good-cache' as const,
  }));
}

function catalogFallback(market: MarketScope): ScannerUniverseEntry[] {
  return CATALOG
    .filter((entry) => entry.market === market)
    .map((entry) => ({
      ...entry,
      assetType: classifyAssetType(entry.name, entry.market),
      exchange: null,
      listingStatus: 'UNKNOWN' as const,
      source: 'curated-fallback' as const,
    }));
}

function dedupe(entries: ScannerUniverseEntry[]): ScannerUniverseEntry[] {
  const rows = new Map<string, ScannerUniverseEntry>();
  for (const entry of entries) {
    const ticker = String(entry.ticker ?? '').trim().toUpperCase();
    if (!ticker) continue;
    const key = `${entry.market}:${ticker}`;
    if (!rows.has(key)) rows.set(key, { ...entry, ticker });
  }
  // 티커 오름차순은 000020·000040 같은 초저유동성 종목만 앞에 노출되어
  // 커서 0~40 구간이 유동성 필터에서 전멸했다(KR 후보 0·라벨 0의 원인).
  // 큐레이션 카탈로그(대형·대표 종목)를 먼저, 나머지는 티커순으로 둔다.
  const catalogRank = new Map<string, number>();
  CATALOG.forEach((entry, index) => {
    const key = `${entry.market}:${entry.ticker.toUpperCase()}`;
    if (!catalogRank.has(key)) catalogRank.set(key, index);
  });
  const rankOf = (entry: ScannerUniverseEntry) =>
    catalogRank.get(`${entry.market}:${entry.ticker.toUpperCase()}`) ?? Number.POSITIVE_INFINITY;
  return [...rows.values()].sort((left, right) => {
    const leftRank = rankOf(left);
    const rightRank = rankOf(right);
    if (leftRank !== rightRank) return leftRank < rightRank ? -1 : 1;
    return left.ticker.localeCompare(right.ticker);
  });
}

export function requiresPublicOnlyKrUniverse(
  configuredValue: string | undefined = process.env.SIGNAL_INTELLIGENCE_PUBLIC_ONLY_UNIVERSE,
  kiwoomConfigured = isKiwoomConfigured(),
): boolean {
  return configuredValue?.trim().toLowerCase() === 'true' || !kiwoomConfigured;
}

export function excludeUnsupportedKrPublicProviderSymbols(
  entries: ScannerUniverseEntry[],
): { entries: ScannerUniverseEntry[]; exclusions: ScannerUniverseExplainedExclusion[] } {
  const exclusions: ScannerUniverseExplainedExclusion[] = [];
  const supported = entries.filter((entry) => {
    const ticker = String(entry.ticker ?? '').trim().toUpperCase();
    // Yahoo supports the traditional numeric KRX short-code form via .KS/.KQ,
    // but not the newer alphanumeric KRX short codes.
    let reason: ScannerUniverseExplainedExclusionReason | null = null;
    if (!/^\d{6}$/u.test(ticker)) {
      reason = 'PUBLIC_PROVIDER_UNSUPPORTED_ALPHANUMERIC_KRX_SYMBOL';
    } else if (/^코넥스$/u.test(String(entry.exchange ?? '').trim())) {
      // KONEX 종목은 공개 Yahoo 차트에 다수 누락되어(실측 102종목 중 8종목 조회 불가,
      // .KS/.KQ 모두 없음) 페이지 실패로 커서를 막는다. 공개 제공자 미지원으로 설명 제외한다.
      reason = 'PUBLIC_PROVIDER_UNSUPPORTED_KONEX_EXCHANGE';
    }
    if (!reason) return true;
    exclusions.push({
      ticker,
      name: String(entry.name ?? ticker),
      exchange: entry.exchange,
      assetType: entry.assetType,
      reason,
    });
    return false;
  });
  return { entries: supported, exclusions };
}

function publicOnlyCapability(
  market: MarketScope,
  entries: ScannerUniverseEntry[],
): { entries: ScannerUniverseEntry[]; rawTotalCount: number; exclusions: ScannerUniverseExplainedExclusion[] } {
  const rawTotalCount = entries.length;
  const publicOnly = requiresPublicOnlyKrUniverse();
  if (!publicOnly || market !== 'KR') return { entries, rawTotalCount, exclusions: [] };

  // When Kiwoom credentials are absent, the normal app has the same public
  // provider limitation as the standalone public-only runtime. Do not send an
  // impossible alphanumeric KRX request into the bounded scanner; preserve it
  // as an explained exclusion instead.
  const { entries: supported, exclusions } = excludeUnsupportedKrPublicProviderSymbols(entries);

  if (exclusions.length > 0) {
    for (const reason of new Set(exclusions.map((row) => row.reason))) {
      const rows = exclusions.filter((row) => row.reason === reason);
      const tickers = rows.slice(0, 20).map((row) => row.ticker).join(',');
      console.warn(
        `[SIGNAL_INTELLIGENCE_EXPLAINED_EXCLUSION] reason=${reason} count=${rows.length} tickers=${tickers}`,
      );
    }
  }
  return { entries: supported, rawTotalCount, exclusions };
}

function linkedUniverseSignal(
  parent?: AbortSignal,
  deadlineMs?: number,
): { signal: AbortSignal; clear(): void } {
  if (deadlineMs != null && (!Number.isFinite(deadlineMs) || deadlineMs <= 0)) {
    throw new Error(`invalid scanner universe deadline: ${deadlineMs}`);
  }
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parent?.reason ?? new Error('SCAN_UNIVERSE_ABORTED'));
  if (parent?.aborted) abortFromParent();
  else parent?.addEventListener('abort', abortFromParent, { once: true });
  const timeout = deadlineMs == null
    ? undefined
    : setTimeout(
      () => controller.abort(new Error('SCAN_UNIVERSE_DEADLINE_EXCEEDED')),
      deadlineMs,
    );
  return {
    signal: controller.signal,
    clear() {
      if (timeout !== undefined) clearTimeout(timeout);
      parent?.removeEventListener('abort', abortFromParent);
    },
  };
}

async function awaitWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? new Error('SCAN_UNIVERSE_ABORTED');
  return await new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error('SCAN_UNIVERSE_ABORTED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function liveUniverse(market: MarketScope, signal?: AbortSignal): Promise<ScannerUniverseEntry[]> {
  if (market === 'KR') {
    const rows = await getKrUniverse(signal);
    if (signal?.aborted) throw signal.reason ?? new Error('SCAN_UNIVERSE_ABORTED');
    return rows.map((row) => ({
      ticker: row.ticker,
      name: row.name,
      market: 'KR',
      currency: 'KRW',
      assetType: row.assetType,
      exchange: row.marketName || null,
      listingStatus: 'LISTED',
      source: 'krx-symbol-master',
    }));
  }

  const rows = await getUsUniverse(signal);
  return rows.map((row) => ({
    ticker: row.ticker,
    name: row.name,
    market: 'US',
    currency: 'USD',
    assetType: row.assetType,
    exchange: row.exchange,
    // Respect the provider's fallback provenance; a curated or expired
    // cache row is not an authenticated/current LISTED symbol.
    listingStatus: row.listingStatus,
    source: row.source === 'static-catalog' ? 'curated-fallback' : row.source,
    sourceAsOf: row.sourceAsOf,
  }));
}

export function clearScannerUniverseCacheForTests(): void {
  lastGood.clear();
}

export const ScannerUniverseService = {
  async get(
    market: MarketScope,
    signal?: AbortSignal,
    deadlineMs?: number,
  ): Promise<ScannerUniverseResult> {
    if (signal?.aborted) throw signal.reason ?? new Error('SCAN_UNIVERSE_ABORTED');
    const now = Date.now();
    const cached = lastGood.get(market);
    if (cached && now >= cached.at && now - cached.at < CACHE_MS && cached.entries.every(row => row.sourceAsOf == null
      || (Number.isFinite(Date.parse(row.sourceAsOf)) && Date.parse(row.sourceAsOf) <= now + 5 * 60_000
        && now - Date.parse(row.sourceAsOf) <= 7 * 24 * 60 * 60_000))) {
      // The current provider capability may differ from the one that loaded
      // the cache. Reapply exclusions; a credential/capability change cannot
      // turn unsupported KRX symbols into successful public data requests.
      const capability = publicOnlyCapability(market, cached.entries);
      return {
        entries: capability.entries.map(row => ({ ...row })),
        totalCount: capability.entries.length,
        rawTotalCount: cached.rawTotalCount,
        explainedExcludedCount: capability.exclusions.length,
        explainedExclusions: capability.exclusions.map(row => ({ ...row })),
        source: cached.source,
        // 설명된 제외(비숫자 KRX 코드·KONEX)는 검증된 로스터에서 결정론적으로 빠진
        // 항목이다. 응답 전체를 partial 로 만들면 공개 스캐너의 12레인 검증이
        // 영구히 막히므로 partial 로 표시하지 않는다.
        partial: false,
        stale: false,
        providerErrorCount: 0,
        loadedAt: new Date(cached.at).toISOString(),
      };
    }

    const linked = linkedUniverseSignal(signal, deadlineMs);
    try {
      const rawLive = dedupe(await awaitWithAbort(liveUniverse(market, linked.signal), linked.signal));
      const capability = publicOnlyCapability(market, rawLive);
      const live = capability.entries;
      if (live.length > 0) {
        const source = classifyScannerUniverseSource(market, live);
        // 결정론적 설명 제외는 로스터의 신뢰도를 낮추지 않는다(위 설명 참고).
        // 원본 공급자가 부분/미검증이면 그 판정은 그대로 유지된다.
        const evidence = source;
        // A previously source-backed roster is retained as an explicitly
        // stale, unverified fallback when the current provider returns only
        // a subset or a curated list. No stale entry remains LISTED.
        if (evidence.partial && cached?.entries.length) {
          return {
            entries: markScannerUniverseFallbackUnknown(cached.entries),
            totalCount: cached.entries.length,
            rawTotalCount: cached.rawTotalCount,
            explainedExcludedCount: cached.explainedExclusions.length,
            explainedExclusions: cached.explainedExclusions,
            source: 'last-good-cache', partial: true, stale: true,
            providerErrorCount: 1,
            loadedAt: new Date(cached.at).toISOString(),
          };
        }
        // Never replace a previously attested roster with a tiny provider
        // response or silently upgrade a fallback catalog to whole-market.
        if (!evidence.partial) {
          lastGood.set(market, {
            at: now,
            entries: live.map(row => ({ ...row })),
            source: evidence.source,
            rawTotalCount: capability.rawTotalCount,
            explainedExclusions: capability.exclusions.map(row => ({ ...row })),
          });
        }
        return {
          entries: live,
          totalCount: live.length,
          rawTotalCount: capability.rawTotalCount,
          explainedExcludedCount: capability.exclusions.length,
          explainedExclusions: capability.exclusions,
          ...evidence,
          loadedAt: new Date(now).toISOString(),
        };
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    } finally {
      linked.clear();
    }

    if (cached?.entries.length) {
      return {
        entries: markScannerUniverseFallbackUnknown(cached.entries),
        totalCount: cached.entries.length,
        rawTotalCount: cached.rawTotalCount,
        explainedExcludedCount: cached.explainedExclusions.length,
        explainedExclusions: cached.explainedExclusions,
        source: 'last-good-cache',
        partial: true,
        stale: true,
        providerErrorCount: 1,
        loadedAt: new Date(cached.at).toISOString(),
      };
    }

    const fallback = dedupe(catalogFallback(market));
    return {
      entries: fallback,
      totalCount: fallback.length,
      rawTotalCount: fallback.length,
      explainedExcludedCount: 0,
      explainedExclusions: [],
      source: 'curated-fallback',
      partial: true,
      stale: true,
      providerErrorCount: 1,
      loadedAt: new Date(now).toISOString(),
    };
  },

  async batch(
    market: MarketScope,
    cursorValue: number,
    batchSizeValue: number,
    signal?: AbortSignal,
    deadlineMs?: number,
  ): Promise<ScannerUniverseBatch> {
    const universe = await this.get(market, signal, deadlineMs);
    const rosterId = createHash('sha256').update(JSON.stringify([market, universe.source,
      universe.rawTotalCount ?? universe.totalCount, universe.partial,
      universe.entries.map(row => [row.ticker, row.market, row.exchange, row.assetType, row.listingStatus])])).digest('hex');
    const batchSize = Math.max(10, Math.min(200, Math.floor(batchSizeValue) || 120));
    const cursor = Math.max(0, Math.min(universe.totalCount, Math.floor(cursorValue) || 0));
    const entries = universe.entries.slice(cursor, cursor + batchSize);
    const nextCursor = cursor + entries.length < universe.totalCount
      ? cursor + entries.length
      : null;
    return { ...universe, entries, cursor, nextCursor, batchSize, rosterId };
  },
};
