/**
 * CNBC 공개 시세/차트 대체 공급자 (미국주식 · 미국 지수).
 *
 * Yahoo 공개 차트 API 가 같은 IP 에서 429(Too Many Requests)를 반환하면
 * 미국주식 시세·캔들·지수가 통째로 비어 화면에 503 이 뜬다(실측 2026-12-18).
 * 이 모듈은 그때만 쓰는 2차 공급자다. Yahoo 가 정상이면 호출되지 않는다.
 *
 * - 시세: quote.cnbc.com restQuote (last/change/change_pct/open/high/low/이전 종가/거래량)
 * - 차트: ts-api.cnbc.com charts/1D.json → 최근 5거래일 1분봉(약 2,100봉)
 *         charts/6M.json → 약 750 일봉
 * 값이 없으면 0 이나 지어낸 값으로 채우지 않고 예외를 던진다(호출자가 다른 공급자로 폴백).
 */
import type { CatalogEntry } from '../data/catalog';
import type { Candle, Quote } from '../sample/types';

type CnbcQuoteRow = Record<string, unknown>;
type CnbcBar = {
  open?: string;
  high?: string;
  low?: string;
  close?: string;
  volume?: number;
  tradeTime?: string;
  tradeTimeinMills?: number;
};
type CnbcChartPayload = {
  status?: string;
  statusMessage?: string;
  barData?: { priceBars?: CnbcBar[]; symbol?: string };
};

const QUOTE_URL = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol';
const CHART_URL = 'https://ts-api.cnbc.com/harmony/app/charts';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const TIMEOUT_MS = Math.max(1_000, Number(process.env.CNBC_TIMEOUT_MS || 6_000));

const INDEX_SYMBOL_MAP: Record<string, string> = {
  '^IXIC': '.IXIC',
  '^DJI': '.DJI',
  '^GSPC': '.SPX',
  '^RUT': '.RUT',
  '.IXIC': '.IXIC',
  '.DJI': '.DJI',
  '.SPX': '.SPX',
  '.RUT': '.RUT',
};

export function cnbcSymbol(entryOrTicker: CatalogEntry | string): string {
  const raw =
    typeof entryOrTicker === 'string'
      ? entryOrTicker
      : String((entryOrTicker as any).ticker ?? '');
  const ticker = raw.trim().toUpperCase();
  if (!ticker) throw new Error('CNBC_EMPTY_SYMBOL');
  if (INDEX_SYMBOL_MAP[ticker]) return INDEX_SYMBOL_MAP[ticker];
  if (/^[A-Z0-9.^=\-]{1,15}$/.test(ticker)) return ticker.replace(/\./g, '-');
  throw new Error(`CNBC_UNSUPPORTED_SYMBOL:${ticker}`);
}

