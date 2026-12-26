/**
 * Bottom Hunter ULTIMATE — 신호 성과 추적·평가.
 *
 * 원칙:
 *  - 신호 기준봉(reference_bar_time) 이후의 **확정 봉**만 사용한다(룩어헤드 차단).
 *  - 평가 상태를 EVALUATED / NOT_DUE / IN_PROGRESS / DATA_MISSING / DELISTED 로 분리한다.
 *  - 적중률 = 성공 / (성공+실패) 로 계산하되, 진행중·기간 미도래·데이터 결측·상장폐지·방향 미확정은
 *    분모에서 조용히 빼지 않고 각각 별도로 표시한다.
 *  - 목표 수익률 설정은 아직 승인되지 않았으므로 target_hit 은 null + NOT_AVAILABLE 로 둔다.
 *  - 적중률은 수익성·실거래 수익이 아니다(수수료·세금·슬리피지·펀딩 미반영).
 */
import type { LaneId } from './config';
import { LANE_CONFIGS } from './config';
import { candleFilePath, cutClosedBars, readCandleFile, readUniverse, resolveDataRoot, TF_MS, type Timeframe } from './adapter';
import {
  EVALUATION_VERSION,
  appendJsonl,
  kstIsoOf,
  latestEvaluations,
  ledgerPaths,
  readJsonl,
  type EvaluationRecord,
  type EvaluationStatus,
  type Horizon,
  type PriceSnapshotPoint,
  type SignalDirection,
  type SignalEventRecord,
  type SignalRecord,
  type SignalType,
} from './signal-ledger';

export interface HorizonSpec {
  horizon: Horizon;
  days: number;
}

export const HORIZON_SPECS: HorizonSpec[] = [
  { horizon: '1D', days: 1 },
  { horizon: '3D', days: 3 },
  { horizon: '7D', days: 7 },
  { horizon: '14D', days: 14 },
  { horizon: '30D', days: 30 },
];

export const TARGET_CONFIG_STATUS = 'NOT_REGISTERED_AWAITING_APPROVAL';
export const TARGET_HIT_NOTE = '목표 수익률 설정 미승인(사용자 승인 설정 필요) — target_hit 계산 안 함';

export function horizonBarsFor(timeframe: string, days: number): number {
  if (timeframe === '1D') return days;
  if (timeframe === '4H') return days * 6;
  if (timeframe === '60m') return days * 24;
  return days;
}

export function barMsForTimeframe(timeframe: string): number {
  if (timeframe === '1D') return TF_MS['1D'];
  if (timeframe === '4H') return TF_MS['4H'];
  if (timeframe === '60m') return TF_MS['60m'];
  return TF_MS['1D'];
}

export function staleLimitMsFor(timeframe: string): number {
  if (timeframe === '1D') return 7 * TF_MS['1D'];
  if (timeframe === '4H') return 24 * 3600 * 1000;
  if (timeframe === '60m') return 6 * 3600 * 1000;
  return 7 * TF_MS['1D'];
}

export interface PostBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface EvaluateHorizonOptions {
  now: number;
  universeHasSymbol: boolean;
}

