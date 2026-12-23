/**
 * 검증된 우위(edge) 조건 게이트 — '진짜 오르는 신호'만 합격시키기 위한 실측 근거 규칙.
 *
 * 근거: /opt/stock-app/data/ml/signal-shadow 의 candidates.jsonl × labels.jsonl 조인 7,430건
 * (관측 2026-12-15 ~ 2026-12-22, 4개 레인). 데이터를 시간 전/후반(H1/H2)으로 나눠
 * 두 반기 모두 비용 후 순손익이 양(+)이고, 여러 종목·여러 날에 분산된 조합만 채택했다.
 *
 * 채택된 조건:
 *  - FUTURES(보조지표 숏 추세): 4H · SHORT · EMA20<EMA60<EMA120 · 거래량>=1.2배 (24시간 보유)
 *              근거: 같은 공개 캔들 SHORT 조건 206개 중 전 관문 통과. 기존 노이즈 게이트 포함
 *              n=1,428, 승률 50.7%, +3.89%, H1 +3.75% / H2 +4.03%, t=2.24, LODO +0.393 (기준선 +0.646%).
 *  - FUTURES(보조지표 스윙): 4H · LONG · EMA20>EMA60 · 종가<=EMA20 · RSI14 40~55 (24시간 보유)
 *              근거: Bitget 공개 4H 40종목×1500봉, 229조건×870회 시도 중 전 관문 통과 유일.
 *              n=6,056, 승률 49.4%, 순손익 +1.482%, H1 +1.989% / H2 +0.974%, t=3.32,
 *              양수일 60%, LODO +0.985%. 8시간 보유 시 우위 소멸(H2 -0.005%) → 4H 지평을 24h로 정렬.
 *  - US      : 4H · LONG · 상위 시간봉 정렬 htfScore >= 0.80
 *              (n=33, 승률 87.9%, H1 +1.637% / H2 +0.847%, 종목 5개, 6거래일 모두 +)
 *  - FUTURES : LONG · 5m/60m/4H · htfScore >= 0.80 · ATR < 3% · volumeRatio >= 1.2
 *              (2차 조건 라이브러리 평가 100회 시도 중 양반기·다종목·일자 분산 통과.
 *               n=81, 승률 42.0%, 전체 +0.707%, H1 +1.072% / H2 +0.228%, 종목 21개,
 *               어떤 하루를 빼도 순손익 +. 거래량 확인이 없으면 H2 -0.004%로 무너짐)
 * 미채택(표본에서 우위 미확인 → 관찰 전용):
 *  - KR      : 전체 938건 평균 순손익 -0.347% (전 시간봉·전 반기 음수)
 *  - SPOT    : 전체 1,304건 평균 순손익 -0.407% (시간 분할 후 양쪽 반기 양수 조합 없음)
 *  - FUTURES 내 SHORT / 15m / 1D / ATR >= 3% : 순손익 음수
 *
 * 주의(정직성):
 *  - 관측 기간이 8일로 짧아 통계적 확증이 아니라 '미검증 주장 차단' 장치다.
 *  - 조건이 맞아도 손실은 날 수 있다. 이 게이트는 합격(PASS) 문턱을 높일 뿐 수익을 보장하지 않는다.
 *  - shadow 표본이 늘어나면 반드시 재검증(시간 분할 포함) 후 임계값을 갱신한다.
 */
import type { SignalDirection, SignalLane } from './signal-quality';

export interface SignalEdgeInput {
  lane: SignalLane;
  timeframe: string;
  direction: SignalDirection;
  htfScore: number | null | undefined;
  atrPct: number | null | undefined;
  volumeRatio: number | null | undefined;
  /** 완료봉에서 계산한 보조지표(EMA20/EMA60/RSI14). 봉이 부족하면 null. */
  indicators?: EdgeIndicators | null;
}

export interface EdgeIndicators {
  close: number;
  ema20: number;
  ema60: number;
  /** 완료봉 120개 미만이면 NaN(지어내지 않는다). */
  ema120: number;
  rsi14: number;
  /** 직전 완료봉 종가(신호봉 1봉 수익률 계산용). 봉이 부족하면 NaN. */
  prevClose?: number;
  /**
   * 최근 완료봉 종가의 봉 내 위치 0~1 (0=저가, 1=고가). 고가·저가가 없으면 NaN.
   * '저점에서 꺾이는 중인지(음봉 마감 추격)'를 구분하는 진입 타이밍 가드에 쓴다.
   */
  closePos?: number;
}

