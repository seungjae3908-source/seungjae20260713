import type { CatalogEntry } from '../data/catalog';
import type { Candle, Quote } from '../sample/types';

type NaverPollItem = {
  cd?: string;
  nm?: string;
  nv?: number | string;
  cv?: number | string;
  cr?: number | string;
  aq?: number | string;
  aa?: number | string;
  hv?: number | string;
  lv?: number | string;
  ov?: number | string;
  pcv?: number | string;
  updatedAt?: string;
};

type NaverChartItem = {
  localDate?: string;
  closePrice?: number | string;
  openPrice?: number | string;
  highPrice?: number | string;
  lowPrice?: number | string;
  accumulatedTradingVolume?: number | string;
};

const NAVER_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

function cleanTicker(value: unknown) {
  return String(value ?? '').trim().toUpperCase();
}

function normalizeKrCode(value: string) {
  // KRX 단축코드는 6자리 숫자 외에 우선주/전환주 등 4자리+영문+숫자(00104K)도 있다.
  return value.trim().toUpperCase().replace(/[^0-9A-Z]/g, '');
}

function safeNumber(value: unknown, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[,\s%원]/g, ''));

    if (Number.isFinite(parsed)) return parsed;
  }

  return fallback;
}

function isKrTicker(ticker: string) {
  // KRX 단축코드: 6자리 숫자 또는 4자리 숫자로 시작하는 6자 영숫자(예: 00104K, 0099X0, 37550L).
  return /^\d{4}[0-9A-Z]{2}$/.test(ticker);
}

function getTickerFromEntry(entryOrTicker: CatalogEntry | string) {
  if (typeof entryOrTicker === 'string') return cleanTicker(entryOrTicker);

  return cleanTicker((entryOrTicker as any).ticker);
}

function getNameFromEntry(entryOrTicker: CatalogEntry | string, fallback: string) {
  if (typeof entryOrTicker === 'string') return fallback;

  return String((entryOrTicker as any).name ?? fallback);
}