export function evaluateHorizon(
  signal: SignalRecord,
  spec: HorizonSpec,
  postBars: PostBar[],
  options: EvaluateHorizonOptions,
): EvaluationRecord {
  const timeframe = signal.reference_timeframe;
  const barMs = barMsForTimeframe(timeframe);
  const horizonBars = horizonBarsFor(timeframe, spec.days);
  const bars = postBars.filter((b) => b.time > signal.reference_bar_time).sort((a, b) => a.time - b.time);
  const barsAvailable = bars.length;
  const ref = signal.reference_price;
  const base = {
    evaluation_id: `${signal.signal_id}:${spec.horizon}`,
    signal_id: signal.signal_id,
    market: signal.market,
    symbol: signal.symbol,
    signal_type: signal.signal_type,
    timeframe,
    horizon: spec.horizon,
    horizon_days: spec.days,
    horizon_bars: horizonBars,
    evaluated_at: options.now,
    evaluated_at_kst: kstIsoOf(options.now),
    direction: signal.direction,
    target_hit: null,
    target_hit_note: TARGET_HIT_NOTE,
    evaluation_version: EVALUATION_VERSION,
  };

  const directionJudgable = signal.direction === 'LONG' || signal.direction === 'SHORT';

  if (barsAvailable >= horizonBars && ref > 0) {
    const windowBars = bars.slice(0, horizonBars);
    const last = windowBars[windowBars.length - 1];
    const returnPct = last.close / ref - 1;
    const mfe = Math.max(...windowBars.map((b) => b.high / ref - 1));
    const mae = Math.min(...windowBars.map((b) => b.low / ref - 1));
    const invPrice = signal.invalidation_rule.invalidation_price;
    let invHit: boolean | null = null;
    let invBar: number | null = null;
    if (invPrice !== null) {
      invHit = false;
      for (let i = 0; i < windowBars.length; i++) {
        if (windowBars[i].close < invPrice) {
          invHit = true;
          invBar = i + 1;
          break;
        }
      }
    }
    let directionCorrect: boolean | null = null;
    if (directionJudgable) {
      directionCorrect = signal.direction === 'LONG' ? returnPct > 0 : returnPct < 0;
    }
    const snapshots: PriceSnapshotPoint[] = windowBars.map((b) => ({
      horizon: spec.horizon,
      bar_time: b.time,
      close: b.close,
      high: b.high,
      low: b.low,
      return_pct: b.close / ref - 1,
    }));
    return {
      ...base,
      status: 'EVALUATED',
      direction_judgable: directionJudgable,
      direction_correct: directionCorrect,
      return_pct: returnPct,
      mfe,
      mae,
      invalidation_hit: invHit,
      invalidation_hit_bar: invBar,
      bars_available: barsAvailable,
      price_snapshots: snapshots,
    };
  }

  // 아직 평가 horizon 봉 수에 도달하지 않음
  const expectedEnd = signal.reference_bar_time + (signal.reference_bar_close_time - signal.reference_bar_time > 0
    ? (signal.reference_bar_close_time - signal.reference_bar_time)
    : barMs) + spec.days * 24 * 3600 * 1000;
  const staleLimit = staleLimitMsFor(timeframe);
  const lastAvailableBar = bars.length ? bars[bars.length - 1] : null;
  const lastDataAge = lastAvailableBar ? options.now - (lastAvailableBar.time + barMs) : options.now - (signal.reference_bar_time + barMs);

  let status: EvaluationStatus;
  if (!options.universeHasSymbol && barsAvailable === 0 && lastDataAge > staleLimit) {
    status = 'DELISTED';
  } else if (options.now < expectedEnd) {
    status = 'NOT_DUE';
  } else if (lastDataAge > staleLimit) {
    status = barsAvailable === 0 && !options.universeHasSymbol ? 'DELISTED' : 'DATA_MISSING';
  } else {
    status = 'IN_PROGRESS';
  }

  const partialSnapshots: PriceSnapshotPoint[] = bars.slice(0, horizonBars).map((b) => ({
    horizon: spec.horizon,
    bar_time: b.time,
    close: b.close,
    high: b.high,
    low: b.low,
    return_pct: ref > 0 ? b.close / ref - 1 : 0,
  }));

  return {
    ...base,
    status,
    direction_judgable: directionJudgable,
    direction_correct: null,
    return_pct: null,
    mfe: null,
    mae: null,
    invalidation_hit: null,
    invalidation_hit_bar: null,
    bars_available: barsAvailable,
    price_snapshots: partialSnapshots,
  };
}

export interface EvaluateRunOptions {
  now?: number;
  dataRoot?: string;
  stateDir?: string;
  universePath?: string;
  persist?: boolean;
}

export interface EvaluateRunResult {
  evaluatedSignals: number;
  rows: EvaluationRecord[];
  statusCounts: Record<string, number>;
  horizonCounts: Record<string, Record<string, number>>;
  errors: string[];
}

