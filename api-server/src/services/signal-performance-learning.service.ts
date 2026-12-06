export type SignalPerformanceMarket = 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';
export type SignalPerformanceHorizon = 'SCALP' | 'SWING' | 'POSITION';
export type SignalPerformanceDirection = 'BUY' | 'SELL' | 'LONG' | 'SHORT';
export type SignalOutcomeStatus = 'WIN' | 'LOSS' | 'NEUTRAL' | 'EXPIRED';
export type SignalPerformanceSampleStatus = 'READY' | 'INSUFFICIENT_SAMPLE';
export type SignalLearningStage = 'MEASURE_ONLY' | 'RECOMMENDED_WEIGHT' | 'SHADOW_WEIGHT' | 'VALIDATED_WEIGHT';
export type SignalPerformanceSource = 'BACKTEST' | 'PAPER' | 'SHADOW' | 'LIVE_RECOMMENDATION';
export type SignalMarketRegime = 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS' | 'HIGH_VOL' | 'LOW_VOL' | 'UNKNOWN';

export const SIGNAL_PERFORMANCE_EXECUTION_AUTHORITY = 'NONE' as const;
export const DEFAULT_MINIMUM_SAMPLE_SIZE = 30;

export interface SignalSnapshotInput {
  signalId: string;
  timestamp: string;
  market: SignalPerformanceMarket;
  symbol: string;
  symbolName: string | null;
  strategyHorizon: SignalPerformanceHorizon;
  direction: SignalPerformanceDirection;
  signalScore: number;
  displayConfidence: number | null;
  referencePrice: number;
  entryPrice: number;
  stopLoss: number | null;
  target1: number | null;
  target2: number | null;
  riskReward: number | null;
  timeframes: readonly string[];
  strategyProfileVersion: string;
  indicatorSnapshot: Readonly<Record<string, unknown>>;
  indicatorScores: Readonly<Record<string, number | null>>;
  patternSnapshot: Readonly<Record<string, unknown>>;
  volumeContext: Readonly<Record<string, unknown>>;
  volatilityContext: Readonly<Record<string, unknown>>;
  trendContext: Readonly<Record<string, unknown>>;
  marketRegime: SignalMarketRegime;
  liquidityContext: Readonly<Record<string, unknown>>;
  aiValidatorResult: Readonly<Record<string, unknown>> | null;
  riskEngineResult: Readonly<Record<string, unknown>> | null;
  dataProvenance: readonly string[];
  dataTimestamp: string;
}

export type SignalSnapshot = Readonly<SignalSnapshotInput> & Readonly<{
  immutable: true;
  executionAuthority: 'NONE';
}>;

export type SignalOutcomeBarVolumeState = 'POSITIVE' | 'ZERO' | 'NULL' | 'MISSING';

export interface SignalOutcomeBar {
  timestamp: string;
  high: number;
  low: number;
  close: number;
  /**
   * 25차 — 원천 봉의 거래량 상태(있을 때만). 값이 없으면(구 호출자·구 데이터) 기존 판정 규칙을 그대로 쓴다.
   * ZERO(명시적 0 거래)와 NULL/MISSING(불확실) 봉의 OHLC만으로 WIN/LOSS를 확정하지 않는다.
   */
  volumeState?: SignalOutcomeBarVolumeState;
}

/** 25차 — 거래량 근거로 확정하지 않은 접촉 기록(판정 근거 추적용, 승률 산정에는 쓰지 않는다). */
export interface SignalOutcomeUntradableTouch {
  timestamp: string;
  volumeState: Exclude<SignalOutcomeBarVolumeState, 'POSITIVE'>;
  target1Hit: boolean;
  target2Hit: boolean;
  stopLossHit: boolean;
}