function providerTimestampToIso(value: unknown) {
  const raw = String(value ?? '').trim();
  let timestampMs = Number.NaN;

  if (/^\d{14}$/.test(raw)) {
    const yyyy = raw.slice(0, 4);
    const mm = raw.slice(4, 6);
    const dd = raw.slice(6, 8);
    const hh = raw.slice(8, 10);
    const min = raw.slice(10, 12);
    const ss = raw.slice(12, 14);
    timestampMs = Date.parse(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+09:00`);
  } else if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    timestampMs = Date.parse(raw);
  }

  if (
    !Number.isFinite(timestampMs)
    || timestampMs <= 0
    || timestampMs > Date.now() + NAVER_MAX_FUTURE_SKEW_MS
  ) {
    throw new Error('NAVER_PROVIDER_TIMESTAMP_INVALID');
  }

  return new Date(timestampMs).toISOString();
}

function dateToIso(localDate: string) {
  if (!/^\d{8}$/.test(localDate)) {
    throw new Error('NAVER_CANDLE_DATE_INVALID');
  }

  const yyyy = Number(localDate.slice(0, 4));
  const mm = Number(localDate.slice(4, 6));
  const dd = Number(localDate.slice(6, 8));
  const maxDay = mm >= 1 && mm <= 12
    ? new Date(Date.UTC(yyyy, mm, 0)).getUTCDate()
    : 0;

  if (yyyy < 2000 || mm < 1 || mm > 12 || dd < 1 || dd > maxDay) {
    throw new Error('NAVER_CANDLE_DATE_INVALID');
  }

  const month = String(mm).padStart(2, '0');
  const day = String(dd).padStart(2, '0');
  const parsed = Date.parse(`${yyyy}-${month}-${day}T00:00:00+09:00`);

  if (!Number.isFinite(parsed)) {
    throw new Error('NAVER_CANDLE_DATE_INVALID');
  }

  return new Date(parsed).toISOString();
}

// Naver 요청에 상한이 없으면 닫힌 keep-alive 소켓에서 fetch 가 영구히 멈춘다.
// 그러면 시세 목록 작업 풀의 물리 동시성 슬롯(providerCapacity)이 영원히 점유되어
// 국내 시세 목록 전체가 CAPACITY_EXHAUSTED 로 막힌다(실측 12/15 /api/market/movers?market=KR
// 503: 25분간 6슬롯 고착 → 249/250 거부). 응답 본문까지 포함해 상한을 건다.
export const NAVER_HTTP_TIMEOUT_MS = 5_000;
// 시세 목록 항목 예산(6초) 안에서 실패 후 Yahoo 폴백까지 끝나도록 짧게 끊는다.
export const NAVER_QUOTE_ATTEMPT_TIMEOUT_MS = 2_000;
// 국내 시세는 polling API 가 쉼표 구분 다종목 응답을 지원한다(실측 250종목 218ms).
// 종목당 개별 요청(250요청 x ~400ms / 동시 6 = ~17초)은 목록 예산 6초를 못 맞춘다.
export const NAVER_BATCH_TIMEOUT_MS = 4_000;
export const NAVER_BATCH_CHUNK_SIZE = 250;

// AbortSignal.timeout()은 abort 이후에도 fetch/본문 읽기 프로미스가 정리되지 않는
// 사례가 있어(실측 12/18: Naver 지수 폴백이 끝나지 않아 /api/market/home 이 영구 대기),
// Yahoo·Supabase 와 같이 Promise.race 기반 하드 상한을 둔다.
async function runBoundedFetch<T>(
  url: string,
  timeoutMs: number,
  headers: Record<string, string>,
  read: (res: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const attempt = (async () => {
    const res = await fetch(url, { signal: controller.signal, headers });
    return await read(res);
  })();
  attempt.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('NAVER_FETCH_TIMEOUT');
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([attempt, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const NAVER_JSON_HEADERS = {
  accept: 'application/json,text/plain,*/*',
  'accept-language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  referer: 'https://finance.naver.com/',
};

async function fetchJson<T>(url: string, timeoutMs = NAVER_HTTP_TIMEOUT_MS): Promise<T> {
  return await runBoundedFetch<T>(url, timeoutMs, NAVER_JSON_HEADERS, async (res) => {
    if (!res.ok) {
      throw new Error(`NAVER_HTTP_${res.status}`);
    }
    return (await res.json()) as T;
  });
}

async function fetchText(url: string, timeoutMs = NAVER_HTTP_TIMEOUT_MS): Promise<string> {
  return await runBoundedFetch<string>(url, timeoutMs, {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
    referer: 'https://finance.naver.com/',
  }, async (res) => {
    if (!res.ok) {
      throw new Error(`NAVER_HTML_HTTP_${res.status}`);
    }
    return await res.text();
  });
}

function stripHtml(value: string) {
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseNumberNear(label: string, html: string) {
  const index = html.indexOf(label);

  if (index < 0) return 0;

  const sliced = html.slice(index, index + 1500);
  const match = sliced.match(/[-+]?\d[\d,]*(?:\.\d+)?%?/);

  return safeNumber(match?.[0]);
}

function parseByClass(className: string, html: string) {
  const regex = new RegExp(
    `<[^>]+class=["'][^"']*${className}[^"']*["'][^>]*>([\\s\\S]*?)<\\/[^>]+>`,
    'i',
  );

  const match = html.match(regex);

  if (!match?.[1]) return '';

  return stripHtml(match[1]);
}

function parseNameFromHtml(html: string, fallback: string) {
  const nameByWrap = html.match(/<div\s+class=["']wrap_company["'][\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>/i);

  if (nameByWrap?.[1]) {
    const parsed = stripHtml(nameByWrap[1]);

    if (parsed) return parsed;
  }

  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  if (title?.[1]) {
    const parsed = stripHtml(title[1])
      .replace(/: 네이버페이 증권.*/g, '')
      .replace(/종목분석.*/g, '')
      .trim();

    if (parsed) return parsed;
  }

  return fallback;
}

function parseNaverHtmlUpdatedAt(html: string) {
  const text = stripHtml(html);
  const match = text.match(
    /(20\d{2})년\s*(\d{1,2})월\s*(\d{1,2})일\s*(\d{1,2})시\s*(\d{1,2})분\s*기준/,
  );

  if (!match) {
    throw new Error('NAVER_PROVIDER_TIMESTAMP_INVALID');
  }

  const [, yyyy, month, day, hour, minute] = match;
  const mm = String(Number(month)).padStart(2, '0');
  const dd = String(Number(day)).padStart(2, '0');
  const hh = String(Number(hour)).padStart(2, '0');
  const min = String(Number(minute)).padStart(2, '0');

  return providerTimestampToIso(`${yyyy}-${mm}-${dd}T${hh}:${min}:00+09:00`);
}

function parseNaverHtmlQuote(code: string, html: string, fallbackName: string): Partial<Quote> {
  const noToday = parseByClass('no_today', html);
  const price = safeNumber(noToday) || parseNumberNear('현재가', html);

  const previousClose = parseNumberNear('전일', html) || parseNumberNear('전일가', html);
  const open = parseNumberNear('시가', html);
  const high = parseNumberNear('고가', html);
  const low = parseNumberNear('저가', html);
  const volume = parseNumberNear('거래량', html);
  const tradingValue = parseNumberNear('거래대금', html) * 1_000_000;

  let changeAmount = 0;
  let changePercent = 0;

  const rateMatch =
    html.match(/rate_info[\s\S]*?([-+]?\d+(?:\.\d+)?)\s*%/i) ??
    html.match(/전일대비[\s\S]*?([-+]?\d+(?:\.\d+)?)\s*%/i);

  if (rateMatch?.[1]) {
    changePercent = safeNumber(rateMatch[1]);
  }

  if (previousClose > 0 && price > 0) {
    changeAmount = price - previousClose;

    if (!changePercent) {
      changePercent = (changeAmount / previousClose) * 100;
    }
  }

  return {
    ticker: code,
    name: parseNameFromHtml(html, fallbackName),
    price,
    currentPrice: price,
    regularMarketPrice: price,
    close: price,
    previousClose: previousClose || price - changeAmount,
    prevClose: previousClose || price - changeAmount,
    change: changeAmount,
    changeAmount,
    changePercent,
    regularMarketChangePercent: changePercent,
    volume,
    tradingValue: tradingValue || price * volume,
    open,
    high,
    low,
    updatedAt: parseNaverHtmlUpdatedAt(html),
  } as Partial<Quote>;
}

function naverPollItemFromRaw(code: string, item: any): NaverPollItem | null {
  if (!item) return null;
  const updatedAt = providerTimestampToIso(item.localTradedAt);
  return {
    cd: code,
    nm: item.nm ?? item.stockName ?? item.name,
    // Raw 필드가 있으면 우선한다. accumulatedTradingValue("2조 7,162억") 같은
    // 한글 축약 문자열은 숫자 파서에서 0 이 되어 거래대금이 price*volume 로 대체된다.
    nv: item.nv ?? item.closePriceRaw ?? item.closePrice ?? item.nowPrice,
    cv: item.cv ?? item.compareToPreviousClosePriceRaw ?? item.compareToPreviousClosePrice ?? item.changePrice,
    cr: item.cr ?? item.fluctuationsRatioRaw ?? item.fluctuationsRatio ?? item.changeRate,
    aq: item.aq ?? item.accumulatedTradingVolumeRaw ?? item.accumulatedTradingVolume,
    aa: item.aa ?? item.accumulatedTradingValueRaw ?? item.accumulatedTradingValue,
    hv: item.hv ?? item.highPriceRaw ?? item.highPrice,
    lv: item.lv ?? item.lowPriceRaw ?? item.lowPrice,
    ov: item.ov ?? item.openPriceRaw ?? item.openPrice,
    pcv: item.pcv ?? item.previousClosePriceRaw ?? item.previousClosePrice,
    updatedAt,
  };
}

function quoteFromNaverPollItem(
  code: string,
  item: NaverPollItem,
  fallbackName: string,
): Partial<Quote> | null {
  const price = safeNumber(item.nv);

  if (!(price > 0)) return null;

  const changeAmount = safeNumber(item.cv);
  const changePercent = safeNumber(item.cr);
  const previousClose =
    safeNumber(item.pcv) || (changePercent === -100 ? price : price - changeAmount);
  const volume = safeNumber(item.aq);
  const tradingValue = safeNumber(item.aa) || price * volume;

  return {
    ticker: code,
    name: String(item.nm ?? fallbackName),
    price,
    currentPrice: price,
    regularMarketPrice: price,
    close: price,
    previousClose,
    prevClose: previousClose,
    change: changeAmount,
    changeAmount,
    changePercent,
    regularMarketChangePercent: changePercent,
    volume,
    tradingValue,
    open: safeNumber(item.ov),
    high: safeNumber(item.hv),
    low: safeNumber(item.lv),
    updatedAt: item.updatedAt,
  } as Partial<Quote>;
}

async function fetchNaverPoll(code: string): Promise<NaverPollItem | null> {
  const cleanCode = normalizeKrCode(code);

  if (!isKrTicker(cleanCode)) return null;

  const urls = [
    `https://polling.finance.naver.com/api/realtime/domestic/stock/${cleanCode}`,
    `https://api.stock.naver.com/stock/${cleanCode}/basic`,
  ];

  for (const url of urls) {
    try {
      const data = await fetchJson<any>(url, NAVER_QUOTE_ATTEMPT_TIMEOUT_MS);

      const item =
        data?.datas?.[0] ??
        data?.areas?.[0]?.datas?.[0] ??
        data?.result?.areas?.[0]?.datas?.[0] ??
        data?.result?.datas?.[0] ??
        data;

      if (!item) continue;

      return naverPollItemFromRaw(cleanCode, item);
    } catch {
      // try next provider shape before the HTML fallback
    }
  }

  return null;
}

// 배치로 받은 시세를 짧게 재사용한다(스캐너가 10종목 시세를 1회 배치로 받은 뒤
// 종목별 getQuote 가 같은 값을 다시 요청하지 않도록). 신선도 표기는 응답의 시각을 그대로 쓴다.
const NAVER_QUOTE_CACHE_TTL_MS = 10_000;
const naverQuoteCache = new Map<string, { at: number; quote: Partial<Quote> }>();

export function clearNaverQuoteCacheForTest(): void {
  naverQuoteCache.clear();
}

// 다종목 배치 시세. 실패한 청크는 비워 두고 호출자가 개별 조회로 폴백한다.
export async function getQuotesBatch(
  entries: ReadonlyArray<CatalogEntry | string>,
): Promise<Map<string, Partial<Quote>>> {
  const codes = [...new Set(
    entries.map((entry) => normalizeKrCode(getTickerFromEntry(entry))).filter(isKrTicker),
  )];
  const quotes = new Map<string, Partial<Quote>>();

  const chunks: string[][] = [];
  for (let offset = 0; offset < codes.length; offset += NAVER_BATCH_CHUNK_SIZE) {
    chunks.push(codes.slice(offset, offset + NAVER_BATCH_CHUNK_SIZE));
  }

  const fetchChunk = async (chunk: string[]): Promise<any[]> => {
    // 청크 실패는 1회만 짧게 재시도한다. 여기서 비면 호출자가 종목별 개별 조회로
    // 폴백해 250요청(~17초)이 되어 목록 예산을 다시 넘기기 때문이다.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const data = await fetchJson<any>(
          `https://polling.finance.naver.com/api/realtime/domestic/stock/${chunk.join(',')}`,
          NAVER_BATCH_TIMEOUT_MS,
        );
        const datas = Array.isArray(data?.datas) ? data.datas : [];
        if (datas.length > 0) return datas;
      } catch {
        // 다음 시도로 넘어간다.
      }
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return [];
  };

  // 청크는 병렬로 보낸다(순차로 재시도하면 느린 응답에서 수십 초가 누적된다).
  const chunkResults = await Promise.all(chunks.map((chunk) => fetchChunk(chunk)));

  for (const datas of chunkResults) {
    for (const raw of datas) {
      const code = normalizeKrCode(raw?.itemCode ?? raw?.cd ?? '');

      if (!isKrTicker(code)) continue;

      try {
        const item = naverPollItemFromRaw(code, raw);
        if (!item) continue;
        const quote = quoteFromNaverPollItem(code, item, code);
        if (quote) {
          quotes.set(code, quote);
          naverQuoteCache.set(code, { at: Date.now(), quote });
        }
      } catch {
        // 항목 시각/필드 오류는 그 종목만 개별 조회로 넘긴다.
      }
    }
  }

  return quotes;
}

export async function getQuote(
  entryOrTicker: CatalogEntry | string,
): Promise<Partial<Quote>> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const code = normalizeKrCode(ticker);
  const fallbackName = getNameFromEntry(entryOrTicker, code);

  if (!isKrTicker(code)) {
    throw new Error(`NAVER_ONLY_SUPPORTS_KR_TICKER:${ticker}`);
  }

  const cached = naverQuoteCache.get(code);
  if (cached && Date.now() - cached.at < NAVER_QUOTE_CACHE_TTL_MS) return cached.quote;

  const item = await fetchNaverPoll(code);

  if (item) {
    const quoted = quoteFromNaverPollItem(code, item, fallbackName);

    if (quoted) return quoted;
  }

  const html = await fetchText(
    `https://finance.naver.com/item/main.naver?code=${code}`, NAVER_QUOTE_ATTEMPT_TIMEOUT_MS,
  );
  const parsed = parseNaverHtmlQuote(code, html, fallbackName);

  if (!safeNumber((parsed as any).price)) {
    throw new Error(`NAVER_PRICE_PARSE_FAILED:${code}`);
  }

  return parsed;
}

export const quote = getQuote;

export async function getCandles(
  entryOrTicker: CatalogEntry | string,
): Promise<Candle[]> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const code = normalizeKrCode(ticker);

  if (!isKrTicker(code)) {
    throw new Error(`NAVER_ONLY_SUPPORTS_KR_TICKER:${ticker}`);
  }

  const now = new Date();
  const endDate = now.toISOString().slice(0, 10).replace(/-/g, '');
  const start = new Date(now);
  start.setDate(start.getDate() - 180);
  const startDate = start.toISOString().slice(0, 10).replace(/-/g, '');

  const url = `https://api.stock.naver.com/chart/domestic/item/${code}/day?startDateTime=${startDate}&endDateTime=${endDate}`;

  const data = await fetchJson<any>(url);
  const rows: NaverChartItem[] = Array.isArray(data) ? data : data?.data ?? [];

  return rows
    .map((row) => {
      const time = dateToIso(String(row.localDate ?? ''));

      return {
        time,
        open: safeNumber(row.openPrice),
        high: safeNumber(row.highPrice),
        low: safeNumber(row.lowPrice),
        close: safeNumber(row.closePrice),
        volume: safeNumber(row.accumulatedTradingVolume),
      } as Candle;
    })
    .filter((candle) => candle.close > 0);
}

