export type ScannerDataQualityState = 'TRUSTED' | 'DEGRADED' | 'DATA_UNTRUSTED';

export type ScannerDataQualityCode =
  | 'STALE_TIMESTAMP'
  | 'FUTURE_TIMESTAMP'
  | 'OUT_OF_ORDER_CANDLE'
  | 'MISSING_CANDLE'
  | 'DUPLICATE_CANDLE'
  | 'INVALID_OHLC'
  | 'INVALID_VOLUME'
  | 'ABNORMAL_SPIKE'
  | 'SYMBOL_MISMATCH'
  | 'PROVIDER_DISAGREEMENT'
  | 'MARKET_CLOSED'
  | 'TRADING_HALT';

export interface ScannerQualityCandle {
  time: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ScannerProviderObservation {
  provider: string;
  symbol: string;
  price: number;
  observedAt: string | number;
}

export interface ScannerDataQualityIssue {
  code: ScannerDataQualityCode;
  severity: 'warning' | 'blocking';
  message: string;
}

export interface ScannerDataQualityResult {
  state: ScannerDataQualityState;
  score: number;
  strongSignalAllowed: boolean;
  /**
   * 마지막 완료봉 기준으로 진입·손절·목표(가격 계획)를 계산해도 되는지.
   * 장 마감으로 인한 최신성 경고(STALE_TIMESTAMP, 최근 휴장 세션)만 있는 경우
   * 강신호 자격은 막되 가격 계획은 허용한다. 그렇지 않으면 국내주식은 장 마감 후
   * 모든 스캔에서 목표가가 비어 TARGET_UNVERIFIED 로 후보가 사라진다.
   */
  planAllowed: boolean;
  issues: ScannerDataQualityIssue[];
  observedCandleCount: number;
  expectedIntervalMs: number | null;
  lastTimestamp: string | null;
}

export interface ScannerDataQualityInput {
  symbol: string;
  timeframe: string;
  candles: ScannerQualityCandle[];
  now?: number;
  providerObservations?: ScannerProviderObservation[];
  marketClosed?: boolean;
  tradingHalt?: boolean;
  sessionAware?: boolean;
  sessionTimeZone?: string;
  staleMultiplier?: number;
  providerDisagreementPercent?: number;
}

const TIMEFRAME_MS: Record<string, number> = {
  '1m': 60_000,
  '3m': 3 * 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '60m': 60 * 60_000,
  '1H': 60 * 60_000,
  '4H': 4 * 60 * 60_000,
  '1D': 24 * 60 * 60_000,
  '1W': 7 * 24 * 60 * 60_000,
};

// Stock scanners are session-aware. A Friday close observed during a weekend,
// exchange holiday, or before the next completed daily bar is not equivalent
// to an unexplained multi-day provider outage. We allow a bounded recent
// closed-session window only as DEGRADED evidence. It can never authorize a
// strong signal; the next layer still requires complete/fresh data for V3.
const SESSION_AWARE_RECENT_STALE_MS = 4 * 24 * 60 * 60_000;

function compactKoreaTimestamp(value: string): number | null {
  if (!/^(?:\d{8}|\d{14})$/.test(value)) return null;
  const digits = value;
  const year = digits.slice(0, 4);
  const month = digits.slice(4, 6);
  const day = digits.slice(6, 8);
  const hour = digits.length === 14 ? digits.slice(8, 10) : '00';
  const minute = digits.length === 14 ? digits.slice(10, 12) : '00';
  const second = digits.length === 14 ? digits.slice(12, 14) : '00';
  const parsed = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}+09:00`);
  return Number.isFinite(parsed) ? parsed : null;
}

export function scannerTimestampMs(value: string | number): number | null {
  if (typeof value === 'number') {
    const parsed = value < 10_000_000_000 ? value * 1_000 : value;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  const compact = compactKoreaTimestamp(value);
  if (compact != null) return compact;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function clamp(value: number, min = 0, max = 100): number {
  return Math.min(max, Math.max(min, value));
}

function pushIssue(
  issues: ScannerDataQualityIssue[],
  code: ScannerDataQualityCode,
  severity: ScannerDataQualityIssue['severity'],
  message: string,
): void {
  if (issues.some((issue) => issue.code === code && issue.severity === severity)) return;
  issues.push({ code, severity, message });
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

// 국내·미국 정규장 연속 매매 시간. 장 마감 후 시간외 단가 경매(예: 15:30→16:00)처럼
// 정규장 밖 구간의 간격은 누락 캔들이 아니라 시장 구조상 정상 공백이다.
const CONTINUOUS_SESSION_MINUTES: Record<string, { open: number; close: number }> = {
  'Asia/Seoul': { open: 9 * 60, close: 15 * 60 + 30 },
  'America/New_York': { open: 9 * 60 + 30, close: 16 * 60 },
};

function zonedClock(at: number, timeZone: string): { date: string; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minute: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

function isOutsideContinuousSession(previousAt: number, currentAt: number, timeZone: string): boolean {
  const session = CONTINUOUS_SESSION_MINUTES[timeZone];
  if (!session) return false;
  const prev = zonedClock(previousAt, timeZone);
  const cur = zonedClock(currentAt, timeZone);
  if (prev.date !== cur.date) return false;
  return prev.minute >= session.close || prev.minute < session.open || cur.minute <= session.open;
}

function shouldInspectGap(
  gap: number,
  expectedIntervalMs: number,
  timeframe: string,
  sessionAware: boolean,
  previousAt: number,
  currentAt: number,
  sessionTimeZone: string,
): boolean {
  if (gap <= expectedIntervalMs * 1.8) return false;
  if (!sessionAware) return true;
  if (timeframe === '1D' || timeframe === '1W') return false;
  if (isOutsideContinuousSession(previousAt, currentAt, sessionTimeZone)) return false;
  // Overnight/weekend/holiday closures are expected in stock markets. Six
  // hours is safely above an ordinary in-session interruption while below a
  // normal overnight gap in the markets currently supported here.
  if (gap >= 6 * 60 * 60_000) {
    const dates = new Intl.DateTimeFormat('en-CA', { timeZone: sessionTimeZone });
    if (dates.format(new Date(previousAt)) !== dates.format(new Date(currentAt))) return false;
  }
  return true;
}

function inspectCandles(
  input: ScannerDataQualityInput,
  issues: ScannerDataQualityIssue[],
  expectedIntervalMs: number | null,
  now: number,
): string | null {
  const seen = new Set<number>();
  const ordered: Array<{ at: number; candle: ScannerQualityCandle }> = [];
  let previousInputAt: number | null = null;

  for (const candle of input.candles) {
    const at = scannerTimestampMs(candle.time);
    if (at == null) {
      pushIssue(issues, 'INVALID_OHLC', 'blocking', '캔들 timestamp가 유효하지 않습니다.');
      continue;
    }
    if (seen.has(at)) {
      pushIssue(issues, 'DUPLICATE_CANDLE', 'blocking', '동일 timestamp 캔들이 중복되었습니다.');
    }
    if (at > now) {
      pushIssue(issues, 'FUTURE_TIMESTAMP', 'blocking', '현재 시각 이후의 캔들은 신호 근거로 사용할 수 없습니다.');
    }
    if (previousInputAt != null && at < previousInputAt) {
      pushIssue(issues, 'OUT_OF_ORDER_CANDLE', 'blocking', '입력 캔들의 시간 순서가 지표 계산 순서와 일치하지 않습니다.');
    }
    previousInputAt = at;
    seen.add(at);
    ordered.push({ at, candle });

    const { open, high, low, close, volume } = candle;
    const prices = [open, high, low, close];
    const validPrices = prices.every((price) => Number.isFinite(price) && price > 0);
    if (!validPrices || high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
      pushIssue(issues, 'INVALID_OHLC', 'blocking', 'OHLC 가격 관계가 유효하지 않습니다.');
    }
    if (!Number.isFinite(volume) || volume < 0) {
      pushIssue(issues, 'INVALID_VOLUME', 'blocking', '거래량이 음수이거나 유효한 숫자가 아닙니다.');
    }
  }

  ordered.sort((left, right) => left.at - right.at);
  if (!ordered.length) {
    pushIssue(issues, 'MISSING_CANDLE', 'blocking', '검증 가능한 캔들이 없습니다.');
    return null;
  }

  if (expectedIntervalMs != null && ordered.length >= 2) {
    const largeGaps = ordered.slice(1).filter((row, index) => shouldInspectGap(
      row.at - ordered[index].at,
      expectedIntervalMs,
      input.timeframe,
      input.sessionAware === true,
      ordered[index].at,
      row.at,
      input.sessionTimeZone ?? 'UTC',
    ));
    if (largeGaps.length) {
      const missingCount = largeGaps.reduce((sum, row) => {
        const index = ordered.indexOf(row);
        return sum + Math.max(1, Math.round((row.at - ordered[index - 1].at) / expectedIntervalMs) - 1);
      }, 0);
      const ratio = missingCount / (ordered.length + missingCount);
      pushIssue(
        issues,
        'MISSING_CANDLE',
        ratio >= 0.08 ? 'blocking' : 'warning',
        `거래 구간 내 공백 ${largeGaps.length}개에서 예상 캔들 ${missingCount}개가 누락되었습니다.`,
      );
    }
  }

  const last = ordered.at(-1)!;
  if (expectedIntervalMs != null) {
    const staleMultiplier = Math.max(1.5, input.staleMultiplier ?? 3);
    const age = now - last.at;
    if (age > expectedIntervalMs * staleMultiplier) {
      const recentClosedSession = input.sessionAware === true
        && age >= 0
        && age <= SESSION_AWARE_RECENT_STALE_MS;
      pushIssue(
        issues,
        'STALE_TIMESTAMP',
        recentClosedSession ? 'warning' : 'blocking',
        recentClosedSession
          ? '최근 거래세션 이후 주말·휴장·미완성 세션 가능성이 있어 최신성은 보수적으로 제한합니다.'
          : '최신 캔들 timestamp가 허용 범위를 벗어났습니다.',
      );
    }
  }

  if (ordered.length >= 8) {
    const returns: number[] = [];
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = ordered[index - 1].candle.close;
      const current = ordered[index].candle.close;
      if (previous > 0 && current > 0) returns.push(Math.abs(current / previous - 1));
    }
    const baseline = median(returns.slice(0, -1));
    const latestMove = returns.at(-1) ?? 0;
    const dynamicLimit = Math.max(0.12, (baseline ?? 0) * 12);
    if (latestMove > dynamicLimit) {
      pushIssue(
        issues,
        'ABNORMAL_SPIKE',
        latestMove >= 0.45 ? 'blocking' : 'warning',
        `직전 캔들 대비 ${(latestMove * 100).toFixed(2)}% 급변이 감지되었습니다.`,
      );
    }
  }

  return new Date(last.at).toISOString();
}

function inspectProviders(
  input: ScannerDataQualityInput,
  issues: ScannerDataQualityIssue[],
): void {
  const observations = (input.providerObservations ?? []).filter((row) => (
    row.provider.trim()
    && Number.isFinite(row.price)
    && row.price > 0
  ));
  for (const row of observations) {
    if (row.symbol.trim().toUpperCase() !== input.symbol.trim().toUpperCase()) {
      pushIssue(
        issues,
        'SYMBOL_MISMATCH',
        'blocking',
        `provider ${row.provider}의 심볼이 요청 심볼과 일치하지 않습니다.`,
      );
    }
  }
  if (observations.length < 2) return;
  const prices = observations.map((row) => row.price);
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const midpoint = (low + high) / 2;
  const disagreement = midpoint > 0 ? (high - low) / midpoint * 100 : Number.POSITIVE_INFINITY;
  const threshold = Math.max(0.1, input.providerDisagreementPercent ?? 2);
  if (disagreement > threshold) {
    pushIssue(
      issues,
      'PROVIDER_DISAGREEMENT',
      disagreement >= threshold * 2 ? 'blocking' : 'warning',
      `provider 가격 차이가 ${disagreement.toFixed(2)}%로 허용 범위를 넘었습니다.`,
    );
  }
}

export function evaluateScannerDataQuality(input: ScannerDataQualityInput): ScannerDataQualityResult {
  const issues: ScannerDataQualityIssue[] = [];
  const now = input.now ?? Date.now();
  const expectedIntervalMs = TIMEFRAME_MS[input.timeframe] ?? null;
  const lastTimestamp = inspectCandles(input, issues, expectedIntervalMs, now);
  inspectProviders(input, issues);

  if (input.marketClosed) {
    pushIssue(issues, 'MARKET_CLOSED', 'blocking', '현재 시장이 거래 가능 상태가 아닙니다.');
  }
  if (input.tradingHalt) {
    pushIssue(issues, 'TRADING_HALT', 'blocking', '거래 정지 상태가 감지되었습니다.');
  }

  const warningCount = issues.filter((issue) => issue.severity === 'warning').length;
  const blockingCount = issues.filter((issue) => issue.severity === 'blocking').length;
  const score = Math.round(clamp(100 - warningCount * 10 - blockingCount * 35));
  const state: ScannerDataQualityState = blockingCount > 0
    ? 'DATA_UNTRUSTED'
    : warningCount > 0
      ? 'DEGRADED'
      : 'TRUSTED';
  const freshnessRestricted = issues.some((issue) => issue.code === 'STALE_TIMESTAMP' || issue.code === 'MARKET_CLOSED');
  // 세션 종료로 설명되는 최신성 경고(+ 데이터 공백 경고)만 존재하는지. 이때는 다음 거래 세션이
  // 아직 열리지 않아 새 봉이 없는 정상 상태이므로 '강신호'만 막고 계획 계산은 허용한다.
  // 상위 시간봉(60m) 맥락에서 공급자 한 봉 누락(경고, 차단 아님)이 있더라도 세션 종료 경고와
  // 겹치면 계획이 통째로 비워지던 문제(US 1D TARGET_UNVERIFIED)를 막는다. 점수 80 이상 조건은 유지.
  const closedSessionStaleOnly = state !== 'DATA_UNTRUSTED'
    && input.sessionAware === true
    && issues.some((issue) => issue.code === 'STALE_TIMESTAMP' && issue.severity === 'warning')
    && issues.every((issue) => issue.severity === 'warning'
      && (issue.code === 'STALE_TIMESTAMP' || issue.code === 'MISSING_CANDLE'))
    && lastTimestamp != null
    && Number.isFinite(Date.parse(lastTimestamp))
    && now - Date.parse(lastTimestamp) <= SESSION_AWARE_RECENT_STALE_MS;

  return {
    state,
    score,
    strongSignalAllowed: state !== 'DATA_UNTRUSTED' && score >= 80 && !freshnessRestricted,
    planAllowed: state !== 'DATA_UNTRUSTED' && score >= 80 && (!freshnessRestricted || closedSessionStaleOnly),
    issues,
    observedCandleCount: input.candles.length,
    expectedIntervalMs,
    lastTimestamp,
  };
}
