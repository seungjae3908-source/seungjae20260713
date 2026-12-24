import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { forwardCalibrationIdentityKey, type ForwardObservationIdentity } from './forward-recommendation-observer.service';

/**
 * [2026-12-24] 연구탭 '관찰 데스크' — 전진 관찰 기록을 초보자용으로 요약한 읽기 전용 화면 자료.
 *
 * 여기서 무엇도 새로 만들지 않는다. 15분 전진 관찰 사이클이 실제로 남긴 산출물
 * (summary.json / admission-policy.json / state.json)만 읽어서 그대로 정리한다.
 * - 없는 값은 null 로 둔다(0 으로 위장하지 않는다).
 * - 정산 표본이 모자라면 상태는 INSUFFICIENT_SAMPLE 그대로 나간다.
 * - 주문 권한·수익 보장 없음. executionAuthority NONE.
 */
export const FORWARD_OBSERVER_DESK_SCHEMA_VERSION = 'forward-observer-desk-v1' as const;
export const FORWARD_OBSERVER_DEFAULT_STATE_DIR = '/var/lib/investment-research-production/forward-observer';
/** 관찰 사이클은 15분 타이머다. 4회 연속 밀리면 오래된 자료로 표시한다. */
export const FORWARD_OBSERVER_DESK_STALE_MS = 60 * 60_000;
export const FORWARD_OBSERVER_DESK_DISCLAIMER = '모의 기록입니다. 실제 주문이 아니고 수익을 보장하지 않습니다.';

export const FORWARD_OBSERVER_DESK_NOTE = Object.freeze({
  heading: '관찰 데스크',
  lead: '검색기가 찾은 신호를 실제로 어떻게 됐는지 기록만 하고 있습니다. 비용을 뺀 결과가 좋게 쌓인 전략만 나중에 알림 후보가 됩니다.',
});

type AdmissionEntry = Readonly<{
  identityKey: string;
  strategyId: string | null;
  strategyVersion: string | null;
  parameterHash: string | null;
  market: string | null;
  timeframe: string | null;
  horizon: number | null;
  direction: string | null;
  status: string;
  reasons: readonly string[];
  sampleSize: number;
  recentSampleSize: number;
  counts: Readonly<{ tp: number; sl: number; expire: number; unclassified: number }>;
  costBps: number | null;
  expectedNetReturn: number | null;
  recentNetReturn: number | null;
}>;

type ObservationIdentity = Readonly<{
  strategyId?: string | null;
  strategyVersion?: string | null;
  parameterHash?: string | null;
  market?: string | null;
  timeframe?: string | null;
  horizon?: number | null;
  direction?: string | null;
}>;

type ObservationRow = Readonly<{
  status?: string;
  outcome?: unknown;
  identity?: ObservationIdentity | null;
  snapshot?: { timestamp?: string | null } | null;
}>;

export type ForwardObserverDeskPool = Readonly<{
  identityKey: string;
  strategyId: string | null;
  strategyVersion: string | null;
  parameterHashShort: string | null;
  market: string | null;
  timeframe: string | null;
  horizon: number | null;
  direction: string | null;
  /** 실제로 기록된 관찰 수(정산 대기 포함). */
  observed: number;
  pending: number;
  settled: number;
  /** 판정에 쓰인 정산 표본 수. 정산이 없으면 0 이 아니라 null 이 아니다 — 관찰 0건과 구분. */
  sampleSize: number;
  minimumSampleSize: number;
  recentSampleSize: number | null;
  status: string;
  reasons: readonly string[];
  costBps: number | null;
  expectedNetReturn: number | null;
  recentNetReturn: number | null;
  lastObservedAt: string | null;
}>;

export type ForwardObserverDeskLane = Readonly<{
  laneId: string | null;
  market: string | null;
  outcome: string | null;
  scannedCards: number | null;
  recorded: number | null;
  noTrade: number | null;
  blocked: number | null;
  blockers: Readonly<Record<string, number>>;
  symbolFailures: number;
  failedSymbols: readonly string[];
}>;

export type ForwardObserverDeskPayload = Readonly<{
  ok: true;
  schemaVersion: typeof FORWARD_OBSERVER_DESK_SCHEMA_VERSION;
  generatedAt: string | null;
  stale: boolean;
  staleReason: string | null;
  note: typeof FORWARD_OBSERVER_DESK_NOTE;
  disclaimer: string;
  totals: Readonly<{ observed: number; pending: number; settled: number; pools: number }>;
  byMarket: ReadonlyArray<Readonly<{ market: string; observed: number; pending: number; settled: number }>>;
  pools: readonly ForwardObserverDeskPool[];
  lastCycle: Readonly<{ generatedAt: string | null; lanes: readonly ForwardObserverDeskLane[] }>;
  admission: Readonly<{ minimumSampleSize: number | null; recentWindow: number | null }>;
  costTable: Readonly<{
    approved: boolean;
    sha256Short: string | null;
    approvedAt: string | null;
    approvedBy: string | null;
    intent: string | null;
  }>;
  executionAuthority: 'NONE';
  profitabilityClaimAllowed: false;
}>;

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function identityOf(row: ObservationRow): Required<{ [K in keyof ObservationIdentity]: ObservationIdentity[K] | null }> {
  const identity = row.identity ?? {};
  return {
    strategyId: text(identity.strategyId),
    strategyVersion: text(identity.strategyVersion),
    parameterHash: text(identity.parameterHash),
    market: text(identity.market),
    timeframe: text(identity.timeframe),
    horizon: finite(identity.horizon),
    direction: text(identity.direction),
  };
}

