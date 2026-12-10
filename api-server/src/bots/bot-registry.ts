export type Market = 'KR' | 'US' | 'SPOT' | 'FUTURES';
export const MARKETS: readonly Market[] = ['KR', 'US', 'SPOT', 'FUTURES'] as const;

export type BotState =
  | 'IDLE'
  | 'STARTING'
  | 'RUNNING'
  | 'STOPPING'
  | 'STOPPED'
  | 'ERROR'
  | 'HALTED';

export type Regime = 'TREND_UP' | 'SIDEWAYS' | 'TREND_DOWN';

export interface BotStatus {
  market: Market;
  state: BotState;
  allowNewEntries: boolean;
  manageOpenPositions: boolean;
  regime: Regime;
  regimeConfidence: number;
  activeStrategyId: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  stopReason: string | null;
  lastTickAt: string | null;
  heartbeatAt: string | null;
}

export interface Position {
  symbol: string;
  qty: number;
  avgPrice: number;
  peakPrice: number;
  openedAt: string;
}

export interface RiskPolicy {
  tpType: 'fixed_pct' | 'atr' | 'trend_break' | 'sr' | 'trailing';
  tpValue: number;
  slType: 'fixed_pct' | 'atr' | 'trend_break' | 'sr' | 'trailing';
  slValue: number;
  trailingAtrMult?: number;
  maxPositionPct: number;
  maxDailyLossPct: number;
  maxDailyTrades: number;
  maxConsecutiveLosses: number;
}

export type RiskAction = 'HOLD' | 'EXIT_TP' | 'EXIT_SL';

export interface MarketPnl {
  market: Market;
  realizedPnl: number;
  unrealizedPnl: number;
  cumulativePnl: number;
  state: BotState;
  regime: Regime;
  activeStrategyId: string | null;
  openPositions: number;
}

const LEGAL: Record<BotState, BotState[]> = {
  IDLE: ['STARTING'],
  STARTING: ['RUNNING', 'ERROR'],
  RUNNING: ['STOPPING', 'HALTED', 'ERROR'],
  STOPPING: ['STOPPED', 'ERROR'],
  STOPPED: ['STARTING'],
  HALTED: ['STOPPED', 'STARTING'],
  ERROR: ['STARTING', 'STOPPED'],
};

const HEARTBEAT_STALE_MS = 30_000;

export class BotRegistry {
  private map = new Map<Market, BotStatus>();

  constructor(private readonly now: () => number = () => Date.now()) {
    for (const m of MARKETS) {
      this.map.set(m, {
        market: m,
        state: 'IDLE',
        allowNewEntries: false,
        manageOpenPositions: false,
        regime: 'SIDEWAYS',
        regimeConfidence: 0,
        activeStrategyId: null,
        startedAt: null,
        stoppedAt: null,
        stopReason: null,
        lastTickAt: null,
        heartbeatAt: null,
      });
    }
  }

  get(m: Market): BotStatus {
    const s = this.map.get(m);
    if (!s) throw new Error(`unknown market: ${m}`);
    return { ...s };
  }

  status(): BotStatus[] {
    return MARKETS.map((m) => this.get(m));
  }

  private move(m: Market, next: BotState): BotStatus {
    const cur = this.map.get(m)!;
    if (!LEGAL[cur.state].includes(next)) {
      throw new Error(`illegal transition ${cur.state} -> ${next} (${m})`);
    }
    const s: BotStatus = { ...cur, state: next };
    this.map.set(m, s);
    return { ...s };
  }

  start(m: Market, strategyId: string | null): BotStatus {
    const cur = this.map.get(m)!;
    if (cur.state === 'RUNNING') return { ...cur };
    if (cur.state === 'STOPPING') throw new Error(`stopping in progress: ${m}`);
    this.move(m, 'STARTING');
    const s = this.map.get(m)!;
    const nowIso = new Date(this.now()).toISOString();
    s.allowNewEntries = true;
    s.manageOpenPositions = true;
    s.activeStrategyId = strategyId;
    s.startedAt = nowIso;
    s.stoppedAt = null;
    s.stopReason = null;
    s.heartbeatAt = nowIso;
    return this.move(m, 'RUNNING');
  }

