/**
 * 횡단면(크로스섹션) 랭킹 백테스트 — "방향 예측" 대신 "종목 줄 세우기".
 *
 * 왜 이렇게 하는가:
 *  - 한 종목의 미래를 맞히면 관측이 수천 건뿐이라 실력과 우연을 구분할 수 없다.
 *  - 여러 종목을 같은 시점에 줄 세우면 관측이 종목 수 × 시점 수로 늘어나 판정이 가능해진다.
 *
 * 규칙(정직성):
 *  - 확률은 워크포워드 OOS 예측만 넣는다(학습 구간 예측 금지).
 *  - 진입은 신호 다음 봉 시가, 청산은 H봉 뒤 종가. 왕복 비용을 뺀 net 으로만 판정한다.
 *  - 비교 기준(벤치마크)은 같은 시점 전 종목 동일가중 수익이다. 이걸 못 이기면 '종목 선택 능력'이 없다.
 *  - 결과는 관측값이다. 실주문 근거가 아니며, 표본이 모자라면 판정하지 않는다.
 */
import type { Candle } from './ml-split';

export interface CrossSeries {
  symbol: string;
  /** 워크포워드 OOS 예측 시점(오름차순). */
  timestamps: readonly string[];
  probabilities: readonly number[];
  /** 같은 종목의 봉(확률 시점과 ts 로 매칭한다). */
  candles: readonly Candle[];
}

export interface CrossSectionOptions {
  /** 그 시점에 롱으로 담을 상위 종목 수. */
  topK: number;
  /** 보유 봉 수(신호 다음 봉 진입 → H봉 뒤 종가 청산). */
  horizon: number;
  /** 왕복 비용(bps). 시장 비용표 값을 그대로 넣는다. */
  costRoundTripBps: number;
  /** 이 수보다 적은 종목이 관측된 시점은 건너뛴다(2~3종목 줄 세우기는 의미 없음). */
  minUniverse?: number;
  /** 가중 방식: 동일가중 또는 변동성 역수 가중(변동성 타깃). */
  weighting?: 'equal' | 'volTarget';
  /** 변동성 계산 창(봉 수). */
  volWindow?: number;
  /**
   * 진입 간격(봉 수). 기본값은 horizon(비중첩) — 겹치는 포지션은 자본 대비 손익을 부풀린다.
   * 1 로 두면 매 봉 진입(중첩)이며, 그 경우 MDD 는 '%p 누적'으로만 읽어야 한다.
   */
  stride?: number;
  /**
   * 연 변동성 목표(%). 주면 실현 변동성에 반비례해 포지션을 줄이거나 늘린다(상한 1.5배).
   * null 이면 사이징 없음.
   */
  targetVolAnnualPct?: number | null;
  /** 드로다운 감속: peak 대비 startPct% 하락하면 노출을 minScale 까지 줄인다. */
  drawdownThrottle?: { startPct: number; minScale: number } | null;
  /** 전체 트레이드 목록을 결과에 담을지(PBO 계산용). */
  includeTrades?: boolean;
}

export interface CrossSectionTrade {
  ts: string;
  symbols: string[];
  weights: number[];
  grossPct: number;
  netPct: number;
  benchmarkPct: number | null;
}

export interface CrossSectionResult {
  days: number;
  trades: number;
  topK: number;
  horizon: number;
  costRoundTripBps: number;
  avgNetPct: number | null;
  benchmarkAvgPct: number | null;
  alphaPct: number | null;
  hitRate: number | null;
  sharpe: number | null;
  maxDrawdownPct: number | null;
  annualizedTurnover: number | null;
  /** 평균 노출(1=풀, 0.3=30%). 사이징 없으면 1. */
  exposureAvg: number | null;
  sizing: {
    targetVolAnnualPct: number | null;
    drawdownThrottle: { startPct: number; minScale: number } | null;
  };
  verdict: 'INSUFFICIENT' | 'NO_EDGE' | 'COST_DOMINATED' | 'BENCHMARK_LAGGED' | 'OBSERVATION_ONLY';
  reasons: string[];
  sample: CrossSectionTrade[];
  /** includeTrades=true 일 때만 채워진다(PBO 입력). */
  tradesAll?: CrossSectionTrade[];
  note: string;
}

