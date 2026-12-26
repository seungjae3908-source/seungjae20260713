/**
 * Bottom Hunter CRYPTO ULTIMATE — 비용·성과 분석.
 *
 * - TYPE A 와 TYPE B 성과는 절대 합산하지 않는다(전략별로 따로 계산·표시).
 * - 모든 손익은 수수료·슬리피지·펀딩비가 반영된 net_pnl 기준이다.
 * - 표본이 적으면 UNKNOWN/잠정치로 표시한다(승률 0% 위장 금지 — 거래 0건은 NO_TRADES).
 * - TRAIN/VALIDATION/OOS 는 등록된 구간이 없으면 UNSEGMENTED 로 표시하고 독립 검증을 주장하지 않는다.
 */
import { CRYPTO_PERIOD_SPLITS, type CryptoMarket, type CryptoStrategyType } from './crypto-config';
import type { CryptoPaperClosedTrade } from './crypto-paper';

export const CRYPTO_PERF_VERSION = 'cu-perf-v1';
export const MIN_VERIFIED_SAMPLE = 100;
export const MIN_PROVISIONAL_SAMPLE = 20;

export interface StrategyPerformance {
  performance_version: string;
  market: CryptoMarket | 'ALL';
  strategy_type: CryptoStrategyType;
  period: 'ALL' | 'TRAIN' | 'VALIDATION' | 'OOS';
  trades: number;
  sample_status: 'NO_TRADES' | 'INSUFFICIENT_SAMPLE' | 'PROVISIONAL' | 'SUFFICIENT';
  statistics_verified: boolean;
  sample_note: string;
  wins: number;
  losses: number;
  breakeven: number;
  win_rate_pct: number | null;
  payoff_ratio: number | null;
  avg_win_pct: number | null;
  avg_loss_pct: number | null;
  profit_factor: number | null;
  profit_factor_note: string | null;
  gross_profit: number | null;
  gross_loss: number | null;
  net_pnl: number | null;
  fees_total: number | null;
  funding_total: number | null;
  slippage_cost_total: number | null;
  mdd_abs: number | null;
  mdd_pct: number | null;
  avg_mfe_pct: number | null;
  avg_mae_pct: number | null;
  avg_holding_minutes: number | null;
  max_consecutive_losses: number | null;
  exit_reason_counts: Record<string, number>;
  note: string;
}

function round(v: number, d = 4): number { const f = 10 ** d; return Math.round(v * f) / f; }
function mean(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((s, v) => s + v, 0) / values.length;
}

export function segmentOfTrade(trade: CryptoPaperClosedTrade): 'TRAIN' | 'VALIDATION' | 'OOS' | 'UNSEGMENTED' {
  const closed = new Date(trade.closed_at).getTime();
  for (const segment of ['TRAIN', 'VALIDATION', 'OOS'] as const) {
    const range = CRYPTO_PERIOD_SPLITS[segment];
    if (!range) continue;
    const from = Date.parse(range.from); const to = Date.parse(range.to);
    if (Number.isFinite(from) && Number.isFinite(to) && closed >= from && closed <= to) return segment;
  }
  return 'UNSEGMENTED';
}

