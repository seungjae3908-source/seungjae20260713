/**
 * Bottom Hunter S1.0 — 스캔 서비스.
 *
 * - 유니버스 전 종목을 순회해 모집단 기록(population)을 남긴다(미탐지·탈락 사유 포함).
 * - 상태(WATCH/EARLY/CONFIRM/INVALIDATED/EXPIRED) 전이와 후보 카드를 생성한다.
 * - 결과는 파일(JSON/JSONL)로 저장한다. 신규 DB 테이블을 만들지 않는다.
 * - 주문·취소·출금 권한 없음(executionAuthority=NONE). 읽기 전용 계산만 수행한다.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  BOTTOM_HUNTER_PARAMS_VERSION,
  BOTTOM_HUNTER_SPEC,
  GROUP_LABELS,
  LANE_CONFIGS,
  LANE_IDS,
  type GroupId,
  type LaneConfig,
  type LaneId,
  type Tri,
} from './config';
import {
  barFreshnessSec,
  candleFilePath,
  cutClosedBars,
  fileExistsSync,
  readCandleFile,
  readFlowsFile,
  readUniverse,
  resolveCandlesRoot,
  resolveDataRoot,
  resolveFlowsRoot,
  resolveStateDir,
  resolveUniversePathCandidates,
  writeJsonAtomic,
  TF_MS,
  type Timeframe,
  type UniverseSymbol,
} from './adapter';
import {
  ACTIVE_STATES,
  buildSnapshot,
  computeScore,
  countTrueGroups,
  decideState,
  evaluateConfirms,
  evaluateGates,
  evaluateGroups,
  evaluateInvalidation,
  evaluateSetup,
  isGroupEnabled,
  type Candle,
  type CandidateState,
  type ConfirmChecks,
  type GateResult,
  type GroupResult,
  type InvalidationResult,
  type ScoreBreakdown,
  type SetupResult,
  type Snapshot,
  type StoredCandidate,
} from './engine';

// ───────────────────────── 공개 타입 ─────────────────────────

export interface DataQuality {
  candlesFound: boolean;
  candleSource: string | null;
  bars: number;
  invalidRows: number;
  auxFound: boolean;
  auxBars: number;
  flowsFound: boolean;
  flowsRowsUsed: number;
  flowDate: string | null;
  freshnessSec: number | null;
  stale: boolean;
  missingFields: string[];
}

export interface PopulationRow {
  lane: LaneId;
  symbol: string;
  name: string | null;
  board: string | null;
  evaluationStatus: 'EVALUATED' | 'DATA_MISSING' | 'DATA_ERROR';
  state: CandidateState;
  reason: string;
  reasonCodes: string[];
  gates: GateResult | null;
  groups: Partial<Record<GroupId, Tri>>;
  enabledGroups: GroupId[];
  unknownGroups: GroupId[];
  rsRank: number | null;
  ret20: number | null;
  scoreTotal: number | null;
  scoreConfidence: number | null;
  asofBarTime: number | null;
  asofBarTimeIso: string | null;
  freshnessSec: number | null;
  stale: boolean | null;
  dataQuality: DataQuality;
  readError: string | null;
}

export interface CandidateCard {
  card_id: string;
  spec_version: string;
  params_version: string;
  market: LaneId;
  lane_label: string;
  symbol: string;
  name: string | null;
  timeframe: string;
  state: CandidateState;
  detected_at_kst: string;
  asof_bar_close_kst: string | null;
  freshness_sec: number | null;
  price: {
    close: number;
    currency: string;
    atr: number | null;
    atr_pct: number | null;
    vwap: number | null;
    poc_proxy: number | null;
    low_n: number | null;
    high_n: number | null;
    swing_low: number | null;
    ret20: number | null;
    rs_rank: number | null;
  };
  evidence: Array<{
    group: GroupId;
    label: string;
    status: Tri;
    detail: string;
    threshold: string;
    value: number | null;
    score: number | null;
  }>;
  missing_confirmations: Array<{ code: string; label: string; status: Tri; detail: string }>;
  invalidation: InvalidationResult['triggers'];
  invalidation_condition_summary: string[];
  risks: Array<{ code: string; points: number; note: string }>;
  score: ScoreBreakdown & { rank_score: number; rank: number; top_n: number };
  setup: SetupResult;
  confirms: ConfirmChecks;
  reason: string;
  reason_codes: string[];
  data_quality: DataQuality;
  population_ref: string;
  execution_authority: 'NONE';
  disclaimers: string[];
}

export interface LaneSummary {
  lane: LaneId;
  label: string;
  timeframe: string;
  scanned_at: number;
  scanned_at_iso: string;
  scanned_at_kst: string;
  data_status: 'OK' | 'UNIVERSE_UNAVAILABLE' | 'UNIVERSE_LANE_MISSING' | 'SCAN_ERROR';
  data_status_detail: string | null;
  universe_count: number;
  evaluated_count: number;
  missing_data_count: number;
  state_counts: Record<CandidateState, number>;
  unknown: {
    group_unknown_rate: number | null;
    symbols_with_unknown_group: number;
    symbols_with_unknown_traded_groups: number;
  };
  gate_fail_counts: { data: number; liquidity: number; price: number; volCap: number };
  gate_unknown_counts: { data: number; liquidity: number; price: number; volCap: number };
  top_reject_reasons: Array<{ code: string; count: number }>;
  freshness: {
    latest_bar_iso: string | null;
    oldest_bar_iso: string | null;
    stale_count: number;
    fresh_count: number;
    unknown_count: number;
  };
  scan_failures: string[];
  duration_ms: number;
  execution_authority: 'NONE';
  spec_version: string;
  params_version: string;
  universe_path: string | null;
}

export interface LaneScanOutput {
  summary: LaneSummary;
  candidates: CandidateCard[];
  population: PopulationRow[];
  /** 이번 스캔에서 새로 발생한 상태 전이(후보 ABSENT→NONE 잡음 제외). */
  transitions?: TransitionRecord[];
}

