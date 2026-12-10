import { authorizedFetch } from './auth-fetch.ts';

export type ResearchCycleProfile = 'forward' | 'fast-historical' | 'long-history';

export interface ResearchCycleTask {
  id: string;
  status: string;
  durationMs: number | null;
  startedAt: number | null;
  endedAt: number | null;
  timedOut: boolean;
}

export interface ResearchCycleSummary {
  profile: ResearchCycleProfile;
  present: boolean;
  status: string;
  cycleId?: string | null;
  researchSha?: string | null;
  generatedAt?: number | null;
  concurrency?: number | null;
  taskCount: number | null;
  successCount: number | null;
  blockedDataCount: number | null;
  failedCount: number | null;
  tasks: ResearchCycleTask[];
}

export interface ResearchTemporalCryptoSummary {
  present: boolean;
  status: 'MISSING' | 'INVALID' | 'complete' | 'partial_failure';
  generatedAt: number | null;
  researchSha: string | null;
  failedCount: number | null;
  observationCount: number | null;
  ledgerDigest: string | null;
  results: Array<{
    symbol: string;
    status: 'success' | 'failed';
    observedCount: number;
    appendedCount: number;
  }>;
}

export interface ResearchPaperRuntime {
  present: boolean;
  status: string;
  cycleId?: string | null;
  scheduleActive?: boolean | null;
  allProvidersReady?: boolean | null;
  publicForwardEvidenceAccumulating?: boolean | null;
  paperTradeOutcomeAccumulating?: boolean | null;
  privateRequestCount: number | null;
  financialMutationCount: number | null;
  orderCount: number | null;
  liveTrading: boolean | null;
  orderAuthority: boolean | null;
  safetyEvidenceComplete: boolean;
  lanes: Array<{ market: string; status: string }>;
}

export interface ResearchPaperLedger {
  present: boolean;
  cycleCount: number | null;
  sampleCount?: number | null;
  positionCount: number | null;
  settlementCount: number | null;
}

export interface ResearchCandidatePerformance {
  present: boolean;
  status: 'MISSING' | 'INVALID' | 'BLOCKED' | 'PRESENT';
  schemaVersion: 'frozen-candidate-performance-reader-v1' | null;
  FIRST_ZERO: string;
  reason: string;
  candidateId: string | null;
  strategyId: string | null;
  freezeTimestamp: string | null;
  identity14Verified: boolean;
  fullCostEvidence: {
    fullCostReady: false;
    components: Record<
      'commission' | 'tax' | 'spread' | 'slippage' | 'funding' | 'latency' | 'liquidityImpact' | 'partialFillImpact',
      { state: 'MEASURED' | 'MODELED' | 'UNKNOWN' | 'BLOCKED_DATA'; valuePercent: number | null; provenance: string | null }
    >;
  };
  effectiveIndependentMarketN: number | null;
  candidateMatchedN: number | null;
  LONG_SIGNAL_N: number | null;
  SHORT_SIGNAL_N: number | null;
  NO_TRADE_N: number | null;
  Entry_N: number | null;
  Position_N: number | null;
  PositionObservation_N: number | null;
  Settlement_N: number | null;
  TRAIN_N: number | null;
  VALIDATION_N: number | null;
  OOS_N: number | null;
  WIN_N: number | null;
  LOSS_N: number | null;
  BREAKEVEN_N: number | null;
  WIN_RATE: number | null;
  AVG_WIN: number | null;
  AVG_LOSS: number | null;
  PAYOFF_RATIO: number | null;
  GROSS_EXPECTANCY: number | null;
  PF: number | null;
  MDD: number | null;
  MFE: number | null;
  MAE: number | null;
  TIME_TO_EXIT: number | null;
  Gross_PnL: number | null;
  Net_PnL: number | null;
  FULL_COST_READY: false;
  NET_ALPHA_PROVEN: false;
  PROFITABILITY_PROVEN: false;
  TRAIN_DIAGNOSTIC_ONLY: true;
  VALIDATION_COMPLETE: false;
  OOS_COMPLETE: false;
  executionAuthority: 'NONE';
}