export function computeStrategyPerformance(input: {
  trades: readonly CryptoPaperClosedTrade[];
  market: CryptoMarket | 'ALL';
  strategyType: CryptoStrategyType;
  period?: StrategyPerformance['period'];
  initialCapital?: number | null;
  symbol?: string | null;
}): StrategyPerformance {
  const period = input.period ?? 'ALL';
  let filtered = input.trades.filter((t) => t.strategy_type === input.strategyType);
  if (input.market !== 'ALL') filtered = filtered.filter((t) => t.market === input.market);
  if (input.symbol) filtered = filtered.filter((t) => t.symbol === input.symbol);
  if (period !== 'ALL') {
    filtered = filtered.filter((t) => {
      const seg = segmentOfTrade(t);
      if (period === 'TRAIN') return seg === 'TRAIN' || seg === 'UNSEGMENTED';
      return seg === period;
    });
  }
  const trades = filtered.slice().sort((a, b) => a.exit_time - b.exit_time);
  const base: StrategyPerformance = {
    performance_version: CRYPTO_PERF_VERSION, market: input.market, strategy_type: input.strategyType, period,
    trades: trades.length,
    sample_status: 'NO_TRADES',
    statistics_verified: false,
    sample_note: '',
    wins: 0, losses: 0, breakeven: 0,
    win_rate_pct: null, payoff_ratio: null, avg_win_pct: null, avg_loss_pct: null,
    profit_factor: null, profit_factor_note: null, gross_profit: null, gross_loss: null,
    net_pnl: null, fees_total: null, funding_total: null, slippage_cost_total: null,
    mdd_abs: null, mdd_pct: null, avg_mfe_pct: null, avg_mae_pct: null,
    avg_holding_minutes: null, max_consecutive_losses: null, exit_reason_counts: {},
    note: `표본 없음 — 지표 미생성(0 위장 금지).${period !== 'ALL' && CRYPTO_PERIOD_SPLITS[period] === null ? ` ${period} 구간 미등록 — 결과는 UNSEGMENTED 이며 독립 검증이 아니다.` : ''}`,
  };
  if (!trades.length) return base;

  const wins = trades.filter((t) => t.net_pnl > 0);
  const losses = trades.filter((t) => t.net_pnl < 0);
  const breakeven = trades.length - wins.length - losses.length;
  const grossProfit = wins.reduce((s, t) => s + t.net_pnl, 0);
  const grossLoss = losses.reduce((s, t) => s + t.net_pnl, 0); // <= 0
  const netPnl = trades.reduce((s, t) => s + t.net_pnl, 0);
  const avgWin = mean(wins.map((t) => t.net_pnl));
  const avgLoss = mean(losses.map((t) => t.net_pnl));
  const payoff = avgWin !== null && avgLoss !== null && avgLoss !== 0 ? Math.abs(avgWin / avgLoss) : null;

  // MDD: 전략별 누적 net_pnl 곡선 기준(전략 합산 금지)
  let peak = 0; let cum = 0; let mddAbs = 0;
  for (const t of trades) {
    cum += t.net_pnl;
    peak = Math.max(peak, cum);
    mddAbs = Math.max(mddAbs, peak - cum);
  }
  const capitalBase = (input.initialCapital ?? 0) > 0 ? (input.initialCapital as number) : null;
  const mddPct = capitalBase !== null ? (mddAbs / capitalBase) * 100 : null;

  let maxConsecutiveLosses = 0; let streak = 0;
  const exitCounts: Record<string, number> = {};
  for (const t of trades) {
    exitCounts[t.exit_reason] = (exitCounts[t.exit_reason] ?? 0) + 1;
    if (t.net_pnl < 0) { streak += 1; maxConsecutiveLosses = Math.max(maxConsecutiveLosses, streak); } else streak = 0;
  }

  const sampleStatus: StrategyPerformance['sample_status'] = trades.length < MIN_PROVISIONAL_SAMPLE
    ? 'INSUFFICIENT_SAMPLE' : (trades.length < MIN_VERIFIED_SAMPLE ? 'PROVISIONAL' : 'SUFFICIENT');
  const sampleNote = sampleStatus === 'SUFFICIENT'
    ? `표본 ${trades.length}건(검증 기준 ${MIN_VERIFIED_SAMPLE}건 이상) — 단, 실거래 수익성을 보장하지 않음`
    : `표본 ${trades.length}건 — ${sampleStatus === 'INSUFFICIENT_SAMPLE' ? '표본 부족(20건 미만)으로 통계 미검증/잠정치' : '잠정치(100건 미만) · 통계 미검증'}`;
  const zeroLoss = losses.length === 0;
  const periodNote = period !== 'ALL' && CRYPTO_PERIOD_SPLITS[period] === null && period !== 'TRAIN'
    ? ` ${period} 구간 미등록 — 결과는 UNSEGMENTED 이며 독립 검증이 아니다.` : '';

  return {
    ...base,
    trades: trades.length,
    sample_status: sampleStatus,
    statistics_verified: sampleStatus === 'SUFFICIENT',
    sample_note: sampleNote,
    wins: wins.length, losses: losses.length, breakeven,
    win_rate_pct: wins.length + losses.length > 0 ? round((wins.length / (wins.length + losses.length)) * 100, 2) : null,
    payoff_ratio: payoff !== null ? round(payoff, 4) : null,
    avg_win_pct: mean(wins.map((t) => t.return_on_margin)) !== null ? round(mean(wins.map((t) => t.return_on_margin)) as number, 3) : null,
    avg_loss_pct: mean(losses.map((t) => t.return_on_margin)) !== null ? round(mean(losses.map((t) => t.return_on_margin)) as number, 3) : null,
    profit_factor: zeroLoss ? null : round(grossProfit / Math.abs(grossLoss), 4),
    profit_factor_note: zeroLoss ? '손실 거래 0건 — Profit Factor 산출 불가(UNKNOWN) 대신 NO_LOSSES 로 표시' : null,
    gross_profit: round(grossProfit, 4), gross_loss: round(grossLoss, 4),
    net_pnl: round(netPnl, 4),
    fees_total: round(trades.reduce((s, t) => s + t.fee_entry + t.fee_exit, 0), 4),
    funding_total: round(trades.reduce((s, t) => s + t.funding, 0), 4),
    slippage_cost_total: round(trades.reduce((s, t) => s + t.slippage_cost, 0), 4),
    mdd_abs: round(mddAbs, 4),
    mdd_pct: mddPct !== null ? round(mddPct, 3) : null,
    avg_mfe_pct: round(mean(trades.map((t) => t.mfe_pct)) ?? 0, 3),
    avg_mae_pct: round(mean(trades.map((t) => t.mae_pct)) ?? 0, 3),
    avg_holding_minutes: round(mean(trades.map((t) => t.holding_minutes)) ?? 0, 1),
    max_consecutive_losses: maxConsecutiveLosses,
    exit_reason_counts: exitCounts,
    note: `net_pnl 은 수수료·슬리피지·펀딩비 반영값.${periodNote}`,
  };
}