export const candles = getCandles;

export async function getCompanyProfile(
  entryOrTicker: CatalogEntry | string,
): Promise<any> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const code = normalizeKrCode(ticker);
  const name = getNameFromEntry(entryOrTicker, code);

  return {
    ticker: code,
    name,
    market: 'KR',
    currency: 'KRW',
    description: `${name} 기업 정보입니다.`,
    sector: '',
    industry: '',
    website: '',
  };
}

export const companyProfile = getCompanyProfile;
export interface NaverRatios {
  eps: number;
  per: number;
  pbr: number;
  bps: number;
}

export async function getRatios(
  entryOrTicker: CatalogEntry | string,
): Promise<NaverRatios> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const code = normalizeKrCode(ticker);

  if (!isKrTicker(code)) {
    throw new Error(`NAVER_ONLY_SUPPORTS_KR_TICKER:${ticker}`);
  }

  const html = await fetchText(`https://finance.naver.com/item/main.naver?code=${code}`);
  const eps = parseNumberNear('EPS', html);
  const per = parseNumberNear('PER', html);
  const pbr = parseNumberNear('PBR', html);
  const bps = parseNumberNear('BPS', html);

  if (![eps, per, pbr, bps].some((value) => Number.isFinite(value) && value !== 0)) {
    throw new Error(`NAVER_RATIO_PARSE_FAILED:${code}`);
  }

  return { eps, per, pbr, bps };
}
/**
 * 국내 지수(코스피·코스닥) 현재값. Yahoo 지수 차트가 429로 거절될 때의 대체 공급자다.
 * polling API 는 장 마감 후에도 그날 종가와 등락률을 그대로 준다(CLOSE 상태).
 */
