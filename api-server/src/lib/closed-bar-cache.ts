// 스캐너는 완료된 봉만 사용한다(데이터 신선도 원칙). 따라서 시간봉의 캔들 집합은
// 다음 봉이 마감될 때만 바뀐다. 캐시가 마지막 봉 마감 이후에 저장됐다면 그 봉까지
// 포함하고 있으므로, 다음 봉 마감 전까지는 공급자를 다시 부르지 않고 로컬을 읽는다.
// (정각 마감 직후 공급자 반영 지연을 피하려 1초 유예를 둔다.)
export const CLOSED_BAR_BUCKET_MS: Record<string, number> = {
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '60m': 3_600_000,
  '1H': 3_600_000,
  '4H': 14_400_000,
  '1D': 86_400_000,
};

export function closedBarCacheFresh(
  savedAtMs: number,
  timeframe: string,
  nowMs: number = Date.now(),
): boolean {
  const bucket = CLOSED_BAR_BUCKET_MS[String(timeframe)];
  if (!bucket || !Number.isFinite(savedAtMs) || savedAtMs <= 0) return false;
  const lastClose = Math.floor(nowMs / bucket) * bucket;
  return savedAtMs >= lastClose + 1_000;
}