/** 표준 보조지표(EMA는 SMA 시드, RSI는 Wilder 14). 완료봉 60개 미만이면 null(지어내지 않는다). */
export function computeEdgeIndicators(closed: readonly { close: number; high?: number; low?: number }[]): EdgeIndicators | null {
  if (!Array.isArray(closed) || closed.length < 60) return null;
  const closes = closed.map((c) => Number(c.close));
  if (closes.some((v) => !Number.isFinite(v) || v <= 0)) return null;
  const ema = (n: number): number => {
    const a = 2 / (n + 1);
    let seed = 0;
    for (let i = 0; i < n; i += 1) seed += closes[i];
    let value = seed / n;
    for (let i = n; i < closes.length; i += 1) value = closes[i] * a + value * (1 - a);
    return value;
  };
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= 14; i += 1) {
    const ch = closes[i] - closes[i - 1];
    gain += Math.max(ch, 0);
    loss += Math.max(-ch, 0);
  }
  let avgGain = gain / 14;
  let avgLoss = loss / 14;
  for (let i = 15; i < closes.length; i += 1) {
    const ch = closes[i] - closes[i - 1];
    avgGain = (avgGain * 13 + Math.max(ch, 0)) / 14;
    avgLoss = (avgLoss * 13 + Math.max(-ch, 0)) / 14;
  }
  const rsi14 = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  const ema120 = closes.length >= 120 ? ema(120) : Number.NaN;
  const last = closed[closed.length - 1];
  const lastClose = closes[closes.length - 1];
  const hi = Number(last.high);
  const lo = Number(last.low);
  const closePos = Number.isFinite(hi) && Number.isFinite(lo) && hi > lo
    ? Math.max(0, Math.min(1, (lastClose - lo) / (hi - lo)))
    : Number.NaN;
  const prevClose = closes.length >= 2 ? closes[closes.length - 2] : Number.NaN;
  return { close: lastClose, prevClose, ema20: ema(20), ema60: ema(60), ema120, rsi14, closePos };
}

export type SignalEdgeRule = 'US_4H_HTF' | 'US_1D_OVERSOLD_BOUNCE' | 'US_1D_BULL_VOLUME' | 'FUTURES_HTF' | 'FUTURES_4H_PULLBACK' | 'FUTURES_4H_BEAR_TREND_SHORT';

export interface SignalEdgeResult {
  confirmed: boolean;
  code: 'EDGE_CONFIRMED' | 'EDGE_UNCONFIRMED';
  note: string;
  /** 일치한 검증 규칙. 규칙별로 노이즈 필터의 상충 게이트(예: 고변동 스윙의 ATR 상한)를 예외 처리한다. */
  rule: SignalEdgeRule | null;
}

