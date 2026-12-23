import { Router, type IRouter } from 'express';
import { marketLastGood } from '../lib/last-good-cache';
import { createHmac, randomUUID } from 'node:crypto';
import { requireMember } from '../middleware/auth';
import { fetchNonEmptyPublicCandleRows } from '../lib/public-candle-retry';
import { absoluteUpbitCandleTime } from '../lib/upbit-candle-time';
import { providerFailureOutcome, summarizeMarketDataOutcome } from '../services/market-data-outcome.service';
import cryptoAutoRouter from './crypto-auto';
import { getCryptoCommunityUpdates } from '../services/crypto-news.service';

const router: IRouter = Router();
const UPBIT_BASE = 'https://api.upbit.com';
const BITGET_BASE = 'https://api.bitget.com';
const BITGET_PRODUCT_TYPE = 'USDT-FUTURES';

const CRYPTO_CANDLE_SWR_MS = 90_000;

/**
 * 캔들 응답 짧은 캐시(프로덕션 전용).
 * 업비트(1500봉 = 8페이지 병합)·비트겟(2페이지)을 매 요청마다 다시 받으면 차트가
 * 1초 이상 기다린다. 프로덕션에서는 짧게 캐시하고, 만료 뒤에는 마지막 정상값을
 * 즉시 돌려주며 백그라운드에서 새 값을 받는다(staleWhileRevalidate).
 * 단위 테스트(NODE_ENV 미설정)는 캐시를 쓰지 않아 공급자 호출 계약을 유지한다.
 */
class EmptyCandlePayloadError<T> extends Error {
  constructor(readonly payload: T) {
    super('EMPTY_CANDLE_PAYLOAD');
  }
}

function runtimeNodeEnv(): string | undefined {
  // build.mjs 가 `process.env.NODE_ENV` 를 빌드 시점 값으로 치환한다.
  // 실행 중 실제 값(프로덕션/테스트)을 보려면 구조 분해로 읽는다.
  return (({ NODE_ENV }) => NODE_ENV)(process.env);
}

async function loadCryptoCandleResponse<T extends { candles: unknown[] }>(
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
): Promise<{ payload: T; stale: boolean; cachedAt: string | null }> {
  if (runtimeNodeEnv() !== 'production') {
    return { payload: await load(), stale: false, cachedAt: null };
  }
  // 빈 캔들 응답은 캐시하지 않는다(캐시하면 이후 모든 요청이 빈 차트를 재사용한다).
  // 마지막 정상값이 있으면 marketLastGood 이 그 값을 stale 로 돌려준다.
  const guardedLoad = async (): Promise<T> => {
    const payload = await load();
    if (payload.candles.length === 0) throw new EmptyCandlePayloadError(payload);
    return payload;
  };
  try {
    const loaded = await marketLastGood.load(key, ttlMs, guardedLoad, {
      staleWhileRevalidateMs: CRYPTO_CANDLE_SWR_MS,
    });
    return { payload: loaded.value, stale: loaded.stale, cachedAt: loaded.cachedAt };
  } catch (error) {
    if (error instanceof EmptyCandlePayloadError) {
      return { payload: error.payload as T, stale: false, cachedAt: null };
    }
    throw error;
  }
}

