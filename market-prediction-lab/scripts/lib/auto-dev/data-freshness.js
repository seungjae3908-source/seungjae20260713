/**
 * 평가 데이터 최신성 검증 (2단계 통합 테스트 2차 — 작업 1/2/4).
 *
 * 목적은 단 하나다: "지금 판정에 쓰는 데이터가 최신인가"를 사실대로 계산해서
 * 오래된 데이터로 현재 성과를 판정하지 못하게 막는 것.
 *
 *  - 신규 데이터 파이프라인/수집기를 만들지 않는다. 이미 수집·정규화된 timestamp만 읽는다.
 *  - 두 shadow 엔진(shadow-multi/engine.mjs, shadow-crypto-1h/experiment.mjs)과
 *    승격 게이트(trading-gate.js)가 **같은 구현**을 공유한다(중복 개발 금지).
 *  - 값이 없으면 0으로 낙관 보정하지 않고 UNKNOWN/MISSING 으로 남긴다.
 *
 * 용어 구분(작업 1의 요구):
 *  - rawLastBar        : 엔진이 실제로 읽은 원천/정규화 데이터의 최신 timestamp
 *  - evaluationLastBar : 라벨(horizon) 생성 규칙 때문에 잘린 평가 구간의 마지막 봉
 *  - horizon 절단은 정상 동작이므로 기대값에서도 horizon 만큼 빼고 비교한다.
 *    따라서 lagBar 가 0보다 크면 그건 "수집 지연 또는 정규화 지연"이지 절단이 아니다.
 */

export const FRESHNESS_STATES = Object.freeze(["FRESH", "STALE", "UNKNOWN"]);

export const TIMEFRAME_MS = Object.freeze({
  "1h": 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
});

const DAY_MS = 24 * 60 * 60 * 1000;

export function barMsForTimeframe(timeframe, fallbackMs = null) {
  const ms = TIMEFRAME_MS[String(timeframe ?? "")];
  if (Number.isFinite(ms)) return ms;
  return Number.isFinite(fallbackMs) ? fallbackMs : null;
}

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const num = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** 진행 중인 봉의 시작 시각(피드는 진행 중 봉을 포함해서 준다). */
export function lastStartedBar(nowMs, barMs) {
  if (!Number.isFinite(nowMs) || !Number.isFinite(barMs) || barMs <= 0) return null;
  return Math.floor(nowMs / barMs) * barMs;
}

export function isWeekendUtc(ms) {
  const day = new Date(ms).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * 일봉 시장(주식)에서 "지금 시점에 마지막으로 완료된 봉"의 timestamp.
 *  - barAtMs: 봉이 찍히는 UTC 시각(예: KR 00:00Z 개장봉, US 14:30Z 개장봉)
 *  - sessionMs: 그 봉이 완료되기까지 필요한 시간(예: KR 6.5h, US 4h)
 *  - 주말은 건너뛴다. 공휴일 달력은 없으므로 "평일"만 근사한다(문서화된 한계).
 */
export function lastCompletedDailyBar(nowMs, { barAtMs = 0, sessionMs = 6.5 * 60 * 60 * 1000 } = {}) {
  if (!Number.isFinite(nowMs)) return null;
  const dayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
  let candidate = dayStart + barAtMs;
  if (!(nowMs >= candidate + sessionMs)) candidate -= DAY_MS; // 오늘 세션 미완료 → 전일
  let guard = 0;
  while (isWeekendUtc(candidate) && guard < 10) { candidate -= DAY_MS; guard += 1; }
  return candidate;
}

/** (fromMs, toMs] 구간의 평일(=거래일 근사) 수. */
export function tradingDayLag(fromMs, toMs) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;
  let lag = 0;
  let cursor = Math.floor(fromMs / DAY_MS) * DAY_MS + DAY_MS;
  while (cursor <= toMs) { if (!isWeekendUtc(cursor)) lag += 1; cursor += DAY_MS; }
  return lag;
}

