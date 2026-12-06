/**
 * 일봉 수집 파이프라인 신선도/세션 판정 (pure helpers).
 *
 * 배경(실측 2026-12-01):
 *  - `MPL_SUITE_GROUPS` 로 도는 run-stock-market-suite.js 는 dataset summary 에
 *    `lastTimestamp` 를 남기지만, 그 값을 현재 시각과 비교하는 곳이 없었다.
 *    → Yahoo 가 오래된/부분 봉을 돌려줘도 status:"pass" 로 기록될 수 있었다.
 *  - 그래서 수집 래퍼(scripts/stock-daily-collect.js)가 이 모듈로 신선도를 계산해
 *    STALE 을 운영자에게 드러낸다(성공으로 위장하지 않음).
 *
 * 여기서는 순수 계산만 한다. 파일/네트워크 접근 없음(테스트 가능).
 */

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** 정규장(UTC 분 단위). 주말 판정은 isSessionOpen 에서 별도 처리. */
export const MARKET_SESSIONS_UTC = Object.freeze({
  US_STOCK: Object.freeze({ openMinutes: 14 * 60 + 30, closeMinutes: 21 * 60 }), // 09:30-16:00 ET (EST)
  KR_STOCK: Object.freeze({ openMinutes: 0, closeMinutes: 6 * 60 + 30 }), // 09:00-15:30 KST
});

export function utcMinutesOfDay(atMs) {
  if (!Number.isFinite(atMs)) return null;
  const date = new Date(atMs);
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

export function isWeekendUtc(atMs) {
  if (!Number.isFinite(atMs)) return false;
  const day = new Date(atMs).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * 수집 시점이 정규장 진행 중인지.
 * 장중에 일봉을 받으면 마지막 봉이 "미완성"일 수 있으므로 경고 대상이다.
 * (휴장일 달력은 반영하지 않는다 — 알려진 한계. 주말만 근사 처리.)
 */
export function isSessionOpen({ market, atMs }) {
  const session = MARKET_SESSIONS_UTC[String(market ?? "").toUpperCase()];
  if (!session || !Number.isFinite(atMs)) return null;
  if (isWeekendUtc(atMs)) return false;
  const minutes = utcMinutesOfDay(atMs);
  return minutes >= session.openMinutes && minutes < session.closeMinutes;
}

/**
 * 마지막 봉 신선도.
 * toleranceHours 기본 96h: 주말(2일) + 공휴일 1일 + 수집 오차를 덮는다.
 */
export function computeBarFreshness({ observedAt, lastBarAt, toleranceHours = 96 } = {}) {
  const tolerance = Number.isFinite(toleranceHours) ? toleranceHours : 96;
  if (!Number.isFinite(observedAt) || !Number.isFinite(lastBarAt) || lastBarAt <= 0) {
    return { status: "UNKNOWN", lastBarAt: Number.isFinite(lastBarAt) ? lastBarAt : null, ageHours: null, toleranceHours: tolerance, reason: "last_bar_timestamp_missing" };
  }
  const ageHours = Number(((observedAt - lastBarAt) / HOUR_MS).toFixed(2));
  return {
    status: ageHours > tolerance ? "STALE" : "FRESH",
    lastBarAt,
    ageHours,
    toleranceHours: tolerance,
    reason: ageHours > tolerance ? "last_bar_older_than_tolerance" : null,
  };
}

/**
 * 스위트 결과 리포트에서 데이터셋별 신선도를 뽑아 전체 판정을 만든다.
 * - 데이터셋이 하나도 없거나 lastTimestamp 가 없으면 UNKNOWN
 * - 하나라도 STALE 이면 전체 STALE (가장 오래된 봉 기준으로 보고)
 */
export function evaluateReportFreshness({ report, observedAt, toleranceHours = 96 } = {}) {
  const datasets = Array.isArray(report?.datasets) ? report.datasets : [];
  const perDataset = datasets.map((dataset) => {
    const freshness = computeBarFreshness({
      observedAt,
      lastBarAt: Number(dataset?.lastTimestamp),
      toleranceHours,
    });
    return {
      id: dataset?.id ?? null,
      market: dataset?.market ?? null,
      status: dataset?.status ?? null,
      ...freshness,
    };
  });
  const stale = perDataset.filter((row) => row.status === "STALE").map((row) => row.id);
  const unknown = perDataset.filter((row) => row.status === "UNKNOWN").map((row) => row.id);
  const ages = perDataset.map((row) => row.ageHours).filter((value) => Number.isFinite(value));
  const status = perDataset.length === 0 || unknown.length > 0
    ? "UNKNOWN"
    : (stale.length > 0 ? "STALE" : "FRESH");
  return {
    status,
    toleranceHours,
    observedAt,
    datasetCount: perDataset.length,
    oldestAgeHours: ages.length ? Math.max(...ages) : null,
    staleDatasetIds: stale,
    unknownDatasetIds: unknown,
    datasets: perDataset,
  };
}
