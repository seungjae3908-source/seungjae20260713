/**
 * market-data-pipeline v1 — 캔들 조회 결과의 상태 판정.
 *
 * 이 모듈이 존재하는 이유(실제 사고):
 * 프로바이더가 "응답하지 못한 것"과 "응답했는데 0건인 것"을 같은 코드로 처리하면
 * 화면은 빈 차트를 보여주고 운영자는 원인을 알 수 없다. 반대로 실패를 0건으로
 * 꾸미면 캔들 기반 신호가 "데이터 없음"을 시장 상태로 착각한다.
 *
 * 그래서 여기서는 항상 세 가지를 분리한다.
 *   1) providerResponded — 프로바이더가 유효한 응답을 했는가
 *   2) count           — 확인된 캔들 수. 응답을 못 받았으면 0이 아니라 null
 *   3) fresh           — 마지막 캔들이 시간봉 간격 안에 있는가
 *
 * 순수 함수만 둔다. I/O·캐시·재시도는 호출자(라우트/서비스)의 책임이다.
 */

export const MARKET_DATA_OUTCOME_VERSION = 'market-data-pipeline-v1' as const;

/** '알 수 없음'을 0으로 바꾸지 않기 위한 명시적 상태 집합. */
export type MarketDataState =
  | 'OK'
  | 'PARTIAL'
  | 'EMPTY'
  | 'STALE'
  | 'PROVIDER_FAILED'
  | 'INVALID';

export interface MarketDataOutcome {
  version: typeof MARKET_DATA_OUTCOME_VERSION;
  state: MarketDataState;
  provider: string;
  /** 프로바이더가 형식상 유효한 응답을 했는가. 네트워크/HTTP 실패면 false. */
  providerResponded: boolean;
  /** 확인된 캔들 수. 응답 자체가 없으면 null (0건이라는 주장을 하지 않는다). */
  count: number | null;
  /** 요청한 캔들 수(제공자가 준 상한). 모르면 null. */
  requestedCount: number | null;
  /** 프로바이더 응답에서 잘라낸 행 수(타임스탬프 불량 등). */
  droppedRows: number;
  firstCandleAt: string | null;
  lastCandleAt: string | null;
  /** 마지막 캔들의 나이(ms). 응답이 없으면 null. 미래 시각이면 음수. */
  ageMs: number | null;
  expectedIntervalMs: number | null;
  staleAfterMs: number | null;
  /** 요청 수 대비 부족분. 요청 수를 모르면 null. */
  missingCandles: number | null;
  /** 마지막 캔들이 기대 간격 안에 있는가. */
  fresh: boolean;
  /** 차트에 그릴 수 있는 데이터가 있는가(STALE 은 그릴 수 있지만 fresh 는 아니다). */
  renderable: boolean;
  reason: string;
  warnings: string[];
  checkedAt: string;
}

export interface MarketDataCandleLike {
  time: unknown;
}

export interface MarketDataFailureLike {
  code?: string | null;
  message?: string | null;
}

export interface MarketDataOutcomeInput {
  provider: string;
  /** null/undefined = 페이로드 자체를 해석할 수 없음(INVALID). 빈 배열 = 실제 0건(EMPTY). */
  candles?: readonly MarketDataCandleLike[] | null;
  requestedCount?: number | null;
  timeframe?: string | null;
  intervalMs?: number | null;
  /** 프로바이더 호출이 실패했을 때. 이 값이 있으면 candles 보다 우선한다. */
  failure?: MarketDataFailureLike | null;
  nowMs?: number;
  staleAfterMs?: number | null;
}

/** 미래 시각을 '최신 봉'으로 믿지 않기 위한 허용 오차. */
export const MARKET_DATA_FUTURE_TOLERANCE_MS = 5 * 60_000;

/**
 * 시간봉 문자열 → 간격(ms). 해석할 수 없으면 null(스테일 판정을 하지 않는다).
 * 대문자 M 은 월, 소문자 m 은 분이다(업비트 분봉 unit=15 → '15m').
 */