function base64Url(value: string | Buffer) {
  return Buffer.from(value).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function createUpbitToken(accessKey: string, secretKey: string) {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ access_key: accessKey, nonce: randomUUID() }));
  const signature = base64Url(createHmac('sha256', secretKey).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${signature}`;
}

async function fetchJsonWithHeaders<T>(url: string, headers: Record<string, string>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'knowledge-info-app/1.0', ...headers }, signal: controller.signal });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`HTTP_${response.status}:${body.slice(0, 200)}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

function bitgetHeaders(method: 'GET' | 'POST', requestPath: string, query = '', body = '') {
  const apiKey = String(process.env.BITGET_API_KEY ?? '').trim();
  const secret = String(process.env.BITGET_SECRET_KEY ?? '').trim();
  const passphrase = String(process.env.BITGET_PASSPHRASE ?? '').trim();
  if (!apiKey || !secret || !passphrase) throw new Error('BITGET_PRIVATE_KEYS_NOT_CONFIGURED');
  const timestamp = Date.now().toString();
  const queryPart = query ? `?${query}` : '';
  const signature = createHmac('sha256', secret).update(`${timestamp}${method}${requestPath}${queryPart}${body}`).digest('base64');
  return {
    'ACCESS-KEY': apiKey,
    'ACCESS-SIGN': signature,
    'ACCESS-TIMESTAMP': timestamp,
    'ACCESS-PASSPHRASE': passphrase,
    'Content-Type': 'application/json',
    locale: 'en-US',
  };
}

async function fetchJson<T>(url: string, timeoutMs = 12_000): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'seungjae-investment-app/1.0' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP_${response.status}`);
    return (await response.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

function safeSymbol(value: unknown) {
  return String(value ?? '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 30);
}

function finite(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * 업비트 공개 캔들 API 는 IP 기준 초당 9회(group=candles, sec=9) 한도를 둔다.
 * 분석실은 시간봉 6개를 동시에 요청하고 600봉을 위해 봉마다 3페이지를 받으므로
 * 최대 18회가 몰려 HTTP 429 로 차트가 사라졌다(실측 2026-12-14).
 * 요청 시작 간격을 130ms 이상으로 직렬화하고 429 는 짧게 재시도한다.
 */
const UPBIT_CANDLE_MIN_INTERVAL_MS = 130;
let upbitCandleLastStartAt = 0;
let upbitCandlePacingQueue: Promise<void> = Promise.resolve();

function waitMilliseconds(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function reserveUpbitCandleSlot(): Promise<void> {
  const slot = upbitCandlePacingQueue.then(async () => {
    const wait = Math.max(0, upbitCandleLastStartAt + UPBIT_CANDLE_MIN_INTERVAL_MS - Date.now());
    if (wait > 0) await waitMilliseconds(wait);
    upbitCandleLastStartAt = Date.now();
  });
  upbitCandlePacingQueue = slot.catch(() => undefined);
  return slot;
}

async function fetchUpbitCandlePage(url: string): Promise<any[]> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await reserveUpbitCandleSlot();
    try {
      return await fetchNonEmptyPublicCandleRows(() => fetchJson<any[]>(url));
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : '';
      if (!message.includes('HTTP_429') || attempt >= 2) throw error;
      await waitMilliseconds(300 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('UPBIT_CANDLE_PAGE_FAILED');
}

export async function loadUpbitSpotCandlePayload(input: {
  marketCode: string;
  unit: number;
  tfPath: string | null;
  timeframeLabel: string;
  baseUrl: string;
  count: number;
}): Promise<{ payload: Record<string, unknown>; stale: boolean; cachedAt: string | null }> {
  const { marketCode, unit, tfPath, timeframeLabel, baseUrl, count } = input;
  const cacheKey = `crypto:spot:candles:${marketCode}:${timeframeLabel}:${count}`;
  return loadCryptoCandleResponse(cacheKey, tfPath ? 30_000 : 8_000, async () => {
      const collected: any[][] = [];
      let remaining = count;
      let to: string | null = null;
      while (remaining > 0) {
        const take = Math.min(200, remaining);
        const pageUrl: string = `${baseUrl}&count=${take}${to ? `&to=${encodeURIComponent(to)}` : ''}`;
        const page: any[] = await fetchUpbitCandlePage(pageUrl);
        collected.push(page);
        remaining -= page.length;
        if (page.length < take) break;
        const oldest: Record<string, unknown> | undefined = page[page.length - 1] as Record<string, unknown> | undefined;
        const stamp: string = String(oldest?.candle_date_time_utc ?? '');
        if (!stamp || stamp === to) break;
        to = stamp;
      }
      // 페이지 경계에서 같은 봉이 겹칠 수 있어 시각 기준으로 중복을 제거한다.
      const seen = new Set<string>();
      const merged = collected.flat().filter((row) => {
        const key = String(row?.candle_date_time_utc ?? row?.candle_date_time_kst ?? '');
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const rows = merged.slice(0, count);
      const candles = rows.reverse().map((row) => ({ time: absoluteUpbitCandleTime(row), open: finite(row.opening_price), high: finite(row.high_price), low: finite(row.low_price), close: finite(row.trade_price), volume: finite(row.candle_acc_trade_volume), tradingValue: finite(row.candle_acc_trade_price) }));
      const dataState = summarizeMarketDataOutcome({ provider: 'upbit', candles, requestedCount: count, timeframe: timeframeLabel });
      return { ok: true, provider: 'upbit', fetchedAt: new Date().toISOString(), exchange: 'UPBIT', market: marketCode, unit: timeframeLabel, candles, count: candles.length, updatedAt: new Date().toISOString(), dataState };
  });
}

export async function loadBitgetFuturesCandlePayload(input: {
  symbol: string;
  granularity: string;
  limit: number;
}): Promise<{ payload: Record<string, unknown>; stale: boolean; cachedAt: string | null }> {
  const { symbol, granularity, limit } = input;
  // 비트겟 공개 캔들은 1회 최대 1000봉이고, 분·시간봉은 과거 페이지가 비어 있어(실측: endTime 다음 페이지 0건)
  // 1000봉을 넘겨 요청해도 결과가 늘지 않는다. 1500봉 요청이 공급자 지연과 겹치면 응답이 영구 대기 상태로
  // 남아(LastGoodCache 의 동시 로딩 Promise 가 안 풀림) 차트가 '불러오는 중'에서 멈추므로 상한을 1000으로 고정한다.
  // (2026-12-19 운영 장애: XRPUSDT 1H limit=1500 → 서버 무응답, 차트 멈춤)
  const effectiveLimit = granularity === '1M' ? limit : Math.min(limit, 1000);
  const cacheKey = `crypto:futures:candles:${symbol}:${granularity}:${effectiveLimit}`;
  return loadCryptoCandleResponse(cacheKey, granularity === '1D' || granularity === '1W' || granularity === '1M' ? 30_000 : 8_000, async () => {
      const work = (async () => {
        // 비트겟은 1회 최대 1000봉이다. 더 긴 과거 봉이 필요하면 endTime 으로
        // 이어 받아 하나의 배열로 합친다(중복 시각 제거, 오래된 순 유지).
        const collected: any[][] = [];
        // 월봉(1M)은 최신 캔들 엔드포인트가 최근 4개월만 주므로, 과거 월봉을 주는
        // history-candles 를 함께 읽어 합친다(실측: candles 4개 + history-candles 88개).
        const endpoints = granularity === '1M' ? ['candles', 'history-candles'] : ['candles'];
        let fetched = 0;
        for (const endpoint of endpoints) {
          // history-candles 는 1회 최대 200개만 허용한다(초과 시 40053).
          const endpointMax = endpoint === 'history-candles' ? 200 : 1000;
          let endTime: number | null = null;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const remaining = effectiveLimit - fetched;
            if (remaining <= 0) break;
            const pageLimit = Math.min(endpointMax, remaining);
            const pageUrl = `${BITGET_BASE}/api/v2/mix/market/${endpoint}?symbol=${encodeURIComponent(symbol)}&productType=${BITGET_PRODUCT_TYPE}&granularity=${encodeURIComponent(granularity)}&limit=${pageLimit}${endTime != null ? `&endTime=${endTime}` : ''}`;
            const payload = await fetchJson<any>(pageUrl, 6_000);
            if (String(payload?.code ?? '') !== '00000' || !Array.isArray(payload?.data)) throw new Error(`BITGET_${String(payload?.code ?? 'INVALID')}`);
            const pageRows = payload.data as any[][];
            if (pageRows.length === 0) break;
            collected.push(pageRows);
            fetched += pageRows.length;
            if (pageRows.length < pageLimit) break;
            const oldest = Number(pageRows[0]?.[0]);
            if (!Number.isFinite(oldest)) break;
            endTime = oldest - 1;
          }
        }
        // Bitget public mix candles are returned oldest → newest (verified live
        // 2026-12-05, limit=200 ascending). Do not assume newest-first: normalize
        // the order explicitly so this endpoint stays oldest → newest like the
        // Upbit spot endpoint and every candle consumer can rely on one contract.
        const seenTimes = new Set<number>();
        const candles = collected.flat()
          .map((row: any[]) => ({
            time: finite(row[0]),
            open: finite(row[1]),
            high: finite(row[2]),
            low: finite(row[3]),
            close: finite(row[4]),
            volume: finite(row[5]),
            quoteVolume: finite(row[6]),
          }))
          // 시각이 없거나 숫자가 아닌 행은 차트에 배치할 수 없다. 그대로 내보내면
          // time=null 캔들이 최신 봉처럼 노출되므로 응답에서 제외한다.
          .filter((candle: { time: number | null }) => {
            if (candle.time == null) return false;
            if (seenTimes.has(candle.time)) return false;
            seenTimes.add(candle.time);
            return true;
          })
          .sort((left: { time: number | null }, right: { time: number | null }) => (left.time ?? 0) - (right.time ?? 0))
          .slice(-effectiveLimit);
        const now = new Date().toISOString();
        const dataState = summarizeMarketDataOutcome({ provider: 'bitget', candles, requestedCount: limit, timeframe: granularity });
        return {
          ok: true,
          provider: 'bitget',
          fetchedAt: now,
          exchange: 'BITGET',
          symbol,
          productType: BITGET_PRODUCT_TYPE,
          granularity,
          timeframe: granularity,
          candles,
          count: candles.length,
          updatedAt: now,
          dataState,
        };
      })();
      // 전체 상한(12초): 공급자 응답이 멈춰도 반드시 reject 되어 동시 로딩 캐시가 영구 대기하지 않게 한다.
      let guardTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            guardTimer = setTimeout(() => reject(new Error('BITGET_CANDLES_TIMEOUT')), 12_000);
          }),
        ]);
      } finally {
        if (guardTimer) clearTimeout(guardTimer);
      }
  });
}

router.use('/crypto', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

router.get('/crypto/status', async (_req, res) => {
  const [upbit, bitget] = await Promise.allSettled([
    fetchJson<unknown[]>(`${UPBIT_BASE}/v1/market/all?isDetails=true`),
    fetchJson<any>(`${BITGET_BASE}/api/v2/mix/market/tickers?productType=${BITGET_PRODUCT_TYPE}`),
  ]);
  return res.json({
    upbit: {
      ok: upbit.status === 'fulfilled' && Array.isArray(upbit.value),
      privateKeyConfigured: Boolean(process.env.UPBIT_ACCESS_KEY && process.env.UPBIT_SECRET_KEY),
    },
    bitget: {
      ok: bitget.status === 'fulfilled' && Array.isArray(bitget.value?.data),
      privateKeyConfigured: Boolean(
        process.env.BITGET_API_KEY && process.env.BITGET_SECRET_KEY && process.env.BITGET_PASSPHRASE,
      ),
      productType: BITGET_PRODUCT_TYPE,
    },
    checkedAt: new Date().toISOString(),
  });
});

router.get('/crypto/spot/markets', async (_req, res) => {
  try {
    const markets = await fetchJson<any[]>(`${UPBIT_BASE}/v1/market/all?isDetails=true`);
    const rows = markets
      .filter((item) => String(item.market ?? '').startsWith('KRW-'))
      .map((item) => ({
        market: String(item.market),
        symbol: String(item.market).replace(/^KRW-/, ''),
        koreanName: String(item.korean_name ?? item.market),
        englishName: String(item.english_name ?? item.market),
        warning: String(item.market_warning ?? 'NONE') !== 'NONE',
      }));
    return res.json({ exchange: 'UPBIT', quoteCurrency: 'KRW', markets: rows, count: rows.length, updatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('upbit markets error:', error);
    return res.status(502).json({ exchange: 'UPBIT', markets: [], count: 0, error: 'UPBIT_MARKETS_UNAVAILABLE' });
  }
});

router.get('/crypto/spot/tickers', async (req, res) => {
  try {
    const requested = String(req.query.markets ?? '').split(',').map(safeSymbol).filter(Boolean);
    let markets = requested.map((symbol) => (symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`));
    if (!markets.length) {
      const master = await fetchJson<any[]>(`${UPBIT_BASE}/v1/market/all?isDetails=false`);
      // KRW 마켓 전체 조회(청크로 나눠 요청). 앞 100개만 자르면 BTC·ETH·XRP가 빠지는 실데이터 누락이 생긴다.
      markets = master.filter((item) => String(item.market ?? '').startsWith('KRW-')).map((item) => String(item.market));
    }
    const chunks: string[][] = [];
    for (let index = 0; index < markets.length; index += 100) chunks.push(markets.slice(index, index + 100));
    const loaded = await marketLastGood.load(`crypto:spot:tickers:${markets.join(',')}`, 5_000, () => Promise.all(chunks.map((chunk) => fetchJson<any[]>(`${UPBIT_BASE}/v1/ticker?markets=${encodeURIComponent(chunk.join(','))}`))));
    const payloads = loaded.value;
    const tickers = payloads.flat().map((item) => ({
      market: String(item.market),
      symbol: String(item.market).replace(/^KRW-/, ''),
      price: finite(item.trade_price),
      change: String(item.change ?? ''),
      changeRate: finite(item.signed_change_rate),
      changePercent: finite(item.signed_change_rate) == null ? null : Number(item.signed_change_rate) * 100,
      changePrice: finite(item.signed_change_price),
      high24h: finite(item.high_price),
      low24h: finite(item.low_price),
      volume24h: finite(item.acc_trade_volume_24h),
      tradingValue24h: finite(item.acc_trade_price_24h),
      timestamp: finite(item.timestamp),
    }));
    return res.json({ exchange: 'UPBIT', quoteCurrency: 'KRW', tickers, count: tickers.length, stale: loaded.stale, cachedAt: loaded.cachedAt, updatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('upbit tickers error:', error);
    return res.status(502).json({ exchange: 'UPBIT', tickers: [], count: 0, error: 'UPBIT_TICKERS_UNAVAILABLE' });
  }
});

