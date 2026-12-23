/**
 * 코인선물 거미줄 엔진 백테스터 — futures-web-grid-engine 순수 함수를 그대로 사용해
 * 5분봉 히스토리 캔들에서 진입·추가칸·익절/손절/시간청산·리스크 규칙을 재생한다.
 *
 * 원칙:
 *  - 룩어헤드 없음: 캔들 i 의 판단은 i 이전에 확정된 캔들(0..i-1) 지표와 캔들 i 종가로만 한다.
 *  - 비용 반영: realizedPnlUsdt 의 왕복 비용(수수료+슬리피지)을 그대로 사용한다.
 *  - 실제 런타임과 차이: 진입 신호는 AI 13명 파이프라인 대신 규칙(EMA20/60 + RSI14) 신호를 쓴다.
 *    추가칸은 AI ADD 판정 대신 가격 역방향 조건(evaluateGridAdd)으로만 판정한다.
 *    (결과 해석 시 이 차이를 명시한다 — AI 판단이 붙으면 진입/추가 빈도는 더 낮아진다.)
 */
import {
  applyGridAdd,
  emptyRiskState,
  evaluateEntryRisk,
  evaluateGridAdd,
  exitPrices,
  kstDayKey,
  leverageForVolatility,
  openGridPosition,
  realizedPnlUsdt,
  registerTradeOutcome,
  rollRiskDay,
  slotMargins,
  type GridPosition,
  type WebGridConfig,
  type WebGridRiskState,
  type WebGridSide,
} from './futures-web-grid-engine';

export type BacktestCandle = {
  openTimeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type BacktestIndicators = {
  ema20: number;
  ema60: number;
  rsi14: number;
  atrPct: number | null;
};

const indicatorCache = new WeakMap<readonly BacktestCandle[], (BacktestIndicators | null)[]>();

/** 지표 시리즈를 캔들 배열당 1회만 계산해 캐시(파라미터 스윕 성능용). */
function indicatorSeries(candles: readonly BacktestCandle[]): (BacktestIndicators | null)[] {
  const cached = indicatorCache.get(candles);
  if (cached) return cached;
  const series: (BacktestIndicators | null)[] = new Array(candles.length).fill(null);
  for (let i = 61; i < candles.length; i += 1) {
    const from = Math.max(0, i - 120);
    series[i] = backtestIndicators(candles.slice(from, i));
  }
  indicatorCache.set(candles, series);
  return series;
}

type EntryPlan = { side: WebGridSide; leverage: number } | null;
const entryPlanCache = new WeakMap<readonly BacktestCandle[], Map<string, EntryPlan[]>>();

/** 필터·배율 설정별 진입 후보 시리즈(지표 + 필터 + 변동성 배율)를 캔들 배열당 1회만 계산. */
function entryPlanSeries(
  candles: readonly BacktestCandle[],
  filter: BacktestSignalFilter,
  config: WebGridConfig,
): EntryPlan[] {
  let byKey = entryPlanCache.get(candles);
  if (!byKey) {
    byKey = new Map();
    entryPlanCache.set(candles, byKey);
  }
  const key = JSON.stringify([
    filter,
    config.leverageMin,
    config.leverageMax,
    config.atrPctLow,
    config.atrPctHigh,
  ]);
  const cached = byKey.get(key);
  if (cached) return cached;
  const series = indicatorSeries(candles);
  const plan: EntryPlan[] = new Array(candles.length).fill(null);
  for (let i = 61; i < candles.length; i += 1) {
    const ind = series[i];
    if (!ind) continue;
    const side = backtestEntrySignal(ind, filter);
    if (!side) continue;
    const leverage = leverageForVolatility(ind.atrPct, config);
    if (leverage == null) continue;
    plan[i] = { side, leverage };
  }
  byKey.set(key, plan);
  return plan;
}

/** 확정 캔들 배열의 끝 endExclusive 직전 120개로 지표 계산(슬라이스 복사 없이 O(120)). */
export function backtestIndicatorsAt(candles: readonly BacktestCandle[], endExclusive: number): BacktestIndicators | null {
  const from = Math.max(0, endExclusive - 120);
  return backtestIndicators(candles.slice(from, endExclusive));
}

/** 런타임 webGridRuleSignal / atrPercentFromCandles 와 같은 공식(확정 캔들만 입력). */
export function backtestIndicators(closed: readonly BacktestCandle[]): BacktestIndicators | null {
  if (closed.length < 60) return null;
  const window = closed.slice(-120);
  const closes = window.map((candle) => candle.close);
  const ema = (period: number) => {
    const k = 2 / (period + 1);
    let value = closes[0];
    for (let i = 1; i < closes.length; i += 1) value = closes[i] * k + value * (1 - k);
    return value;
  };
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - 14; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) gains += change;
    else losses -= change;
  }
  const rs = losses === 0 ? Number.POSITIVE_INFINITY : gains / losses;
  const rsi14 = losses === 0 ? 100 : 100 - 100 / (1 + rs);
  const recent = window.slice(-15);
  let atrSum = 0;
  if (recent.length === 15) {
    for (let i = 1; i < recent.length; i += 1) {
      const prevClose = recent[i - 1].close;
      atrSum += Math.max(
        recent[i].high - recent[i].low,
        Math.abs(recent[i].high - prevClose),
        Math.abs(recent[i].low - prevClose),
      );
    }
  }
  const lastClose = recent[recent.length - 1]?.close ?? 0;
  const atr = atrSum / 14;
  const atrPct = recent.length === 15 && lastClose > 0 && atr > 0 ? (atr / lastClose) * 100 : null;
  return { ema20: ema(20), ema60: ema(60), rsi14, atrPct };
}