  stop(m: Market, reason = 'user_stop'): BotStatus {
    const cur = this.map.get(m)!;
    if (cur.state === 'STOPPED' || cur.state === 'IDLE') return { ...cur };
    if (cur.state !== 'STOPPING') this.move(m, 'STOPPING');
    const s = this.map.get(m)!;
    s.allowNewEntries = false;
    s.manageOpenPositions = true;
    s.stopReason = reason;
    s.stoppedAt = new Date(this.now()).toISOString();
    return this.move(m, 'STOPPED');
  }

  emergencyStop(m: Market, reason = 'emergency'): BotStatus {
    const cur = this.map.get(m)!;
    if (cur.state === 'RUNNING') this.move(m, 'STOPPING');
    const s = this.map.get(m)!;
    s.allowNewEntries = false;
    s.manageOpenPositions = false;
    s.stopReason = reason;
    s.stoppedAt = new Date(this.now()).toISOString();
    return this.move(m, 'STOPPED');
  }

  halt(m: Market, reason: string): BotStatus {
    const s = this.map.get(m)!;
    s.allowNewEntries = false;
    s.stopReason = reason;
    return this.move(m, 'HALTED');
  }

  heartbeat(m: Market): void {
    const s = this.map.get(m);
    if (s) s.heartbeatAt = new Date(this.now()).toISOString();
  }

  tick(m: Market): void {
    const s = this.map.get(m);
    if (!s) return;
    const nowIso = new Date(this.now()).toISOString();
    s.lastTickAt = nowIso;
    s.heartbeatAt = nowIso;
  }

  sweepStale(): Market[] {
    const dead: Market[] = [];
    for (const m of MARKETS) {
      const s = this.map.get(m)!;
      if (s.state !== 'RUNNING' || !s.heartbeatAt) continue;
      const age = this.now() - Date.parse(s.heartbeatAt);
      if (age > HEARTBEAT_STALE_MS) {
        s.allowNewEntries = false;
        s.stopReason = 'stale_heartbeat';
        s.state = 'ERROR';
        dead.push(m);
      }
    }
    return dead;
  }

  updateRegime(m: Market, observed: Regime, confidence: number, consecutive: number): boolean {
    const s = this.map.get(m)!;
    if (observed === s.regime) {
      s.regimeConfidence = Math.max(s.regimeConfidence, confidence);
      return false;
    }
    if (consecutive < 3 || confidence < 0.6) return false;
    s.regime = observed;
    s.regimeConfidence = confidence;
    return true;
  }
}

export function evaluateRisk(
  p: Position,
  price: number,
  policy: RiskPolicy,
  atr: number | null,
): RiskAction {
  const pnlPct = p.avgPrice > 0 ? ((price - p.avgPrice) / p.avgPrice) * 100 : 0;

  if (policy.slType === 'trailing') {
    const mult = policy.trailingAtrMult ?? 2;
    const base = atr && atr > 0 ? atr * mult : p.avgPrice * (policy.slValue / 100);
    if (price <= p.peakPrice - base) return 'EXIT_SL';
  }

  if (policy.tpType === 'fixed_pct' && pnlPct >= policy.tpValue) return 'EXIT_TP';
  if (policy.tpType === 'atr' && atr && atr > 0 && price >= p.avgPrice + atr * policy.tpValue) {
    return 'EXIT_TP';
  }
  if (policy.slType === 'fixed_pct' && pnlPct <= -policy.slValue) return 'EXIT_SL';
  if (policy.slType === 'atr' && atr && atr > 0 && price <= p.avgPrice - atr * policy.slValue) {
    return 'EXIT_SL';
  }

  return 'HOLD';
}
