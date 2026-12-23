export type ChartCandleTimeframe =
  | '1m'
  | '3m'
  | '5m'
  | '15m'
  | '30m'
  | '1H'
  | '4H'
  | '1D'
  | '1W'
  | '1M'
  | '5D'
  | '20D';

export type NormalizedChartCandle = {
  time: number;
  sourceTime: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  isClosed: boolean;
  closeStateSource: 'provider' | 'sequence' | 'clock' | 'unknown';
};

export type ChartCandleDiscontinuity = {
  previousTime: number;
  nextTime: number;
  elapsedSeconds: number;
  expectedSeconds: number;
  estimatedMissingBars: number;
};

export type ChartCandleNormalizationResult = {
  candles: NormalizedChartCandle[];
  droppedRows: number;
  duplicateRows: number;
  futureRows: number;
  discontinuities: ChartCandleDiscontinuity[];
  warnings: string[];
};

type RawCandle = Record<string, unknown>;

export function chartTimeframeSeconds(timeframe: ChartCandleTimeframe): number {
  const seconds: Record<ChartCandleTimeframe, number> = {
    '1m': 60,
    '3m': 180,
    '5m': 300,
    '15m': 900,
    '30m': 1_800,
    '1H': 3_600,
    '4H': 14_400,
    '1D': 86_400,
    '1W': 604_800,
    '1M': 2_592_000,
    '5D': 432_000,
    '20D': 1_728_000,
  };
  return seconds[timeframe];
}

function finite(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const normalized = value
    .replace(/,/g, '')
    .replace(/%/g, '')
    .replace(/[₩$원배]/g, '')
    .trim();
  if (!normalized) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCompactDate(value: string): number | null {
  const digits = value.replace(/\D/g, '');
  if (![8, 10, 12, 14].includes(digits.length)) return null;
  const year = Number(digits.slice(0, 4));
  const month = Number(digits.slice(4, 6)) - 1;
  const day = Number(digits.slice(6, 8));
  const hour = digits.length >= 10 ? Number(digits.slice(8, 10)) : 0;
  const minute = digits.length >= 12 ? Number(digits.slice(10, 12)) : 0;
  const second = digits.length >= 14 ? Number(digits.slice(12, 14)) : 0;
  const timestamp = Date.UTC(year, month, day, hour, minute, second);
  if (!Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  // Compact clock times come from Korean providers (Kiwoom) in KST. Read them
  // as +09:00 so they land on the same instant as Yahoo/Toss epoch candles,
  // as the server scanner already does. Date-only values stay at UTC midnight
  // so the bar keeps its calendar day.
  const offsetSeconds = digits.length > 8 ? KST_OFFSET_SECONDS : 0;
  return Math.floor(timestamp / 1_000) - offsetSeconds;
}

const KST_OFFSET_SECONDS = 9 * 60 * 60;

const CHART_MARKET_TIME_ZONES: Record<string, string> = {
  KR: 'Asia/Seoul',
  US: 'America/New_York',
  UPBIT: 'Asia/Seoul',
  BITGET: 'Asia/Seoul',
};

/** Wall-clock zone a market's candles are labelled in (axis, legend, detail). */
export function chartMarketTimeZone(market: string): string {
  return CHART_MARKET_TIME_ZONES[market] ?? 'Asia/Seoul';
}

function numericEpoch(text: string): number | null {
  if (!/^\d+$/.test(text)) return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric)) return null;
  if (text.length === 13 && numeric > 10_000_000_000) return Math.floor(numeric / 1_000);
  if (text.length === 10 && numeric > 1_000_000_000) return Math.floor(numeric);
  return null;
}

export function parseChartCandleTime(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 10_000_000_000) return Math.floor(raw / 1_000);
    if (raw > 1_000_000_000) return Math.floor(raw);
    return null;
  }

  const text = String(raw ?? '').trim();
  if (!text) return null;

  const compactCandidate = /^(19|20)\d+$/.test(text) ? parseCompactDate(text) : null;
  if (compactCandidate != null) return compactCandidate;

  const epochCandidate = numericEpoch(text);
  if (epochCandidate != null) return epochCandidate;

  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1_000) : null;
}

/**
 * Provider candle endpoints are not guaranteed to share one ordering (verified
 * live: Upbit returns newest → oldest, Bitget returns oldest → newest).
 * Pick the latest bar by parsed time instead of trusting array position so a
 * "latest candle" label can never show the oldest bar.
 */
