/**
 * 차트 표시용 공통 서식 — 가격·등락·데이터 상태.
 *
 * 트레이딩 탭(픽셀 화면)과 AI차트가 같은 규칙으로 숫자를 읽도록 만든다.
 * 모르는 값은 0 으로 바꾸지 않고 '-' 또는 '확인 불가'로 남긴다.
 */
import type { AnalysisMarket } from './analysis-selection.tsx';
import { chartTimeframeSeconds } from './chart-candle-normalizer.ts';
import type { UnifiedChartData } from './unified-chart-data.ts';

export type ChartDataStatus = 'loading' | 'ok' | 'delayed' | 'stale' | 'insufficient' | 'unavailable';

export function formatChartPrice(value: number | null | undefined, market: AnalysisMarket): string {
  if (value == null || !Number.isFinite(value)) return '-';
  if (market === 'US') {
    return `$${value.toLocaleString('ko-KR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (market === 'BITGET') {
    return `${value.toLocaleString('ko-KR', { maximumFractionDigits: value >= 1000 ? 2 : 8 })} USDT`;
  }
  return `${value.toLocaleString('ko-KR', { maximumFractionDigits: value >= 1000 ? 0 : 8 })}원`;
}

/**
 * 가격축 소수 자릿수 — 차트 눈금이 통화 단위와 맞도록.
 * 원화는 정수(176,100), 달러는 2자리, 코인은 가격 크기에 따라 2~8자리.
 */
export function chartPricePrecision(market: AnalysisMarket, price: number | null | undefined): number {
  if (market === 'US') return price != null && Number.isFinite(price) && Math.abs(price) < 1 ? 4 : 2;
  if (market === 'UPBIT' || market === 'BITGET') {
    if (price == null || !Number.isFinite(price)) return 2;
    const size = Math.abs(price);
    if (size >= 1_000) return 2;
    if (size >= 0.1) return 4;
    if (size >= 0.01) return 6;
    return 8;
  }
  return 0;
}

export function formatChartPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '-';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

/**
 * 종목 표기 — 코인은 '표시명(XRP)'과 '심볼(KRW-XRP)'이 같은 자산을 두 번 쓰게 되므로
 * 중복이면 심볼 하나만 적는다(예: FIGHT · FIGHTUSDT → FIGHTUSDT).
 * 주식은 회사명과 종목코드가 서로 다른 정보라 둘 다 남긴다.
 */
export function formatAssetLabel(name: string | null | undefined, symbol: string | null | undefined): string {
  const sym = (symbol ?? '').trim();
  const nm = (name ?? '').trim();
  if (!sym) return nm || '-';
  if (!nm) return sym;
  const upperName = nm.toUpperCase();
  const upperSym = sym.toUpperCase();
  const base = upperSym.replace(/^(KRW-|USD-)/, '').replace(/(USDT|USDC|USD|KRW)$/, '');
  if (upperName === upperSym || upperName === base) return sym;
  return `${nm} · ${sym}`;
}

/**
 * 4시장 공통 유의문구 — 같은 '참고 의견·주문 지시 아님' 원칙 위에 시장별 특성만 덧붙인다.
 * 시장마다 문구가 달라 보이지 않도록 종합분석·실시간분석이 이 함수 하나를 쓴다.
 */
export function marketDisclaimer(market: AnalysisMarket): string {
  const common = '규칙 기반 참고 의견입니다. 수익을 보장하지 않고 주문 지시가 아닙니다.';
  const trading = ' 자동매매는 승격된 전략만 주문합니다.';
  if (market === 'KR') {
    return `${common} 국내주식은 정규장 체결가·종가 기준이고, 지지·저항은 최근 캔들 기준입니다.${trading}`;
  }
  if (market === 'US') {
    return `${common} 미국주식은 현지 정규장 기준이며 환율·시간외 변동은 반영되지 않습니다.${trading}`;
  }
  if (market === 'BITGET') {
    return `${common} 코인 선물은 레버리지·청산 위험이 있고, 표시 가격은 비트겟 공개 시세 기준입니다.${trading}`;
  }
  return `${common} 코인 현물은 24시간 거래와 거래소별 시세 차이가 있습니다.${trading}`;
}

export function latestCandleSourceTimeMs(data: UnifiedChartData | undefined): number | null {
  const latest = data?.normalization.candles.at(-1);
  if (!latest || !Number.isSafeInteger(latest.time) || latest.time <= 0) return null;
  return latest.time * 1_000;
}

export function chartDataStatus(
  data: UnifiedChartData | undefined,
  failed: boolean,
  now = Date.now(),
  options: { loading?: boolean } = {},
): ChartDataStatus {
  if (failed) return 'unavailable';
  // 첫 요청이 아직 진행 중인 상태를 '데이터 부족'으로 분류하면 화면에
  // 데이터 부족이 잠깐 표시되고, 실패 시 '데이터 부족 → 연결 오류'라는
  // 잘못된 기록이 남는다. 로딩과 실제 부족을 구분한다.
  if (!data && options.loading) return 'loading';
  if (!data || data.normalization.candles.length < 2) return 'insufficient';
  const sourceTimeMs = latestCandleSourceTimeMs(data);
  if (sourceTimeMs == null || !Number.isFinite(now) || sourceTimeMs > now) return 'delayed';
  const interval = chartTimeframeSeconds(data.timeframe) * 1_000;
  const longFrame = data.timeframe === '1D' || data.timeframe === '1W' || data.timeframe === '1M';
  const delayedAfter = longFrame
    ? interval * 2
    : Math.max(interval * 2, 10 * 60_000);
  const staleAfter = longFrame
    ? interval * 5
    : Math.max(interval * 3, 30 * 60_000);
  const age = now - sourceTimeMs;
  if (age > staleAfter) return 'stale';
  if (age > delayedAfter) return 'delayed';
  return 'ok';
}

export function chartDataStatusLabel(status: ChartDataStatus): string {
  return {
    loading: '확인 중',
    ok: '정상',
    delayed: '지연',
    stale: '오래된 데이터',
    insufficient: '데이터 부족',
    unavailable: '연결 오류',
  }[status];
}