export type BacktestSignalFilter = {
  /** 롱 진입 RSI 하한/상한 */
  rsiLongMin?: number;
  rsiLongMax?: number;
  /** 숏 진입 RSI 하한/상한 */
  rsiShortMin?: number;
  rsiShortMax?: number;
  /** EMA20/EMA60 간격 최소(%) — 추세 강도 필터 */
  minEmaGapPct?: number;
  /** ATR% 변동성 구간 필터 */
  atrMinPct?: number;
  atrMaxPct?: number;
};

export function backtestEntrySignal(ind: BacktestIndicators, filter: BacktestSignalFilter = {}): WebGridSide | null {
  const baseLong = ind.ema20 > ind.ema60 && ind.rsi14 < 70;
  const baseShort = ind.ema20 < ind.ema60 && ind.rsi14 > 30;
  if (filter.minEmaGapPct != null) {
    const gapPct = (Math.abs(ind.ema20 - ind.ema60) / Math.max(ind.ema20, ind.ema60)) * 100;
    if (gapPct < filter.minEmaGapPct) return null;
  }
  const needsAtr = filter.atrMinPct != null || filter.atrMaxPct != null;
  if (needsAtr) {
    if (ind.atrPct == null) return null;
    if (filter.atrMinPct != null && ind.atrPct < filter.atrMinPct) return null;
    if (filter.atrMaxPct != null && ind.atrPct > filter.atrMaxPct) return null;
  }
  if (baseLong) {
    if (filter.rsiLongMin != null && ind.rsi14 < filter.rsiLongMin) return null;
    if (filter.rsiLongMax != null && ind.rsi14 > filter.rsiLongMax) return null;
    return 'long';
  }
  if (baseShort) {
    if (filter.rsiShortMin != null && ind.rsi14 < filter.rsiShortMin) return null;
    if (filter.rsiShortMax != null && ind.rsi14 > filter.rsiShortMax) return null;
    return 'short';
  }
  return null;
}

export type BacktestExitReason = 'take_profit' | 'stop_loss' | 'time_exit' | 'end_of_data';

export type BacktestTrade = {
  side: WebGridSide;
  leverage: number;
  slots: number;
  openedAt: string;
  closedAt: string;
  averageEntryPrice: number;
  exitPrice: number;
  marginUsdt: number;
  reason: BacktestExitReason;
  pnlUsdt: number;
  holdMinutes: number;
};

export type BacktestMetrics = {
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  netPnlUsdt: number;
  returnPct: number;
  profitFactor: number | null;
  avgPnlUsdt: number | null;
  avgWinUsdt: number | null;
  avgLossUsdt: number | null;
  maxDrawdownUsdt: number;
  maxDrawdownPct: number;
  maxConsecutiveLosses: number;
  avgHoldMinutes: number | null;
  avgSlots: number | null;
  adds: number;
  takeProfitCount: number;
  stopLossCount: number;
  timeExitCount: number;
  costsUsdt: number;
};

export type WebGridBacktestResult = {
  trades: BacktestTrade[];
  metrics: BacktestMetrics;
  finalEquityUsdt: number;
  config: WebGridConfig;
};

export type WebGridBacktestOptions = {
  filter?: BacktestSignalFilter;
  /** false 면 추가칸 없이 1칸만 운용(추가칸 기여도 비교용) */
  allowGridAdds?: boolean;
  /** 10배 고정 등 배율 고정(설정의 leverageMin/Max 덮어쓰기) */
  leverageFixed?: number;
  /** 캔들 앞쪽 건너뛸 개수(기본 61: 지표 워밍업) */
  minCandles?: number;
};