export interface ResearchShadowGroup {
  name: string;
  total: number | null;
  settled: number | null;
  pending: number | null;
  collapsed: boolean | null;
  macroF1: number | null;
  balancedAccuracy: number | null;
  bullRecall?: number | null;
  bearRecall?: number | null;
  neutralRecall?: number | null;
}

export type StrategyHealthBindingStatus = 'HEALTHY' | 'WATCH' | 'FAIL' | 'MISSING_EVIDENCE';

export interface StrategyHealthEvidenceInput {
  status: StrategyHealthBindingStatus;
  reason: string;
  source: string;
  observedCount: number | null;
}

export interface StrategyHealthBinding {
  status: StrategyHealthBindingStatus;
  evaluator: 'strategy-health-observatory.service/evaluateStrategyHealth';
  canonicalCoreStatus: 'INSUFFICIENT_DATA' | 'HEALTHY' | 'WATCH' | 'DEGRADED' | 'CRITICAL' | null;
  inputs: Record<string, StrategyHealthEvidenceInput>;
  reasons: string[];
  executionAuthority: 'NONE';
}

export interface ResearchFactoryRuntimeSummary {
  present: boolean;
  status: 'MISSING' | 'INVALID' | 'BLOCKED_POLICY_MISSING' | 'BLOCKED_POLICY_INVALID' | 'BLOCKED_NO_READY_PROFILES' | 'BLOCKED_DEVELOPMENT_DIAGNOSTICS_MISSING' | 'BLOCKED_DEVELOPMENT_DIAGNOSTICS_INVALID' | 'BLOCKED_RUNTIME_BINDINGS' | 'READY_NON_ACTIVATING';
  generatedAt: number | null;
  researchSha: string | null;
  firstZero: string | null;
  policyPresent: boolean | null;
  policyValid: boolean | null;
  policyDigest: string | null;
  readyMarketCount: number | null;
  blockedMarketCount: number | null;
  readyProfileCount: number | null;
  blockedProfileCount: number | null;
  runtimeStatus: string | null;
  nextFirstZero: string | null;
  controlPlaneDigest: string | null;
}

export interface ResearchFormulaBacktestReadback {
  present: boolean;
  status: 'MISSING' | 'INVALID' | 'WAITING_INPUT' | 'TRAIN_ONLY';
  inboxCount: number | null;
  scanned: number | null;
  counts: Record<'PASS' | 'HOLD' | 'RESERVE' | 'EXCLUDE', number | null>;
  paperRegisteredCount: number | null;
  producerBound: false;
  paperConsumerBound: false;
  validationComplete: false;
  oosComplete: false;
  fullCostReady: false;
  liveTrading: false;
  autoTrading: false;
  executionAuthority: 'NONE';
  firstBlocker: string;
}

export interface ResearchLightweightMarketWatch {
  contract: 'lightweight-market-watch-readback/v1';
  status: 'MISSING' | 'INVALID' | 'STALE' | 'HOLD' | 'THROTTLED' |
    'BLOCKED_DATA' | 'OBSERVING' | 'PARTIAL';
  present: boolean;
  researchSha: string | null;
  observedAt: number | null;
  ageMs: number | null;
  marketCoverageCount: number | null;
  markets: Array<{
    market: 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';
    source: string;
    status: string;
    listedCount: number;
    observedCount: number;
    newCandidates: number;
  }>;
  cyclesToday: number | null;
  candidatesToday: number | null;
  cyclesSinceRelease: number | null;
  prospectiveSampleStudy?: {
    status: 'PUBLIC_PRICE_OBSERVATION_ONLY';
    pendingCount: number;
    observedCoarseToday: number;
    blockedToday: number;
    untrackedThisCycle: number;
    economicEvidenceCredit: 0;
    paperCredit: 0;
    oosCredit: 0;
  } | null;
  continuous24hProven: false;
  formulaCandidateProduced: false;
  oosProven: false;
  paperExecutionProven: false;
  profitabilityProven: false;
  executionAuthority: 'NONE';
}

