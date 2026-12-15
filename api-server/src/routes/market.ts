import { Router, type IRouter } from 'express';
import { MarketDataService, type QuoteRow } from '../services/market-data.service';
import {
  MarketListingService,
  type MarketKey,
  type MarketListingDiagnostics,
} from '../services/market-listing.service';
import { ThemesService } from '../services/themes.service';
import {
  SectorPopularAvailabilityError,
  SectorPopularService,
} from '../services/sector-popular.service';
import { SignalService } from '../services/signal.service';
import { RecommendationService } from '../services/recommendation.service';
import { marketLastGood } from '../lib/last-good-cache';

const router: IRouter = Router();

type MarketScope = 'ALL' | 'KR' | 'US';

interface LiveListingsDiagnostics {
  status: 'complete' | 'partial';
  requestedMarkets: MarketKey[];
  completedMarkets: MarketKey[];
  failedMarkets: MarketKey[];
  listingDiagnostics: Array<{
    market: MarketKey;
    diagnostics: MarketListingDiagnostics | null;
  }>;
}

interface LiveListingsResult {
  rows: QuoteRow[];
  diagnostics: LiveListingsDiagnostics;
}

function normalizeMarket(value: unknown): MarketScope {
  const raw = String(value ?? 'ALL').toUpperCase();
  if (raw === 'KR') return 'KR';
  if (raw === 'US') return 'US';
  return 'ALL';
}

function normalizeTicker(value: unknown): string {
  // "KR:005930", "US:AAPL" 같은 시장 접두어도 허용한다.
  return String(value ?? '').trim().toUpperCase().replace(/^(KR|US)[:.]/, '');
}

function uniqueTickers(values: string[]): string[] {
  return Array.from(new Set(values.map(normalizeTicker).filter(Boolean)));
}

export function sectorPopularUnavailablePayload(
  market: 'KR' | 'US',
  error: SectorPopularAvailabilityError,
) {
  return {
    ok: false,
    market,
    provider: 'public-market-providers',
    sortBasis: '거래대금 기준',
    sectors: [],
    updatedAt: new Date().toISOString(),
    available: false,
    partial: false,
    dataState: 'provider_error' as const,
    retryable: true,
    error: 'SECTOR_POPULAR_PROVIDER_UNAVAILABLE',
    errorCode: error.code,
    message: '섹터 순위 공개 데이터 제공기관의 근거를 확인하지 못했습니다. 임의 순위를 만들지 않으며 다시 확인할 수 있습니다.',
  };
}

function uniqueRows(rows: QuoteRow[]): QuoteRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.market}:${row.ticker}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return Number.isFinite(row.price) && row.price > 0;
  });
}

function rankByTradingValue(rows: QuoteRow[]): QuoteRow[] {
  return [...rows].sort(
    (a, b) => Number(b.tradingValue ?? 0) - Number(a.tradingValue ?? 0),
  );
}

function rankByVolume(rows: QuoteRow[]): QuoteRow[] {
  return [...rows].sort((a, b) => Number(b.volume ?? 0) - Number(a.volume ?? 0));
}

function rankByChange(rows: QuoteRow[], direction: 'asc' | 'desc'): QuoteRow[] {
  return [...rows].sort((a, b) =>
    direction === 'desc'
      ? Number(b.changePercent ?? 0) - Number(a.changePercent ?? 0)
      : Number(a.changePercent ?? 0) - Number(b.changePercent ?? 0),
  );
}

function rankByScore(rows: QuoteRow[]): QuoteRow[] {
  return [...rows].sort(
    (a, b) => Number(b.rating?.score ?? 0) - Number(a.rating?.score ?? 0),
  );
}

function marketKeys(scope: MarketScope): MarketKey[] {
  if (scope === 'KR') return ['KRX'];
  if (scope === 'US') return ['NASDAQ', 'NYSE'];
  return ['KRX', 'NASDAQ', 'NYSE'];
}

