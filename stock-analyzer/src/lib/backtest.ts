import { authorizedFetch } from './auth-fetch.ts';
import { parseBacktestPaperHandoff, type BacktestPaperHandoff } from '../../../packages/strategy-hypothesis/src/backtest-paper-handoff.js';
import { backtestFailureCodeForDisplay, classifyBacktestFailure } from '@/lib/backtest-failure';

export type BacktestMarket = 'kr-stock' | 'us-stock' | 'crypto-spot' | 'crypto-futures';
export type BacktestStrategy = 'trend_pullback' | 'breakout' | 'vwap_reclaim';
export type BacktestSide = 'long' | 'short' | 'both';
export type BacktestFormValues = {
  market: BacktestMarket;
  symbol: string;
  timeframe: string;
  startDate: string;
  endDate: string;
  initialCapital: number;
  strategy: BacktestStrategy;
  side: BacktestSide;
  riskPercent: number;
  leverage: number;
  entryFeeRate: number;
  exitFeeRate: number;
  slippageRate: number;
  fundingRatePerInterval: number;
  fundingIntervalHours: number;
  stopLossMode: 'percent' | 'atr' | 'swing';
  stopLossValue: number;
  takeProfitMode: 'risk_multiple' | 'percent';
  takeProfitValue: number;
  trailingEnabled: boolean;
  trailingActivationR: number;
  trailingDistanceR: number;
  strategyParameters: {
    trendPullback: {
      fastPeriod: number;
      slowPeriod: number;
      pullbackTolerancePercent: number;
      volumePeriod: number;
      volumeMultiplier: number;
    };
    breakout: {
      lookback: number;
      volumePeriod: number;
      volumeMultiplier: number;
    };
    vwapReclaim: {
      volumePeriod: number;
      volumeMultiplier: number;
    };
  };
};
export type BacktestPerformance = {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  netPnl: number;
  averageRMultiple: number;
  expectancy: number;
  profitFactor: number | null;
};
export type BacktestTrade = {
  id: string;
  side: 'long' | 'short';
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  grossPnl: number;
  netPnl: number;
  entryFee: number;
  exitFee: number;
  slippageCost: number;
  fundingCost: number;
  rMultiple: number;
  exitReason: string;
  marketRegime: string;
};
export type BacktestResult = {
  paperHandoffRunId?: string;
  paperHandoffs?: readonly BacktestPaperHandoff[];
  ok: true;
  mode: 'backtest-only';
  orderSubmitted: false;
  market: BacktestMarket;
  symbol: string;
  timeframe: string;
  strategy: BacktestStrategy;
  initialCapital: number;
  finalCapital: number;
  totalReturnPercent: number;
  annualizedReturnPercent: number | null;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRate: number;
  expectancy: number;
  profitFactor: number | null;
  averageRMultiple: number;
  maximumDrawdown: number;
  maximumDrawdownPercent: number;
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  calmarRatio: number | null;
  totalFees: number;
  totalSlippage: number;
  totalFunding: number;
  longPerformance: BacktestPerformance;
  shortPerformance: BacktestPerformance;
  validationPerformance: Array<BacktestPerformance & { name: 'training' | 'validation' | 'test'; startTime: number; endTime: number; maximumDrawdown: number; maximumDrawdownPercent: number }>;
  walkForward: Array<{ startTime: number; endTime: number; totalTrades: number; netPnl: number; maximumDrawdown: number; expectancy: number }>;
  monthlyPerformance: Array<{ month: string; trades: number; netPnl: number; returnPercent: number }>;
  regimePerformance: Array<{ regime: string; trades: number; netPnl: number; winRate: number }>;
  equityCurve: Array<{ timestamp: number; equity: number }>;
  drawdownCurve: Array<{ timestamp: number; drawdown: number; drawdownPercent: number }>;
  trades: BacktestTrade[];
  warnings: string[];
  calculatedAt: string;
};

function dateToUtc(value: string, endOfDay = false) {
  const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
  return Date.parse(`${value}${suffix}`);
}