export function timeframeIntervalMs(timeframe: string | null | undefined): number | null {
  if (typeof timeframe !== 'string') return null;
  const raw = timeframe.trim();
  if (!raw) return null;
  if (/^(all|max)$/i.test(raw)) return null;

  const minutes = /^(\d+)m$/.exec(raw);
  if (minutes) return positiveInterval(Number(minutes[1]) * 60_000);

  const hours = /^(\d+)H$/i.exec(raw);
  if (hours) return positiveInterval(Number(hours[1]) * 3_600_000);

  const days = /^(\d+)D$/i.exec(raw);
  if (days) return positiveInterval(Number(days[1]) * 86_400_000);

  const weeks = /^(\d+)W$/i.exec(raw);
  if (weeks) return positiveInterval(Number(weeks[1]) * 7 * 86_400_000);

  const months = /^(\d+)(M|mo|month)$/.exec(raw);
  if (months) return positiveInterval(Number(months[1]) * 30 * 86_400_000);

  return null;
}

function positiveInterval(value: number): number | null {
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** 캔들 시각 정규화: 숫자(ms) 또는 ISO 문자열. 해석 불가면 null. */
export function normalizeCandleTime(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 기본 스테일 기준. 일봉 이상은 주말·휴장을 감안해 간격의 4배,
 * 분봉/시간봉은 3배로 본다. 휴장일 정본은 market-event-calendar 쪽 책임이므로
 * 여기서는 "이 간격만큼 새 봉이 없으면 표시가 이상하다"는 보수적 신호만 남긴다.
 */
export function defaultStaleAfterMs(intervalMs: number | null): number | null {
  if (intervalMs == null) return null;
  return intervalMs * (intervalMs >= 86_400_000 ? 4 : 3);
}

export function summarizeMarketDataOutcome(input: MarketDataOutcomeInput): MarketDataOutcome {
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const requestedCount =
    typeof input.requestedCount === 'number' && Number.isFinite(input.requestedCount) && input.requestedCount >= 0
      ? Math.trunc(input.requestedCount)
      : null;
  const intervalMs =
    typeof input.intervalMs === 'number' && Number.isFinite(input.intervalMs) && input.intervalMs > 0
      ? input.intervalMs
      : timeframeIntervalMs(input.timeframe);
  const staleAfterMs =
    typeof input.staleAfterMs === 'number' && Number.isFinite(input.staleAfterMs) && input.staleAfterMs > 0
      ? input.staleAfterMs
      : defaultStaleAfterMs(intervalMs);
  const base = {
    version: MARKET_DATA_OUTCOME_VERSION,
    provider: input.provider,
    requestedCount,
    expectedIntervalMs: intervalMs,
    staleAfterMs,
    checkedAt,
  };

  // 1) 프로바이더 실패는 candles 유무와 무관하게 최우선이다.
  if (input.failure) {
    const code = String(input.failure.code ?? '').trim() || 'UNKNOWN';
    const warning = String(input.failure.message ?? '').trim();
    return {
      ...base,
      state: 'PROVIDER_FAILED',
      providerResponded: false,
      count: null,
      droppedRows: 0,
      firstCandleAt: null,
      lastCandleAt: null,
      ageMs: null,
      missingCandles: null,
      fresh: false,
      renderable: false,
      reason: `PROVIDER_FAILURE:${code}`,
      warnings: warning ? [warning] : ['프로바이더 응답을 받지 못했습니다. 0건과 구분해야 합니다.'],
    };
  }

  // 2) 페이로드 형태를 해석할 수 없음 = 응답은 왔지만 데이터가 아님.
  if (!Array.isArray(input.candles)) {
    return {
      ...base,
      state: 'INVALID',
      providerResponded: true,
      count: null,
      droppedRows: 0,
      firstCandleAt: null,
      lastCandleAt: null,
      ageMs: null,
      missingCandles: null,
      fresh: false,
      renderable: false,
      reason: 'PAYLOAD_NOT_AN_ARRAY',
      warnings: ['캔들 응답 형식이 올바르지 않습니다.'],
    };
  }

  const times: number[] = [];
  let droppedRows = 0;
  for (const candle of input.candles) {
    const time = normalizeCandleTime(candle?.time);
    if (time == null) droppedRows += 1;
    else times.push(time);
  }
  times.sort((left, right) => left - right);

  if (times.length === 0) {
    // 원본 행이 있었는데 전부 버려졌다면 '0건'이 아니라 형식 오류다.
    const allRowsInvalid = input.candles.length > 0;
    return {
      ...base,
      state: allRowsInvalid ? 'INVALID' : 'EMPTY',
      providerResponded: true,
      count: allRowsInvalid ? null : 0,
      droppedRows,
      firstCandleAt: null,
      lastCandleAt: null,
      ageMs: null,
      missingCandles: requestedCount == null ? null : requestedCount,
      fresh: false,
      renderable: false,
      reason: allRowsInvalid ? 'ALL_ROWS_INVALID_TIMESTAMP' : 'PROVIDER_RETURNED_ZERO_CANDLES',
      warnings: allRowsInvalid
        ? [`유효하지 않은 시각 행 ${droppedRows}건을 제외하면 남는 캔들이 없습니다.`]
        : ['프로바이더가 정상 응답했지만 0건을 반환했습니다. 조회 실패와 구분해 기록합니다.'],
    };
  }

  const firstTime = times[0];
  const lastTime = times[times.length - 1];
  const ageMs = nowMs - lastTime;
  const count = times.length;
  const missingCandles = requestedCount == null ? null : Math.max(0, requestedCount - count);
  const warnings: string[] = [];

  if (droppedRows > 0) warnings.push(`유효하지 않은 시각 행 ${droppedRows}건을 제외했습니다.`);

  // 3) 미래 시각은 최신 봉으로 인정하지 않는다.
  if (ageMs < -MARKET_DATA_FUTURE_TOLERANCE_MS) {
    return {
      ...base,
      state: 'STALE',
      providerResponded: true,
      count,
      droppedRows,
      firstCandleAt: new Date(firstTime).toISOString(),
      lastCandleAt: new Date(lastTime).toISOString(),
      ageMs,
      missingCandles,
      fresh: false,
      renderable: true,
      reason: 'LAST_CANDLE_IN_FUTURE',
      warnings: [...warnings, '마지막 캔들 시각이 현재보다 미래입니다. 최신 봉으로 사용하지 마세요.'],
    };
  }

  // 4) 마지막 봉이 기대 간격을 넘겨 오래됐다.
  if (staleAfterMs != null && ageMs > staleAfterMs) {
    return {
      ...base,
      state: 'STALE',
      providerResponded: true,
      count,
      droppedRows,
      firstCandleAt: new Date(firstTime).toISOString(),
      lastCandleAt: new Date(lastTime).toISOString(),
      ageMs,
      missingCandles,
      fresh: false,
      renderable: true,
      reason: 'LAST_CANDLE_OLDER_THAN_EXPECTED',
      warnings: [
        ...warnings,
        `마지막 캔들이 ${Math.round(ageMs / 1000)}초 전입니다(허용 ${Math.round(staleAfterMs / 1000)}초). 지연 표시가 필요합니다.`,
      ],
    };
  }

  // 5) 요청보다 적게 받았다. 실제 상장 초기일 수 있으므로 실패가 아니라 부분으로 남긴다.
  if (requestedCount != null && count < requestedCount) {
    return {
      ...base,
      state: 'PARTIAL',
      providerResponded: true,
      count,
      droppedRows,
      firstCandleAt: new Date(firstTime).toISOString(),
      lastCandleAt: new Date(lastTime).toISOString(),
      ageMs,
      missingCandles,
      fresh: true,
      renderable: true,
      reason: `PARTIAL_HISTORY:${count}/${requestedCount}`,
      warnings: [...warnings, `요청 ${requestedCount}건 중 ${count}건만 확인됐습니다.`],
    };
  }

  return {
    ...base,
    state: 'OK',
    providerResponded: true,
    count,
    droppedRows,
    firstCandleAt: new Date(firstTime).toISOString(),
    lastCandleAt: new Date(lastTime).toISOString(),
    ageMs,
    missingCandles,
    fresh: true,
    renderable: true,
    reason: 'CANDLES_PRESENT',
    warnings,
  };
}

/** 프로바이더 실패만 간단히 표현할 때 쓰는 헬퍼(라우트 catch 블록). */
export function providerFailureOutcome(input: {
  provider: string;
  code?: string | null;
  message?: string | null;
  timeframe?: string | null;
  requestedCount?: number | null;
  nowMs?: number;
}): MarketDataOutcome {
  return summarizeMarketDataOutcome({ ...input, candles: null, failure: { code: input.code, message: input.message } });
}