export type NaverIndexQuote = {
  name: string;
  price: number;
  changeAmount: number;
  changePercent: number;
  updatedAt: string;
  marketStatus: string;
};

export async function getIndexQuote(indexCode: string): Promise<NaverIndexQuote> {
  const code = String(indexCode ?? '').trim().toUpperCase();
  if (code !== 'KOSPI' && code !== 'KOSDAQ') {
    throw new Error(`NAVER_INDEX_UNSUPPORTED:${code}`);
  }
  const data = await fetchJson<any>(
    `https://polling.finance.naver.com/api/realtime/domestic/index/${code}`,
    NAVER_QUOTE_ATTEMPT_TIMEOUT_MS,
  );
  const item = data?.datas?.[0];
  if (!item) throw new Error(`NAVER_INDEX_EMPTY:${code}`);
  const price = safeNumber(item.closePrice);
  if (!(price > 0)) throw new Error(`NAVER_INDEX_NO_PRICE:${code}`);
  return {
    name: String(item.stockName ?? code),
    price,
    changeAmount: safeNumber(item.compareToPreviousClosePrice),
    changePercent: safeNumber(item.fluctuationsRatio),
    updatedAt: String(item.localTradedAt ?? new Date().toISOString()),
    marketStatus: String(item.marketStatus ?? ''),
  };
}