async function liveListingsWithDiagnostics(
  scope: MarketScope,
): Promise<LiveListingsResult> {
  const requestedMarkets = marketKeys(scope);
  const settled = await Promise.allSettled(
    requestedMarkets.map(async (market) => ({
      market,
      listings: await MarketListingService.getMarketListings(market),
    })),
  );
  const rows: QuoteRow[] = [];
  const completedMarkets: MarketKey[] = [];
  const failedMarkets: MarketKey[] = [];
  const listingDiagnostics: LiveListingsDiagnostics['listingDiagnostics'] = [];

  settled.forEach((result, index) => {
    const market = requestedMarkets[index];

    if (result.status !== 'fulfilled') {
      failedMarkets.push(market);
      return;
    }

    completedMarkets.push(market);
    listingDiagnostics.push({
      market,
      diagnostics: result.value.listings.diagnostics ?? null,
    });
    rows.push(
      ...result.value.listings.popular,
      ...result.value.listings.gainers,
      ...result.value.listings.losers,
      ...result.value.listings.recommended,
    );
  });

  const status: LiveListingsDiagnostics['status'] =
    failedMarkets.length > 0
    || listingDiagnostics.some((item) => item.diagnostics?.status !== 'complete')
      ? 'partial'
      : 'complete';

  return {
    rows: uniqueRows(rows),
    diagnostics: {
      status,
      requestedMarkets,
      completedMarkets,
      failedMarkets,
      listingDiagnostics,
    },
  };
}

async function liveListings(scope: MarketScope): Promise<QuoteRow[]> {
  return (await liveListingsWithDiagnostics(scope)).rows;
}

/**
 * /lab 부서 현황판이 읽는 시장 목록을 미리 데워 둔다.
 * 250종목 시세 계산이 3~17초 걸려, 캐시가 빈 상태로 첫 화면을 열면 목록이 늦게 뜬다.
 * 백그라운드에서 주기적으로 갱신해 실제 사용자 요청은 캐시에서 즉시 답하게 한다.
 * 실패해도 아무 것도 지어내지 않는다(에러는 삼키고 기존 캐시만 유지).
 */
export async function warmMarketBoardCache(scope: 'KR' | 'US'): Promise<void> {
  await marketLastGood
    .load(`market:movers:${scope}`, 60_000, () => liveListingsWithDiagnostics(scope), {
      staleWhileRevalidateMs: 120_000,
    })
    .catch(() => undefined);
  await marketLastGood
    .load(`market:themes:${scope}`, 60_000, () => ThemesService.getThemes(scope), {
      staleWhileRevalidateMs: 120_000,
    })
    .catch(() => undefined);
  await marketLastGood
    .load(`market:reco:${scope}`, 60_000, () => RecommendationService.getRecommendations(scope), {
      staleWhileRevalidateMs: 120_000,
    })
    .catch(() => undefined);
}

router.get('/config', (_req, res) => {
  res.json({
    ok: true,
    service: 'seungjae-stock-api',
    time: new Date().toISOString(),
    providers: {
      kiwoom: Boolean(process.env.KIWOOM_APP_KEY && process.env.KIWOOM_APP_SECRET),
      naver: true,
      yahoo: true,
      upbit: Boolean(process.env.UPBIT_ACCESS_KEY && process.env.UPBIT_SECRET_KEY),
      bitget: Boolean(
        process.env.BITGET_API_KEY &&
          process.env.BITGET_SECRET_KEY &&
          process.env.BITGET_PASSPHRASE,
      ),
    },
  });
});