export interface SignalOutcomeEvaluation {
  signalId: string;
  evaluationHorizon: string;
  evaluatedAt: string;
  returnPercent: number | null;
  mfePercent: number | null;
  maePercent: number | null;
  target1Hit: boolean;
  target2Hit: boolean;
  stopLossHit: boolean;
  timeToTargetMs: number | null;
  timeToStopMs: number | null;
  outcome: SignalOutcomeStatus;
  usableBars: number;
  rejectedFutureBars: number;
  conservativeIntrabarConflict: boolean;
  /** 25차 — ZERO(명시적 0 거래) 봉은 체결 증거가 아니므로 도달 판정에서 제외하고 기록만 한다. */
  zeroVolumeBarsSkipped?: number;
  /** 25차 — NULL/MISSING(불확실) 봉도 확정 근거로 쓰지 않고 별도로 센다. */
  unverifiedVolumeBarsSkipped?: number;
  /** 25차 — 확정하지 않은 접촉 기록(목표/손절). 판정 근거 추적용이며 결과를 바꾸지 않는다. */
  untradableTouches?: readonly SignalOutcomeUntradableTouch[];
  /**
   * 25차 — 확정 봉의 거래량 상태. ZERO/NULL/MISSING이면 확정이 아니라 미결(EXPIRED)로 남는다.
   * 거래량 근거가 아예 없는 구 호출자는 null이며 기존 규칙 그대로다.
   */
  decisiveVolumeState?: SignalOutcomeBarVolumeState | null;
  /** 25차 — ZERO 이후 후속 POSITIVE 봉으로 이어서 평가한 봉 수(시간 순서 보존 확인용). */
  barsEvaluatedAfterUntradable?: number;
  /** 25차 — 비확정 봉이 반대편 배리어를 먼저/나중에 건드려 순서를 알 수 없는 경우. targetBeforeStop=null 근거. */
  untradableOppositeBarrierTouch?: boolean;
  volumeStatePolicy?: 'BAR_VOLUME_STATE_APPLIED' | 'NO_VOLUME_EVIDENCE';
  executionAuthority: 'NONE';
}

export interface SignalPerformanceStatistics {
  sampleStatus: SignalPerformanceSampleStatus;
  minimumSampleSize: number;
  sampleSize: number;
  wins: number;
  losses: number;
  neutral: number;
  expired: number;
  displayEligible: boolean;
  hitRate: number | null;
  averageReturn: number | null;
  medianReturn: number | null;
  averageWin: number | null;
  averageLoss: number | null;
  payoffRatio: number | null;
  expectedValue: number | null;
  profitFactor: number | null;
  maxDrawdown: number | null;
  averageMfe: number | null;
  averageMae: number | null;
  target1HitRate: number | null;
  target2HitRate: number | null;
  stopHitRate: number | null;
  downsideDeviation: number | null;
  sharpeLike: number | null;
  sortinoLike: number | null;
  executionAuthority: 'NONE';
}

export interface PerformanceDimension {
  market: SignalPerformanceMarket;
  horizon: SignalPerformanceHorizon;
  direction: SignalPerformanceDirection;
  timeframe: string;
  marketRegime: SignalMarketRegime;
  strategyProfileVersion: string;
  signalScoreBucket: string;
  confidenceBucket: string;
}

export interface StagePerformanceInput {
  source: SignalPerformanceSource;
  strategyProfileVersion: string;
  sampleSize: number;
  hitRate: number | null;
  expectedValue: number | null;
  averageReturn: number | null;
}

export interface StagePerformanceComparison {
  strategyProfileVersion: string;
  sources: Readonly<Record<SignalPerformanceSource, StagePerformanceInput | null>>;
  liveVsBacktestHitRateGap: number | null;
  shadowVsBacktestHitRateGap: number | null;
  paperVsBacktestHitRateGap: number | null;
  executionAuthority: 'NONE';
}