function computeMetrics(trades: BacktestTrade[], capitalUsdt: number, adds: number, dd: { maxUsdt: number; maxPct: number }): BacktestMetrics {
  const wins = trades.filter((t) => t.pnlUsdt > 0);
  const losses = trades.filter((t) => t.pnlUsdt <= 0);
  const grossWin = wins.reduce((sum, t) => sum + t.pnlUsdt, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.pnlUsdt, 0));
  const net = trades.reduce((sum, t) => sum + t.pnlUsdt, 0);
  let streak = 0;
  let maxStreak = 0;
  for (const t of trades) {
    if (t.pnlUsdt <= 0) {
      streak += 1;
      maxStreak = Math.max(maxStreak, streak);
    } else {
      streak = 0;
    }
  }
  const avg = (rows: BacktestTrade[]) => (rows.length ? rows.reduce((sum, t) => sum + t.pnlUsdt, 0) / rows.length : null);
  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: trades.length ? (wins.length / trades.length) * 100 : null,
    netPnlUsdt: Math.round(net * 100) / 100,
    returnPct: capitalUsdt > 0 ? Math.round((net / capitalUsdt) * 10000) / 100 : 0,
    profitFactor: grossLoss > 0 ? Math.round((grossWin / grossLoss) * 100) / 100 : null,
    avgPnlUsdt: avg(trades) == null ? null : Math.round(avg(trades)! * 100) / 100,
    avgWinUsdt: avg(wins) == null ? null : Math.round(avg(wins)! * 100) / 100,
    avgLossUsdt: avg(losses) == null ? null : Math.round(avg(losses)! * 100) / 100,
    maxDrawdownUsdt: Math.round(dd.maxUsdt * 100) / 100,
    maxDrawdownPct: Math.round(dd.maxPct * 100) / 100,
    maxConsecutiveLosses: maxStreak,
    avgHoldMinutes: trades.length ? Math.round(trades.reduce((sum, t) => sum + t.holdMinutes, 0) / trades.length) : null,
    avgSlots: trades.length ? Math.round((trades.reduce((sum, t) => sum + t.slots, 0) / trades.length) * 100) / 100 : null,
    adds,
    takeProfitCount: trades.filter((t) => t.reason === 'take_profit').length,
    stopLossCount: trades.filter((t) => t.reason === 'stop_loss').length,
    timeExitCount: trades.filter((t) => t.reason === 'time_exit' || t.reason === 'end_of_data').length,
    costsUsdt: 0,
  };
}