export function latestCandleByTime<T extends { time?: unknown }>(
  rows: readonly T[] | null | undefined,
): T | undefined {
  if (!rows?.length) return undefined;
  let best: T | undefined;
  let bestTime = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const parsed = parseChartCandleTime(row?.time);
    if (parsed == null) continue;
    if (parsed >= bestTime) {
      bestTime = parsed;
      best = row;
    }
  }
  return best ?? rows[rows.length - 1];
}

function explicitClosed(row: RawCandle): boolean | null {
  for (const value of [row.isClosed, row.closed, row.final]) {
    if (typeof value === 'boolean') return value;
  }
  return null;
}

function providerClock(value: unknown, defaultOffset: 'Z' | '+09:00'): string | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) return text;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(text)) {
    return `${text}${defaultOffset}`;
  }
  return text;
}

function rawTimestamp(row: RawCandle): unknown {
  const upbitUtc = providerClock(row.candle_date_time_utc, 'Z');
  if (upbitUtc) return upbitUtc;
  const upbitKst = providerClock(row.candle_date_time_kst, '+09:00');
  if (upbitKst) return upbitKst;
  return row.time ?? row.date ?? row.datetime ?? row.timestamp ?? row.dt;
}

function normalizeRow(row: RawCandle): Omit<NormalizedChartCandle, 'isClosed' | 'closeStateSource'> | null {
  const close = finite(row.close ?? row.closePrice ?? row.cur_prc ?? row.currentPrice ?? row.price ?? row.trade_price);
  const open = finite(row.open ?? row.openPrice ?? row.open_prc ?? row.opening_price);
  const high = finite(row.high ?? row.highPrice ?? row.high_prc ?? row.high_price);
  const low = finite(row.low ?? row.lowPrice ?? row.low_prc ?? row.low_price);
  const volume = finite(row.volume ?? row.acc_trde_qty ?? row.tradeVolume ?? row.tradingVolume ?? row.candle_acc_trade_volume);
  const sourceTime = String(rawTimestamp(row) ?? '').trim();
  const time = parseChartCandleTime(sourceTime);

  if (close == null || open == null || high == null || low == null || time == null) return null;
  if (open <= 0 || high <= 0 || low <= 0 || close <= 0) return null;
  if (high < Math.max(open, close) || low > Math.min(open, close) || high < low) return null;
  if (volume == null || volume < 0) return null;

  return {
    time,
    sourceTime,
    open,
    high,
    low,
    close,
    volume,
  };
}

export type NormalizeChartCandlesOptions = {
  /** Market lane ('KR' | 'US' | 'UPBIT' | 'BITGET'). Used to close daily bars at the exchange close. */
  market?: string;
};

function timeZoneOffsetSeconds(epochMs: number, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });
  const zonePart = formatter.formatToParts(new Date(epochMs)).find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
  if (zonePart === 'GMT') return 0;
  const match = /^GMT([+-])(\d{2}):?(\d{2})?$/.exec(zonePart);
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 3_600 + Number(match[3] ?? 0) * 60);
}

function exchangeWallClockToSeconds(
  year: number,
  month: number,
  date: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month, date, hour, minute) / 1_000;
  let offset = timeZoneOffsetSeconds(wall * 1_000, timeZone);
  let candidate = wall - offset;
  offset = timeZoneOffsetSeconds(candidate * 1_000, timeZone);
  candidate = wall - offset;
  return candidate;
}

/**
 * Daily bars carry the session date, not a 24-hour interval that starts at the
 * bar timestamp. Using the bar time + 86,400s kept today's completed daily bar
 * out of every analysis for 17+ hours after the Korean close (15:30 KST) and
 * ~9.5 hours after the US close (16:00 ET). Recognize the exchange close
 * instead, while 24/7 crypto markets keep the plain interval rule.
 */
function exchangeDailyCloseSeconds(time: number, market: string | undefined): number | null {
  const normalized = String(market ?? '').trim().toUpperCase();
  if (normalized !== 'KR' && normalized !== 'US') return null;
  const day = new Date(time * 1_000);
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth();
  const date = day.getUTCDate();
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(date)) return null;
  if (normalized === 'KR') {
    // KRX regular session closes 15:30 KST (= 06:30 UTC), no DST.
    return Date.UTC(year, month, date, 6, 30) / 1_000;
  }
  // US regular session closes 16:00 America/New_York, DST-aware.
  return exchangeWallClockToSeconds(year, month, date, 16, 0, 'America/New_York');
}