export interface TransitionRecord {
  at: number;
  at_iso: string;
  lane: LaneId;
  symbol: string;
  name: string | null;
  from: CandidateState | 'ABSENT';
  to: CandidateState;
  reason: string;
  reason_codes: string[];
  bar_time: number | null;
  bar_time_iso: string | null;
  price: number | null;
  score_total: number | null;
}

type StoredEntry = StoredCandidate & {
  lane: LaneId;
  symbol: string;
  name: string | null;
  lastReason: string;
  lastReasonCodes: string[];
  lastSeenAt: number;
};

interface StateFile {
  version: 1;
  updatedAt: string;
  lanes: Partial<Record<LaneId, Record<string, StoredEntry>>>;
}

export interface ScanOptions {
  lanes?: LaneId[];
  now?: number;
  dataRoot?: string;
  universePath?: string;
  stateDir?: string;
  persist?: boolean;
  concurrency?: number;
  /** 테스트/부분 실행용: 각 레인의 앞 N개 종목만 평가한다. 운영에서는 사용하지 않는다. */
  maxSymbolsPerLane?: number;
}

export interface ScanRunResult {
  ranAt: number;
  ranAtIso: string;
  lanes: Partial<Record<LaneId, LaneSummary>>;
  outputs: Partial<Record<LaneId, LaneScanOutput>>;
  stateDir: string;
  universePath: string | null;
  executionAuthority: 'NONE';
}

// ───────────────────────── 유틸 ─────────────────────────

const KST_OFFSET_MS = 9 * 3600 * 1000;