export function runWebGridBacktest(
  candles: readonly BacktestCandle[],
  baseConfig: WebGridConfig,
  options: WebGridBacktestOptions = {},
): WebGridBacktestResult {
  const config: WebGridConfig = options.leverageFixed != null
    ? { ...baseConfig, leverageMin: options.leverageFixed, leverageMax: options.leverageFixed }
    : { ...baseConfig };
  const filter = options.filter ?? {};
  const allowAdds = options.allowGridAdds !== false;
  const minCandles = Math.max(61, options.minCandles ?? 61);
  const capital = config.capitalUsdt;
  const plan = entryPlanSeries(candles, filter, config);
  const trades: BacktestTrade[] = [];
  let position: GridPosition | null = null;
  let risk: WebGridRiskState = emptyRiskState(candles[0]?.openTimeMs ?? 0, capital, kstDayKey(candles[0]?.openTimeMs ?? 0));
  let realizedTotal = 0;
  let equity = capital;
  let peak = equity;
  let maxDdUsdt = 0;
  let maxDdPct = 0;
  let adds = 0;
  let costsUsdt = 0;

  const closePosition = (nowMs: number, exitPrice: number, reason: BacktestExitReason) => {
    if (!position) return;
    const pnl = realizedPnlUsdt({ position, exitPrice, config });
    const margin = position.marginUsdt;
    const notional = position.averageEntryPrice * position.quantity;
    const cost = notional * ((config.feeRatePct + config.slippagePct) / 100) * 2;
    costsUsdt += cost;
    position.status = 'closed';
    if (pnl != null) {
      realizedTotal += pnl;
      equity = capital + realizedTotal;
      peak = Math.max(peak, equity);
      const ddUsdt = peak - equity;
      maxDdUsdt = Math.max(maxDdUsdt, ddUsdt);
      if (peak > 0) maxDdPct = Math.max(maxDdPct, (ddUsdt / peak) * 100);
      risk = registerTradeOutcome({ risk, pnlUsdt: pnl, nowMs, config });
    }
    trades.push({
      side: position.side,
      leverage: position.leverage,
      slots: position.entries.length,
      openedAt: position.openedAt,
      closedAt: new Date(nowMs).toISOString(),
      averageEntryPrice: position.averageEntryPrice,
      exitPrice,
      marginUsdt: margin,
      reason,
      pnlUsdt: pnl ?? 0,
      holdMinutes: Math.max(0, Math.round((nowMs - Date.parse(position.openedAt)) / 60_000)),
    });
    position = null;
  };

  let currentDayMs = -1;
  for (let i = minCandles; i < candles.length; i += 1) {
    const candle = candles[i];
    const decisionMs = candle.openTimeMs + 5 * 60_000;
    const kstDayMs = Math.floor((decisionMs + 9 * 60 * 60_000) / 86_400_000);
    if (kstDayMs !== currentDayMs) {
      currentDayMs = kstDayMs;
      risk = rollRiskDay(risk, decisionMs, equity);
    }

    // 1) 기존 포지션 청산 — 캔들 내 익절/손절 터치(둘 다면 손절 우선, 보수적) 후 시간청산.
    if (position) {
      const { takeProfitPrice, stopLossPrice } = exitPrices(position, config);
      let exitPrice: number | null = null;
      let reason: BacktestExitReason | null = null;
      if (position.side === 'long') {
        if (stopLossPrice != null && candle.low <= stopLossPrice) {
          reason = 'stop_loss';
          exitPrice = Math.min(stopLossPrice, candle.open);
        } else if (takeProfitPrice != null && candle.high >= takeProfitPrice) {
          reason = 'take_profit';
          exitPrice = Math.max(takeProfitPrice, candle.open);
        }
      } else {
        if (stopLossPrice != null && candle.high >= stopLossPrice) {
          reason = 'stop_loss';
          exitPrice = Math.max(stopLossPrice, candle.open);
        } else if (takeProfitPrice != null && candle.low <= takeProfitPrice) {
          reason = 'take_profit';
          exitPrice = Math.min(takeProfitPrice, candle.open);
        }
      }
      const timeStopMs = Date.parse(position.timeStopAt);
      if (reason == null && Number.isFinite(timeStopMs) && decisionMs >= timeStopMs) {
        reason = 'time_exit';
        exitPrice = candle.close;
      }
      if (reason != null && exitPrice != null) closePosition(decisionMs, exitPrice, reason);
    }

    // 2) 추가칸 — AI ADD 대신 가격 조건(evaluateGridAdd)만으로 판정(종가 기준).
    if (position && allowAdds) {
      const add = evaluateGridAdd({ position, price: candle.close, nowMs: decisionMs, config });
      if (add.add && add.marginUsdt != null && add.quantity != null) {
        position = applyGridAdd({ position, price: candle.close, marginUsdt: add.marginUsdt, quantity: add.quantity, nowMs: decisionMs });
        adds += 1;
      }
    }

    // 3) 신규 진입 — 확정 캔들(0..i-1) 지표 + 캔들 i 종가 체결.
    if (!position) {
      const signal = plan[i];
      if (signal) {
        const { side, leverage } = signal;
        if (true) {
          const margins = slotMargins(config);
          const lastClosed = candles[i - 1];
          const signalAt = new Date(lastClosed.openTimeMs + 5 * 60_000).toISOString();
          const dayAgo = i > 288 ? candles[i - 289].close : null;
          const change24hPct = dayAgo != null && dayAgo > 0 ? ((candle.close - dayAgo) / dayAgo) * 100 : null;
          const gate = evaluateEntryRisk({
            config,
            risk,
            nowMs: decisionMs,
            side,
            equityUsdt: equity,
            usedMarginUsdt: 0,
            openPositions: 0,
            newMarginUsdt: margins[0],
            signalAt,
            btcChange24hPct: change24hPct,
          });
          if (gate.allowed) {
            const opened = openGridPosition({
              mode: 'paper',
              symbol: config.symbol,
              side,
              price: candle.close,
              leverage,
              config,
              nowMs: decisionMs,
              signalId: `bt-${i}`,
              signalAt,
            });
            if (opened.position) position = opened.position;
          }
        }
      }
    }
  }

  // 남은 포지션은 마지막 캔들 종가로 평가 청산(집계 완결).
  if (position && candles.length > 0) {
    const last = candles[candles.length - 1];
    closePosition(last.openTimeMs + 5 * 60_000, last.close, 'end_of_data');
  }

  const metrics = computeMetrics(trades, capital, adds, { maxUsdt: maxDdUsdt, maxPct: maxDdPct });
  metrics.costsUsdt = Math.round(costsUsdt * 100) / 100;
  return { trades, metrics, finalEquityUsdt: Math.round(equity * 100) / 100, config };
}