/** 원장의 모든 신호에 대해 5개 horizon 평가행을 생성·기록한다. */
export async function runOutcomeEvaluation(options: EvaluateRunOptions = {}): Promise<EvaluateRunResult> {
  const now = options.now ?? Date.now();
  const dataRoot = options.dataRoot ?? resolveDataRoot();
  const stateDir = options.stateDir ?? ledgerPaths().stateDir;
  const paths = ledgerPaths(stateDir);
  const signals = (await readJsonl<SignalRecord>(paths.signals)).records;
  const errors: string[] = [];
  const rows: EvaluationRecord[] = [];

  if (signals.length === 0) {
    return { evaluatedSignals: 0, rows: [], statusCounts: {}, horizonCounts: {}, errors: [] };
  }

  // 유니버스: 읽기 실패 시 상장폐지로 오분류하지 않는다(모든 심볼이 유니버스에 있다고 보수적으로 가정).
  const universe = await readUniverse(options.universePath, dataRoot);
  const universeSetByLane = new Map<LaneId, Set<string> | null>();
  if (universe.ok) {
    for (const lane of ['KR', 'US', 'SPOT', 'FUTURES'] as LaneId[]) {
      const laneUniverse = universe.lanes[lane];
      universeSetByLane.set(lane, laneUniverse ? new Set(laneUniverse.symbols.map((s) => s.symbol)) : null);
    }
  }

  // 심볼 단위 캔들 캐시
  const candleCache = new Map<string, PostBar[] | null>();
  const loadPostBars = async (signal: SignalRecord): Promise<PostBar[] | null> => {
    const key = `${signal.market}:${signal.symbol}`;
    if (candleCache.has(key)) return candleCache.get(key) ?? null;
    const laneCfg = LANE_CONFIGS[signal.market];
    const tf = suffixToTf(laneCfg.primarySuffix);
    const read = await readCandleFile(candleFilePath(signal.market, signal.symbol, laneCfg.primarySuffix, dataRoot));
    let post: PostBar[] | null = null;
    if (read.ok) {
      const closed = cutClosedBars(read.candles, TF_MS[tf], now);
      post = closed;
    }
    candleCache.set(key, post);
    return post;
  };

  for (const signal of signals) {
    const bars = await loadPostBars(signal);
    if (!bars) {
      errors.push(`${signal.signal_id}: CANDLE_FILE_UNAVAILABLE`);
    }
    const laneSet = universe.ok ? universeSetByLane.get(signal.market) ?? null : null;
    const universeHasSymbol = laneSet === null ? true : laneSet.has(signal.symbol);
    for (const spec of HORIZON_SPECS) {
      const postBars: PostBar[] = bars ? bars.filter((b) => b.time > signal.reference_bar_time) : [];
      const row = evaluateHorizon(signal, spec, postBars, { now, universeHasSymbol });
      if (!bars) {
        // 캔들 파일이 없으면 평가하지 않고 DATA_MISSING 으로 남긴다(0/실패로 위장 금지).
        rows.push({ ...row, status: 'DATA_MISSING', direction_correct: null });
      } else {
        rows.push(row);
      }
    }
  }

  if (options.persist !== false && rows.length) {
    await appendJsonl(paths.evaluations, rows);
  }

  const statusCounts: Record<string, number> = {};
  const horizonCounts: Record<string, Record<string, number>> = {};
  for (const row of rows) {
    statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
    horizonCounts[row.horizon] = horizonCounts[row.horizon] ?? {};
    horizonCounts[row.horizon][row.status] = (horizonCounts[row.horizon][row.status] ?? 0) + 1;
  }
  return { evaluatedSignals: signals.length, rows, statusCounts, horizonCounts, errors };
}

function suffixToTf(suffix: string): Timeframe {
  const tf = suffix.replace(/^_/u, '').replace(/\.json$/u, '');
  return tf === '1D' || tf === '60m' || tf === '4H' ? tf : '1D';
}

// ───────────────────────── 집계 ─────────────────────────

