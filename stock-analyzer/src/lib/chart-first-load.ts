/**
 * 첫 차트 로딩 순서 규칙.
 *
 * 분석실은 메인 차트 1개와 보조 시간봉(MTF) 6개를 함께 그린다.
 * 둘을 동시에 요청하면 메인 차트가 응답하기도 전에 600봉 요청 6개가
 * 같은 공급자·서버에 몰려 첫 차트가 늦어지고 업비트 429 위험도 커진다.
 * 메인 차트 응답(성공이든 실패든)이 끝난 뒤에만 MTF 를 시작하고,
 * 시작 간격도 짧게 유지해 첫 화면이 빨리 뜨게 한다.
 */
export const MTF_STAGGER_MS: Record<string, number> = {
  '1m': 150,
  '5m': 300,
  '15m': 450,
  '30m': 525,
  '1H': 600,
  '4H': 750,
  '1D': 900,
  '1W': 1050,
  '1M': 1200,
};

export function mtfStaggerDelayMs(timeframe: string): number {
  return MTF_STAGGER_MS[timeframe] ?? 0;
}

export function shouldStartMtfQuery(input: {
  variant: string;
  symbol: string;
  timeframe: string;
  target: string;
  mainChartSettled: boolean;
}): boolean {
  return input.variant === 'office'
    && Boolean(input.symbol)
    && input.timeframe !== input.target
    && input.mainChartSettled;
}
