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

function onlyDigits(value: string) {
  return value.replace(/\D/g, '');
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
  return /^\d{6}$/.test(ticker);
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

async function fetchJson<T>(url: string, timeoutMs = NAVER_HTTP_TIMEOUT_MS): Promise<T> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/json,text/plain,*/*',
      'accept-language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      referer: 'https://finance.naver.com/',
    },
  });

  if (!res.ok) {
    throw new Error(`NAVER_HTTP_${res.status}`);
  }

  return (await res.json()) as T;
}

async function fetchText(url: string, timeoutMs = NAVER_HTTP_TIMEOUT_MS): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      referer: 'https://finance.naver.com/',
    },
  });

  if (!res.ok) {
    throw new Error(`NAVER_HTML_HTTP_${res.status}`);
  }

  return await res.text();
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

async function fetchNaverPoll(code: string): Promise<NaverPollItem | null> {
  const cleanCode = onlyDigits(code);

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

      const updatedAt = providerTimestampToIso(item.localTradedAt);

      return {
        cd: cleanCode,
        nm: item.nm ?? item.stockName ?? item.name,
        nv: item.nv ?? item.closePrice ?? item.nowPrice,
        cv: item.cv ?? item.compareToPreviousClosePrice ?? item.changePrice,
        cr: item.cr ?? item.fluctuationsRatio ?? item.changeRate,
        aq: item.aq ?? item.accumulatedTradingVolume,
        aa: item.aa ?? item.accumulatedTradingValue,
        hv: item.hv ?? item.highPrice,
        lv: item.lv ?? item.lowPrice,
        ov: item.ov ?? item.openPrice,
        pcv: item.pcv ?? item.previousClosePrice,
        updatedAt,
      };
    } catch {
      // try next provider shape before the HTML fallback
    }
  }

  return null;
}

export async function getQuote(
  entryOrTicker: CatalogEntry | string,
): Promise<Partial<Quote>> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const code = onlyDigits(ticker);
  const fallbackName = getNameFromEntry(entryOrTicker, code);

  if (!isKrTicker(code)) {
    throw new Error(`NAVER_ONLY_SUPPORTS_KR_TICKER:${ticker}`);
  }

  const item = await fetchNaverPoll(code);

  if (item) {
    const price = safeNumber(item.nv);

    if (price > 0) {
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
  const code = onlyDigits(ticker);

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
  const code = onlyDigits(ticker);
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
  const code = onlyDigits(ticker);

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