export interface HorizonPerformance {
  horizon: Horizon;
  horizon_days: number;
  total: number;
  evaluated: number;
  success: number;
  failure: number;
  not_judgable: number;
  not_due: number;
  in_progress: number;
  data_missing: number;
  delisted: number;
  hit_rate: number | null;
  hit_rate_denominator: number;
  invalidation_hit: number | null;
  invalidation_rate: number | null;
  avg_mfe: number | null;
  avg_mae: number | null;
  avg_evaluation_hours: number | null;
  target_hit_rate: null;
  target_hit_note: string;
}

export interface PerformanceSummary {
  generated_at: number;
  generated_at_kst: string;
  window: { from: number | null; to: number | null; label: string };
  signals: number;
  horizons: HorizonPerformance[];
  note: string;
}

export interface ConversionStats {
  early_total: number;
  early_converted_to_confirm: number;
  conversion_rate: number | null;
  confirm_total: number;
  confirm_invalidated: number;
  confirm_invalidation_rate: number | null;
  confirm_expired: number;
  early_note: string;
}

function emptyHorizonPerf(spec: HorizonSpec): HorizonPerformance {
  return {
    horizon: spec.horizon,
    horizon_days: spec.days,
    total: 0,
    evaluated: 0,
    success: 0,
    failure: 0,
    not_judgable: 0,
    not_due: 0,
    in_progress: 0,
    data_missing: 0,
    delisted: 0,
    hit_rate: null,
    hit_rate_denominator: 0,
    invalidation_hit: null,
    invalidation_rate: null,
    avg_mfe: null,
    avg_mae: null,
    avg_evaluation_hours: null,
    target_hit_rate: null,
    target_hit_note: TARGET_HIT_NOTE,
  };
}

export function summarizePerformance(
  signals: SignalRecord[],
  latestEvalMap: Map<string, EvaluationRecord>,
  filter: { label: string; from?: number | null; to?: number | null; market?: LaneId; signalType?: SignalType; timeframe?: string },
): PerformanceSummary {
  const selected = signals.filter((s) => {
    if (filter.market && s.market !== filter.market) return false;
    if (filter.signalType && s.signal_type !== filter.signalType) return false;
    if (filter.timeframe && s.reference_timeframe !== filter.timeframe) return false;
    if (filter.from != null && s.emitted_at < filter.from) return false;
    if (filter.to != null && s.emitted_at > filter.to) return false;
    return true;
  });
  const byHorizon = new Map<string, EvaluationRecord[]>();
  for (const s of selected) {
    for (const spec of HORIZON_SPECS) {
      const row = latestEvalMap.get(`${s.signal_id}:${spec.horizon}`);
      if (!row) continue;
      const list = byHorizon.get(spec.horizon) ?? [];
      list.push(row);
      byHorizon.set(spec.horizon, list);
    }
  }
  const horizons = HORIZON_SPECS.map((spec) => {
    const perf = emptyHorizonPerf(spec);
    const rows = byHorizon.get(spec.horizon) ?? [];
    perf.total = selected.length;
    let mfeSum = 0;
    let maeSum = 0;
    let mfeCount = 0;
    let invEvaluable = 0;
    let invHits = 0;
    let hoursSum = 0;
    let hoursCount = 0;
    for (const row of rows) {
      if (row.status === 'EVALUATED') {
        perf.evaluated++;
        if (row.direction_correct === true) perf.success++;
        else if (row.direction_correct === false) perf.failure++;
        else perf.not_judgable++;
        if (row.mfe !== null) { mfeSum += row.mfe; mfeCount++; }
        if (row.mae !== null) maeSum += row.mae;
        if (row.invalidation_hit !== null) {
          invEvaluable++;
          if (row.invalidation_hit) invHits++;
        }
        const signal = selected.find((s) => s.signal_id === row.signal_id);
        if (signal) {
          hoursSum += Math.max(0, (row.evaluated_at - signal.emitted_at) / 3600_000);
          hoursCount++;
        }
      } else if (row.status === 'NOT_DUE') perf.not_due++;
      else if (row.status === 'IN_PROGRESS') perf.in_progress++;
      else if (row.status === 'DATA_MISSING') perf.data_missing++;
      else if (row.status === 'DELISTED') perf.delisted++;
    }
    const denom = perf.success + perf.failure;
    perf.hit_rate_denominator = denom;
    perf.hit_rate = denom > 0 ? Math.round((perf.success / denom) * 10000) / 10000 : null;
    perf.invalidation_hit = invEvaluable > 0 ? invHits : null;
    perf.invalidation_rate = invEvaluable > 0 ? Math.round((invHits / invEvaluable) * 10000) / 10000 : null;
    perf.avg_mfe = mfeCount > 0 ? Math.round((mfeSum / mfeCount) * 10000) / 10000 : null;
    perf.avg_mae = mfeCount > 0 ? Math.round((maeSum / mfeCount) * 10000) / 10000 : null;
    perf.avg_evaluation_hours = hoursCount > 0 ? Math.round((hoursSum / hoursCount) * 10) / 10 : null;
    return perf;
  });
  return {
    generated_at: Date.now(),
    generated_at_kst: kstIsoOf(Date.now()),
    window: { from: filter.from ?? null, to: filter.to ?? null, label: filter.label },
    signals: selected.length,
    horizons,
    note: '적중률 = 성공/(성공+실패). 진행중·기간미도래·데이터결측·상장폐지·방향미확정은 분모에서 빼지 않고 별도 표시. 수익성 아님(비용 미반영).',
  };
}

