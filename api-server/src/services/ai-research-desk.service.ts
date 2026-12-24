import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * [2026-12-24] 연구실 'AI 데스크' — AI 연구소가 실제로 남긴 기록만 읽어 초보자용으로 정리한다.
 *
 * AI 연구소 구성(대표 지시): 무료 AI(제미나이·그록)로 퀀트 연구, 깃허브·트레이딩뷰·거래
 * 에이전트 자료를 연구 재료로 사용, 머신러닝은 자체 모델을 학습한다.
 * 여기서는 그중 "실제 산출물이 남아 있는 것"만 숫자로 보여준다. 기록이 없으면 지어내지 않고
 * null / NOT_OBSERVED 로 표시한다. 주문 권한·수익 보장 없음.
 */
export const AI_RESEARCH_DESK_SCHEMA_VERSION = 'ai-research-desk-v1' as const;
export const AI_RESEARCH_STATE_ROOT = '/var/lib/investment-research-production';
export const AI_RESEARCH_ML_REGISTRY = '/opt/stock-app/data/ml/ml-models.jsonl';
export const AI_RESEARCH_DISCLAIMER = '연구 기록입니다. 실제 주문 권한이 없고 수익을 보장하지 않습니다.';

export type AiDeskFreeProvider = Readonly<{
  provider: string;
  lastRunAt: string | null;
  pausedUntil: string | null;
  pauseReason: string | null;
  consecutiveRateLimits: number | null;
}>;

export type AiDeskModelRow = Readonly<{
  id: string;
  market: string;
  symbol: string;
  timeframe: string;
  direction: string;
  samples: number | null;
  folds: number | null;
  pooledAuc: number | null;
  pooledLiftTop10: number | null;
  verdict: string;
  createdAt: string | null;
}>;

export type AiDeskIndicatorLabRow = Readonly<{
  ruleId: string;
  label: string;
  origin: string;
  lane: string;
  timeframe: string;
  side: string;
  n: number | null;
  symbols: number | null;
  tStat: number | null;
  meanNet: number | null;
  h1MeanNet: number | null;
  h2MeanNet: number | null;
}>;

export type AiDeskIndicatorModelRow = Readonly<{
  lane: string;
  timeframe: string;
  trainSamples: number | null;
  validationSamples: number | null;
  trainAuc: number | null;
  validationAuc: number | null;
}>;

export type AiDeskIndicatorLab = Readonly<{
  generatedAt: string | null;
  dataAsOf: string | null;
  stale: boolean;
  staleReason: string | null;
  rules: number | null;
  attempts: number | null;
  survivors: number | null;
  lanes: number | null;
  trainedModels: number | null;
  top: readonly AiDeskIndicatorLabRow[];
  models: readonly AiDeskIndicatorModelRow[];
  costTableApproved: boolean;
  costTableSha256Short: string | null;
  caveat: string | null;
}>;

export type AiDeskGroqProposal = Readonly<{
  name: string;
  side: string;
  entryRule: string;
  whyItMightWork: string;
}>;

export type AiDeskGroqResearch = Readonly<{
  status: string | null;
  reason: string | null;
  generatedAt: string | null;
  model: string | null;
  stale: boolean;
  proposals: readonly AiDeskGroqProposal[];
}>;