router.get('/crypto/spot/orderbook', async (req, res) => {
  const symbol = safeSymbol(req.query.symbol || 'BTC');
  try {
    const rows = await fetchJson<any[]>(`${UPBIT_BASE}/v1/orderbook?markets=${encodeURIComponent(`KRW-${symbol}`)}&level=0`);
    const item = rows[0];
    if (!item) return res.status(404).json({ error: 'ORDERBOOK_NOT_FOUND' });
    return res.json({
      exchange: 'UPBIT',
      market: item.market,
      totalAskSize: finite(item.total_ask_size),
      totalBidSize: finite(item.total_bid_size),
      units: Array.isArray(item.orderbook_units) ? item.orderbook_units.map((unit: any) => ({ askPrice: finite(unit.ask_price), bidPrice: finite(unit.bid_price), askSize: finite(unit.ask_size), bidSize: finite(unit.bid_size) })) : [],
      timestamp: finite(item.timestamp),
    });
  } catch (error) {
    console.error('upbit orderbook error:', error);
    return res.status(502).json({ exchange: 'UPBIT', units: [], error: 'UPBIT_ORDERBOOK_UNAVAILABLE' });
  }
});

router.get('/crypto/spot/candles', async (req, res) => {
  const requestedSymbol = safeSymbol(req.query.symbol || 'BTC');
  // KRW-BTC 같은 마켓 코드가 들어와도 KRW-KRW-BTC 로 이중 접두되지 않게 한다.
  const symbol = requestedSymbol.replace(/^KRW[-_:]?/i, '') || 'BTC';
  const marketCode = `KRW-${symbol}`;
  const unit = Math.max(1, Math.min(240, Number(req.query.unit ?? 15) || 15));
  // 업비트는 1회 200개까지만 준다. 더 긴 과거 봉은 to(기준 시각)로 이어 받아 합친다.
  const count = Math.max(1, Math.min(1500, Number(req.query.count ?? 120) || 120));
  // tf=1D|1W|1M 이면 업비트 일/주/월봉, 없으면 기존 분봉 동작 유지.
  const tf = String(req.query.tf ?? '').toUpperCase();
  const tfPath = tf === '1D' ? 'days' : tf === '1W' ? 'weeks' : tf === '1M' ? 'months' : null;
  const baseUrl = tfPath
    ? `${UPBIT_BASE}/v1/candles/${tfPath}?market=${encodeURIComponent(marketCode)}`
    : `${UPBIT_BASE}/v1/candles/minutes/${unit}?market=${encodeURIComponent(marketCode)}`;
  const timeframeLabel = tfPath ? tf : `${unit}m`;
  try {
    const loaded = await loadUpbitSpotCandlePayload({ marketCode, unit, tfPath, timeframeLabel, baseUrl, count });
    return res.json({ ...loaded.payload, stale: loaded.stale, cachedAt: loaded.cachedAt });
  } catch (error) {
    console.error(`upbit candles error (market=${marketCode} unit=${tfPath ? tf : unit} count=${count}):`, error instanceof Error ? error.message : error);
    // 재시도 후에도 0건이면 '조회 실패'가 아니라 '프로바이더가 0건을 응답'한 상태다.
    // 두 경우를 같은 코드로 뭉개면 빈 차트의 원인을 추적할 수 없다.
    const empty = error instanceof Error && error.message === 'PUBLIC_CANDLE_ROWS_EMPTY';
    const dataState = empty
      ? summarizeMarketDataOutcome({ provider: 'upbit', candles: [], requestedCount: count, timeframe: tfPath ? tf : `${unit}m` })
      : providerFailureOutcome({ provider: 'upbit', code: 'UPBIT_CANDLES_UNAVAILABLE', message: '업비트 캔들 조회 실패', requestedCount: count, timeframe: tfPath ? tf : `${unit}m` });
    return res.status(502).json({
      ok: false,
      provider: 'upbit',
      exchange: 'UPBIT',
      candles: [],
      count: 0,
      error: empty ? 'UPBIT_CANDLES_EMPTY' : 'UPBIT_CANDLES_UNAVAILABLE',
      message: empty
        ? '업비트가 재시도 후에도 0건을 응답했습니다. 조회 실패와 구분해 기록합니다.'
        : '업비트 캔들 조회 실패 — 결과 0건이 아니라 조회 오류입니다.',
      dataState,
    });
  }
});