function closeState(
  row: RawCandle,
  time: number,
  nextTime: number | null,
  intervalSeconds: number,
  nowSeconds: number,
  timeframe: ChartCandleTimeframe,
  market: string | undefined,
): Pick<NormalizedChartCandle, 'isClosed' | 'closeStateSource'> {
  const providerState = explicitClosed(row);
  if (providerState != null) {
    return { isClosed: providerState, closeStateSource: 'provider' };
  }
  if (nextTime != null && nextTime > time) {
    return { isClosed: true, closeStateSource: 'sequence' };
  }
  const dailyClose = timeframe === '1D' ? exchangeDailyCloseSeconds(time, market) : null;
  if (dailyClose != null && Number.isFinite(nowSeconds) && nowSeconds >= dailyClose + 5) {
    return { isClosed: true, closeStateSource: 'clock' };
  }
  if (Number.isFinite(nowSeconds) && nowSeconds >= time + intervalSeconds + 5) {
    return { isClosed: true, closeStateSource: 'clock' };
  }
  return { isClosed: false, closeStateSource: 'unknown' };
}

export function normalizeChartCandles(
  rows: RawCandle[],
  timeframe: ChartCandleTimeframe,
  nowSeconds = Math.floor(Date.now() / 1_000),
  options: NormalizeChartCandlesOptions = {},
): ChartCandleNormalizationResult {
  const accepted: Array<{ normalized: Omit<NormalizedChartCandle, 'isClosed' | 'closeStateSource'>; raw: RawCandle }> = [];
  let droppedRows = 0;
  let futureRows = 0;

  for (const row of rows) {
    const normalized = normalizeRow(row);
    if (!normalized) {
      droppedRows += 1;
      continue;
    }
    if (!Number.isFinite(nowSeconds) || normalized.time > nowSeconds) {
      droppedRows += 1;
      futureRows += 1;
      continue;
    }
    accepted.push({ normalized, raw: row });
  }

  accepted.sort((left, right) => left.normalized.time - right.normalized.time);
  const byTime = new Map<number, { normalized: Omit<NormalizedChartCandle, 'isClosed' | 'closeStateSource'>; raw: RawCandle }>();
  let duplicateRows = 0;
  for (const item of accepted) {
    if (byTime.has(item.normalized.time)) duplicateRows += 1;
    byTime.set(item.normalized.time, item);
  }

  const unique = [...byTime.values()].sort((left, right) => left.normalized.time - right.normalized.time);
  const intervalSeconds = chartTimeframeSeconds(timeframe);
  const candles = unique.map((item, index) => {
    const nextTime = unique[index + 1]?.normalized.time ?? null;
    return {
      ...item.normalized,
      ...closeState(item.raw, item.normalized.time, nextTime, intervalSeconds, nowSeconds, timeframe, options.market),
    };
  });

  const discontinuities: ChartCandleDiscontinuity[] = [];
  for (let index = 1; index < candles.length; index += 1) {
    const previous = candles[index - 1];
    const current = candles[index];
    const elapsedSeconds = current.time - previous.time;
    if (elapsedSeconds <= intervalSeconds * 1.5) continue;
    discontinuities.push({
      previousTime: previous.time,
      nextTime: current.time,
      elapsedSeconds,
      expectedSeconds: intervalSeconds,
      estimatedMissingBars: Math.max(0, Math.round(elapsedSeconds / intervalSeconds) - 1),
    });
  }

  const warnings: string[] = [];
  if (droppedRows) warnings.push(`유효하지 않은 캔들 ${droppedRows}개 제외`);
  if (duplicateRows) warnings.push(`중복 시각 캔들 ${duplicateRows}개 병합`);
  if (futureRows) warnings.push(`미래 시각 캔들 ${futureRows}개 제외`);
  if (discontinuities.length) warnings.push(`시간 불연속 구간 ${discontinuities.length}개 감지`);
  if (!candles.length) warnings.push('사용 가능한 실제 캔들이 없음');

  return { candles, droppedRows, duplicateRows, futureRows, discontinuities, warnings };
}