export interface ResearchLightweightMarketWatchCadence {
  contract: 'public-watch-cadence-admin-readback-v1';
  status: 'MISSING' | 'INVALID' | 'INCOMPLETE_OR_INTERRUPTED' | 'PUBLIC_CADENCE_OBSERVED';
  present: boolean;
  sampleCount: number | null;
  duplicateRows: number | null;
  maxGapMs: number | null;
  latestAgeMs: number | null;
  hostHoldCycles: number | null;
  hostThrottledCycles: number | null;
  blockedDataCycles: number | null;
  allFourMarketReadyCycles: number | null;
  filesRead: number | null;
  cadenceWindowObserved: boolean;
  continuous24hProven: false;
  completeFourMarketCoverageProven: false;
  economicEvidenceCredit: 0;
  oosCredit: 0;
  paperCredit: 0;
  profitabilityProven: false;
  formulaCandidateProduced: false;
  executionAuthority: 'NONE';
}

export interface ResearchMetricBlock {
  samples: number | null;
  accuracy: number | null;
  macroF1: number | null;
  logLoss: number | null;
  ece: number | null;
  balancedAccuracy: number | null;
  brier: number | null;
}

export interface ResearchMarketComparison {
  logLossDelta: number | null;
  eceDelta: number | null;
  accuracyDelta: number | null;
  macroF1Delta: number | null;
  logLossImproved: boolean | null;
  eceImproved: boolean | null;
  accuracyImproved: boolean | null;
  macroF1Improved: boolean | null;
}

export type ResearchMarketVerdict = 'SHADOW_CANDIDATE_ISOLATED' | 'RESEARCH_HOLD' | 'IMPROVED_NOT_PROMOTED' | 'PROMOTED';

export interface ResearchMarketResult {
  id: string;
  label: string;
  market: string;
  timeframe: string;
  status: string;
  verdict: ResearchMarketVerdict | string;
  dataStatus: 'OK' | 'STALE' | 'MISSING' | 'INVALID' | 'WRONG_SHA';
  integrity: { status: 'OK' | 'WRONG_SHA' | 'MISSING' | 'UNRECORDED'; expectedSha256: string | null; actualSha256: string | null };
  freshness: { status: 'FRESH' | 'STALE' | 'UNKNOWN'; ageDays: number | null; artifactAt: string | null; rule: string | null };
  oosComplete: boolean | null;
  activeModel: boolean;
  promoted: boolean;
  shadowCandidate: boolean | null;
  shadowPromoted: boolean | null;
  promotionBlocked: boolean;
  realtimeScannerApplied: boolean;
  paperTrading: boolean;
  overallImproved: boolean | null;
  model: { id: string | null; type: string | null; trained: boolean | null };
  datasets: string[];
  split: { train: number | null; validation: number | null; oos: number | null; purged: number | null } | null;
  baseline: ResearchMetricBlock | null;
  candidate: ResearchMetricBlock | null;
  comparison: ResearchMarketComparison | null;
  costs: { included: boolean | null; roundTripBps: number | null; meanEvBps?: number | null; trades?: number | null };
  leakage: { status: string | null; checks: Record<string, boolean> };
  reasons: string[];
  nextStep: string | null;
  dataPeriod: { suiteEndTime: number | null } | null;
  provenance: string | null;
  evidence: { path: string | null; sha256: string | null };
  trading?: { verdict: string | null; failReasons: string[] } | null;
}

export interface ResearchMarketExperiment {
  ts: string | null;
  target: string | null;
  state: string | null;
  mode: string | null;
  focus: string | null;
  hypothesis: string | null;
  experimentKey: string | null;
  failureStage: string | null;
  model: string | null;
  promotionState: string | null;
  reasons: string[];
}