router.get('/crypto/futures/tickers', async (req, res) => {
  let requested = safeSymbol(req.query.symbol);
  // 코인 심볼 없이 'USDT'만 온 경우 비트겟이 HTTP 400을 돌려준다(차트·현재가 영구 실패).
  if (requested === 'USDT' || requested === 'USDC') requested = 'BTCUSDT';
  if (requested && !/(USDT|USDC)$/.test(requested)) requested = `${requested}USDT`;
  try {
    // 주의: 비트겟 /market/tickers 는 symbol 필터를 무시하고 다른 종목(BTCUSDT)을 돌려준다.
    // (실측: ?symbol=FIGHTUSDT → BTCUSDT 44,250 응답 → 화면 현재가가 100만 배 틀림)
    // 단일 종목은 /market/ticker 를 쓰고, 응답 심볼이 요청과 다르면 그 값을 쓰지 않는다.
    const tickerUrl = requested
      ? `${BITGET_BASE}/api/v2/mix/market/ticker?productType=${BITGET_PRODUCT_TYPE}&symbol=${encodeURIComponent(requested)}`
      : `${BITGET_BASE}/api/v2/mix/market/tickers?productType=${BITGET_PRODUCT_TYPE}`;
    const loaded = await marketLastGood.load(`crypto:futures:tickers:v2:${requested || 'ALL'}`, 5_000, () => fetchJson<any>(tickerUrl));
    const payload = loaded.value;
    if (String(payload?.code ?? '') !== '00000' || !Array.isArray(payload?.data)) throw new Error(`BITGET_${String(payload?.code ?? 'INVALID')}`);
    const rawRows = requested
      ? payload.data.filter((item: any) => String(item?.symbol ?? '').toUpperCase() === requested)
      : payload.data;
    const tickers = rawRows.map((item: any) => {
      const changeRate24h = finite(item.change24h);
      const changePercent24h =
        changeRate24h == null ? null : changeRate24h * 100;
      const fundingRate = finite(item.fundingRate);

      return {
        symbol: String(item.symbol ?? ''),
        price: finite(item.lastPr),
        markPrice: finite(item.markPrice),
        indexPrice: finite(item.indexPrice),
        changeRate24h,
        changePercent24h,
        // 기존 코인 화면과 신규 롱·숏 워크스페이스가 모두 사용할 수 있는 별칭.
        changePercent: changePercent24h,
        high24h: finite(item.high24h),
        low24h: finite(item.low24h),
        volume24h: finite(item.baseVolume),
        tradingValue24h: finite(item.usdtVolume),
        fundingRate,
        fundingRatePercent: fundingRate == null ? null : fundingRate * 100,
        openInterest: finite(item.holdingAmount),
        bidPrice: finite(item.bidPr),
        askPrice: finite(item.askPr),
        timestamp: finite(item.ts),
      };
    });
    if (requested && tickers.length === 0) throw new Error(`BITGET_SYMBOL_NOT_FOUND:${requested}`);
    const now = new Date().toISOString();
    return res.json({
      ok: true,
      provider: 'bitget',
      fetchedAt: now,
      exchange: 'BITGET',
      productType: BITGET_PRODUCT_TYPE,
      tickers,
      count: tickers.length,
      stale: loaded.stale,
      cachedAt: loaded.cachedAt,
      updatedAt: now,
    });
  } catch (error) {
    console.error('bitget tickers error:', error);
    return res.status(502).json({ ok: false, provider: 'bitget', exchange: 'BITGET', productType: BITGET_PRODUCT_TYPE, tickers: [], count: 0, error: 'BITGET_TICKERS_UNAVAILABLE', message: '비트겟 선물 시세 조회에 실패했습니다.' });
  }
});