export type AiResearchDeskPayload = Readonly<{
  ok: true;
  schemaVersion: typeof AI_RESEARCH_DESK_SCHEMA_VERSION;
  generatedAt: string;
  disclaimer: string;
  freeAi: Readonly<{ providers: readonly AiDeskFreeProvider[]; groqRecorded: boolean }>;
  youtube: Readonly<{
    status: string | null;
    observedAt: string | null;
    provider: string | null;
    scanned: number | null;
    newVideos: number | null;
    zeroResultReason: string | null;
  }> | null;
  machineLearning: Readonly<{
    records: number;
    latestTrainedAt: string | null;
    shadowReady: number;
    insufficient: number;
    verdicts: Readonly<Record<string, number>>;
    recent: readonly AiDeskModelRow[];
  }>;
  indicatorLab: AiDeskIndicatorLab | null;
  groqResearch: AiDeskGroqResearch | null;
  quantResearch: Readonly<{
    coordinatorStatus: string | null;
    coordinatorObservedAt: string | null;
    factoryStatus: string | null;
    factoryFirstZero: string | null;
  }>;
  roadmap: readonly Readonly<{ step: string; state: string }>[];
  executionAuthority: 'NONE';
  profitabilityClaimAllowed: false;
}>;

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function isoFromMs(value: unknown): string | null {
  const ms = finite(value);
  return ms != null ? new Date(ms).toISOString() : null;
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

let mlCache: { mtimeMs: number; value: Omit<AiResearchDeskPayload['machineLearning'], never> } | null = null;

/** 최근 학습 기록 요약. 파일이 크므로 mtime 이 같으면 캐시를 쓴다. */
export async function readMlRegistrySummary(file: string): Promise<AiResearchDeskPayload['machineLearning']> {
  let info;
  try { info = await stat(file); } catch { info = null; }
  if (!info) {
    return { records: 0, latestTrainedAt: null, shadowReady: 0, insufficient: 0, verdicts: {}, recent: [] };
  }
  if (mlCache && mlCache.mtimeMs === info.mtimeMs) return mlCache.value;
  const verdicts: Record<string, number> = {};
  let records = 0;
  let shadowReady = 0;
  let insufficient = 0;
  let latestTrainedAt: string | null = null;
  const recent: AiDeskModelRow[] = [];
  try {
    const raw = await readFile(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row: Record<string, unknown>;
      try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      records += 1;
      const verdict = text(row.verdict) ?? 'UNKNOWN';
      verdicts[verdict] = (verdicts[verdict] ?? 0) + 1;
      if (verdict === 'SHADOW_READY') shadowReady += 1;
      if (verdict === 'INSUFFICIENT') insufficient += 1;
      const createdAt = text(row.createdAt);
      if (createdAt && (!latestTrainedAt || createdAt > latestTrainedAt)) latestTrainedAt = createdAt;
      recent.push({
        id: text(row.id) ?? '',
        market: text(row.market) ?? '',
        symbol: text(row.symbol) ?? '',
        timeframe: text(row.timeframe) ?? '',
        direction: text(row.direction) ?? '',
        samples: count(row.samples),
        folds: count(row.folds),
        pooledAuc: finite(row.pooledAuc),
        pooledLiftTop10: finite(row.pooledLiftTop10),
        verdict,
        createdAt,
      });
    }
  } catch {
    return { records: 0, latestTrainedAt: null, shadowReady: 0, insufficient: 0, verdicts: {}, recent: [] };
  }
  // 최근 5개만 남긴다(응답 크기 제한).
  const value = {
    records, latestTrainedAt, shadowReady, insufficient, verdicts,
    recent: recent.slice(-5).reverse(),
  };
  mlCache = { mtimeMs: info.mtimeMs, value };
  return value;
}

/** 지표 연구 산출물을 화면용으로 줄인다. 24시간 넘게 갱신이 없으면 오래됨으로 표시한다. */
export const AI_RESEARCH_INDICATOR_LAB_STALE_MS = 24 * 60 * 60_000;

export function summarizeIndicatorLab(raw: Record<string, unknown> | null, nowMs: number): AiDeskIndicatorLab | null {
  if (!raw || text(raw.contract) !== 'indicator-idea-lab/v1') return null;
  const generatedAt = text(raw.generatedAt);
  const generatedMs = generatedAt ? Date.parse(generatedAt) : NaN;
  const stale = !Number.isFinite(generatedMs) || nowMs - generatedMs > AI_RESEARCH_INDICATOR_LAB_STALE_MS;
  const staleReason = !Number.isFinite(generatedMs) ? 'NO_GENERATED_AT' : stale ? 'INDICATOR_LAB_STALE' : null;
  const mapRow = (row: unknown): AiDeskIndicatorLabRow | null => {
    if (!row || typeof row !== 'object') return null;
    const value = row as Record<string, unknown>;
    return {
      ruleId: text(value.ruleId) ?? '',
      label: text(value.label) ?? '',
      origin: text(value.origin) ?? '',
      lane: text(value.lane) ?? '',
      timeframe: text(value.timeframe) ?? '',
      side: text(value.side) ?? '',
      n: count(value.n),
      symbols: count(value.symbols),
      tStat: finite(value.tStat),
      meanNet: finite(value.meanNet),
      h1MeanNet: finite(value.h1MeanNet),
      h2MeanNet: finite(value.h2MeanNet),
    };
  };
  const survivors = Array.isArray(raw.survivors) ? raw.survivors.map(mapRow).filter((r): r is AiDeskIndicatorLabRow => r !== null) : [];
  const top = survivors
    .slice()
    .sort((a, b) => (b.tStat ?? -99) - (a.tStat ?? -99))
    .slice(0, 5);
  const models = (Array.isArray(raw.models) ? raw.models : [])
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object' && (row as Record<string, unknown>).trained === true)
    .map((row) => ({
      lane: text(row.lane) ?? '',
      timeframe: text(row.timeframe) ?? '',
      trainSamples: count(row.trainSamples),
      validationSamples: count(row.validationSamples),
      trainAuc: finite(row.trainAuc),
      validationAuc: finite(row.validationAuc),
    }));
  const effort = raw.effort && typeof raw.effort === 'object' ? raw.effort as Record<string, unknown> : {};
  const costTable = raw.costTable && typeof raw.costTable === 'object' ? raw.costTable as Record<string, unknown> : {};
  const sha = text(costTable.sha256);
  const methodology = raw.methodology && typeof raw.methodology === 'object' ? raw.methodology as Record<string, unknown> : {};
  return {
    generatedAt,
    dataAsOf: text(raw.dataAsOf),
    stale,
    staleReason,
    rules: count(effort.rulesInCatalog),
    attempts: count(effort.attempts),
    survivors: survivors.length,
    lanes: Array.isArray(raw.universe) ? raw.universe.length : null,
    trainedModels: models.length,
    top,
    models,
    costTableApproved: Boolean(sha),
    costTableSha256Short: sha ? sha.slice(0, 12) : null,
    caveat: text(methodology.caveat),
  };
}

/** 그록 지표 제안 산출물을 화면용으로 줄인다. 8시간 넘게 갱신이 없으면 오래됨(3시간 주기 기준 2회 이상 누락). */
export const AI_RESEARCH_GROQ_RESEARCH_STALE_MS = 8 * 60 * 60_000;

export function summarizeGroqResearch(raw: Record<string, unknown> | null, nowMs: number): AiDeskGroqResearch | null {
  if (!raw || text(raw.contract) !== 'groq-indicator-proposals/v1') return null;
  const generatedAt = text(raw.generatedAt);
  const generatedMs = generatedAt ? Date.parse(generatedAt) : NaN;
  const stale = !Number.isFinite(generatedMs) || nowMs - generatedMs > AI_RESEARCH_GROQ_RESEARCH_STALE_MS;
  const status = text(raw.status);
  const proposals: AiDeskGroqProposal[] = [];
  if (status === 'COMPLETED' && Array.isArray(raw.proposals)) {
    for (const item of raw.proposals) {
      if (!item || typeof item !== 'object') continue;
      const value = item as Record<string, unknown>;
      const name = text(value.name);
      const entryRule = text(value.entryRule);
      if (!name || !entryRule) continue;
      proposals.push({
        name,
        side: text(value.side) === 'SHORT' ? 'SHORT' : 'LONG',
        entryRule,
        whyItMightWork: text(value.whyItMightWork) ?? '',
      });
      if (proposals.length >= 8) break;
    }
  }
  return {
    status,
    reason: text(raw.reason),
    generatedAt,
    model: text(raw.model),
    stale,
    proposals,
  };
}

export async function readAiResearchDesk(input: {
  stateRoot?: string;
  mlRegistryPath?: string;
  now?: number;
} = {}): Promise<AiResearchDeskPayload> {
  const stateRoot = input.stateRoot ?? process.env.RESEARCH_PRODUCTION_STATE_ROOT?.trim() ?? AI_RESEARCH_STATE_ROOT;
  const mlRegistryPath = input.mlRegistryPath ?? process.env.ML_MODELS_REGISTRY_PATH?.trim() ?? AI_RESEARCH_ML_REGISTRY;
  const latest = path.join(stateRoot, 'latest');
  const [gate, gateGemini, gateGroq, video, coordinator, factory, ml, indicatorLabRaw, groqResearchRaw] = await Promise.all([
    readJson(path.join(latest, 'free-ai-quota-gate-v1.json')),
    readJson(path.join(latest, 'free-ai-quota-gate-v1.gemini.json')),
    readJson(path.join(latest, 'free-ai-quota-gate-v1.groq.json')),
    readJson(path.join(stateRoot, 'video-research', 'latest.json')),
    readJson(path.join(latest, 'autonomous-research-coordinator-v2.json')),
    readJson(path.join(latest, 'research-factory.json')),
    readMlRegistrySummary(mlRegistryPath),
    readJson(path.join(stateRoot, 'indicator-lab', 'latest.json')),
    readJson(path.join(stateRoot, 'groq-research', 'latest.json')),
  ]);

  const providers: AiDeskFreeProvider[] = [];
  const seenProviders = new Set<string>();
  for (const gateRow of [gate, gateGemini, gateGroq]) {
    if (!gateRow || text(gateRow.status) === 'FAILED') continue;
    const provider = text(gateRow.provider) ?? 'gemini';
    if (seenProviders.has(provider)) continue;
    seenProviders.add(provider);
    providers.push({
      provider,
      lastRunAt: isoFromMs(gateRow.lastAiRunAt),
      pausedUntil: text(gateRow.pausedUntilIso),
      pauseReason: text(gateRow.pauseReason),
      consecutiveRateLimits: count(gateRow.consecutiveRateLimits),
    });
  }
  const nowMs = input.now ?? Date.now();
  const indicatorLab = summarizeIndicatorLab(indicatorLabRaw, nowMs);
  const groqResearch = summarizeGroqResearch(groqResearchRaw, nowMs);

  return {
    ok: true,
    schemaVersion: AI_RESEARCH_DESK_SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    disclaimer: AI_RESEARCH_DISCLAIMER,
    freeAi: {
      providers,
      // 기존에는 제미나이 기록만 있었다. 지금은 그록 게이트 파일(free-ai-quota-gate-v1.groq.json)도 읽는다.
      groqRecorded: providers.some((row) => row.provider === 'groq'),
    },
    youtube: video ? {
      status: text(video.status),
      observedAt: text(video.observedAt),
      provider: text(video.provider),
      scanned: count(video.scanned),
      newVideos: count(video.newVideos),
      zeroResultReason: text(video.zeroResultReason),
    } : null,
    machineLearning: ml,
    indicatorLab,
    groqResearch,
    quantResearch: {
      coordinatorStatus: text(coordinator?.status),
      coordinatorObservedAt: text(coordinator?.observedAt),
      factoryStatus: text(factory?.status),
      factoryFirstZero: text(factory?.firstZero),
    },
    // 앞으로 할 일을 사실대로: 지금 되는 것과 아직 기록이 없는 것을 구분한다.
    roadmap: [
      { step: '무료 AI(제미나이·그록) 퀀트 연구', state: providers.length > 0 ? (providers.some((row) => row.pausedUntil) ? 'PAUSED_BY_RATE_LIMIT' : 'RUNNING') : 'NO_RECORD' },
      { step: '지표 아이디어 연구(공개 개념 → 우리 구현 → 비용 후 검증)', state: indicatorLab ? (indicatorLab.stale ? 'STALE' : 'RUNNING') : 'NO_RECORD' },
      { step: '그록 지표 제안(무료 AI 제안 → 지표 연구소 검증 대기)', state: groqResearch ? (groqResearch.stale ? 'STALE' : groqResearch.status === 'PAUSED_BY_RATE_LIMIT' ? 'PAUSED_BY_RATE_LIMIT' : groqResearch.status === 'COMPLETED' ? 'RUNNING' : (groqResearch.status ?? 'NO_RECORD')) : 'NO_RECORD' },
      { step: '유튜브 AI 자료 조사', state: video ? (text(video.status) ?? 'NO_RECORD') : 'NO_RECORD' },
      { step: '머신러닝 자체 모델 학습', state: ml.records > 0 ? 'RUNNING' : 'NO_RECORD' },
    ],
    executionAuthority: 'NONE',
    profitabilityClaimAllowed: false,
  };
}