/** 거래일 기준으로 n 봉 뒤로 이동(주말 건너뜀). */
export function subtractTradingDays(fromMs, n) {
  let cursor = fromMs;
  let k = 0;
  let guard = 0;
  while (k < n && guard < 400) {
    cursor -= DAY_MS;
    if (!isWeekendUtc(cursor)) k += 1;
    guard += 1;
  }
  return cursor;
}

/**
 * 최신성 계산.
 *
 * @param {object} input
 * @param {number} input.observedAt        측정 시각(run 시각 또는 조회 시각, ms)
 * @param {number} input.barMs             봉 간격(ms)
 * @param {number|null} input.rawLastBar   엔진이 읽은 데이터의 최신 봉(ms)
 * @param {number|null} input.evaluationLastBar 평가 구간 마지막 봉(ms)
 * @param {number} [input.horizonBars]    라벨 horizon(봉 수)
 * @param {boolean} [input.tradingDays]   일봉 시장이면 true(주말 제외 기대값)
 * @param {number} [input.barAtMs]        일봉 봉 시각(UTC offset)
 * @param {number} [input.sessionMs]      일봉 세션 길이
 */
export function computeFreshness({
  observedAt = Date.now(),
  barMs,
  rawLastBar = null,
  evaluationLastBar = null,
  horizonBars = 0,
  tradingDays = false,
  barAtMs = 0,
  sessionMs = 6.5 * 60 * 60 * 1000,
} = {}) {
  const now = num(observedAt);
  const bar = num(barMs);
  const raw = num(rawLastBar);
  const evaluation = num(evaluationLastBar);
  const horizon = Math.max(0, num(horizonBars) ?? 0);
  if (now === null || bar === null || bar <= 0 || evaluation === null) {
    return {
      status: "UNKNOWN",
      reason: "freshness_inputs_missing",
      observedAt: iso(now),
      barMs: bar,
      rawLastBar: iso(raw),
      evaluationLastBar: iso(evaluation),
      lagBars: null,
      lagHours: null,
      cause: "unknown",
    };
  }

  /* 기대 원천 봉 = "지금 시점의 마지막 '완료' 봉".
   *  - 일봉: 세션 종료 시각까지 지난 마지막 거래일 봉
   *  - 인트라데이: 진행 중 봉은 피드마다 포함/미포함이 달라 완료 봉을 기준으로 둔다
   *    (그래서 1봉 지연이면 STALE, 현재 봉까지 있으면 FRESH). */
  const expectedRawLastBar = tradingDays
    ? lastCompletedDailyBar(now, { barAtMs, sessionMs })
    : lastStartedBar(now, bar) - bar;
  // horizon 절단은 정상 동작이다. 일봉 시장은 주말을 건너뛰며 horizon 만큼 되돌린다.
  const expectedEvaluationLastBar = Number.isFinite(expectedRawLastBar)
    ? (tradingDays ? subtractTradingDays(expectedRawLastBar, horizon) : expectedRawLastBar - horizon * bar)
    : null;

  let lagBars = null;
  let cause = "unknown";
  if (Number.isFinite(expectedRawLastBar)) {
    /* 지연은 "읽은 데이터의 최신 봉 vs 지금 마지막 완료 봉"으로만 계산한다.
     * 평가 구간에서 horizon 을 빼서 비교하면 휴장일(예: 미국 11-26 추수감사절)에서
     * 실제로는 최신인 데이터를 STALE 로 오판한다. horizon 은 기대값 계산에만 쓴다. */
    const rawForLag = raw !== null ? raw : evaluation + horizon * bar;
    const rawLagBars = tradingDays
      ? tradingDayLag(rawForLag, expectedRawLastBar)
      : Math.max(0, Math.round((expectedRawLastBar - rawForLag) / bar));
    lagBars = rawLagBars;
    if (rawLagBars === 0) cause = "none";
    else if (tradingDays) cause = "source_or_normalization_lag";
    else cause = raw !== null && raw < expectedRawLastBar ? "source_or_normalization_lag" : "label_window_truncation";
  }

  const status = lagBars === null ? "UNKNOWN" : lagBars === 0 ? "FRESH" : "STALE";
  return {
    status,
    reason:
      status === "FRESH" ? "evaluation_window_matches_latest_closed_bar"
        : status === "STALE" ? `${cause}:lag=${lagBars}${tradingDays ? "trading_day" : "bar"}(s)`
          : "freshness_inputs_missing",
    cause,
    lagBars,
    lagHours: lagBars === null ? null : Number((lagBars * bar / 3600000).toFixed(2)),
    observedAt: iso(now),
    barMs: bar,
    horizonBars: horizon,
    rawLastBar: iso(raw),
    evaluationLastBar: iso(evaluation),
    expectedRawLastBar: iso(expectedRawLastBar),
    expectedEvaluationLastBar: iso(expectedEvaluationLastBar),
    tradingDays: tradingDays === true,
  };
}