export interface PerformanceReport {
  performance_version: string;
  generated_at: string;
  period_splits_status: 'NOT_REGISTERED' | 'REGISTERED';
  period_splits: typeof CRYPTO_PERIOD_SPLITS;
  by_market_strategy: Record<CryptoMarket, Record<CryptoStrategyType, StrategyPerformance>>;
  by_symbol: { market: CryptoMarket; symbol: string; strategy_type: CryptoStrategyType; trades: number; net_pnl: number; win_rate_pct: number | null }[];
  note: string;
}

export function buildPerformanceReport(input: {
  trades: readonly CryptoPaperClosedTrade[]; nowMs: number; initialCapital?: Partial<Record<CryptoMarket, number | null>>;
}): PerformanceReport {
  const byMarketStrategy = {} as PerformanceReport['by_market_strategy'];
  for (const market of ['SPOT', 'FUTURES'] as CryptoMarket[]) {
    byMarketStrategy[market] = {} as Record<CryptoStrategyType, StrategyPerformance>;
    for (const strategy of ['TYPE_A', 'TYPE_B'] as CryptoStrategyType[]) {
      byMarketStrategy[market][strategy] = computeStrategyPerformance({
        trades: input.trades, market, strategyType: strategy, period: 'ALL',
        initialCapital: input.initialCapital?.[market] ?? null,
      });
    }
  }
  const symbols = new Map<string, { market: CryptoMarket; symbol: string; strategy_type: CryptoStrategyType }>();
  for (const t of input.trades) {
    symbols.set(`${t.market}:${t.strategy_type}:${t.symbol}`, { market: t.market, symbol: t.symbol, strategy_type: t.strategy_type });
  }
  const bySymbol: PerformanceReport['by_symbol'] = [];
  for (const key of symbols.values()) {
    const perf = computeStrategyPerformance({
      trades: input.trades, market: key.market, strategyType: key.strategy_type, symbol: key.symbol,
    });
    bySymbol.push({
      market: key.market, symbol: key.symbol, strategy_type: key.strategy_type,
      trades: perf.trades, net_pnl: perf.net_pnl ?? 0, win_rate_pct: perf.win_rate_pct,
    });
  }
  bySymbol.sort((a, b) => b.net_pnl - a.net_pnl);
  const registered = Object.values(CRYPTO_PERIOD_SPLITS).some((v) => v !== null);
  return {
    performance_version: CRYPTO_PERF_VERSION,
    generated_at: new Date(input.nowMs).toISOString(),
    period_splits_status: registered ? 'REGISTERED' : 'NOT_REGISTERED',
    period_splits: CRYPTO_PERIOD_SPLITS,
    by_market_strategy: byMarketStrategy,
    by_symbol: bySymbol.slice(0, 100),
    note: registered
      ? 'TRAIN/VALIDATION/OOS 구간이 등록되어 있음. 같은 OOS 를 반복 사용하지 않는다.'
      : 'TRAIN/VALIDATION/OOS 구간 미등록 — 모든 거래는 UNSEGMENTED 이며 독립 검증(OOS)이 아니다. TYPE A/B 성과는 합산하지 않는다.',
  };
}
