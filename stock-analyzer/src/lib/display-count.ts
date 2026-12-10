/**
 * '0' 과 '아직 모름' 을 구분해 세는 배지.
 * 로딩/실패 상태에서 `?? 0` 으로 0건을 표시하면 사용자는 "알림이 없다"고 오해한다.
 */
export function displayCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return String(value);
}

/** 원가가 0/미확인이면 수익률은 0% 가 아니라 '알 수 없음' 이다. */
export function portfolioReturnRate(cost: number | null | undefined, value: number | null | undefined): number | null {
  if (cost == null || value == null) return null;
  if (!Number.isFinite(cost) || !Number.isFinite(value) || cost <= 0) return null;
  return ((value - cost) / cost) * 100;
}

/** 로딩/실패(null)는 '미확인', 실제 0 은 '0건' 으로 구분해 주문 수를 표시한다. */
export function displayCountUnit(value: number | null | undefined, unit = '건'): string {
  if (value == null || !Number.isFinite(value)) return '미확인';
  return `${value}${unit}`;
}