router.get('/search', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  try {
    const results = await MarketDataService.search(q, q ? 100 : 500);
    return res.json({ q, results, count: results.length, updatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('market search error:', error);
    return res.status(502).json({ q, results: [], count: 0, error: 'SEARCH_PROVIDER_ERROR' });
  }
});

router.get('/search/quotes', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  try {
    const matches = await MarketDataService.search(q, 100);
    const quotes = await MarketDataService.getQuotes(matches.map((item) => item.ticker));
    const rows = uniqueRows(quotes);
    return res.json({ q, results: rows, count: rows.length, updatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('market quote search error:', error);
    return res.status(502).json({ q, results: [], count: 0, error: 'QUOTE_SEARCH_PROVIDER_ERROR' });
  }
});

router.get('/quotes', async (req, res) => {
  const raw =
    req.query.tickers ?? req.query.symbols ?? req.query.symbol ?? req.query.ticker ?? '';
  const tickers = uniqueTickers(String(raw).split(','));
  try {
    const quotes = await MarketDataService.getQuotes(tickers);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      quotes: uniqueRows(quotes),
      requested: tickers.length,
      available: quotes.length,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('market quotes error:', error);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({
      quotes: [],
      requested: tickers.length,
      available: 0,
      error: 'QUOTE_PROVIDER_ERROR',
      updatedAt: new Date().toISOString(),
    });
  }
});

router.get('/market/movers', async (req, res) => {
  const scope = normalizeMarket(req.query.market);
  try {
    // 250종목 시세 계산이 3~6초 걸린다. 만료 후 120초까지는 마지막 정상값(stale=true)을 즉시 주고
    // 새 값은 백그라운드에서 받아, /lab 화면이 목록을 기다리며 멈추지 않게 한다.
    const loaded = await marketLastGood.load(
      `market:movers:${scope}`,
      60_000,
      () => liveListingsWithDiagnostics(scope),
      { staleWhileRevalidateMs: 120_000 },
    );
    const live = loaded.value;
    const rows = live.rows;
    if (!rows.length) {
      return res.status(503).json({
        market: scope,
        dataStatus: 'unavailable',
        diagnostics: live.diagnostics,
        popular: [],
        volume: [],
        recommended: [],
        gainers: [],
        losers: [],
        risky: [],
        error: 'MARKET_DATA_UNAVAILABLE',
        updatedAt: new Date().toISOString(),
      });
    }

    const popular = rankByTradingValue(rows).slice(0, 30);
    const volume = rankByVolume(rows).slice(0, 30);
    const gainers = rankByChange(rows, 'desc').slice(0, 30);
    const losers = rankByChange(rows, 'asc').slice(0, 30);
    const recommended = rankByScore(rows).slice(0, 30);

    return res.json({
      market: scope,
      provider: 'live-market-providers',
      dataStatus: live.diagnostics.status,
      diagnostics: live.diagnostics,
      popular,
      volume,
      recommended,
      gainers,
      losers,
      risky: losers,
      stale: loaded.stale,
      cachedAt: loaded.cachedAt,
      rankingSource: {
        popular: '실제 거래대금 기준',
        gainers: '실제 등락률 기준',
        losers: '실제 등락률 기준',
        recommended: '실제 데이터 기반 종합점수 기준',
      },
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('market movers error:', error);
    return res.status(502).json({
      market: scope,
      dataStatus: 'error',
      popular: [],
      volume: [],
      recommended: [],
      gainers: [],
      losers: [],
      risky: [],
      error: 'MARKET_MOVERS_PROVIDER_ERROR',
    });
  }
});

router.get('/market/sector-popular', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const market = String(req.query.market ?? 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  try {
    const result = await SectorPopularService.getSectorPopular(market);
    return res.json({
      ...result,
      ok: true,
      available: true,
      partial: false,
      dataState: 'ready',
      retryable: false,
      error: null,
      errorCode: null,
    });
  } catch (error) {
    if (error instanceof SectorPopularAvailabilityError) {
      return res.status(200).json(sectorPopularUnavailablePayload(market, error));
    }
    console.error('market sector-popular error:', error);
    return res.status(502).json({
      market,
      sortBasis: '거래대금 기준',
      sectors: [],
      updatedAt: new Date().toISOString(),
      error: 'SECTOR_POPULAR_PROVIDER_ERROR',
    });
  }
});

router.get('/market/home', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const loaded = await marketLastGood.load('market:home', 30_000, () => MarketListingService.getMarketSummary());
    const rows = loaded.value;
    const indices = rows
      .filter((row) => ['kospi', 'kosdaq', 'nasdaq'].includes(row.key) && row.ok)
      .map((row) => ({
        key: row.key.toUpperCase(),
        label: row.label,
        value: row.price,
        price: row.price,
        changeAmount: null,
        changePercent: row.changePercent,
        direction: row.changePercent > 0 ? 'up' : row.changePercent < 0 ? 'down' : 'flat',
        spark: row.spark,
        provider: 'Yahoo Finance',
        updatedAt: new Date().toISOString(),
      }));
    return res.status(indices.length ? 200 : 503).json({
      ok: indices.length > 0,
      indices,
      sectorBriefings: [],
      stale: loaded.stale,
      cachedAt: loaded.cachedAt,
      updatedAt: new Date().toISOString(),
      ...(!indices.length ? { message: '실시간 지수 제공기관의 응답이 지연되고 있습니다.' } : {}),
    });
  } catch (error) {
    console.error('market home error:', error);
    return res.status(502).json({ ok: false, indices: [], sectorBriefings: [], error: 'INDEX_PROVIDER_ERROR' });
  }
});

router.get('/market/summary', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const loaded = await marketLastGood.load('market:summary', 30_000, () => MarketListingService.getMarketSummary());
    const items = loaded.value;
    const available = items.filter((item) => item.ok);
    return res.status(available.length ? 200 : 503).json({
      items,
      ok: available.length > 0,
      stale: loaded.stale,
      cachedAt: loaded.cachedAt,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('market summary error:', error);
    return res.status(502).json({ ok: false, items: [], error: 'SUMMARY_PROVIDER_ERROR' });
  }
});

router.get('/market/briefing', async (_req, res) => {
  try {
    const briefing = await MarketListingService.getBriefing();
    return res.json(briefing);
  } catch (error) {
    console.error('market briefing error:', error);
    return res.status(502).json({
      asOf: new Date().toISOString(),
      mood: 'neutral',
      headline: '실제 시장 브리핑 데이터를 불러오지 못했습니다.',
      lines: [],
      strongSectors: [],
      weakSectors: [],
      positiveNews: [],
      negativeNews: [],
      disclosureRisks: [],
      gainers: [],
      losers: [],
      picks: [],
      error: 'BRIEFING_PROVIDER_ERROR',
    });
  }
});

router.get('/market/themes', async (req, res) => {
  const market = String(req.query.market ?? 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  try {
    const loaded = await marketLastGood.load(
      `market:themes:${market}`,
      60_000,
      () => ThemesService.getThemes(market),
      { staleWhileRevalidateMs: 120_000 },
    );
    return res.json({ ...loaded.value, stale: loaded.stale, cachedAt: loaded.cachedAt });
  } catch (error) {
    console.error('market themes route error:', error);
    return res.status(502).json({ market, themes: [], error: 'MARKET_THEMES_PROVIDER_ERROR' });
  }
});

router.get('/market/scan', async (req, res) => {
  const scope = normalizeMarket(req.query.market);
  // 프런트가 보낸 선택 지표를 실제 검색 조건으로 사용한다 (미선택 시 기본 3종).
  const indicators = String(req.query.indicators ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  const num = (v: unknown) => {
    const parsed = Number(v);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  const filters = {
    volumeThreshold: num(req.query.volumeThreshold),
    tradingValueThreshold: num(req.query.tradingValueThreshold),
    marketCapThreshold: num(req.query.marketCapThreshold),
    minimumScore: num(req.query.minimumScore),
    maximumRiskScore: num(req.query.maximumRiskScore),
    volumeLookbackDays: num(req.query.volumeLookbackDays),
    tradingValueLookbackDays: num(req.query.tradingValueLookbackDays),
    timeframe: String(req.query.timeframe ?? '1D'),
  };
  if (scope === 'US' && filters.timeframe === '4H') {
    return res.status(400).json({ ok: false, error: 'SCAN_TIMEFRAME_UNSUPPORTED', market: scope, timeframe: filters.timeframe });
  }
  try {
    const result = await SignalService.scan(scope, indicators, filters);
    // 결과 0건은 "조건에 맞는 종목 없음"(200)이며 오류(5xx)와 구분한다.
    return res.json({
      ok: true,
      provider: 'rule-scan',
      fetchedAt: new Date().toISOString(),
      searchRunId: `scan:${scope}:${result.timeframe}:${Date.now()}`,
      timeframe: result.timeframe,
      market: scope,
      rows: result.cards,
      cards: result.cards,
      results: result.cards,
      count: result.cards.length,
      selected: result.selected,
      supportedIndicators: result.supportedIndicators,
      appliedConditions: {
        market: scope,
        indicators: result.selected,
        defaultApplied: indicators.length === 0,
        volumeThreshold: result.appliedFilters.volumeThreshold,
        tradingValueThreshold: result.appliedFilters.tradingValueThreshold,
        marketCapThreshold: result.appliedFilters.marketCapThreshold,
        minimumScore: result.appliedFilters.minimumScore,
        maximumRiskScore: result.appliedFilters.maximumRiskScore,
        volumeLookbackDays: filters.volumeLookbackDays ?? 20,
        tradingValueLookbackDays: filters.tradingValueLookbackDays ?? 20,
      },
      scanned: result.scanned,
      excludedCount: result.excludedCount,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('market scan error:', error);
    return res.status(502).json({
      ok: false,
      provider: 'rule-scan',
      market: scope,
      rows: [],
      results: [],
      cards: [],
      error: 'SCAN_PROVIDER_ERROR',
      message: '조건검색 데이터 공급자 오류 — 결과 0건이 아니라 조회 실패입니다.',
    });
  }
});

router.get('/market/recommendations', async (req, res) => {
  const market = String(req.query.market ?? 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  const category = String(req.query.category ?? 'all');
  try {
    const loaded = await marketLastGood.load(
      `market:reco:${market}`,
      60_000,
      () => RecommendationService.getRecommendations(market),
      { staleWhileRevalidateMs: 120_000 },
    );
    const result: any = loaded.value;
    const rows =
      category === 'undervalued' || category === 'breakout'
        ? result.rows.filter((row: any) => row.category === category)
        : result.rows;
    return res.json({ ...result, rows, category, stale: loaded.stale, cachedAt: loaded.cachedAt });
  } catch (error) {
    console.error('market recommendations error:', error);
    return res.status(502).json({
      ok: false,
      provider: 'rule-based-engine',
      market,
      rows: [],
      error: 'RECOMMENDATION_ENGINE_ERROR',
      message: '추천 산출 실패 — 실데이터 조회 오류입니다.',
    });
  }
});

router.get('/market/alerts', async (req, res) => {
  const scope = normalizeMarket(req.query.market);
  try {
    const rows = rankByChange(await liveListings(scope), 'desc').slice(0, 20);
    const alerts = rows.map((row, index) => ({
      id: `${row.market}:${row.ticker}:movement`,
      ticker: row.ticker,
      name: row.name,
      market: row.market,
      kind: Number(row.changePercent ?? 0) >= 0 ? 'positive' : 'negative',
      category: '시세 변동',
      title: `${row.name} ${Number(row.changePercent ?? 0) >= 0 ? '상승' : '하락'} ${Math.abs(Number(row.changePercent ?? 0)).toFixed(2)}%`,
      importance: index < 5 ? 'high' : index < 12 ? 'medium' : 'low',
      time: row.updatedAt,
      url: null,
    }));
    return res.json({ market: scope, positive: alerts.filter((item) => item.kind === 'positive'), negative: alerts.filter((item) => item.kind === 'negative'), alerts, updatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('market alerts error:', error);
    return res.status(502).json({ market: scope, positive: [], negative: [], alerts: [], error: 'ALERT_PROVIDER_ERROR' });
  }
});

router.get('/market/undervalued', async (req, res) => {
  const raw = String(req.query.market ?? 'KRX').toUpperCase();
  const market: MarketKey = raw === 'US' ? 'NASDAQ' : raw === 'KR' ? 'KRX' : (raw as MarketKey);
  try {
    return res.json(await MarketListingService.getUndervalued(market));
  } catch (error) {
    console.error('market undervalued error:', error);
    return res.status(502).json({ market, cards: [], error: 'UNDERVALUED_PROVIDER_ERROR' });
  }
});

export default router;