router.get('/crypto/futures/candles', async (req, res) => {
  // BTC-USDT·BTC_USDT 같은 표기가 와도 비트겟 심볼(BTCUSDT)로 정규화한다.
  // BTC 처럼 USDT 접미사가 없으면 비트겟이 HTTP 400 으로 거부해 차트가 빈다.
  let symbol = safeSymbol(req.query.symbol || 'BTCUSDT').replace(/[-_/]/g, '') || 'BTCUSDT';
  if (symbol === 'USDT' || symbol === 'USDC') symbol = 'BTCUSDT';
  if (!/(USDT|USDC)$/.test(symbol)) symbol = `${symbol}USDT`;
  const allowed = new Set(['1m', '3m', '5m', '15m', '30m', '1H', '4H', '6H', '12H', '1D', '1W', '1M']);
  const rawGranularity = String(req.query.granularity ?? '15m');
  const granularity = allowed.has(rawGranularity) ? rawGranularity : '15m';
  const limit = Math.max(1, Math.min(1500, Number(req.query.limit ?? 200) || 200));
  try {
    const loaded = await loadBitgetFuturesCandlePayload({ symbol, granularity, limit });
    return res.json({ ...loaded.payload, stale: loaded.stale, cachedAt: loaded.cachedAt });
  } catch (error) {
    console.error(`bitget candles error (symbol=${symbol} granularity=${granularity} limit=${limit}):`, error instanceof Error ? error.message : error);
    return res.status(502).json({
      ok: false,
      provider: 'bitget',
      exchange: 'BITGET',
      productType: BITGET_PRODUCT_TYPE,
      candles: [],
      count: 0,
      error: 'BITGET_CANDLES_UNAVAILABLE',
      message: '비트겟 선물 캔들 조회에 실패했습니다.',
      // 응답을 받지 못했으므로 count 는 null 이다(0건과 구분).
      dataState: providerFailureOutcome({ provider: 'bitget', code: 'BITGET_CANDLES_UNAVAILABLE', message: '비트겟 선물 캔들 조회에 실패했습니다.', requestedCount: limit, timeframe: granularity }),
    });
  }
});