/**
 * 같은 봉 구간 재실행 차단(작업 2).
 *  - 마지막 실행 이후 새 봉이 없으면 NO_NEW_BAR 로 끝낸다(force 예외).
 *  - fallback 큐 소진 여부와 무관하게 동일 구간은 재실행하지 않는다.
 */
export function evaluateBarGuard({ nowMs = Date.now(), barMs, history = [], windowState = null, force = false } = {}) {
  const bar = num(barMs);
  if (bar === null || bar <= 0) return { action: "run", reason: "bar_size_unknown", currentBarKey: null, lastRunBarKey: null };
  const currentBarKey = lastStartedBar(nowMs, bar);
  const rows = Array.isArray(history) ? history : [];
  let lastRun = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row && (row.status === "COMPLETED" || row.status === "BASELINE")) { lastRun = row; break; }
  }
  const lastRunBarKey = lastRun
    ? (num(lastRun.barKeyAtRun) ?? lastStartedBar(Date.parse(lastRun.at ?? ""), bar))
    : null;

  if (!force && lastRunBarKey !== null && currentBarKey <= lastRunBarKey) {
    return {
      action: "skip",
      reason: "NO_NEW_BAR",
      detail: `last_run_bar=${iso(lastRunBarKey)} current_bar=${iso(currentBarKey)}`,
      currentBarKey,
      lastRunBarKey,
    };
  }
  const runs = num(windowState?.runs) ?? 0;
  if (!force && runs >= 1) {
    return {
      action: "skip",
      reason: "NO_NEW_BAR",
      detail: `window_run_cap=1 window=${iso(num(windowState?.key) ?? currentBarKey)}`,
      currentBarKey,
      lastRunBarKey,
    };
  }
  return { action: "run", reason: "new_bar", currentBarKey, lastRunBarKey };
}

/**
 * 동일 (시장·타임프레임·lastBar·signature) 중복 차단.
 *  - 같은 봉에서만 중복으로 본다(새 봉이면 같은 signature 도 새 실험이다).
 *  - 중복이면 fallback 으로 교체하고, fallback 이 없으면 실행하지 않고 skip 한다.
 */
export function evaluateSignatureGuard({ history = [], signature, currentBarKey, barMs, fallbackQueue = [], force = false } = {}) {
  if (force) return { action: "run", reason: "force" };
  const bar = num(barMs);
  const barOf = (row) => (num(row?.barKeyAtRun) ?? (Number.isFinite(Date.parse(row?.at ?? "")) ? lastStartedBar(Date.parse(row.at), bar) : null));
  const sameBar = (Array.isArray(history) ? history : []).filter((row) => row && barOf(row) === currentBarKey);
  if (!sameBar.some((row) => row.signature === signature)) {
    return { action: "run", reason: "unique_signature_for_bar", sameBarRecords: sameBar.length };
  }
  const tried = new Set(sameBar.map((row) => row?.chosen && `${row.chosen.lever}=${JSON.stringify(row.chosen.value)}`));
  const next = (fallbackQueue ?? []).find((item) => !tried.has(`${item.lever}=${JSON.stringify(item.value)}`));
  if (next) return { action: "fallback", reason: "duplicate_signature_same_bar", next };
  return {
    action: "skip",
    reason: "NO_NEW_BAR",
    detail: "duplicate_signature_same_bar_and_fallbacks_exhausted",
    sameBarRecords: sameBar.length,
  };
}