export function toBacktestRequest(values: BacktestFormValues) {
  const parameters: Record<string, number | boolean> = values.strategy === 'trend_pullback'
    ? { ...values.strategyParameters.trendPullback }
    : values.strategy === 'breakout'
      ? { ...values.strategyParameters.breakout }
      : { ...values.strategyParameters.vwapReclaim };
  return {
    market: values.market,
    symbol: values.symbol.trim().toUpperCase(),
    timeframe: values.timeframe,
    startTime: dateToUtc(values.startDate),
    endTime: dateToUtc(values.endDate, true),
    initialCapital: values.initialCapital,
    strategy: values.strategy,
    side: values.side,
    parameters,
    riskPercent: values.riskPercent,
    leverage: values.market === 'crypto-futures' ? values.leverage : 1,
    entryFeeRate: values.entryFeeRate,
    exitFeeRate: values.exitFeeRate,
    slippageRate: values.slippageRate,
    fundingRatePerInterval: values.market === 'crypto-futures' ? values.fundingRatePerInterval : 0,
    fundingIntervalHours: values.market === 'crypto-futures' ? values.fundingIntervalHours : 8,
    stopLossMode: values.stopLossMode,
    stopLossValue: values.stopLossValue,
    takeProfitMode: values.takeProfitMode,
    takeProfitValue: values.takeProfitValue,
    trailingStop: {
      enabled: values.trailingEnabled,
      activationR: values.trailingActivationR,
      distanceR: values.trailingDistanceR,
    },
    maximumConcurrentPositions: 1,
    maximumTradesPerDay: 10,
    intrabarPriority: 'stop_first' as const,
    validationSplit: { trainingPercent: 60, validationPercent: 20, testPercent: 20 },
  };
}

export async function runBacktest(values: BacktestFormValues): Promise<BacktestResult> {
  // 서버 계산이 길어질 때(프록시 25초 절단) 브라우저에는 "Failed to fetch" 만 남았다.
  // 명시적 타임아웃을 두고, 실패를 사용자 코드(BACKTEST_TIMEOUT 등)로 정규화한다.
  let response: Response;
  try {
    response = await authorizedFetch('/api/backtests/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(toBacktestRequest(values)),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (cause) {
    const failure = classifyBacktestFailure({ error: cause });
    throw Object.assign(new Error(backtestFailureCodeForDisplay(failure)), { backtestFailure: failure });
  }
  const body = await response.json().catch(() => null) as { ok?: boolean; result?: BacktestResult; message?: string } | null;
  if (!response.ok || !body?.ok || !body.result) {
    const failure = classifyBacktestFailure({ status: response.status, serverMessage: body?.message ?? null });
    throw Object.assign(new Error(body?.message?.trim() || backtestFailureCodeForDisplay(failure)), { backtestFailure: failure });
  }
  if (body.result.mode !== 'backtest-only' || body.result.orderSubmitted !== false) {
    throw new Error('백테스트 안전 계약을 확인하지 못했습니다.');
  }
  const canonicalMarket = body.result.market === 'kr-stock' ? 'KR_STOCK'
    : body.result.market === 'us-stock' ? 'US_STOCK'
      : body.result.market === 'crypto-spot' ? 'CRYPTO_SPOT'
        : 'CRYPTO_FUTURES';
  if (body.result.paperHandoffs !== undefined && (!Array.isArray(body.result.paperHandoffs)
    || body.result.paperHandoffs.length > 2 || body.result.paperHandoffs.some((value) => {
      const handoff = parseBacktestPaperHandoff(value);
      return !handoff || handoff.symbol !== body.result!.symbol || handoff.timeframe !== body.result!.timeframe
        || handoff.market !== canonicalMarket;
    }))) {
    throw new Error('백테스트 후보 전달 계약을 확인하지 못했습니다.');
  }
  if (body.result.paperHandoffRunId !== undefined && !/^[0-9a-f-]{36}$/u.test(body.result.paperHandoffRunId)) {
    throw new Error('백테스트 서버 참조를 확인하지 못했습니다.');
  }
  return body.result;
}