// 개인 계좌/포지션 조회는 회원 인증 필수 (서버 측 키로 조회되는 민감 정보).
router.get('/crypto/spot/accounts', requireMember, async (_req, res) => {
  const accessKey = String(process.env.UPBIT_ACCESS_KEY ?? '').trim();
  const secretKey = String(process.env.UPBIT_SECRET_KEY ?? '').trim();
  if (!accessKey || !secretKey) return res.status(503).json({ exchange: 'UPBIT', configured: false, accounts: [], error: 'UPBIT_PRIVATE_KEYS_NOT_CONFIGURED' });
  try {
    const token = createUpbitToken(accessKey, secretKey);
    const rows = await fetchJsonWithHeaders<any[]>(`${UPBIT_BASE}/v1/accounts`, { Authorization: `Bearer ${token}` });
    const accounts = rows.map((row) => ({
      currency: String(row.currency ?? ''),
      balance: finite(row.balance),
      locked: finite(row.locked),
      averageBuyPrice: finite(row.avg_buy_price),
      averageBuyPriceModified: Boolean(row.avg_buy_price_modified),
      unitCurrency: String(row.unit_currency ?? 'KRW'),
    }));
    return res.json({ exchange: 'UPBIT', configured: true, accounts, count: accounts.length, updatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('upbit accounts error:', error instanceof Error ? error.message : error);
    return res.status(502).json({ exchange: 'UPBIT', configured: true, accounts: [], error: 'UPBIT_ACCOUNTS_UNAVAILABLE' });
  }
});

router.get('/crypto/futures/account', requireMember, async (_req, res) => {
  const path = '/api/v2/mix/account/accounts';
  const query = `productType=${BITGET_PRODUCT_TYPE}`;
  try {
    const payload = await fetchJsonWithHeaders<any>(`${BITGET_BASE}${path}?${query}`, bitgetHeaders('GET', path, query));
    if (String(payload?.code ?? '') !== '00000' || !Array.isArray(payload?.data)) throw new Error(`BITGET_${String(payload?.code ?? 'INVALID')}`);
    const accounts = payload.data.map((row: any) => ({
      marginCoin: String(row.marginCoin ?? ''),
      available: finite(row.available),
      locked: finite(row.locked),
      accountEquity: finite(row.accountEquity),
      unrealizedPL: finite(row.unrealizedPL),
      crossedMaxAvailable: finite(row.crossedMaxAvailable),
      isolatedMaxAvailable: finite(row.isolatedMaxAvailable),
    }));
    return res.json({ ok: true, provider: 'bitget', exchange: 'BITGET', productType: BITGET_PRODUCT_TYPE, configured: true, accounts, count: accounts.length, updatedAt: new Date().toISOString() });
  } catch (error) {
    const notConfigured = error instanceof Error && error.message === 'BITGET_PRIVATE_KEYS_NOT_CONFIGURED';
    console.error('bitget account error:', error instanceof Error ? error.message : error);
    return res.status(notConfigured ? 503 : 502).json({ exchange: 'BITGET', configured: !notConfigured, accounts: [], error: notConfigured ? 'BITGET_PRIVATE_KEYS_NOT_CONFIGURED' : 'BITGET_ACCOUNT_UNAVAILABLE', message: notConfigured ? '비트겟 API Key·Secret·Passphrase 설정이 필요합니다.' : '비트겟 선물 계좌 조회에 실패했습니다.' });
  }
});

router.get('/crypto/futures/positions', requireMember, async (_req, res) => {
  const path = '/api/v2/mix/position/all-position';
  const query = `productType=${BITGET_PRODUCT_TYPE}&marginCoin=USDT`;
  try {
    const payload = await fetchJsonWithHeaders<any>(`${BITGET_BASE}${path}?${query}`, bitgetHeaders('GET', path, query));
    if (String(payload?.code ?? '') !== '00000' || !Array.isArray(payload?.data)) throw new Error(`BITGET_${String(payload?.code ?? 'INVALID')}`);
    const positions = payload.data
      .map((row: any) => ({
        symbol: String(row.symbol ?? ''),
        holdSide: String(row.holdSide ?? ''),
        total: finite(row.total),
        available: finite(row.available),
        openPriceAvg: finite(row.openPriceAvg),
        markPrice: finite(row.markPrice),
        unrealizedPL: finite(row.unrealizedPL),
        liquidationPrice: finite(row.liquidationPrice),
        leverage: finite(row.leverage),
        marginMode: String(row.marginMode ?? ''),
        marginSize: finite(row.marginSize),
        breakEvenPrice: finite(row.breakEvenPrice),
      }))
      .filter((row: any) => Number(row.total ?? 0) !== 0);
    return res.json({ ok: true, provider: 'bitget', exchange: 'BITGET', productType: BITGET_PRODUCT_TYPE, configured: true, positions, count: positions.length, updatedAt: new Date().toISOString() });
  } catch (error) {
    const notConfigured = error instanceof Error && error.message === 'BITGET_PRIVATE_KEYS_NOT_CONFIGURED';
    console.error('bitget positions error:', error instanceof Error ? error.message : error);
    return res.status(notConfigured ? 503 : 502).json({ exchange: 'BITGET', configured: !notConfigured, positions: [], error: notConfigured ? 'BITGET_PRIVATE_KEYS_NOT_CONFIGURED' : 'BITGET_POSITIONS_UNAVAILABLE', message: notConfigured ? '비트겟 API Key·Secret·Passphrase 설정이 필요합니다.' : '비트겟 선물 포지션 조회에 실패했습니다.' });
  }
});

// 코인 관련 소식 — 공시 제공처가 없는 코인용(뉴스 검색 + 공개 소셜 피드).
// 응답 항목은 모두 원문 링크·발행시각이 있는 실제 자료만 돌려준다.
router.get('/crypto/:symbol/news', async (req, res) => {
  const rawSymbol = String(req.params.symbol ?? '').trim();
  if (!rawSymbol) {
    return res.status(400).json({ ok: false, error: 'CRYPTO_SYMBOL_REQUIRED', items: [] });
  }
  try {
    const result = await getCryptoCommunityUpdates(rawSymbol);
    return res.json(result);
  } catch (error) {
    return res.status(503).json({
      ok: false,
      error: 'CRYPTO_NEWS_UNAVAILABLE',
      message: error instanceof Error ? error.message : 'unknown',
      items: [],
    });
  }
});

router.use(cryptoAutoRouter);

export default router;