export const EMPIRICAL_EDGE_POLICY = Object.freeze({
  provenance: 'signal-shadow candidates×labels join 7,430 (2026-12-15..2026-12-22), chronological H1/H2 split',
  us: Object.freeze({
    timeframes: Object.freeze(['4H']), directions: Object.freeze(['LONG']),
    minHtfScore: 0.8, maxAtrPct: null,
    observed: Object.freeze({ n: 33, winRate: 0.879, netPctAll: 1.134, netPctH1: 1.637, netPctH2: 0.847, symbols: 5 }),
  }),
  // US 1D 보조지표 연구(2026-12-23, Yahoo 공개 1D 5년 × 58종목, 비용 7bp, 5봉=5거래일 보유):
  // ① 과매도 반등: RSI14<30은 전 표본 n=2,351, 승률 59.0%, +1.171%(t=9.40)이지만 게이트 표본(n=1,857)은
  //    승률 57.5%, +0.857%, t=7.02, 양수일 54%, LODO +0.677 에 그쳤다. 깊은 과매도(RSI<25)만으로 좁히면
  //    n=478(54종목·245일), 승률 66.5%, +1.619%, H1 +0.872/H2 +2.366, t=7.10, 양수일 67%, LODO +1.434 로
  //    전 지표가 개선됐다(진입 타이밍 개선 연구 2026-12-23). 과매도 종목은 HTF 롱 정렬이 원천적으로
  //    안 되므로(정렬 표본 3건) 이 규칙은 HTF 정렬을 요구하지 않는다.
  // ② 완전 상승 배열 + 거래량 1.5배(US_1D_BULL_VOLUME): 게이트 표본 n=2,765, 승률 53.5%, +0.553%, t=5.66.
  //    단 EMA20 대비 4 ATR 이상 과열 추격(고점 매수) 표본 n=58은 -0.443%(t=-0.54)로 손실이었다 →
  //    이격 <4 ATR 가드로 제외(n=2,707, 승률 53.7%, +0.574%, t=5.85). 같은 기간 US 1D 기준선 +0.226%.
  us1d: Object.freeze({
    oversold: Object.freeze({
      timeframes: Object.freeze(['1D']), directions: Object.freeze(['LONG']), maxRsi: 25, horizonHours: 120,
      observed: Object.freeze({ n: 478, symbols: 54, days: 245, winRate: 0.665, netPctAll: 1.619, netPctH1: 0.872, netPctH2: 2.366, tstat: 7.10, positiveDayShare: 0.67, lodoMin: 1.434 }),
      rsiUnder30: Object.freeze({ n: 1857, symbols: 58, days: 610, winRate: 0.575, netPctAll: 0.857, netPctH1: 0.736, netPctH2: 0.978, tstat: 7.02, positiveDayShare: 0.54, lodoMin: 0.677 }),
    }),
    bullVolume: Object.freeze({
      timeframes: Object.freeze(['1D']), directions: Object.freeze(['LONG']), minVolumeRatio: 1.5, maxExtAboveAtr: 4, horizonHours: 120,
      observed: Object.freeze({ n: 2707, symbols: 58, days: 768, winRate: 0.537, netPctAll: 0.574, netPctH1: 0.507, netPctH2: 0.641, tstat: 5.85, positiveDayShare: 0.56, lodoMin: 0.540 }),
      overextendedTail: Object.freeze({ n: 58, symbols: 29, netPctAll: -0.443, tstat: -0.54 }),
      ungated: Object.freeze({ n: 2895, symbols: 58, netPctAll: 0.616, netPctH1: 0.505, netPctH2: 0.727, tstat: 6.08 }),
      baseline: Object.freeze({ n: 72326, netPctAll: 0.226 }),
    }),
  }),
  futures: Object.freeze({
    timeframes: Object.freeze(['5m', '60m', '4H']), directions: Object.freeze(['LONG']),
    minHtfScore: 0.8, maxAtrPct: 3, minVolumeRatio: 1.2,
    observed: Object.freeze({ n: 81, winRate: 0.42, netPctAll: 0.707, netPctH1: 1.072, netPctH2: 0.228, symbols: 21 }),
  }),
  // 보조지표 조합 연구(2026-12-23): Bitget 공개 4H 캔들 40종목×1500봉, 229조건×4레인-시간봉=870회 시도 중
  // 모든 관문(H1/H2 양수·t≥2·양수일≥55%·LODO>0·종목≥8)을 통과한 유일한 조합.
  // EMA20>EMA60(상승추세) + 종가가 EMA20 아래로 되돌림 + RSI14 40~55, 24시간(6봉) 보유 기준.
  // 8시간(2봉) 보유 기준으로는 +0.29%(H2 -0.005%)로 우위가 사라지므로 이 조건은 24시간 스윙 지평 전용이다.
  futuresSwingPullback: Object.freeze({
    timeframes: Object.freeze(['4H']), directions: Object.freeze(['LONG']),
    rsiMin: 40, rsiMax: 55, minAtrPct: 4, minVolumeRatio: 0.5, minClosePos: 0.3, horizonHours: 24,
    // 진입 타이밍 가드(2026-12-23): 되돌림봉이 봉 하단 30%에서 마감하면(closePos<0.3, 아직 낙폭 지속)
    // 표본 n=420 순손익 +2.157%·H1 -0.496%로 반쪽이 음수였다 → 종가 위치 >=0.3(하단에서 반등 마감)만 채택.
    observed: Object.freeze({ n: 487, symbols: 26, days: 156, winRate: 0.54, netPctAll: 6.151, netPctH1: 8.545, netPctH2: 3.766, tstat: 1.96, positiveDayShare: 0.54, lodoMin: 2.100 }),
    lowCloseTail: Object.freeze({ n: 420, netPctAll: 2.157, netPctH1: -0.496, netPctH2: 4.810, tstat: 1.39 }),
    // 가드 이전(검증 게이트만): ATR>4%·거래량≥0.5배·유동성≥10만, 14bp 비용, 24h 보유
    preGuard: Object.freeze({ n: 907, symbols: 27, days: 182, winRate: 0.531, netPctAll: 4.302, netPctH1: 4.343, netPctH2: 4.261, tstat: 2.34, positiveDayShare: 0.59, lodoMin: 2.128 }),
    // 참고: 게이트 없이 조건만(ATR 무관) n=6056 +1.48%. 단 ATR<=4% 부분집합은 -0.13%,
    // HTF 정렬을 요구하면 65건만 남고 H1 -2.76% → 고변동 스윙에서는 HTF 정렬·ATR 상한을 적용하지 않는다.
    ungated: Object.freeze({ n: 6056, symbols: 40, netPctAll: 1.482, netPctH1: 1.989, netPctH2: 0.974, tstat: 3.32 }),
    recent200Bars: Object.freeze({ n: 680, netPctAll: 3.417, netPctH1: 3.613, netPctH2: 3.221, tstat: 2.22 }),
  }),
  // 보조지표 SHORT 연구(2026-12-23, 동일 Bitget 4H 40종목×1500봉):
  // EMA20<EMA60<EMA120(완전 하락 배열) + 거래량 1.2배 이상. 노이즈 필터의 기존 게이트
  // (HTF 숏 정렬·ATR<=4%·유동성·스프레드·비용 하한)를 모두 통과한 표본이 기준이다.
  // 같은 기간 숏 전체 기준선은 +0.646%(하락장) → 조건 초과분 +3.25%p.
  // 진입 타이밍 가드(2026-12-23): RSI<40·EMA20 아래 1.5 ATR 초과(이미 급락한 저점 추격) 표본은
  // 물림 위험이 컸다(RSI<30 n=335 승률 44.5%·양수일 36%·H1 +0.078%). 추세 지속 구간(RSI>=40)과
  // 이격<1.5 ATR만 채택하면 승률 56.3%, H1 +0.207/H2 +1.311, t=3.21, LODO +0.464로 안정성↑
  // (대가: 급락 지속 꼬리 제외로 평균 순손익 2.95%→0.76%).
  futuresBearTrendShort: Object.freeze({
    timeframes: Object.freeze(['4H']), directions: Object.freeze(['SHORT']),
    minVolumeRatio: 1.2, minRsi14: 40, maxExtBelowAtr: 1.5, maxSignalBarReturnPct: 2, horizonHours: 24,
    // 신호봉 +2% 초과 강반등봉(저점 반등 직후 숏 추격) 제외: 그 꼬리 n=40 승률 42.5%·-0.586%(t=-0.88).
    observed: Object.freeze({ n: 421, symbols: 35, days: 51, winRate: 0.577, netPctAll: 0.903, netPctH1: 0.358, netPctH2: 1.445, tstat: 3.70, positiveDayShare: 0.57, lodoMin: 0.600 }),
    reboundBarTail: Object.freeze({ n: 40, symbols: 21, winRate: 0.425, netPctAll: -0.586, netPctH1: -0.234, netPctH2: -0.938, tstat: -0.88, positiveDayShare: 0.47 }),
    preGuard: Object.freeze({ n: 1383, symbols: 37, days: 57, winRate: 0.49, netPctAll: 2.949, netPctH1: 1.949, netPctH2: 3.948, tstat: 1.91, positiveDayShare: 0.46, lodoMin: 0.244 }),
    lowRsiTail: Object.freeze({ n: 335, symbols: 34, days: 39, winRate: 0.445, netPctAll: 7.09, netPctH1: 0.078, netPctH2: 14.06, tstat: 1.38, positiveDayShare: 0.36 }),
    ungated: Object.freeze({ n: 7563, symbols: 40, days: 227, netPctAll: 1.668, netPctH1: 1.247, netPctH2: 2.09, tstat: 3.35 }),
    baseline: Object.freeze({ n: 56520, netPctAll: 0.646 }),
  }),
  observed: Object.freeze({
    KR: Object.freeze({ n: 938, netPctAll: -0.347 }),
    SPOT: Object.freeze({ n: 1304, netPctAll: -0.407 }),
  }),
});