function parseTime(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ISO timestamp: ${value}`);
  return parsed;
}

function validPrice(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function cloneJson<T>(value: T): T {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function standardDeviation(values: readonly number[], downsideOnly = false): number | null {
  const candidate = downsideOnly ? values.filter((value) => value < 0) : [...values];
  if (!candidate.length) return null;
  if (downsideOnly) {
    return Math.sqrt(candidate.reduce((sum, value) => sum + value ** 2, 0) / candidate.length);
  }
  const avg = mean(candidate) ?? 0;
  return Math.sqrt(candidate.reduce((sum, value) => sum + (value - avg) ** 2, 0) / candidate.length);
}

function directionSign(direction: SignalPerformanceDirection): 1 | -1 {
  return direction === 'BUY' || direction === 'LONG' ? 1 : -1;
}

function directionalReturn(entry: number, price: number, direction: SignalPerformanceDirection): number {
  return ((price - entry) / entry) * 100 * directionSign(direction);
}

function scoreBucket(value: number): string {
  if (value >= 90) return '90+';
  if (value >= 80) return '80-89';
  if (value >= 70) return '70-79';
  if (value >= 60) return '60-69';
  return '<60';
}

function confidenceBucket(value: number | null): string {
  if (value == null) return 'UNKNOWN';
  if (value >= 90) return '90+';
  if (value >= 80) return '80-89';
  if (value >= 70) return '70-79';
  if (value >= 60) return '60-69';
  return '<60';
}

export function createImmutableSignalSnapshot(input: SignalSnapshotInput): SignalSnapshot {
  if (!input.signalId.trim()) throw new Error('signalId is required');
  if (!input.symbol.trim()) throw new Error('symbol is required');
  if (!validPrice(input.referencePrice) || !validPrice(input.entryPrice)) throw new Error('referencePrice and entryPrice must be positive');
  if (input.stopLoss != null && !validPrice(input.stopLoss)) throw new Error('stopLoss must be positive');
  if (input.target1 != null && !validPrice(input.target1)) throw new Error('target1 must be positive');
  if (input.target2 != null && !validPrice(input.target2)) throw new Error('target2 must be positive');
  const timestamp = parseTime(input.timestamp);
  const dataTimestamp = parseTime(input.dataTimestamp);
  if (dataTimestamp > timestamp) throw new Error('dataTimestamp cannot be later than signal timestamp (look-ahead guard)');
  const snapshot = {
    ...cloneJson(input),
    immutable: true as const,
    executionAuthority: SIGNAL_PERFORMANCE_EXECUTION_AUTHORITY,
  };
  return deepFreeze(snapshot);
}

function barHitsTarget(bar: SignalOutcomeBar, target: number, direction: SignalPerformanceDirection): boolean {
  return directionSign(direction) === 1 ? bar.high >= target : bar.low <= target;
}

function barHitsStop(bar: SignalOutcomeBar, stop: number, direction: SignalPerformanceDirection): boolean {
  return directionSign(direction) === 1 ? bar.low <= stop : bar.high >= stop;
}

export function evaluateSignalOutcome(input: {
  snapshot: SignalSnapshot;
  bars: readonly SignalOutcomeBar[];
  evaluationHorizon: string;
  evaluatedAt: string;
  neutralThresholdPercent?: number;
  expiredWhenNoDecisiveHit?: boolean;
}): SignalOutcomeEvaluation {
  const signalTime = parseTime(input.snapshot.timestamp);
  const dataTime = parseTime(input.snapshot.dataTimestamp);
  const evaluatedAt = parseTime(input.evaluatedAt);
  if (evaluatedAt < signalTime) throw new Error('evaluatedAt cannot precede the signal timestamp');
  const floorTime = Math.max(signalTime, dataTime);
  let rejectedFutureBars = 0;
  const bars = input.bars
    .filter((bar) => {
      const time = parseTime(bar.timestamp);
      if (time <= floorTime) return false;
      if (time > evaluatedAt) {
        rejectedFutureBars += 1;
        return false;
      }
      return validPrice(bar.high) && validPrice(bar.low) && validPrice(bar.close) && bar.high >= bar.low;
    })
    .sort((a, b) => parseTime(a.timestamp) - parseTime(b.timestamp));

  const entry = input.snapshot.entryPrice;
  let maxFavorable = Number.NEGATIVE_INFINITY;
  let maxAdverse = Number.POSITIVE_INFINITY;
  let target1Hit = false;
  let target2Hit = false;
  let stopLossHit = false;
  let timeToTargetMs: number | null = null;
  let timeToStopMs: number | null = null;
  let conservativeIntrabarConflict = false;
  let decisiveOutcome: SignalOutcomeStatus | null = null;
  // 25차 — 거래량 근거 상태. ZERO/NULL/MISSING 봉은 체결 증거가 아니므로 판정에서 제외하고 기록만 한다.
  let zeroVolumeBarsSkipped = 0;
  let unverifiedVolumeBarsSkipped = 0;
  const untradableTouches: SignalOutcomeUntradableTouch[] = [];
  let decisiveVolumeState: SignalOutcomeBarVolumeState | null = null;
  let barsEvaluatedAfterUntradable = 0;
  let sawUntradable = false;
  let untradableTargetTouch = false;
  let untradableStopTouch = false;
    const volumeStatePolicy = bars.some((bar) => bar.volumeState !== undefined)
    ? 'BAR_VOLUME_STATE_APPLIED' as const
    : 'NO_VOLUME_EVIDENCE' as const;
  // ZERO=명시적 무거래, NULL=값이 null(불확실). MISSING(필드 미제공)은 15차 OHLC 계약을 유지한다
  // — 필드가 없다는 사실은 '거래가 없었다'는 증거가 아니며, volumeEvidence.missingField로 따로 센다.
  const isUntradable = (bar: SignalOutcomeBar): boolean =>
    bar.volumeState === 'ZERO' || bar.volumeState === 'NULL';

  for (const bar of bars) {
    const stopHitProbe = input.snapshot.stopLoss != null && barHitsStop(bar, input.snapshot.stopLoss, input.snapshot.direction);
    const t1HitProbe = input.snapshot.target1 != null && barHitsTarget(bar, input.snapshot.target1, input.snapshot.direction);
    const t2HitProbe = input.snapshot.target2 != null && barHitsTarget(bar, input.snapshot.target2, input.snapshot.direction);

    if (isUntradable(bar)) {
      // 명시적 0 거래(ZERO) 또는 null 값(NULL) — 봉은 존재하지만 체결 증거가 없다.
      // 목표/손절 접촉은 '기록'만 하고, 이 봉만으로 WIN/LOSS를 확정하지 않는다.
      if (bar.volumeState === 'ZERO') zeroVolumeBarsSkipped += 1;
      else unverifiedVolumeBarsSkipped += 1;
      untradableTouches.push(Object.freeze({
        timestamp: bar.timestamp,
        volumeState: bar.volumeState as 'ZERO' | 'NULL' | 'MISSING',
        target1Hit: t1HitProbe,
        target2Hit: t2HitProbe,
        stopLossHit: stopHitProbe,
      }));
      if (t1HitProbe || t2HitProbe) untradableTargetTouch = true;
      if (stopHitProbe) untradableStopTouch = true;
      sawUntradable = true;
      continue; // MFE/MAE·확정 판정 어디에도 쓰지 않는다(가격은 존재하나 거래 가능성 근거가 없다).
    }
    if (sawUntradable) barsEvaluatedAfterUntradable += 1; // ZERO 이후 후속 봉으로 이어서 평가한 봉 수

    const favorablePrice = directionSign(input.snapshot.direction) === 1 ? bar.high : bar.low;
    const adversePrice = directionSign(input.snapshot.direction) === 1 ? bar.low : bar.high;
    maxFavorable = Math.max(maxFavorable, directionalReturn(entry, favorablePrice, input.snapshot.direction));
    maxAdverse = Math.min(maxAdverse, directionalReturn(entry, adversePrice, input.snapshot.direction));

    const stopHit = stopHitProbe;
    const t1Hit = t1HitProbe;
    const t2Hit = t2HitProbe;
    const barTime = parseTime(bar.timestamp);

    if (stopHit && (t1Hit || t2Hit) && decisiveOutcome == null) {
      conservativeIntrabarConflict = true;
      stopLossHit = true;
      timeToStopMs = barTime - signalTime;
      decisiveOutcome = 'LOSS';
      decisiveVolumeState = bar.volumeState ?? null;
      break;
    }
    if (stopHit && decisiveOutcome == null) {
      stopLossHit = true;
      timeToStopMs = barTime - signalTime;
      decisiveOutcome = 'LOSS';
      decisiveVolumeState = bar.volumeState ?? null;
      break;
    }
    if (t1Hit) {
      target1Hit = true;
      if (timeToTargetMs == null) timeToTargetMs = barTime - signalTime;
      if (decisiveOutcome == null) { decisiveOutcome = 'WIN'; decisiveVolumeState = bar.volumeState ?? null; }
    }
    if (t2Hit) {
      target2Hit = true;
      if (timeToTargetMs == null) timeToTargetMs = barTime - signalTime;
      if (decisiveOutcome == null) { decisiveOutcome = 'WIN'; decisiveVolumeState = bar.volumeState ?? null; }
    }
  }

  // 25차 — 마지막 봉이 비확정(ZERO/NULL/MISSING)이면 그 종가를 평가 종가로 쓰지 않는다.
  const tradableBars = bars.filter((bar) => !isUntradable(bar));
  const finalClose = tradableBars.length ? tradableBars[tradableBars.length - 1]!.close : null;
  const returnPercent = finalClose == null ? null : directionalReturn(entry, finalClose, input.snapshot.direction);
  const neutralThreshold = Math.max(0, input.neutralThresholdPercent ?? 0.1);
  let outcome: SignalOutcomeStatus;
  if (decisiveOutcome != null) outcome = decisiveOutcome;
  else if (input.expiredWhenNoDecisiveHit) outcome = 'EXPIRED';
  else if (returnPercent == null || Math.abs(returnPercent) <= neutralThreshold) outcome = 'NEUTRAL';
  else outcome = returnPercent > 0 ? 'WIN' : 'LOSS';

  return {
    signalId: input.snapshot.signalId,
    evaluationHorizon: input.evaluationHorizon,
    evaluatedAt: input.evaluatedAt,
    returnPercent: returnPercent == null ? null : round(returnPercent),
    mfePercent: maxFavorable === Number.NEGATIVE_INFINITY ? null : round(maxFavorable),
    maePercent: maxAdverse === Number.POSITIVE_INFINITY ? null : round(maxAdverse),
    target1Hit,
    target2Hit,
    stopLossHit,
    timeToTargetMs,
    timeToStopMs,
    outcome,
    usableBars: bars.length,
    rejectedFutureBars,
    conservativeIntrabarConflict,
    zeroVolumeBarsSkipped,
    unverifiedVolumeBarsSkipped,
    untradableTouches: Object.freeze(untradableTouches),
    decisiveVolumeState,
    barsEvaluatedAfterUntradable,
    untradableOppositeBarrierTouch:
      (decisiveOutcome === 'WIN' && untradableStopTouch) || (decisiveOutcome === 'LOSS' && untradableTargetTouch),
    volumeStatePolicy,
    executionAuthority: SIGNAL_PERFORMANCE_EXECUTION_AUTHORITY,
  };
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : sorted[middle] ?? null;
}

function maxDrawdown(returns: readonly number[]): number | null {
  if (!returns.length) return null;
  let equity = 1;
  let peak = 1;
  let worst = 0;
  for (const value of returns) {
    equity *= 1 + value / 100;
    peak = Math.max(peak, equity);
    worst = Math.min(worst, ((equity - peak) / peak) * 100);
  }
  return round(worst);
}

export function calculateSignalPerformanceStatistics(
  outcomes: readonly SignalOutcomeEvaluation[],
  minimumSampleSize = DEFAULT_MINIMUM_SAMPLE_SIZE,
): SignalPerformanceStatistics {
  const completed = outcomes.filter((item) => item.returnPercent != null);
  const returns = completed.map((item) => item.returnPercent as number);
  const winners = outcomes.filter((item) => item.outcome === 'WIN');
  const losers = outcomes.filter((item) => item.outcome === 'LOSS');
  const neutral = outcomes.filter((item) => item.outcome === 'NEUTRAL').length;
  const expired = outcomes.filter((item) => item.outcome === 'EXPIRED').length;
  const winReturns = winners.map((item) => item.returnPercent).filter((value): value is number => value != null && value > 0);
  const lossReturns = losers.map((item) => item.returnPercent).filter((value): value is number => value != null && value < 0);
  const averageWin = mean(winReturns);
  const averageLoss = mean(lossReturns);
  const grossProfit = winReturns.reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(lossReturns.reduce((sum, value) => sum + value, 0));
  const avg = mean(returns);
  const deviation = standardDeviation(returns);
  const downsideDeviation = standardDeviation(returns, true);
  const displayEligible = outcomes.length >= Math.max(1, minimumSampleSize);
  const display = <T>(value: T): T | null => displayEligible ? value : null;
  const decisive = winners.length + losers.length;
  const target1Hits = outcomes.filter((item) => item.target1Hit).length;
  const target2Hits = outcomes.filter((item) => item.target2Hit).length;
  const stopHits = outcomes.filter((item) => item.stopLossHit).length;
  const mfeValues = outcomes.map((item) => item.mfePercent).filter((value): value is number => value != null);
  const maeValues = outcomes.map((item) => item.maePercent).filter((value): value is number => value != null);

  return {
    sampleStatus: displayEligible ? 'READY' : 'INSUFFICIENT_SAMPLE',
    minimumSampleSize,
    sampleSize: outcomes.length,
    wins: winners.length,
    losses: losers.length,
    neutral,
    expired,
    displayEligible,
    hitRate: display(decisive ? round(winners.length / decisive * 100) : null),
    averageReturn: display(avg == null ? null : round(avg)),
    medianReturn: display(median(returns) == null ? null : round(median(returns) as number)),
    averageWin: display(averageWin == null ? null : round(averageWin)),
    averageLoss: display(averageLoss == null ? null : round(averageLoss)),
    payoffRatio: display(averageWin != null && averageLoss != null && averageLoss !== 0 ? round(averageWin / Math.abs(averageLoss)) : null),
    expectedValue: display(avg == null ? null : round(avg)),
    profitFactor: display(grossLoss > 0 ? round(grossProfit / grossLoss) : null),
    maxDrawdown: display(maxDrawdown(returns)),
    averageMfe: display(mean(mfeValues) == null ? null : round(mean(mfeValues) as number)),
    averageMae: display(mean(maeValues) == null ? null : round(mean(maeValues) as number)),
    target1HitRate: display(outcomes.length ? round(target1Hits / outcomes.length * 100) : null),
    target2HitRate: display(outcomes.length ? round(target2Hits / outcomes.length * 100) : null),
    stopHitRate: display(outcomes.length ? round(stopHits / outcomes.length * 100) : null),
    downsideDeviation: display(downsideDeviation == null ? null : round(downsideDeviation)),
    sharpeLike: display(avg != null && deviation != null && deviation > 0 ? round((avg / deviation) * Math.sqrt(Math.max(1, returns.length))) : null),
    sortinoLike: display(avg != null && downsideDeviation != null && downsideDeviation > 0 ? round((avg / downsideDeviation) * Math.sqrt(Math.max(1, returns.length))) : null),
    executionAuthority: SIGNAL_PERFORMANCE_EXECUTION_AUTHORITY,
  };
}

export function signalPerformanceDimension(snapshot: SignalSnapshot, timeframe?: string): PerformanceDimension {
  return {
    market: snapshot.market,
    horizon: snapshot.strategyHorizon,
    direction: snapshot.direction,
    timeframe: timeframe ?? snapshot.timeframes[0] ?? 'UNKNOWN',
    marketRegime: snapshot.marketRegime,
    strategyProfileVersion: snapshot.strategyProfileVersion,
    signalScoreBucket: scoreBucket(snapshot.signalScore),
    confidenceBucket: confidenceBucket(snapshot.displayConfidence),
  };
}

export function buildStagePerformanceComparison(
  strategyProfileVersion: string,
  inputs: readonly StagePerformanceInput[],
): StagePerformanceComparison {
  const sources: Record<SignalPerformanceSource, StagePerformanceInput | null> = {
    BACKTEST: null,
    PAPER: null,
    SHADOW: null,
    LIVE_RECOMMENDATION: null,
  };
  for (const item of inputs) {
    if (item.strategyProfileVersion === strategyProfileVersion) sources[item.source] = { ...item };
  }
  const backtest = sources.BACKTEST?.hitRate ?? null;
  const gap = (source: SignalPerformanceSource): number | null => {
    const value = sources[source]?.hitRate ?? null;
    return backtest == null || value == null ? null : round(value - backtest);
  };
  return deepFreeze({
    strategyProfileVersion,
    sources,
    liveVsBacktestHitRateGap: gap('LIVE_RECOMMENDATION'),
    shadowVsBacktestHitRateGap: gap('SHADOW'),
    paperVsBacktestHitRateGap: gap('PAPER'),
    executionAuthority: SIGNAL_PERFORMANCE_EXECUTION_AUTHORITY,
  });
}

export interface ConfidenceCalibrationBucket {
  bucket: string;
  sampleStatus: SignalPerformanceSampleStatus;
  sampleSize: number;
  statedAverageConfidence: number | null;
  observedHitRate: number | null;
}

export function calibrateSignalConfidence(
  observations: readonly { displayConfidence: number | null; success: boolean }[],
  minimumSampleSize = DEFAULT_MINIMUM_SAMPLE_SIZE,
): readonly ConfidenceCalibrationBucket[] {
  const grouped = new Map<string, Array<{ confidence: number; success: boolean }>>();
  for (const item of observations) {
    if (item.displayConfidence == null || !Number.isFinite(item.displayConfidence)) continue;
    const bucket = confidenceBucket(item.displayConfidence);
    const list = grouped.get(bucket) ?? [];
    list.push({ confidence: item.displayConfidence, success: item.success });
    grouped.set(bucket, list);
  }
  return Object.freeze([...grouped.entries()].map(([bucket, list]) => {
    const ready = list.length >= minimumSampleSize;
    return Object.freeze({
      bucket,
      sampleStatus: ready ? 'READY' as const : 'INSUFFICIENT_SAMPLE' as const,
      sampleSize: list.length,
      statedAverageConfidence: ready ? round(list.reduce((sum, item) => sum + item.confidence, 0) / list.length) : null,
      observedHitRate: ready ? round(list.filter((item) => item.success).length / list.length * 100) : null,
    });
  }));
}

export function nextLearningStage(current: SignalLearningStage): SignalLearningStage | null {
  if (current === 'MEASURE_ONLY') return 'RECOMMENDED_WEIGHT';
  if (current === 'RECOMMENDED_WEIGHT') return 'SHADOW_WEIGHT';
  if (current === 'SHADOW_WEIGHT') return 'VALIDATED_WEIGHT';
  return null;
}