export function kstIso(epochMs: number | null | undefined): string | null {
  if (epochMs === null || epochMs === undefined || !Number.isFinite(epochMs)) return null;
  const d = new Date(epochMs + KST_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${day}T${hh}:${mm}:${ss}+09:00`;
}

function suffixToTimeframe(suffix: string): Timeframe {
  const tf = suffix.replace(/^_/u, '').replace(/\.json$/u, '');
  if (tf === '1D' || tf === '60m' || tf === '4H') return tf;
  throw new Error(`지원하지 않는 timeframe suffix: ${suffix}`);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 횡단면 백분위(0..1, 동순위 평균). 표본 2개 미만이면 null. */
export function crossSectionalRank(values: Array<number | null>): Array<number | null> {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (valid.length < 2) return values.map(() => null);
  const sorted = [...valid].sort((a, b) => a - b);
  const firstIndex = new Map<number, number>();
  const lastIndex = new Map<number, number>();
  sorted.forEach((v, idx) => {
    if (!firstIndex.has(v)) firstIndex.set(v, idx);
    lastIndex.set(v, idx);
  });
  const denom = sorted.length - 1;
  return values.map((v) => {
    if (v === null || !Number.isFinite(v)) return null;
    const first = firstIndex.get(v);
    const last = lastIndex.get(v);
    if (first === undefined || last === undefined) return null;
    return ((first + last) / 2) / denom;
  });
}

function emptyDataQuality(): DataQuality {
  return {
    candlesFound: false,
    candleSource: null,
    bars: 0,
    invalidRows: 0,
    auxFound: false,
    auxBars: 0,
    flowsFound: false,
    flowsRowsUsed: 0,
    flowDate: null,
    freshnessSec: null,
    stale: false,
    missingFields: ['candles'],
  };
}

function baseStateCounts(): Record<CandidateState, number> {
  return { NONE: 0, WATCH: 0, EARLY: 0, CONFIRM: 0, INVALIDATED: 0, EXPIRED: 0 };
}

export function stateFilePath(stateDir: string): string {
  return path.join(stateDir, 'state.json');
}

export function latestLaneFilePath(stateDir: string, lane: LaneId): string {
  return path.join(stateDir, `latest-${lane}.json`);
}

export function statusFilePath(stateDir: string): string {
  return path.join(stateDir, 'status.json');
}

export function transitionsFilePath(stateDir: string): string {
  return path.join(stateDir, 'transitions.jsonl');
}

async function loadStateFile(stateDir: string): Promise<StateFile> {
  const file = stateFilePath(stateDir);
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as StateFile;
    if (!parsed || typeof parsed !== 'object' || !parsed.lanes) throw new Error('invalid state');
    return parsed;
  } catch {
    return { version: 1, updatedAt: new Date().toISOString(), lanes: {} };
  }
}

async function appendTransitions(stateDir: string, records: TransitionRecord[]): Promise<void> {
  if (records.length === 0) return;
  await fsp.mkdir(stateDir, { recursive: true });
  const lines = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  await fsp.appendFile(transitionsFilePath(stateDir), lines, 'utf8');
}

/** 전이 이력 tail 읽기(최신이 앞). 파일이 없으면 빈 배열. */
export async function readTransitionsTail(stateDir: string | undefined = resolveStateDir(), limit = 200): Promise<TransitionRecord[]> {
  const file = transitionsFilePath(stateDir ?? resolveStateDir());
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(file, 'r');
    const stat = await handle.stat();
    const maxBytes = 512 * 1024;
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, stat.size - length);
    const lines = buffer.toString('utf8').split('\n').filter(Boolean);
    if (stat.size > maxBytes) lines.shift(); // 잘린 첫 줄 제거
    const parsed: TransitionRecord[] = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line) as TransitionRecord);
      } catch {
        // 손상 라인은 건너뛴다
      }
    }
    return parsed.reverse().slice(0, limit);
  } catch {
    return [];
  } finally {
    await handle?.close();
  }
}

// ───────────────────────── 스캔 ─────────────────────────

interface SymbolScanContext {
  symbol: string;
  name: string | null;
  board: string | null;
  medianDailyValue: number | null;
  snapshot: Snapshot | null;
  dataQuality: DataQuality;
  readError: string | null;
  barsSinceAnchor: number;
}

function buildCard(
  lane: LaneConfig,
  timeframe: string,
  symbol: string,
  name: string | null,
  snap: Snapshot,
  groups: GroupResult[],
  setup: SetupResult,
  confirms: ConfirmChecks,
  invalidation: InvalidationResult,
  score: ScoreBreakdown,
  decision: { state: CandidateState; reason: string; reasonCodes: string[] },
  dataQuality: DataQuality,
  rsRank: number | null,
  now: number,
  rank: number,
  topN: number,
  detectedAt: number,
): CandidateCard {
  const enabledGroups = groups.filter((g) => isGroupEnabled(lane, g.id)).map((g) => g.id);
  const missing = groups
    .filter((g) => isGroupEnabled(lane, g.id) && g.status !== 'T')
    .map((g) => ({
      code: g.status === 'U' ? `GROUP_${g.id}_UNKNOWN` : `GROUP_${g.id}_NOT_MET`,
      label: `${g.label} 미충족/미확인`,
      status: g.status,
      detail: g.detail,
    }));
  const confirmEntries: Array<[string, string, Tri]> = [
    ['C1_BREAKOUT', '고점 돌파(직전 M봉 최고가 상회)', confirms.c1Breakout],
    ['C2_VOLUME', '거래량·거래대금 활성(E3)', confirms.c2Volume],
    ['C3_FLOW_OR_RS', '수급 또는 상대강도(rs≥0.80)', confirms.c3FlowOrStrength],
    ['C4_VWAP_POC', 'VWAP·가격대 회복(E5)', confirms.c4VwapPoc],
  ];
  for (const [code, label, status] of confirmEntries) {
    if (status !== 'T') missing.push({ code, label, status, detail: String(confirms.details[code.toLowerCase().slice(0, 2)] ?? '') });
  }
  const asofBarClose = snap.lastBarTime + TF_MS[(timeframe as Timeframe)];
  const freshSec = dataQuality.freshnessSec;
  return {
    card_id: `${lane.id}:${symbol}:${timeframe}:${detectedAt}:${decision.state}`,
    spec_version: BOTTOM_HUNTER_SPEC,
    params_version: BOTTOM_HUNTER_PARAMS_VERSION,
    market: lane.id,
    lane_label: lane.label,
    symbol,
    name,
    timeframe,
    state: decision.state,
    detected_at_kst: kstIso(detectedAt) as string,
    asof_bar_close_kst: kstIso(asofBarClose),
    freshness_sec: freshSec,
    price: {
      close: snap.close,
      currency: lane.currency,
      atr: snap.atr14,
      atr_pct: snap.atrPct,
      vwap: snap.vwap,
      poc_proxy: snap.pocProxy,
      low_n: snap.lowN,
      high_n: snap.highN,
      swing_low: snap.swingLow,
      ret20: snap.ret20,
      rs_rank: rsRank,
    },
    evidence: groups.map((g) => ({
      group: g.id,
      label: g.label,
      status: g.status,
      detail: g.detail,
      threshold: g.threshold,
      value: g.value,
      score: g.score,
    })),
    missing_confirmations: missing,
    invalidation: invalidation.triggers,
    invalidation_condition_summary: [
      '종가가 최근 구조저점 - 0.5×ATR 아래로 내려가면 무효화',
      `종가가 기준가×(1-${lane.failPct}) 또는 기준가-${lane.failAtrMult}×ATR(진입시점) 아래로 내려가면 무효화`,
      `최초 감지 후 ${lane.ttlBars}봉이 지나면 만료(EXPIRED)`,
    ],
    risks: score.penalties,
    score: {
      ...score,
      rank_score: Math.round(score.total * (0.5 + 0.5 * score.confidence) * 10) / 10,
      rank,
      top_n: topN,
    },
    setup,
    confirms,
    reason: decision.reason,
    reason_codes: decision.reasonCodes,
    data_quality: dataQuality,
    population_ref: `${lane.id}:${symbol}`,
    execution_authority: 'NONE',
    disclaimers: [
      '이 카드는 조건검색기 관찰 결과이며 매수·매도 신호가 아닙니다.',
      '수익성·적중률은 검증되지 않았습니다(Stage 2 별도).',
      'UNKNOWN 데이터는 충족으로 계산하지 않았습니다.',
    ],
  };
}

export async function scanLane(laneId: LaneId, options: ScanOptions = {}): Promise<LaneScanOutput> {
  const startedAt = Date.now();
  const now = options.now ?? startedAt;
  const dataRoot = options.dataRoot ?? resolveDataRoot();
  const stateDir = options.stateDir ?? resolveStateDir(dataRoot);
  const lane = LANE_CONFIGS[laneId];
  const primaryTf = suffixToTimeframe(lane.primarySuffix);
  const auxTf = suffixToTimeframe(lane.auxSuffix);
  const primaryMs = TF_MS[primaryTf];
  const auxMs = TF_MS[auxTf];
  const topN = 10;

  const universe = await readUniverse(options.universePath, dataRoot);
  if (!universe.ok) {
    const summary: LaneSummary = {
      lane: laneId,
      label: lane.label,
      timeframe: primaryTf,
      scanned_at: now,
      scanned_at_iso: new Date(now).toISOString(),
      scanned_at_kst: kstIso(now) as string,
      data_status: 'UNIVERSE_UNAVAILABLE',
      data_status_detail: `${universe.error} (tried: ${universe.tried.join(', ')})`,
      universe_count: 0,
      evaluated_count: 0,
      missing_data_count: 0,
      state_counts: baseStateCounts(),
      unknown: { group_unknown_rate: null, symbols_with_unknown_group: 0, symbols_with_unknown_traded_groups: 0 },
      gate_fail_counts: { data: 0, liquidity: 0, price: 0, volCap: 0 },
      gate_unknown_counts: { data: 0, liquidity: 0, price: 0, volCap: 0 },
      top_reject_reasons: [],
      freshness: { latest_bar_iso: null, oldest_bar_iso: null, stale_count: 0, fresh_count: 0, unknown_count: 0 },
      scan_failures: [universe.error],
      duration_ms: Date.now() - startedAt,
      execution_authority: 'NONE',
      spec_version: BOTTOM_HUNTER_SPEC,
      params_version: BOTTOM_HUNTER_PARAMS_VERSION,
      universe_path: null,
    };
    return { summary, candidates: [], population: [] };
  }

  const laneUniverse = universe.lanes[laneId];
  if (!laneUniverse) {
    const summary: LaneSummary = {
      lane: laneId,
      label: lane.label,
      timeframe: primaryTf,
      scanned_at: now,
      scanned_at_iso: new Date(now).toISOString(),
      scanned_at_kst: kstIso(now) as string,
      data_status: 'UNIVERSE_LANE_MISSING',
      data_status_detail: `universe 파일에 ${laneId} 레인이 없습니다`,
      universe_count: 0,
      evaluated_count: 0,
      missing_data_count: 0,
      state_counts: baseStateCounts(),
      unknown: { group_unknown_rate: null, symbols_with_unknown_group: 0, symbols_with_unknown_traded_groups: 0 },
      gate_fail_counts: { data: 0, liquidity: 0, price: 0, volCap: 0 },
      gate_unknown_counts: { data: 0, liquidity: 0, price: 0, volCap: 0 },
      top_reject_reasons: [],
      freshness: { latest_bar_iso: null, oldest_bar_iso: null, stale_count: 0, fresh_count: 0, unknown_count: 0 },
      scan_failures: ['UNIVERSE_LANE_MISSING'],
      duration_ms: Date.now() - startedAt,
      execution_authority: 'NONE',
      spec_version: BOTTOM_HUNTER_SPEC,
      params_version: BOTTOM_HUNTER_PARAMS_VERSION,
      universe_path: universe.path,
    };
    return { summary, candidates: [], population: [] };
  }

  const universeSymbols: UniverseSymbol[] = options.maxSymbolsPerLane
    ? laneUniverse.symbols.slice(0, options.maxSymbolsPerLane)
    : laneUniverse.symbols;

  const stateFile = await loadStateFile(stateDir);
  const laneState = stateFile.lanes[laneId] ?? {};
  const scanFailures: string[] = [];
  const concurrency = options.concurrency ?? 12;

  // 1단계: 캔들·보조봉·수급 읽기 + 스냅샷 생성(횡단면 순위 계산 전)
  const contexts: SymbolScanContext[] = await mapLimit(universeSymbols, concurrency, async (entry) => {
    const symbol = entry.symbol;
    const prev = laneState[symbol] ?? null;
    const dq = emptyDataQuality();
    const primary = await readCandleFile(candleFilePath(laneId, symbol, lane.primarySuffix, dataRoot));
    if (!primary.ok) {
      dq.missingFields = ['candles'];
      if (primary.error === 'READ_ERROR' || primary.error === 'PARSE_ERROR') {
        scanFailures.push(`${symbol}: ${primary.error}`);
      }
      return {
        symbol,
        name: entry.name ?? null,
        board: entry.board ?? null,
        medianDailyValue: typeof entry.medianDailyValue === 'number' ? entry.medianDailyValue : null,
        snapshot: null,
        dataQuality: dq,
        readError: primary.error === 'FILE_NOT_FOUND' ? null : `${primary.error}: ${primary.message}`,
        barsSinceAnchor: 0,
      };
    }
    const closed = cutClosedBars(primary.candles, primaryMs, now);
    dq.candlesFound = true;
    dq.candleSource = primary.source;
    dq.bars = closed.length;
    dq.invalidRows = primary.invalidRows;
    if (closed.length === 0) {
      dq.missingFields = ['candles_closed'];
      return {
        symbol,
        name: entry.name ?? null,
        board: entry.board ?? null,
        medianDailyValue: typeof entry.medianDailyValue === 'number' ? entry.medianDailyValue : null,
        snapshot: null,
        dataQuality: dq,
        readError: 'NO_CLOSED_BARS',
        barsSinceAnchor: 0,
      };
    }

    // 보조봉(60m): VWAP/POC 대리값. 없거나 부족하면 U 로 남긴다.
    let auxCandles: Candle[] = [];
    const aux = await readCandleFile(candleFilePath(laneId, symbol, lane.auxSuffix, dataRoot));
    if (aux.ok) {
      auxCandles = cutClosedBars(aux.candles, auxMs, now);
      dq.auxFound = auxCandles.length > 0;
      dq.auxBars = auxCandles.length;
      if (!dq.auxFound) dq.missingFields.push('aux_closed');
    } else {
      dq.missingFields.push('aux');
    }

    // KR 수급
    let flows: Awaited<ReturnType<typeof readFlowsFile>> = { ok: false, flows: [], badLines: 0, message: 'NOT_REQUESTED' };
    if (lane.hasFlows) {
      flows = await readFlowsFile(symbol, dataRoot);
      dq.flowsFound = flows.ok && flows.flows.length > 0;
      if (!dq.flowsFound) dq.missingFields.push('flows');
    }

    const snapshot = buildSnapshot(closed, auxCandles, flows.flows, lane);
    if (!snapshot) {
      return {
        symbol,
        name: entry.name ?? null,
        board: entry.board ?? null,
        medianDailyValue: typeof entry.medianDailyValue === 'number' ? entry.medianDailyValue : null,
        snapshot: null,
        dataQuality: dq,
        readError: 'SNAPSHOT_NULL',
        barsSinceAnchor: 0,
      };
    }
    const freshSec = barFreshnessSec(snapshot.lastBarTime, primaryMs, now);
    dq.freshnessSec = freshSec;
    dq.stale = freshSec > lane.maxBarAgeSec;
    dq.flowsRowsUsed = snapshot.flowRowsUsed;
    dq.flowDate = snapshot.flowDate;

    // 봉 인덱스 기준 경과 봉 수(달력 일수 근사가 아니라 실제 봉 개수)
    let barsSinceAnchor = 0;
    if (prev && prev.anchorTime > 0) {
      const lastIdx = closed.length - 1;
      let anchorIdx = -1;
      for (let k = lastIdx; k >= 0; k--) {
        if (closed[k].time <= prev.anchorTime) {
          anchorIdx = k;
          break;
        }
      }
      barsSinceAnchor = anchorIdx >= 0 ? lastIdx - anchorIdx : lastIdx;
    }

    return {
      symbol,
      name: entry.name ?? null,
      board: entry.board ?? null,
      medianDailyValue: typeof entry.medianDailyValue === 'number' ? entry.medianDailyValue : null,
      snapshot,
      dataQuality: dq,
      readError: null,
      barsSinceAnchor,
    };
  });

  // 2단계: 횡단면 상대강도(20봉 수익률 백분위)
  const rsRanks = crossSectionalRank(contexts.map((c) => (c.snapshot ? c.snapshot.ret20 : null)));

  // 3단계: 평가
  const population: PopulationRow[] = [];
  const activeCards: Array<{ card: CandidateCard; sortKey: number }> = [];
  const newLaneState: Record<string, StoredEntry> = { ...laneState };
  const transitions: TransitionRecord[] = [];
  const stateCounts = baseStateCounts();
  const gateFail = { data: 0, liquidity: 0, price: 0, volCap: 0 };
  const gateUnknown = { data: 0, liquidity: 0, price: 0, volCap: 0 };
  const rejectCounter = new Map<string, number>();
  let evaluatedCount = 0;
  let missingDataCount = 0;
  let unknownGroupShareSum = 0;
  let unknownGroupShareCount = 0;
  let symbolsWithUnknownGroup = 0;
  let staleCount = 0;
  let freshCount = 0;
  let unknownFresh = 0;
  let latestBar = 0;
  let oldestBar = Number.MAX_SAFE_INTEGER;

  const bumpReject = (code: string) => rejectCounter.set(code, (rejectCounter.get(code) ?? 0) + 1);

  for (let idx = 0; idx < contexts.length; idx++) {
    const ctx = contexts[idx];
    const rsRank = rsRanks[idx] ?? null;
    const prev = laneState[ctx.symbol] ?? null;

    if (!ctx.snapshot) {
      missingDataCount++;
      const status = ctx.readError && ctx.readError !== 'NO_CLOSED_BARS' ? 'DATA_ERROR' : 'DATA_MISSING';
      const code = ctx.readError ?? 'CANDLE_FILE_MISSING';
      bumpReject(code);
      stateCounts.NONE++;
      unknownFresh++;
      population.push({
        lane: laneId,
        symbol: ctx.symbol,
        name: ctx.name,
        board: ctx.board,
        evaluationStatus: status,
        state: 'NONE',
        reason: status === 'DATA_MISSING' ? '캔들 파일 없음(수집 실패/미수집)' : `데이터 오류: ${code}`,
        reasonCodes: [code],
        gates: null,
        groups: {},
        enabledGroups: [],
        unknownGroups: [],
        rsRank: null,
        ret20: null,
        scoreTotal: null,
        scoreConfidence: null,
        asofBarTime: null,
        asofBarTimeIso: null,
        freshnessSec: null,
        stale: null,
        dataQuality: ctx.dataQuality,
        readError: ctx.readError,
      });
      continue;
    }

    const snap = ctx.snapshot;
    evaluatedCount++;
    if (ctx.dataQuality.stale) staleCount++; else freshCount++;
    if (snap.lastBarTime > latestBar) latestBar = snap.lastBarTime;
    if (snap.lastBarTime < oldestBar) oldestBar = snap.lastBarTime;

    const gates = evaluateGates(snap, lane, ctx.medianDailyValue);
    if (gates.data === 'F') gateFail.data++;
    if (gates.liquidity === 'F') gateFail.liquidity++;
    if (gates.price === 'F') gateFail.price++;
    if (gates.volCap === 'F') gateFail.volCap++;
    if (gates.data === 'U') gateUnknown.data++;
    if (gates.liquidity === 'U') gateUnknown.liquidity++;
    if (gates.price === 'U') gateUnknown.price++;
    if (gates.volCap === 'U') gateUnknown.volCap++;

    const groups = evaluateGroups(snap, lane, rsRank);
    const setup = evaluateSetup(snap, groups);
    const confirms = evaluateConfirms(snap, groups, lane, rsRank);
    const invalidation = evaluateInvalidation(snap, lane, prev);
    const decision = decideState({
      lane,
      gates,
      setup,
      groups,
      confirms,
      invalidation,
      prev,
      newsBarsSinceAnchor: ctx.barsSinceAnchor,
      now,
    });
    const score = computeScore(groups, lane, snap, ctx.medianDailyValue, ctx.dataQuality.stale);

    const enabled = groups.filter((g) => isGroupEnabled(lane, g.id));
    const unknownGroups = enabled.filter((g) => g.status === 'U').map((g) => g.id);
    if (unknownGroups.length > 0) {
      symbolsWithUnknownGroup++;
      unknownGroupShareSum += unknownGroups.length / Math.max(1, enabled.length);
      unknownGroupShareCount++;
    }

    stateCounts[decision.state]++;
    if (decision.state === 'NONE') {
      for (const code of decision.reasonCodes) bumpReject(code);
    }

    const groupsMap: Partial<Record<GroupId, Tri>> = {};
    for (const g of groups) groupsMap[g.id] = g.status;

    population.push({
      lane: laneId,
      symbol: ctx.symbol,
      name: ctx.name,
      board: ctx.board,
      evaluationStatus: 'EVALUATED',
      state: decision.state,
      reason: decision.reason,
      reasonCodes: decision.reasonCodes,
      gates,
      groups: groupsMap,
      enabledGroups: enabled.map((g) => g.id),
      unknownGroups,
      rsRank,
      ret20: snap.ret20,
      scoreTotal: score.total,
      scoreConfidence: score.confidence,
      asofBarTime: snap.lastBarTime,
      asofBarTimeIso: new Date(snap.lastBarTime).toISOString(),
      freshnessSec: ctx.dataQuality.freshnessSec,
      stale: ctx.dataQuality.stale,
      dataQuality: ctx.dataQuality,
      readError: null,
    });

    // ── 상태 저장/전이 ──
    const prevState = prev ? prev.state : 'ABSENT';
    const wasActive = prev !== null && ACTIVE_STATES.includes(prev.state);
    const nowActive = ACTIVE_STATES.includes(decision.state);
    const cooldownMs = lane.cooldownBars * primaryMs;

    if (nowActive) {
      const entry: StoredEntry = prev && wasActive
        ? {
            ...prev,
            state: decision.state,
            lastScanAt: now,
            lastStateChangeAt: prev.state === decision.state ? prev.lastStateChangeAt : now,
            peakState: peakOf(prev.peakState, decision.state),
            cooldownUntil: 0,
            name: ctx.name,
            lastReason: decision.reason,
            lastReasonCodes: decision.reasonCodes,
            lastSeenAt: now,
          }
        : {
            state: decision.state,
            anchorTime: snap.lastBarTime,
            anchorBase: snap.close,
            anchorAtr: snap.atr14 ?? 0,
            swingLow: snap.swingLow ?? 0,
            lastScanAt: now,
            lastStateChangeAt: now,
            peakState: decision.state as 'WATCH' | 'EARLY' | 'CONFIRM',
            cooldownUntil: 0,
            lane: laneId,
            symbol: ctx.symbol,
            name: ctx.name,
            lastReason: decision.reason,
            lastReasonCodes: decision.reasonCodes,
            lastSeenAt: now,
          };
      newLaneState[ctx.symbol] = entry;
      const detectedAt = prev && wasActive ? prev.anchorTime : snap.lastBarTime;
      const card = buildCard(
        lane,
        primaryTf,
        ctx.symbol,
        ctx.name,
        snap,
        groups,
        setup,
        confirms,
        invalidation,
        score,
        decision,
        ctx.dataQuality,
        rsRank,
        now,
        0,
        topN,
        detectedAt,
      );
      activeCards.push({ card, sortKey: card.score.rank_score });
    } else if (decision.state === 'INVALIDATED' || decision.state === 'EXPIRED') {
      const anchorTime = prev?.anchorTime ?? snap.lastBarTime;
      const entry: StoredEntry = {
        state: decision.state,
        anchorTime,
        anchorBase: prev?.anchorBase ?? snap.close,
        anchorAtr: prev?.anchorAtr ?? (snap.atr14 ?? 0),
        swingLow: prev?.swingLow ?? (snap.swingLow ?? 0),
        lastScanAt: now,
        lastStateChangeAt: prev && prev.state === decision.state ? prev.lastStateChangeAt : now,
        peakState: prev?.peakState ?? (prev?.state as 'WATCH' | 'EARLY' | 'CONFIRM' | undefined) ?? 'WATCH',
        cooldownUntil: prev && prev.state === decision.state ? prev.cooldownUntil : now + cooldownMs,
        lane: laneId,
        symbol: ctx.symbol,
        name: ctx.name,
        lastReason: decision.reason,
        lastReasonCodes: decision.reasonCodes,
        lastSeenAt: now,
      };
      newLaneState[ctx.symbol] = entry;
    } else {
      // NONE
      if (prev && wasActive) {
        // 관찰 중 후보가 조건 미충족으로 내려간 경우: 이력은 전이 기록으로 남기고 상태 저장에서는 제거
        delete newLaneState[ctx.symbol];
      } else if (prev && (prev.state === 'INVALIDATED' || prev.state === 'EXPIRED') && prev.cooldownUntil <= now) {
        delete newLaneState[ctx.symbol];
      }
    }

    // ABSENT→NONE 은 후보 상태 전이가 아니므로 이력에 남기지 않는다(매 스캔 잡음 방지).
    const isMeaningfulTransition = prevState !== decision.state && !(prevState === 'ABSENT' && decision.state === 'NONE');
    if (isMeaningfulTransition) {
      transitions.push({
        at: now,
        at_iso: new Date(now).toISOString(),
        lane: laneId,
        symbol: ctx.symbol,
        name: ctx.name,
        from: prevState,
        to: decision.state,
        reason: decision.reason,
        reason_codes: decision.reasonCodes,
        bar_time: snap.lastBarTime,
        bar_time_iso: new Date(snap.lastBarTime).toISOString(),
        price: snap.close,
        score_total: nowActive ? score.total : null,
      });
    }
  }

  // 4단계: 순위 정렬(Top-N) 및 카드에 rank 반영
  activeCards.sort((a, b) => b.sortKey - a.sortKey);
  const candidates = activeCards.map((item, i) => ({
    ...item.card,
    score: { ...item.card.score, rank: i + 1 },
  }));

  const summary: LaneSummary = {
    lane: laneId,
    label: lane.label,
    timeframe: primaryTf,
    scanned_at: now,
    scanned_at_iso: new Date(now).toISOString(),
    scanned_at_kst: kstIso(now) as string,
    data_status: 'OK',
    data_status_detail: null,
    universe_count: universeSymbols.length,
    evaluated_count: evaluatedCount,
    missing_data_count: missingDataCount,
    state_counts: stateCounts,
    unknown: {
      group_unknown_rate: unknownGroupShareCount > 0
        ? Math.round((unknownGroupShareSum / unknownGroupShareCount) * 1000) / 1000
        : null,
      symbols_with_unknown_group: symbolsWithUnknownGroup,
      symbols_with_unknown_traded_groups: symbolsWithUnknownGroup,
    },
    gate_fail_counts: gateFail,
    gate_unknown_counts: gateUnknown,
    top_reject_reasons: [...rejectCounter.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([code, count]) => ({ code, count })),
    freshness: {
      latest_bar_iso: latestBar > 0 ? new Date(latestBar).toISOString() : null,
      oldest_bar_iso: oldestBar !== Number.MAX_SAFE_INTEGER ? new Date(oldestBar).toISOString() : null,
      stale_count: staleCount,
      fresh_count: freshCount,
      unknown_count: unknownFresh,
    },
    scan_failures: scanFailures.slice(0, 50),
    duration_ms: Date.now() - startedAt,
    execution_authority: 'NONE',
    spec_version: BOTTOM_HUNTER_SPEC,
    params_version: BOTTOM_HUNTER_PARAMS_VERSION,
    universe_path: universe.path,
  };

  if (options.persist !== false) {
    stateFile.lanes[laneId] = newLaneState;
    stateFile.updatedAt = new Date(now).toISOString();
    await writeJsonAtomic(stateFilePath(stateDir), stateFile);
    await appendTransitions(stateDir, transitions);
    await writeJsonAtomic(latestLaneFilePath(stateDir, laneId), {
      summary,
      candidates,
      population,
    });
  }

  return { summary, candidates, population, transitions };
}

function peakOf(
  prevPeak: 'WATCH' | 'EARLY' | 'CONFIRM',
  next: CandidateState,
): 'WATCH' | 'EARLY' | 'CONFIRM' {
  const order = { WATCH: 1, EARLY: 2, CONFIRM: 3 } as const;
  if (next === 'WATCH' || next === 'EARLY' || next === 'CONFIRM') {
    return order[next] > order[prevPeak] ? next : prevPeak;
  }
  return prevPeak;
}

export async function scanAllLanes(options: ScanOptions = {}): Promise<ScanRunResult> {
  const now = options.now ?? Date.now();
  const dataRoot = options.dataRoot ?? resolveDataRoot();
  const stateDir = options.stateDir ?? resolveStateDir(dataRoot);
  const lanes = options.lanes ?? LANE_IDS;
  const outputs: Partial<Record<LaneId, LaneScanOutput>> = {};
  const summaries: Partial<Record<LaneId, LaneSummary>> = {};
  // 레인 병렬 실행은 파일 IO 경합이 커서 순차 실행한다.
  for (const laneId of lanes) {
    const output = await scanLane(laneId, { ...options, now, dataRoot, stateDir });
    outputs[laneId] = output;
    summaries[laneId] = output.summary;
  }
  if (options.persist !== false) {
    const statusFile = statusFilePath(stateDir);
    let previous: any = null;
    try {
      previous = JSON.parse(await fsp.readFile(statusFile, 'utf8'));
    } catch {
      previous = null;
    }
    const merged = { ...(previous?.lanes ?? {}) } as Record<string, LaneSummary>;
    for (const laneId of lanes) {
      if (summaries[laneId]) merged[laneId] = summaries[laneId] as LaneSummary;
    }
    await writeJsonAtomic(statusFile, {
      version: 1,
      updatedAt: new Date(now).toISOString(),
      updatedAtKst: kstIso(now),
      lastScanAt: now,
      lastScanAtKst: kstIso(now),
      thisRunLanes: lanes,
      lanes: merged,
      executionAuthority: 'NONE',
      specVersion: BOTTOM_HUNTER_SPEC,
      paramsVersion: BOTTOM_HUNTER_PARAMS_VERSION,
    });
  }
  return {
    ranAt: now,
    ranAtIso: new Date(now).toISOString(),
    lanes: summaries,
    outputs,
    stateDir,
    universePath: (Object.values(summaries)[0]?.universe_path) ?? null,
    executionAuthority: 'NONE',
  };
}

// ───────────────────────── 조회(읽기) ─────────────────────────

export interface StoredLaneView {
  summary: LaneSummary;
  candidates: CandidateCard[];
  population: PopulationRow[];
}

export async function readLaneLatest(
  laneId: LaneId,
  stateDir = resolveStateDir(),
): Promise<StoredLaneView | null> {
  try {
    const raw = await fsp.readFile(latestLaneFilePath(stateDir, laneId), 'utf8');
    const parsed = JSON.parse(raw) as StoredLaneView;
    if (!parsed || !parsed.summary) return null;
    return {
      summary: parsed.summary,
      candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
      population: Array.isArray(parsed.population) ? parsed.population : [],
    };
  } catch {
    return null;
  }
}

export async function readStatus(stateDir = resolveStateDir()): Promise<any | null> {
  try {
    const raw = await fsp.readFile(statusFilePath(stateDir), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export interface RuntimePaths {
  dataRoot: string;
  candlesRoot: string;
  flowsRoot: string;
  stateDir: string;
  universeCandidates: string[];
  universeFound: string | null;
  universeExists: boolean;
}

export function describeRuntimePaths(dataRoot = resolveDataRoot()): RuntimePaths {
  const candidates = resolveUniversePathCandidates(dataRoot);
  const found = candidates.find((p) => fileExistsSync(p)) ?? null;
  return {
    dataRoot,
    candlesRoot: resolveCandlesRoot(dataRoot),
    flowsRoot: resolveFlowsRoot(dataRoot),
    stateDir: resolveStateDir(dataRoot),
    universeCandidates: candidates,
    universeFound: found,
    universeExists: found !== null,
  };
}