function isSettled(row: ObservationRow): boolean {
  return row.status === 'SETTLED' && row.outcome != null;
}

/** 순수 계산: 산출물 3종을 읽어 화면용 요약을 만든다. */
export function buildForwardObserverDesk(input: {
  summary: Record<string, unknown> | null;
  admissionPolicy: Record<string, unknown> | null;
  observations: readonly ObservationRow[];
  now?: number;
}): ForwardObserverDeskPayload {
  const nowMs = input.now ?? Date.now();
  const summary = input.summary;
  const policy = input.admissionPolicy;
  const rows = Array.isArray(input.observations) ? input.observations : [];
  const entries = Array.isArray(policy?.entries) ? policy.entries as AdmissionEntry[] : [];
  const entryByKey = new Map(entries.map((entry) => [String(entry.identityKey ?? ''), entry]));
  const minimumFromPolicy = count(policy?.minimumSampleSize);
  const minimumSampleSize = minimumFromPolicy ?? 30;
  const recentWindow = count(policy?.recentWindow);

  // 시장별·전략풀별 집계는 실제 관찰 행에서만 계산한다.
  const pools = new Map<string, {
    identity: ReturnType<typeof identityOf>;
    identityKey: string;
    observed: number;
    pending: number;
    settled: number;
    lastObservedAt: string | null;
  }>();
  const marketTotals = new Map<string, { observed: number; pending: number; settled: number }>();
  let settledRows = 0;
  let pendingRows = 0;
  for (const row of rows) {
    const identity = identityOf(row);
    const key = forwardCalibrationIdentityKey({
      strategyId: identity.strategyId ?? '',
      strategyVersion: identity.strategyVersion ?? '',
      parameterHash: identity.parameterHash ?? '',
      // 키는 종목·코드 SHA를 쓰지 않는다(같은 전략 파라미터는 종목이 달라도 한 풀).
      researchCodeSha: '',
      symbol: '',
      // 기록에 남은 값 그대로 키를 만든다. 값이 없으면 빈 문자열로 남아 다른 풀과 섞이지 않는다.
      market: (identity.market ?? '') as ForwardObservationIdentity['market'],
      timeframe: (identity.timeframe ?? '') as ForwardObservationIdentity['timeframe'],
      horizon: identity.horizon ?? 0,
      direction: (identity.direction ?? '') as ForwardObservationIdentity['direction'],
    });
    const settled = isSettled(row);
    const seenAt = text(row.snapshot?.timestamp);
    const pool = pools.get(key) ?? { identity, identityKey: key, observed: 0, pending: 0, settled: 0, lastObservedAt: null };
    pool.observed += 1;
    if (settled) pool.settled += 1;
    else pool.pending += 1;
    if (seenAt && (!pool.lastObservedAt || seenAt > pool.lastObservedAt)) pool.lastObservedAt = seenAt;
    pools.set(key, pool);
    const market = identity.market ?? 'UNKNOWN';
    const total = marketTotals.get(market) ?? { observed: 0, pending: 0, settled: 0 };
    total.observed += 1;
    if (settled) total.settled += 1;
    else total.pending += 1;
    marketTotals.set(market, total);
    if (settled) settledRows += 1;
    else pendingRows += 1;
  }

  const poolRows: ForwardObserverDeskPool[] = [...pools.values()]
    .sort((left, right) => left.identityKey.localeCompare(right.identityKey))
    .map((pool) => {
      const entry = entryByKey.get(pool.identityKey) ?? null;
      const sampler = entry ?? null;
      return {
        identityKey: pool.identityKey,
        strategyId: pool.identity.strategyId,
        strategyVersion: pool.identity.strategyVersion,
        parameterHashShort: pool.identity.parameterHash ? pool.identity.parameterHash.slice(0, 10) : null,
        market: pool.identity.market,
        timeframe: pool.identity.timeframe,
        horizon: pool.identity.horizon,
        direction: pool.identity.direction,
        observed: pool.observed,
        pending: pool.pending,
        settled: pool.settled,
        // 정산 관찰이 없으면 판정 항목 자체가 없다는 뜻이다(0건 정산 = 표본 0).
        sampleSize: sampler ? sampler.sampleSize : pool.settled,
        minimumSampleSize,
        recentSampleSize: sampler ? finite(sampler.recentSampleSize) : null,
        status: sampler ? String(sampler.status ?? 'INSUFFICIENT_SAMPLE') : 'INSUFFICIENT_SAMPLE',
        reasons: sampler && Array.isArray(sampler.reasons) && sampler.reasons.length > 0
          ? sampler.reasons.map(String)
          : (pool.settled === 0 ? ['NO_SETTLED_OBSERVATION'] : []),
        costBps: sampler ? finite(sampler.costBps) : null,
        expectedNetReturn: sampler ? finite(sampler.expectedNetReturn) : null,
        recentNetReturn: sampler ? finite(sampler.recentNetReturn) : null,
        lastObservedAt: pool.lastObservedAt,
      };
    });

  const lanesRaw = Array.isArray(summary?.lanes) ? summary.lanes as Array<Record<string, unknown>> : [];
  const lanes: ForwardObserverDeskLane[] = lanesRaw.map((lane) => {
    const blockersRaw = lane.blockers && typeof lane.blockers === 'object' ? lane.blockers as Record<string, unknown> : {};
    const blockers: Record<string, number> = {};
    for (const [code, value] of Object.entries(blockersRaw)) {
      const n = count(value);
      if (n != null && n > 0) blockers[code] = n;
    }
    const failed = Array.isArray(lane.failedSymbols) ? lane.failedSymbols.map(String).filter(Boolean) : [];
    return {
      laneId: text(lane.laneId),
      market: text(lane.market) ?? (typeof lane.laneId === 'string' ? lane.laneId.split('_')[0] ?? null : null),
      outcome: text(lane.scannerOutcome),
      scannedCards: count(lane.scannedCards),
      recorded: count(lane.readyObservations),
      noTrade: count(lane.noTrade),
      blocked: count(lane.blocked),
      blockers,
      symbolFailures: count(lane.symbolFailures) ?? failed.length,
      failedSymbols: failed,
    };
  });

  const generatedAt = text(summary?.generatedAt) ?? text(policy?.generatedAt);
  const generatedMs = generatedAt ? Date.parse(generatedAt) : NaN;
  const ageMs = Number.isFinite(generatedMs) ? nowMs - generatedMs : null;
  const stale = ageMs == null ? true : ageMs > FORWARD_OBSERVER_DESK_STALE_MS;
  const staleReason = ageMs == null ? 'GENERATED_AT_MISSING' : stale ? 'ARTIFACT_OLDER_THAN_ONE_HOUR' : null;

  const costModel = (policy?.costModel && typeof policy.costModel === 'object' ? policy.costModel : {}) as Record<string, unknown>;
  const sha = text(costModel.tableSha256);
  const summaryCounts = (summary?.counts && typeof summary.counts === 'object' ? summary.counts as Record<string, unknown> : {}) as Record<string, unknown>;
  const observed = rows.length > 0 ? rows.length : (count(summaryCounts.total) ?? 0);

  return {
    ok: true,
    schemaVersion: FORWARD_OBSERVER_DESK_SCHEMA_VERSION,
    generatedAt,
    stale,
    staleReason,
    note: FORWARD_OBSERVER_DESK_NOTE,
    disclaimer: FORWARD_OBSERVER_DESK_DISCLAIMER,
    totals: {
      observed,
      pending: rows.length > 0 ? pendingRows : (count(summaryCounts.pending) ?? 0),
      settled: rows.length > 0 ? settledRows : (count(summaryCounts.settled) ?? 0),
      pools: poolRows.length,
    },
    byMarket: [...marketTotals.entries()]
      .map(([market, total]) => ({ market, ...total }))
      .sort((left, right) => left.market.localeCompare(right.market)),
    pools: poolRows,
    lastCycle: { generatedAt: text(summary?.generatedAt), lanes },
    admission: { minimumSampleSize: minimumFromPolicy, recentWindow },
    costTable: {
      approved: costModel.tableApproved === true,
      sha256Short: sha ? sha.slice(0, 12) : null,
      approvedAt: text(costModel.approvedAt),
      approvedBy: text(costModel.approvedBy),
      intent: text(costModel.intent),
    },
    executionAuthority: 'NONE',
    profitabilityClaimAllowed: false,
  };
}

async function readJsonFile(file: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * 파일에서 읽어 요약을 만든다. 관찰 산출물(summary 또는 state)을 하나도 읽을 수 없으면
 * null 을 돌려준다 — 라우트는 503 으로 실패를 알린다(빈 0건 정상처럼 보이지 않는다).
 */
export async function readForwardObserverDesk(input: {
  stateDir?: string;
  now?: number;
} = {}): Promise<ForwardObserverDeskPayload | null> {
  const dir = input.stateDir ?? process.env.FORWARD_OBSERVER_STATE_DIR?.trim() ?? FORWARD_OBSERVER_DEFAULT_STATE_DIR;
  const [summary, admissionPolicy, state] = await Promise.all([
    readJsonFile(path.join(dir, 'summary.json')),
    readJsonFile(path.join(dir, 'admission-policy.json')),
    readJsonFile(path.join(dir, 'state.json')),
  ]);
  if (!summary && !state) return null;
  const observations = Array.isArray(state?.observations) ? state.observations as ObservationRow[] : [];
  return buildForwardObserverDesk({ summary, admissionPolicy, observations, now: input.now });
}