/**
 * 국내주식 분봉(1분 원천) → 요청 시간봉으로 합산. 키움 차트와 Yahoo 가 모두 실패할 때의 3차 폴백.
 * 분봉 API 는 최근 며칠(최대 약 1개월)만 제공하므로 지표용으로는 짧다. 값이 없으면 던진다.
 */
export async function getIntradayCandles(
  entryOrTicker: CatalogEntry | string,
  timeframe: string,
): Promise<Candle[]> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const code = normalizeKrCode(ticker);
  if (!isKrTicker(code)) throw new Error(`NAVER_ONLY_SUPPORTS_KR_TICKER:${ticker}`);
  const minutes = ({ '1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '60m': 60, '1H': 60 } as Record<string, number>)[String(timeframe ?? '')];
  if (!minutes) throw new Error(`NAVER_INTRADAY_UNSUPPORTED_TIMEFRAME:${timeframe}`);
  const now = new Date();
  const fmt = (d: Date) =>
    `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  const start = new Date(now.getTime() - 6 * 24 * 3600_000);
  const url = `https://api.stock.naver.com/chart/domestic/item/${code}/minute?startTime=${fmt(start)}&endTime=${fmt(now)}`;
  const data = await fetchJson<any>(url);
  const rows: any[] = Array.isArray(data) ? data : data?.data ?? [];
  const minuteCandles: Candle[] = rows
    .map((row) => {
      const raw = String(row.localDateTime ?? '');
      if (!/^\d{14}$/.test(raw)) return null;
      const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(8, 10)}:${raw.slice(10, 12)}:00+09:00`;
      return {
        time: new Date(iso).toISOString(),
        open: safeNumber(row.openPrice),
        high: safeNumber(row.highPrice),
        low: safeNumber(row.lowPrice),
        close: safeNumber(row.currentPrice),
        volume: safeNumber(row.accumulatedTradingVolume),
      } as Candle;
    })
    .filter((row): row is Candle => row !== null && row.close > 0)
    .sort((a, b) => String(a.time).localeCompare(String(b.time)));
  if (!minuteCandles.length) throw new Error(`NAVER_INTRADAY_EMPTY:${code}`);
  const { aggregateMinuteCandles } = await import('./cnbc');
  return aggregateMinuteCandles(minuteCandles, minutes);
}