export interface ResearchMarkets {
  schema: 'research-markets-v1';
  generatedAt: number | null;
  present: boolean;
  markets: ResearchMarketResult[];
  experiments: ResearchMarketExperiment[];
  experimentCount: number | null;
  duplicateExperimentKeys: number | null;
  missingKeyExperiments: number | null;
  latestRule: string | null;
  shaRule: string | null;
  integrity: {
    expectedMarkets: string[];
    observedMarkets: string[];
    missingMarkets: string[];
    statusArtifactMarkets: string[];
    statusArtifactMissingCandidateMarkets: string[];
    artifacts: Array<{ key: string; path: string; present: boolean; sha256: string | null }>;
    generatedAt: string | null;
    knownGaps: Record<string, string | number | boolean | string[] | null> | null;
  };
  safety: { executionAuthority: 'NONE'; autoActivation: false; promotionByUi: false; readOnly: true };
}

export interface ResearchCenterOverview {
  schemaVersion: 'research-dashboard-overview-v1';
  generatedAt: number;
  state: {
    present: boolean;
    latestCycleAt: number | null;
    runtimeLiveness?: {
      status: 'UNKNOWN' | 'LIVE' | 'STALE' | 'INVALID';
      lastSuccessAt: number | null;
      expectedNextAt: number | null;
      ageMs: number | null;
      missedCycles: number | null;
      stale: boolean;
      cadenceMs: number;
    };
  };
  safety: {
    readOnlyDashboard: true;
    liveTrading: false;
    privateApi: false;
    orderAuthority: false;
    authorityEvidenceComplete: boolean;
    forbiddenAuthorityObserved: boolean;
  };
  research: {
    status: string;
    failedTasks: number | null;
    blockedDataTasks: number | null;
    cycles: ResearchCycleSummary[];
    formulaBacktest?: ResearchFormulaBacktestReadback;
    liquidityIndependence?: {
      present: boolean;
      status: 'MISSING' | 'INVALID' | 'PRESENT';
      producerSha?: string | null;
      upstreamIngestRunId?: string | null;
      upstreamIngestArtifactId?: string | null;
      upstreamIngestArtifactDigest?: string | null;
      sourceInventoryDigest?: string | null;
      effectiveIndependentN: number | null;
      independenceAuditDigest?: string | null;
      independentSplitSourceDigest?: string | null;
      v3IndependentSplitIndexDigest?: string | null;
      frozenSplitCounts: { TRAIN: number | null; VALIDATION: number | null; OOS: number | null };
      reportDigest?: string | null;
    };
  };
  researchMarkets?: ResearchMarkets;
  dataFactory?: {
    temporalCryptoFutures: ResearchTemporalCryptoSummary;
    lightweightMarketWatch?: ResearchLightweightMarketWatch;
    lightweightMarketWatchCadence?: ResearchLightweightMarketWatchCadence;
  };
  factory?: ResearchFactoryRuntimeSummary;
  paper: {
    runtime: ResearchPaperRuntime;
    ledger: ResearchPaperLedger;
    candidatePerformance?: ResearchCandidatePerformance;
  };
  shadow: {
    groups: ResearchShadowGroup[];
    records: {
      present: boolean;
      totalRecords: number | null;
      settledRecords: number | null;
      pendingRecords: number | null;
    };
  };
  profitability: {
    proven: boolean;
    status: string;
    note: string;
  };
  canonicalStrategyHealth?: {
    input?: Record<string, unknown>;
    policy?: Record<string, unknown>;
  };
  champion?: {
    currentValidatedChampion?: Record<string, unknown> | null;
  };
  strategyHealth?: StrategyHealthBinding;
}

export async function fetchResearchCenterOverview(signal?: AbortSignal, access: 'admin' | 'member' = 'admin'): Promise<ResearchCenterOverview> {
  const response = await authorizedFetch(access === 'admin' ? '/api/admin/research/overview' : '/api/research/overview', { method: 'GET', signal });
  const body = await response.json().catch(() => null) as ResearchCenterOverview | { error?: string; message?: string } | null;
  if (!response.ok || !body || !('schemaVersion' in body) || body.schemaVersion !== 'research-dashboard-overview-v1') {
    const error = body && 'error' in body ? body.error : null;
    throw new Error(error || `RESEARCH_CENTER_HTTP_${response.status}`);
  }
  return body;
}