export function summarizeConversions(
  signals: SignalRecord[],
  events: SignalEventRecord[],
  filter: { from?: number | null; to?: number | null; market?: LaneId } = {},
): ConversionStats {
  const selected = signals.filter((s) => {
    if (filter.market && s.market !== filter.market) return false;
    if (filter.from != null && s.emitted_at < filter.from) return false;
    if (filter.to != null && s.emitted_at > filter.to) return false;
    return true;
  });
  const early = selected.filter((s) => s.signal_type === 'EARLY');
  const confirmList = selected.filter((s) => s.signal_type === 'CONFIRM');
  const confirms = signals.filter((s) => s.signal_type === 'CONFIRM');
  let converted = 0;
  for (const e of early) {
    const hit = confirms.some(
      (c) => c.market === e.market && c.symbol === e.symbol && c.reference_bar_time > e.reference_bar_time,
    );
    if (hit) converted++;
  }
  const invalidationBySignal = new Map<string, SignalEventRecord>();
  for (const ev of events) {
    if (!ev.signal_id) continue;
    if (ev.kind !== 'INVALIDATED' && ev.kind !== 'EXPIRED') continue;
    if (!invalidationBySignal.has(ev.signal_id)) invalidationBySignal.set(ev.signal_id, ev);
  }
  const confirmInvalidated = confirmList.filter((c) => invalidationBySignal.get(c.signal_id)?.kind === 'INVALIDATED').length;
  const confirmExpired = confirmList.filter((c) => invalidationBySignal.get(c.signal_id)?.kind === 'EXPIRED').length;
  return {
    early_total: early.length,
    early_converted_to_confirm: converted,
    conversion_rate: early.length > 0 ? Math.round((converted / early.length) * 10000) / 10000 : null,
    confirm_total: confirmList.length,
    confirm_invalidated: confirmInvalidated,
    confirm_invalidation_rate: confirmList.length > 0 ? Math.round((confirmInvalidated / confirmList.length) * 10000) / 10000 : null,
    confirm_expired: confirmExpired,
    early_note: 'EARLY→CONFIRM 전환율은 같은 시장·심볼에서 이후 기준봉 CONFIRM 신호가 기록된 비율(EARLY 전체 분모). 최근 신호는 관찰 기간이 짧아 아직 전환 전일 수 있음.',
  };
}

export function latestEvaluationMapFromLedger(records: EvaluationRecord[]): Map<string, EvaluationRecord> {
  return latestEvaluations(records);
}