function cleanNumber(value: unknown): number {
  const cleaned = String(value ?? '').replace(/[$,%+\s]/g, '');
  if (!cleaned || cleaned === '--' || cleaned === 'N/A') return 0;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function fetchJson<T>(url: string): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = (async () => {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { accept: 'application/json,text/plain,*/*', 'user-agent': UA },
    });
    if (!res.ok) throw new Error(`CNBC_HTTP_${res.status}`);
    return (await res.json()) as T;
  })();
  attempt.catch(() => undefined);
  // abort 신호만으로는 본문 읽기 프로미스가 정리되지 않을 수 있어 race 가드도 둔다.
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('CNBC_TIMEOUT');
      controller.abort(error);
      reject(error);
    }, TIMEOUT_MS);
  });
  try {
    return await Promise.race([attempt, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type CnbcIndexQuote = {
  price: number;
  changeAmount: number;
  changePercent: number;
  updatedAt: string;
};

async function fetchCnbcQuoteRow(symbol: string): Promise<CnbcQuoteRow> {
  const url = `${QUOTE_URL}?symbols=${encodeURIComponent(symbol)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`;
  const payload = await fetchJson<any>(url);
  const rows = payload?.FormattedQuoteResult?.FormattedQuote;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || String(row.code ?? '0') !== '0') throw new Error(`CNBC_QUOTE_EMPTY:${symbol}`);
  if (cleanNumber(row.last) <= 0) throw new Error(`CNBC_QUOTE_NO_LAST:${symbol}`);
  return row as CnbcQuoteRow;
}

function quoteUpdatedAt(row: CnbcQuoteRow): string {
  const raw = String(row.last_time ?? '').trim();
  const parsed = raw ? new Date(raw) : new Date(NaN);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
}

export async function getIndexQuote(symbol: string): Promise<CnbcIndexQuote> {
  const row = await fetchCnbcQuoteRow(cnbcSymbol(symbol));
  return {
    price: cleanNumber(row.last),
    changeAmount: cleanNumber(row.change),
    changePercent: cleanNumber(row.change_pct),
    updatedAt: quoteUpdatedAt(row),
  };
}

export async function getQuote(entryOrTicker: CatalogEntry | string): Promise<Partial<Quote>> {
  const symbol = cnbcSymbol(entryOrTicker);
  const row = await fetchCnbcQuoteRow(symbol);
  const price = cleanNumber(row.last);
  const volume = cleanNumber(row.volume);
  const name =
    String(row.shortName ?? row.name ?? '').trim() ||
    (typeof entryOrTicker === 'string' ? symbol : String((entryOrTicker as any).name ?? symbol));
  return {
    name,
    price,
    changeAmount: cleanNumber(row.change),
    changePercent: cleanNumber(row.change_pct),
    volume,
    tradingValue: price * volume,
    marketCap: 0,
    week52High: cleanNumber(row.yrhiprice),
    week52Low: cleanNumber(row.yrloprice),
    open: cleanNumber(row.open),
    high: cleanNumber(row.high),
    low: cleanNumber(row.low),
    previousClose: cleanNumber(row.previous_day_closing),
    updatedAt: quoteUpdatedAt(row),
  } as Partial<Quote>;
}

async function fetchBars(symbol: string, range: '1D' | '6M'): Promise<Candle[]> {
  const url = `${CHART_URL}/${range}.json?symbol=${encodeURIComponent(symbol)}`;
  const payload = await fetchJson<CnbcChartPayload>(url);
  const bars = payload?.barData?.priceBars;
  if (!Array.isArray(bars) || bars.length === 0) {
    throw new Error(`CNBC_CHART_EMPTY:${symbol}:${payload?.statusMessage ?? ''}`);
  }
  const rows = bars
    .map((bar) => {
      const ms = Number(bar.tradeTimeinMills);
      const close = cleanNumber(bar.close);
      if (!Number.isFinite(ms) || ms <= 0 || close <= 0) return null;
      return {
        time: new Date(ms).toISOString(),
        open: cleanNumber(bar.open),
        high: cleanNumber(bar.high),
        low: cleanNumber(bar.low),
        close,
        volume: Number.isFinite(Number(bar.volume)) ? Number(bar.volume) : 0,
      } as Candle;
    })
    .filter((row): row is Candle => row !== null)
    .sort((a, b) => String(a.time).localeCompare(String(b.time)));
  if (rows.length === 0) throw new Error(`CNBC_CHART_NO_VALID_BARS:${symbol}:${range}`);
  return rows;
}

/** 1분봉을 N분봉으로 합친다. 60분봉은 미국 정규장 시작(09:30 ET = xx:30 UTC)에 맞춘다. */
export function aggregateMinuteCandles(rows: Candle[], minutes: number): Candle[] {
  if (minutes <= 1) return rows;
  const sizeMs = minutes * 60_000;
  // 60분 이상은 정규장 시작(xx:30 UTC)에 맞춰 경계를 30분 당긴다.
  const offsetMs = minutes >= 60 ? 30 * 60_000 : 0;
  const buckets = new Map<number, Candle>();
  for (const row of rows) {
    const ms = new Date(String(row.time)).getTime();
    if (!Number.isFinite(ms)) continue;
    const bucket = Math.floor((ms - offsetMs) / sizeMs) * sizeMs + offsetMs;
    const cur = buckets.get(bucket);
    if (!cur) {
      buckets.set(bucket, { ...row, time: new Date(bucket).toISOString() });
      continue;
    }
    cur.high = Math.max(cur.high, row.high);
    cur.low = Math.min(cur.low, row.low);
    cur.close = row.close;
    cur.volume += row.volume;
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, candle]) => candle);
}

const INTRADAY_MINUTES: Record<string, number> = {
  '1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '60m': 60, '1H': 60,
};

export async function getCandles(
  entryOrTicker: CatalogEntry | string,
  timeframe?: string,
): Promise<Candle[]> {
  const symbol = cnbcSymbol(entryOrTicker);
  const tf = String(timeframe ?? '1D');
  const minutes = INTRADAY_MINUTES[tf];
  if (minutes) {
    const minuteRows = await fetchBars(symbol, '1D');
    return aggregateMinuteCandles(minuteRows, minutes);
  }
  if (tf === '4H') throw new Error('CNBC_NO_4H_HISTORY');
  if (tf === '1W' || tf === '1M') {
    // 주/월봉은 CNBC 가 제공하지 않는다 → 폴백하지 않고 다음 공급자에게 맡긴다.
    throw new Error(`CNBC_NO_${tf}_CANDLES`);
  }
  return fetchBars(symbol, '6M');
}
