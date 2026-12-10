import { createHash } from 'node:crypto';

export type StrategyStatus =
  | 'UNVERIFIED'
  | 'BACKTESTED'
  | 'OOS_PASSED'
  | 'PAPER'
  | 'ADOPTED'
  | 'FAIL'
  | 'ARCHIVED';

export interface StrategyMetrics {
  strategyId: string;
  version: number;
  market: string;
  computedAt: string;
  claimedReturn: number | null;
  backtestedReturn: number | null;
  oosReturn: number | null;
  walkforwardReturn: number | null;
  paperReturn: number | null;
  paperDays: number | null;
  trades: number | null;
  mdd: number | null;
  costsApplied: boolean;
  lookaheadFree: boolean;
  sampleInSample: boolean;
}

export interface GateConfig {
  minTrades: number;
  minPaperDays: number;
  minOosRatio: number;
  minSharpe?: number;
  maxMdd?: number;
}

export const DEFAULT_GATE: GateConfig = {
  minTrades: 100,
  minPaperDays: 14,
  minOosRatio: 0.5,
  maxMdd: 40,
};

export interface GateResult {
  allowed: boolean;
  from: StrategyStatus;
  to: StrategyStatus;
  reasons: string[];
  evidence: Record<string, unknown>;
}

function num(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function evaluatePromotion(
  m: StrategyMetrics,
  cfg: GateConfig = DEFAULT_GATE,
): GateResult {
  const reasons: string[] = [];

  if (!m.costsApplied) reasons.push('COSTS_NOT_APPLIED');
  if (!m.lookaheadFree) reasons.push('LOOKAHEAD_SUSPECTED');
  if (!m.sampleInSample) reasons.push('NO_OUT_OF_SAMPLE_SPLIT');

  if (!num(m.backtestedReturn)) reasons.push('NO_BACKTEST');
  else if (m.backtestedReturn <= 0) reasons.push('BACKTEST_NET_NEGATIVE');

  if (!num(m.trades)) reasons.push('NO_TRADE_COUNT');
  else if (m.trades < cfg.minTrades) reasons.push('INSUFFICIENT_TRADES');

  if (!num(m.oosReturn)) reasons.push('NO_OOS');
  else if (m.oosReturn <= 0) reasons.push('OOS_NET_NEGATIVE');

  if (!num(m.walkforwardReturn)) reasons.push('NO_WALKFORWARD');
  else if (m.walkforwardReturn <= 0) reasons.push('WALKFORWARD_NET_NEGATIVE');

  if (!num(m.paperReturn) || !num(m.paperDays)) reasons.push('NO_PAPER_RESULT');
  else {
    if (m.paperDays < cfg.minPaperDays) reasons.push('PAPER_DAYS_TOO_SHORT');
    if (m.paperReturn <= 0) reasons.push('PAPER_NET_NEGATIVE');
  }

  if (num(m.backtestedReturn) && num(m.oosReturn) && m.backtestedReturn > 0) {
    if (m.oosReturn / m.backtestedReturn < cfg.minOosRatio) reasons.push('OOS_DECAY');
  }

  if (num(m.mdd) && cfg.maxMdd !== undefined && m.mdd > cfg.maxMdd) {
    reasons.push('MDD_EXCEEDED');
  }

  const evidence = {
    backtestedReturn: m.backtestedReturn,
    oosReturn: m.oosReturn,
    walkforwardReturn: m.walkforwardReturn,
    paperReturn: m.paperReturn,
    paperDays: m.paperDays,
    trades: m.trades,
    mdd: m.mdd,
    claimedReturnIgnored: m.claimedReturn,
    config: cfg,
  };

  if (reasons.length > 0) {
    const onlyMissing = reasons.every((r) => r.startsWith('NO_'));
    return {
      allowed: false,
      from: 'PAPER',
      to: onlyMissing ? 'UNVERIFIED' : 'FAIL',
      reasons,
      evidence,
    };
  }

  return {
    allowed: true,
    from: 'PAPER',
    to: 'ADOPTED',
    reasons: [],
    evidence,
  };
}

export function specHash(input: {
  market: string;
  timeframe: string;
  entry: unknown;
  exit: unknown;
  tp: unknown;
  sl: unknown;
  params: Record<string, unknown>;
}): string {
  const canon = JSON.stringify({
    market: input.market,
    timeframe: input.timeframe,
    entry: input.entry,
    exit: input.exit,
    tp: input.tp,
    sl: input.sl,
    params: Object.keys(input.params)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = input.params[k];
        return acc;
      }, {}),
  });
  return createHash('sha256').update(canon).digest('hex');
}
