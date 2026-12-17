/**
 * 그림자 학습 입력 시간봉 필터.
 *
 * 화면·스캐너는 단타 5m · 스윙 4H 만 사용한다. 과거 수집분(15m/1H 등)을 학습에 섞으면
 * 입력 분포가 다른 표본이 학습을 지배해(실측 FUTURES 15m LONG 승률 12.3%) 정작 화면의
 * 5m/4H 카드와 맞지 않는 필터가 만들어진다. 학습과 적용의 시간봉을 일치시킨다.
 */
const KNOWN_TIMEFRAMES = new Set(['1m', '3m', '5m', '15m', '1H', '4H', '1D']);

export function normalizeTrainTimeframe(tf: string): string {
  const text = String(tf ?? '').trim();
  if (text === '60m') return '1H';
  return KNOWN_TIMEFRAMES.has(text) ? text : text;
}

export function parseTrainTimeframes(raw: string | undefined): Set<string> {
  const values = String(raw ?? '5m,4H')
    .split(',')
    .map((value) => normalizeTrainTimeframe(value))
    .filter(Boolean);
  return new Set(values);
}

export function trainTimeframeEligible(timeframe: string, allowed: ReadonlySet<string>): boolean {
  if (allowed.size === 0) return true;
  return allowed.has(normalizeTrainTimeframe(timeframe));
}