const ROUND = (value: number, digits = 3): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/** ATR% — 변동성 타깃 가중에 쓴다(봉의 고저 범위 기준, 종가 대비 %). */
function atrPctAt(candles: readonly Candle[], index: number, window: number): number | null {
  if (index < window) return null;
  let sum = 0;
  for (let cursor = index - window + 1; cursor <= index; cursor += 1) {
    const bar = candles[cursor];
    const previous = candles[cursor - 1];
    const close = bar.close;
    if (!(close > 0) || !previous) return null;
    const trueRange = Math.max(
      bar.high - bar.low,
      Math.abs(bar.high - previous.close),
      Math.abs(bar.low - previous.close),
    );
    sum += (trueRange / close) * 100;
  }
  return sum / window;
}

/**
 * 횡단면 백테스트 본체. 시점 합집합을 돌며 상위 K 종목을 같은 비중으로 담는다.
 */
export function crossSectionalBacktest(
  series: readonly CrossSeries[],
  options: CrossSectionOptions,
): CrossSectionResult {
  const topK = Math.max(1, Math.trunc(options.topK));
  const horizon = Math.max(1, Math.trunc(options.horizon));
  const costPct = options.costRoundTripBps / 100;
  const minUniverse = Math.max(2, Math.trunc(options.minUniverse ?? 4));
  const weighting = options.weighting ?? 'equal';
  const volWindow = Math.max(2, Math.trunc(options.volWindow ?? 14));
  const stride = Math.max(1, Math.trunc(options.stride ?? horizon));
  const targetVol = options.targetVolAnnualPct ?? null;
  const throttle = options.drawdownThrottle ?? null;

  // 종목별 조회 구조: ts → { probability, candleIndex }
  const lookup = series.map((item) => {
    const indexByTs = new Map<string, number>();
    item.candles.forEach((candle, index) => indexByTs.set(candle.ts, index));
    const byStamp = new Map<string, { probability: number; candleIndex: number }>();
    item.timestamps.forEach((ts, index) => {
      const candleIndex = indexByTs.get(ts);
      const probability = item.probabilities[index];
      if (candleIndex == null) return;
      if (!Number.isFinite(probability)) return;
      byStamp.set(ts, { probability, candleIndex });
    });
    return { symbol: item.symbol, candles: item.candles, byStamp };
  });

  const allStamps = [...new Set(lookup.flatMap((item) => [...item.byStamp.keys()]))].sort();

  const trades: CrossSectionTrade[] = [];
  // 사이징 상태
  const netHistory: number[] = [];
  let equity = 1;
  let peak = 1;
  let scaleSum = 0;
  // 비중첩 진입: 기준 시리즈의 봉 인덱스로 stride 간격을 강제한다(겹치는 포지션 금지).
  const anchorIndexByTs = new Map<string, number>();
  const anchor = lookup[0];
  if (anchor) {
    anchor.candles.forEach((candle, index) => anchorIndexByTs.set(candle.ts, index));
  }
  let lastEntryAnchorIndex = -Infinity;
  for (const ts of allStamps) {
    const anchorIndex = anchorIndexByTs.get(ts);
    if (anchorIndex != null) {
      if (lastEntryAnchorIndex !== -Infinity && anchorIndex - lastEntryAnchorIndex < stride) continue;
    }
    const rows = lookup
      .map((item) => {
        const hit = item.byStamp.get(ts);
        if (!hit) return null;
        return {
          symbol: item.symbol,
          probability: hit.probability,
          candles: item.candles,
          index: hit.candleIndex,
        };
      })
      .filter((row): row is { symbol: string; probability: number; candles: readonly Candle[]; index: number } => row != null);
    if (rows.length < minUniverse) continue;

    // 진입·청산 봉이 모두 존재하는 종목만 쓴다(미래 봉이 없으면 그 시점은 평가 불가).
    const tradable = rows.filter((row) => row.index + horizon < row.candles.length);
    if (tradable.length < minUniverse) continue;

    const ranked = [...tradable].sort((a, b) => b.probability - a.probability).slice(0, topK);
    if (!ranked.length) continue;

    const weights = ranked.map((row) => {
      if (weighting !== 'volTarget') return 1 / ranked.length;
      const vol = atrPctAt(row.candles, row.index, volWindow);
      if (vol == null || !(vol > 0)) return 1 / ranked.length;
      return 1 / vol;
    });
    const weightSum = weights.reduce((a, b) => a + b, 0);
    if (!(weightSum > 0)) continue;
    const normalized = weights.map((weight) => weight / weightSum);

    let gross = 0;
    let valid = true;
    ranked.forEach((row, position) => {
      const entry = row.candles[row.index + 1]?.open;
      const exit = row.candles[row.index + horizon]?.close;
      if (!(entry > 0) || !(exit > 0)) {
        valid = false;
        return;
      }
      gross += normalized[position] * (((exit - entry) / entry) * 100);
    });
    if (!valid) continue;

    // 벤치마크: 같은 시점 전 종목 동일가중(진입·청산 가능한 종목만).
    const benchmarkReturns = tradable.map((row) => {
      const entry = row.candles[row.index + 1]?.open;
      const exit = row.candles[row.index + horizon]?.close;
      if (!(entry > 0) || !(exit > 0)) return null;
      return ((exit - entry) / entry) * 100;
    }).filter((value): value is number => value != null);
    const benchmarkPct = benchmarkReturns.length
      ? benchmarkReturns.reduce((a, b) => a + b, 0) / benchmarkReturns.length
      : null;

    if (anchorIndex != null) lastEntryAnchorIndex = anchorIndex;

    // ① 변동성 타깃: 최근 트레이드 실현 변동성의 역수로 노출 조절
    let scale = 1;
    if (targetVol != null && netHistory.length >= 20) {
      const window = netHistory.slice(-20);
      const mean = window.reduce((a, b) => a + b, 0) / window.length;
      const variance = window.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (window.length - 1);
      const std = Math.sqrt(variance);
      const annualVol = std * Math.sqrt(252 / horizon);
      if (annualVol > 0) scale = Math.min(1.5, Math.max(0.2, targetVol / annualVol));
    }
    // ② 드로다운 감속: 손실이 깊어지면 노출을 줄여 생존한다.
    if (throttle) {
      const drawdownPct = ((peak - equity) / peak) * 100;
      if (drawdownPct > throttle.startPct) {
        const excess = (drawdownPct - throttle.startPct) / Math.max(1, throttle.startPct);
        scale *= Math.max(throttle.minScale, 1 - excess);
      }
    }

    const grossPct = gross * scale;
    const netPct = (gross - costPct) * scale;
    equity *= 1 + netPct / 100;
    peak = Math.max(peak, equity);
    netHistory.push(netPct);
    scaleSum += scale;

    trades.push({
      ts,
      symbols: ranked.map((row) => row.symbol),
      weights: normalized.map((weight) => ROUND(weight, 4)),
      grossPct: ROUND(grossPct),
      netPct: ROUND(netPct),
      // 벤치마크에도 같은 노출 스케일을 적용한다 — 동일 위험 기준 비교(사이징이 알파를 왜곡하지 않게).
      benchmarkPct: benchmarkPct == null ? null : ROUND(benchmarkPct * scale),
    });
  }

  const days = trades.length;
  if (!days) {
    return {
      days: 0, trades: 0, topK, horizon,
      costRoundTripBps: options.costRoundTripBps,
      avgNetPct: null, benchmarkAvgPct: null, alphaPct: null, hitRate: null,
      sharpe: null, maxDrawdownPct: null, annualizedTurnover: null,
      exposureAvg: null,
      sizing: { targetVolAnnualPct: targetVol, drawdownThrottle: throttle },
      verdict: 'INSUFFICIENT',
      reasons: [`평가 가능한 시점 0건 — 최소 ${minUniverse}종목이 같은 시점에 OOS 예측을 가져야 합니다`],
      sample: [],
      note: '관측값입니다. 실주문 근거가 아닙니다.',
    };
  }

  const nets = trades.map((trade) => trade.netPct);
  const avgNetPct = nets.reduce((a, b) => a + b, 0) / days;
  const withBenchmark = trades.filter((trade) => trade.benchmarkPct != null);
  const benchmarkAvgPct = withBenchmark.length
    ? withBenchmark.reduce((a, b) => a + (b.benchmarkPct as number), 0) / withBenchmark.length
    : null;
  const alphaPct = benchmarkAvgPct == null ? null : avgNetPct - benchmarkAvgPct;
  const hitRate = nets.filter((value) => value > 0).length / days;

  const mean = avgNetPct;
  const variance = days > 1
    ? nets.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (days - 1)
    : 0;
  const std = Math.sqrt(variance);
  // 연율화: 1년 252 거래일을 horizon 봉마다 한 번씩 평가한다고 본다.
  const periodsPerYear = 252 / horizon;
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(periodsPerYear) : null;

  // 복리 누적(자본 대비) — 중첩 없는 진입이므로 이 해석이 맞다. (사이징 반영된 순서 그대로 재계산)
  let curve = 1;
  let curvePeak = 1;
  let maxDrawdown = 0;
  for (const net of nets) {
    curve *= 1 + net / 100;
    curvePeak = Math.max(curvePeak, curve);
    maxDrawdown = Math.max(maxDrawdown, ((curvePeak - curve) / curvePeak) * 100);
  }

  const reasons: string[] = [];
  let verdict: CrossSectionResult['verdict'];
  if (days < 30) {
    verdict = 'INSUFFICIENT';
    reasons.push(`평가 시점 ${days}/30건 — 표본 부족`);
  } else if (mean <= 0) {
    verdict = 'NO_EDGE';
    reasons.push(`상위 ${topK} 평균 순손익 ${ROUND(mean)}% — 비용 차감 후 엣지 없음`);
  } else if (alphaPct != null && alphaPct <= 0) {
    verdict = 'BENCHMARK_LAGGED';
    reasons.push(`벤치마크 대비 ${ROUND(alphaPct)}% — 종목 선택이 전체 보유보다 못함`);
  } else if (benchmarkAvgPct != null && mean > 0 && mean < benchmarkAvgPct * 0.2) {
    verdict = 'COST_DOMINATED';
    reasons.push('수익 대부분이 비용에 잠식됨');
  } else {
    verdict = 'OBSERVATION_ONLY';
    reasons.push('관측 단계 — 모의 100건·대표 승인 전에는 실주문 근거가 아닙니다');
  }

  return {
    days,
    trades: days,
    topK,
    horizon,
    costRoundTripBps: options.costRoundTripBps,
    avgNetPct: ROUND(avgNetPct),
    benchmarkAvgPct: benchmarkAvgPct == null ? null : ROUND(benchmarkAvgPct),
    alphaPct: alphaPct == null ? null : ROUND(alphaPct),
    hitRate: ROUND(hitRate),
    sharpe: sharpe == null ? null : ROUND(sharpe, 2),
    maxDrawdownPct: ROUND(maxDrawdown, 2),
    annualizedTurnover: ROUND(periodsPerYear * topK, 1),
    exposureAvg: days ? ROUND(scaleSum / days, 3) : null,
    sizing: {
      targetVolAnnualPct: targetVol,
      drawdownThrottle: throttle,
    },
    verdict,
    reasons,
    sample: trades.slice(-5),
    ...(options.includeTrades ? { tradesAll: trades } : {}),
    note: `관측값입니다. 실주문 근거가 아니며, 표본이 쌓이기 전에는 성과로 해석하지 않습니다. 진입 간격 ${stride}봉(비중첩 기준).`,
  };
}