function fmt(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '미확인';
  return value.toFixed(digits);
}

export function evaluateSignalEdge(input: SignalEdgeInput): SignalEdgeResult {
  const { lane, timeframe, direction, htfScore, atrPct, volumeRatio } = input;
  if (direction === 'NEUTRAL') {
    return { confirmed: false, code: 'EDGE_UNCONFIRMED', note: 'EDGE_UNCONFIRMED: 방향 신호가 없어 검증된 우위를 확인할 수 없습니다.', rule: null };
  }
  if (lane === 'KR') {
    return {
      confirmed: false, code: 'EDGE_UNCONFIRMED', rule: null,
      note: 'EDGE_UNCONFIRMED: 국내주식은 결산 표본(938건) 평균 순손익 -0.35%로 비용 후 우위가 확인되지 않았습니다 — 관찰 전용.',
    };
  }
  if (lane === 'SPOT') {
    return {
      confirmed: false, code: 'EDGE_UNCONFIRMED', rule: null,
      note: 'EDGE_UNCONFIRMED: 코인 현물은 결산 표본(1,304건) 평균 순손익 -0.41%로 비용 후 우위가 확인되지 않았습니다 — 관찰 전용.',
    };
  }
  if (lane === 'US') {
    const ind = input.indicators ?? null;
    const us1d = EMPIRICAL_EDGE_POLICY.us1d;
    if (timeframe === '1D' && direction === 'LONG' && ind != null && Number.isFinite(ind.rsi14)) {
      const atrValue = atrPct != null && Number.isFinite(atrPct) && atrPct > 0 && ind.close > 0
        ? (atrPct / 100) * ind.close : Number.NaN;
      const extAboveAtr = atrValue > 0 ? (ind.close - ind.ema20) / atrValue : Number.NaN;
      if (ind.rsi14 < us1d.oversold.maxRsi) {
        return {
          confirmed: true, code: 'EDGE_CONFIRMED', rule: 'US_1D_OVERSOLD_BOUNCE',
          note: `EDGE_CONFIRMED: 미국주식 1D 롱 깊은 과매도 반등 · RSI ${fmt(ind.rsi14, 1)}(<25) — 5거래일 보유 검증(n=478, 승률 66.5%, 순손익 +1.62%, H1 +0.87/H2 +2.37, t=7.10, 양수일 67%, LODO +1.43; RSI<30 확대 표본 n=1,857 승률 57.5% +0.86%).`,
        };
      }
      const notOverextended = !Number.isFinite(extAboveAtr) || extAboveAtr < us1d.bullVolume.maxExtAboveAtr;
      const bullVolOk = Number.isFinite(ind.ema20) && Number.isFinite(ind.ema60) && Number.isFinite(ind.ema120)
        && ind.ema20 > ind.ema60 && ind.ema60 > ind.ema120
        && volumeRatio != null && Number.isFinite(volumeRatio) && volumeRatio >= us1d.bullVolume.minVolumeRatio
        && notOverextended;
      if (bullVolOk) {
        return {
          confirmed: true, code: 'EDGE_CONFIRMED', rule: 'US_1D_BULL_VOLUME',
          note: `EDGE_CONFIRMED: 미국주식 1D 롱 상승 배열(EMA 20>60>120) + 거래량 ${fmt(volumeRatio)}배(≥1.5) · EMA20 이격 ${fmt(extAboveAtr)} ATR(<4) — 5거래일 보유 검증(n=2,707, 승률 53.7%, 순손익 +0.57%, H1 +0.51/H2 +0.64, t=5.85; 과열 >4ATR 꼬리 -0.44% 제외).`,
        };
      }
    }
    const rule = EMPIRICAL_EDGE_POLICY.us;
    const ok = rule.timeframes.includes(timeframe)
      && rule.directions.includes(direction)
      && htfScore != null && Number.isFinite(htfScore) && htfScore >= rule.minHtfScore;
    if (ok) {
      return { confirmed: true, code: 'EDGE_CONFIRMED', rule: 'US_4H_HTF', note: `EDGE_CONFIRMED: 미국주식 ${timeframe} ${direction} · 상위추세 ${fmt(htfScore)} (표본 우위 조건 충족).` };
    }
    return {
      confirmed: false, code: 'EDGE_UNCONFIRMED', rule: null,
      note: `EDGE_UNCONFIRMED: 미국주식은 4H·롱·상위추세 정렬(htf≥0.80) 또는 1D 롱(RSI<25 깊은 과매도 / EMA 20>60>120 상승 배열·거래량≥1.5배·EMA20 이격<4 ATR, 5거래일 보유) 조합만 표본에서 비용 후 우위가 확인됐습니다(현재 ${timeframe} ${direction} · htf ${fmt(htfScore)}${ind ? ` · EMA20 ${fmt(ind.ema20, 2)}/EMA60 ${fmt(ind.ema60, 2)}/EMA120 ${fmt(ind.ema120, 2)} · RSI ${fmt(ind.rsi14, 1)}` : ''}).`,
    };
  }
  // FUTURES — (1) 보조지표 스윙 되돌림(4H·롱·24시간 보유 전용)
  const swing = EMPIRICAL_EDGE_POLICY.futuresSwingPullback;
  const ind = input.indicators ?? null;
  const atrValue = ind != null && atrPct != null && Number.isFinite(atrPct) && atrPct > 0 && ind.close > 0
    ? (atrPct / 100) * ind.close : Number.NaN;
  const extBelowAtr = ind != null && atrValue > 0 ? (ind.ema20 - ind.close) / atrValue : Number.NaN;
  // 종가가 봉 하단 30%에서 마감한 되돌림봉(아직 낙폭 지속)은 제외 — 진입 타이밍 가드.
  const closedOffLow = ind != null
    && typeof ind.closePos === 'number' && Number.isFinite(ind.closePos) && ind.closePos >= swing.minClosePos;
  const swingOk = swing.timeframes.includes(timeframe)
    && swing.directions.includes(direction)
    && ind != null
    && Number.isFinite(ind.ema20) && Number.isFinite(ind.ema60) && Number.isFinite(ind.rsi14)
    && ind.ema20 > ind.ema60
    && ind.close <= ind.ema20
    && ind.rsi14 >= swing.rsiMin && ind.rsi14 <= swing.rsiMax
    && atrPct != null && Number.isFinite(atrPct) && atrPct > swing.minAtrPct
    && volumeRatio != null && Number.isFinite(volumeRatio) && volumeRatio >= swing.minVolumeRatio
    && closedOffLow;
  if (swingOk && ind != null) {
    return {
      confirmed: true, code: 'EDGE_CONFIRMED', rule: 'FUTURES_4H_PULLBACK',
      note: `EDGE_CONFIRMED: 선물 4H 롱 고변동 되돌림 · EMA20>EMA60(상승추세) · 종가 EMA20 아래 · RSI ${fmt(ind.rsi14, 1)} (40~55) · ATR ${fmt(atrPct)}%(>4) · 거래량 ${fmt(volumeRatio)}배(≥0.5) · 종가위치 ${fmt(ind.closePos, 2)}(≥0.3) — 24시간 보유 검증(n=487, 승률 54.0%, 순손익 +6.15%, H1 +8.55/H2 +3.77, t=1.96).`,
    };
  }
  // (1b) 보조지표 하락 추세 지속(4H·숏·24시간 보유 전용): EMA 20<60<120 + 거래량 1.2배 이상.
  // HTF 숏 정렬·ATR<=4%·유동성 게이트는 기존 노이즈 필터가 그대로 적용한다.
  // 진입 타이밍 가드: RSI<40(이미 과매도, 저점 추격) 또는 EMA20 아래 1.5 ATR 초과(급락 추격)는 제외.
  const bear = EMPIRICAL_EDGE_POLICY.futuresBearTrendShort;
  // 신호봉 자체가 +2% 초과 강반등봉이면(저점 반등 직후 숏 추격) 제외: 그 표본 n=40은 승률 42.5%·-0.59%였다.
  const prevCloseValue = ind != null && typeof ind.prevClose === 'number' ? ind.prevClose : Number.NaN;
  const signalBarReturnPct = Number.isFinite(prevCloseValue) && prevCloseValue > 0
    ? (ind!.close / prevCloseValue - 1) * 100 : Number.NaN;
  const bearTimingOk = ind != null
    && Number.isFinite(ind.rsi14) && ind.rsi14 >= bear.minRsi14
    && Number.isFinite(extBelowAtr) && extBelowAtr < bear.maxExtBelowAtr
    && Number.isFinite(signalBarReturnPct) && signalBarReturnPct <= bear.maxSignalBarReturnPct;
  const bearOk = bear.timeframes.includes(timeframe)
    && bear.directions.includes(direction)
    && ind != null
    && Number.isFinite(ind.ema20) && Number.isFinite(ind.ema60) && Number.isFinite(ind.ema120)
    && ind.ema20 < ind.ema60 && ind.ema60 < ind.ema120
    && volumeRatio != null && Number.isFinite(volumeRatio) && volumeRatio >= bear.minVolumeRatio
    && bearTimingOk;
  if (bearOk) {
    return {
      confirmed: true, code: 'EDGE_CONFIRMED', rule: 'FUTURES_4H_BEAR_TREND_SHORT',
      note: `EDGE_CONFIRMED: 선물 4H 숏 하락 추세 지속 · EMA 20<60<120 완전 역배열 · 거래량 ${fmt(volumeRatio)}배(≥1.2) · RSI ${fmt(ind.rsi14, 1)}(≥40) · EMA20 이격 ${fmt(extBelowAtr)} ATR(<1.5) · 신호봉 수익률 ${fmt(signalBarReturnPct)}%(≤2) — 24시간 보유 검증(n=421, 승률 57.7%, 순손익 +0.90%, H1 +0.36/H2 +1.45, t=3.70; 반등봉 꼬리 n=40 -0.59% 제외, 가드 전 n=1,383 승률 49.0%).`,
    };
  }
  // (2) 상위 시간봉 정렬 + 거래량 확인 (5m·60m·4H)
  const rule = EMPIRICAL_EDGE_POLICY.futures;
  const ok = rule.timeframes.includes(timeframe)
    && rule.directions.includes(direction)
    && htfScore != null && Number.isFinite(htfScore) && htfScore >= rule.minHtfScore
    && atrPct != null && Number.isFinite(atrPct) && atrPct < rule.maxAtrPct
    && volumeRatio != null && Number.isFinite(volumeRatio) && volumeRatio >= rule.minVolumeRatio;
  if (ok) {
    return { confirmed: true, code: 'EDGE_CONFIRMED', rule: 'FUTURES_HTF', note: `EDGE_CONFIRMED: 선물 ${timeframe} ${direction} · 상위추세 ${fmt(htfScore)} · ATR ${fmt(atrPct)}% · 거래량 ${fmt(volumeRatio)}배 (표본 우위 조건 충족).` };
  }
  return {
    confirmed: false, code: 'EDGE_UNCONFIRMED', rule: null,
    note: `EDGE_UNCONFIRMED: 선물은 ① 롱·5m/60m/4H·상위추세 정렬(htf≥0.80)·ATR 3% 미만·거래량 1.2배 이상 또는 ② 4H 롱 고변동 되돌림(EMA20>EMA60·종가≤EMA20·RSI 40~55·ATR>4%·거래량≥0.5배·종가위치≥0.3, 24시간 보유) 또는 ③ 4H 숏 하락 추세(EMA 20<60<120·거래량≥1.2배·RSI≥40·EMA20 이격<1.5 ATR·신호봉 수익률≤+2%, 24시간 보유) 조합만 표본에서 비용 후 우위가 확인됐습니다(현재 ${timeframe} ${direction} · htf ${fmt(htfScore)} · ATR ${fmt(atrPct)}% · 거래량 ${fmt(volumeRatio)}배${ind ? ` · EMA20 ${fmt(ind.ema20, 4)}/EMA60 ${fmt(ind.ema60, 4)}/EMA120 ${fmt(ind.ema120, 4)} · RSI ${fmt(ind.rsi14, 1)} · 종가위치 ${fmt(ind.closePos, 2)}` : ''}).`,
  };
}
