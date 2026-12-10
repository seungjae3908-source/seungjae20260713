/**
 * P3-SIGNAL-EVAL-4MARKET-POST-BARS — 읽기 전용 4시장 사후 캔들 probe.
 *
 * 실제 공개 캔들(KR/US=Yahoo chart, CRYPTO_SPOT=Upbit, CRYPTO_FUTURES=Bitget)을 조회해
 *  (A) 18차 확정 Outcome 보존(같은 평가 시각 재실행 → 보존, 새 시각 재실행 → ALREADY_RESOLVED/CONFLICT)
 *  (B) 시장별 세션/공백 provenance, 원천 라우팅, 정규화 계수
 *  (C) 시장별 배치 집계 항등식
 * 을 측정한다. 애플리케이션 원장/파일에 쓰지 않는다(메모리 저장소만). 봉 합성·보간 없음.
 *
 * 정직 고지
 *  - 스캐너 자연 후보는 CRYPTO_FUTURES 한 시장에서만 생산된다. KR/US/SPOT에는 자연 표본이
 *    없으므로, 원천 연결 검증용 **합성 신호 레벨**(첫 실제 사후 봉 종가에서 파생)만 사용한다.
 *    이 표본은 전략 성과가 아니며 승률·수익성 주장에 쓰지 않는다.
 *  - 확정 표본 ≠ 수익성. 비용/수량 모델 부재로 금액 필드는 null이다.
 *  - 15m Virgin Holdout(2026-09-01~2026-10-09) 창은 조회하지 않는다. 이 probe의 평가 창은 2026-12-02~03이다.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { sha256Hex } from '../../../api-server/src/services/scanner-natural-signal.service';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import {
  BITGET_POST_BARS_SOURCE,
  POST_BARS_LIMITS,
  UPBIT_POST_BARS_SOURCE,
  YAHOO_POST_BARS_SOURCE,
  collectScannerPostBars,
  createFourMarketPostSignalCandleFetcher,
  runScannerOutcomeBatchFromSource,
  sessionModelOf,
} from '../../../api-server/src/services/scanner-post-bars.service';
import { createImmutableSignalSnapshot, type SignalPerformanceMarket } from '../../../api-server/src/services/signal-performance-learning.service';
import {
  buildPersistentSignalEvent,
  persistSignalEvent,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from '../../../api-server/src/services/signal-performance-persistence.service';

const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const ROUND18_PATH = '/root/seungjae20260713/tools/app-audit/out/probe-signal-eval-post-bars.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const PROBE_RESEARCH_SHA = sha256Hex('probe-signal-eval-4market-post-bars.ts').slice(0, 40);
const MAX_EVENTS = 12;
const OWNER = 'probe-owner';

class MemoryRepository implements SignalPerformanceRepository {
  signals = new Map<string, PersistentSignalEvent>();
  outcomes = new Map<string, PersistentSignalOutcome>();
  async getSignal(owner: string, id: string) { return this.signals.get(`${owner}:${id}`) ?? null; }
  async insertSignal(value: PersistentSignalEvent) { this.signals.set(`${value.ownerId}:${value.signalId}`, value); }
  async getOutcome(owner: string, id: string) { return this.outcomes.get(`${owner}:${id}`) ?? null; }
  async insertOutcome(value: PersistentSignalOutcome) { this.outcomes.set(`${value.ownerId}:${value.outcomeId}`, value); }
  async listSignals(owner: string) { return [...this.signals.values()].filter((row) => row.ownerId === owner); }
  async listOutcomes(owner: string) { return [...this.outcomes.values()].filter((row) => row.ownerId === owner); }
}

function readJsonl(path: string): any[] {
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function futuresEvents(): PersistentSignalEvent[] {
  const history = readJsonl(HISTORY_PATH).filter((row) => Array.isArray(row.candidates));
  const latest = JSON.parse(readFileSync(SCAN_PATH, 'utf8'));
  const plans: PersistentSignalEvent[] = [];
  for (const cycle of history.slice(-200)) {
    try {
      plans.push(...planScannerSignalEvents({ scan: cycle, ownerId: OWNER, createdAtIso: String(cycle.scannedAt), researchCodeSha: RESEARCH_SHA }).events);
    } catch { /* 계획 단계 거부는 이 probe의 관심사가 아니다 */ }
  }
  try {
    plans.push(...planScannerSignalEvents({ scan: latest, ownerId: OWNER, createdAtIso: String(latest.scannedAt), researchCodeSha: RESEARCH_SHA }).events);
  } catch { /* noop */ }
  const seen = new Set<string>();
  const events: PersistentSignalEvent[] = [];
  for (const event of plans) { if (seen.has(event.signalId)) continue; seen.add(event.signalId); events.push(event); }
  return events;
}

/** 원천 연결 검증 전용 합성 신호 이벤트(전략 성과 아님). 레벨은 실제 조회 봉에서 파생한다. */
function syntheticEvent(input: {
  market: SignalPerformanceMarket;
  symbol: string;
  granularity: string;
  signalIso: string;
  entry: number;
  instrumentLabel: string;
}): PersistentSignalEvent {
  const signalId = `probe4m-${sha256Hex([input.market, input.symbol, input.granularity].join('|')).slice(0, 24)}`;
  const snapshot = createImmutableSignalSnapshot({
    signalId,
    timestamp: input.signalIso,
    market: input.market,
    symbol: input.symbol,
    symbolName: input.instrumentLabel,
    strategyHorizon: 'SWING',
    direction: 'LONG',
    signalScore: 0,
    displayConfidence: null,
    referencePrice: input.entry,
    entryPrice: input.entry,
    stopLoss: input.entry * 0.97,
    target1: input.entry * 1.03,
    target2: null,
    riskReward: 1,
    timeframes: [input.granularity],
    strategyProfileVersion: 'probe-4market-source-only-v1',
    indicatorSnapshot: {},
    indicatorScores: {},
    patternSnapshot: {},
    volumeContext: {},
    volatilityContext: {},
    trendContext: {},
    marketRegime: 'UNKNOWN',
    liquidityContext: {},
    aiValidatorResult: null,
    riskEngineResult: null,
    dataProvenance: ['probe:source-connectivity-only'],
    dataTimestamp: input.signalIso,
  });
  return buildPersistentSignalEvent({
    ownerId: OWNER,
    signalId,
    snapshot,
    identity: {
      strategyFamily: 'probe-4market-source-only',
      strategyVersion: input.granularity,
      parameterHash: sha256Hex('probe-4market-source-only'),
      researchCodeSha: PROBE_RESEARCH_SHA,
      costPolicyVersion: 'probe-cost-unmodeled-v1',
      executionPolicyVersion: 'probe-signal-only-v1',
    },
    featureCutoffTimestamp: input.signalIso,
    profitFirstEvidence: null,
    dataHealth: { syntheticSignalLevels: true },
    providerProvenance: ['probe:4market-post-bars', 'synthetic-signal-levels:derived-from-first-real-post-bar'],
    createdAt: input.signalIso,
  });
}

type SyntheticSpec = Readonly<{
  market: SignalPerformanceMarket;
  symbol: string;
  granularity: string;
  signalIso: string;
  instrumentLabel: string;
}>;

const SYNTHETIC_SPECS: readonly SyntheticSpec[] = Object.freeze([
  // KRX 정규장(09:00–15:30 KST) 안에서 시작한 신호 → 야간 공백이 SESSION_BREAK로 분류되어야 한다.
  { market: 'KR_STOCK', symbol: '005930', granularity: '1h', signalIso: '2026-12-02T01:00:00.000Z', instrumentLabel: '삼성전자(005930.KS)' },
  // 미국 정규장(09:30–16:00 America/New_York) 안에서 시작한 신호.
  { market: 'US_STOCK', symbol: 'AAPL', granularity: '1h', signalIso: '2026-12-01T15:00:00.000Z', instrumentLabel: 'Apple Inc.' },
  // 암호화폐 현물(24h) — 세션 공백 개념이 없으므로 장중 공백은 전부 UNVERIFIED_MISSING.
  { market: 'CRYPTO_SPOT', symbol: 'KRW-BTC', granularity: '4h', signalIso: '2026-12-01T12:00:00.000Z', instrumentLabel: '비트코인 현물(KRW-BTC)' },
]);

function summarize(counts: Record<string, number>) {
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

async function main() {
  const nowIso = new Date().toISOString();
  const fetchCandles = createFourMarketPostSignalCandleFetcher({});
  const round18 = JSON.parse(readFileSync(ROUND18_PATH, 'utf8'));
  const evaluatedAt18 = String(round18.scope.evaluatedAtIso);
  const round18Samples = new Map<string, string>(
    (round18.resolvedSamples as Array<{ signalId: string; outcome: string }>).map((row) => [row.signalId, row.outcome]),
  );

  // ---------- (A) CRYPTO_FUTURES: 18차 확정 보존 ----------
  // 18차 probe가 실제로 확정한 signalId를 먼저 배치해 '같은 이벤트'로 보존을 검증한다.
  const allFutures = futuresEvents();
  const round18First = [
    ...allFutures.filter((event) => round18Samples.has(event.signalId)),
    ...allFutures.filter((event) => !round18Samples.has(event.signalId)),
  ];
  const events = round18First.slice(0, MAX_EVENTS);
  const round18EventIds = new Set(events.filter((event) => round18Samples.has(event.signalId)).map((event) => event.signalId));
  const repoA = new MemoryRepository();
  for (const event of events) await persistSignalEvent(repoA, event);
  const atRound18 = await runScannerOutcomeBatchFromSource({
    repository: repoA, ownerId: OWNER, events, evaluatedAtIso: evaluatedAt18,
    fetchCandles, maxEvents: MAX_EVENTS,
  });
  const outcomesAfterRound18 = await repoA.listOutcomes(OWNER);
  const replayById = new Map(outcomesAfterRound18.map((row) => [row.signalId, row]));
  const round18Comparison = [...round18Samples.entries()].map(([signalId, recorded]) => {
    const item = atRound18.report.items.find((row) => row.signalId === signalId);
    return {
      signalId,
      round18Outcome: recorded,
      replayOutcome: replayById.get(signalId)?.outcome ?? null,
      replayStatus: item?.status ?? null,
      replayCode: item?.code ?? null,
      identical: replayById.get(signalId)?.outcome === recorded,
    };
  });
  const pendingItems = atRound18.report.items.filter((item) => item.status === 'PENDING').map((item) => ({ signalId: item.signalId, symbol: item.symbol, code: item.code, reasons: item.reasons }));

  const reproduction = {
    round18Recorded: { resolved: round18.batch.resolved, outcomes: round18.batch.outcomes },
    selection: {
      candidateEvents: allFutures.length,
      round18ResolvedRecords: round18Samples.size,
      round18RecordsInReplay: round18EventIds.size,
      missingRound18Records: [...round18Samples.keys()].filter((id) => !round18EventIds.has(id)),
    },
    replayedAtRound18EvaluatedAt: {
      evaluatedAtIso: evaluatedAt18,
      resolved: atRound18.report.resolved,
      pending: atRound18.report.pending,
      conflicts: atRound18.report.conflicts,
      errors: atRound18.report.errors,
      outcomes: summarize(outcomesAfterRound18.reduce((acc, row) => { acc[row.outcome] = (acc[row.outcome] ?? 0) + 1; return acc; }, {} as Record<string, number>)),
      matchedRound18Outcome: outcomesAfterRound18.filter((row) => round18Samples.get(row.signalId) === row.outcome).length,
      mismatchedRound18Outcome: outcomesAfterRound18.filter((row) => round18Samples.has(row.signalId) && round18Samples.get(row.signalId) !== row.outcome).length,
      pendingItems,
      round18Comparison,
    },
  };

  // 새 평가 시각으로 재실행: 이미 확정된 Outcome은 보존되고, 다르면 CONFLICT로 분리된다.
  const atNow = await runScannerOutcomeBatchFromSource({
    repository: repoA, ownerId: OWNER, events, evaluatedAtIso: nowIso,
    fetchCandles, maxEvents: MAX_EVENTS,
  });
  const outcomesAfterNow = await repoA.listOutcomes(OWNER);
  const canonicalize = (rows: readonly PersistentSignalOutcome[]) => new Map(rows.map((row) => [row.signalId, JSON.stringify(row)]));
  const beforeNow = canonicalize(outcomesAfterRound18);
  const afterNow = canonicalize(outcomesAfterNow);
  // 기존 확정 Outcome은 새 평가 시각 재실행에서도 바이트 동일하게 보존되어야 한다.
  const preservedIds = [...beforeNow.keys()].filter((id) => afterNow.get(id) === beforeNow.get(id));
  const changedIds = [...beforeNow.keys()].filter((id) => afterNow.get(id) !== beforeNow.get(id));
  const conflictItems = atNow.report.items.filter((item) => item.status === 'CONFLICT');
  const preservation = {
    secondEvaluatedAtIso: nowIso,
    alreadyResolved: atNow.report.alreadyResolved,
    conflict: atNow.report.conflicts,
    resolvedNew: atNow.report.resolved,
    pending: atNow.report.pending,
    storedOutcomesUnchanged: changedIds.length === 0,
    preservedOutcomeCount: preservedIds.length,
    changedOutcomeIds: changedIds,
    conflictCodes: summarize(conflictItems.reduce((acc, item) => { const code = item.code ?? 'UNKNOWN'; acc[code] = (acc[code] ?? 0) + 1; return acc; }, {} as Record<string, number>)),
    conflictSignalIds: conflictItems.map((item) => item.signalId).slice(0, 12),
  };

  // 같은 평가 시각 재실행은 이미 확정된 Outcome을 그대로 둔다(멱등성) — 별도 저장소에서 검증.
  const repoIdem = new MemoryRepository();
  const idemEvents = round18First.slice(0, 6);
  for (const event of idemEvents) await persistSignalEvent(repoIdem, event);
  const idemFirst = await runScannerOutcomeBatchFromSource({
    repository: repoIdem, ownerId: OWNER, events: idemEvents, evaluatedAtIso: nowIso, fetchCandles, maxEvents: 6,
  });
  const idemSnapshot = new Map((await repoIdem.listOutcomes(OWNER)).map((row) => [row.signalId, JSON.stringify(row)]));
  const idemSecond = await runScannerOutcomeBatchFromSource({
    repository: repoIdem, ownerId: OWNER, events: idemEvents, evaluatedAtIso: nowIso, fetchCandles, maxEvents: 6,
  });
  const idemAfter = new Map((await repoIdem.listOutcomes(OWNER)).map((row) => [row.signalId, JSON.stringify(row)]));
  const idempotency = {
    evaluatedAtIso: nowIso,
    firstRun: { resolved: idemFirst.report.resolved, conflicts: idemFirst.report.conflicts, pending: idemFirst.report.pending },
    secondRun: { resolved: idemSecond.report.resolved, alreadyResolved: idemSecond.report.alreadyResolved, conflicts: idemSecond.report.conflicts, pending: idemSecond.report.pending },
    storedOutcomesUnchanged: [...idemSnapshot.keys()].every((id) => idemAfter.get(id) === idemSnapshot.get(id)),
    outcomesStored: idemAfter.size,
  };

  // ---------- (B) KR/US/SPOT: 원천 연결 + 세션/공백 provenance ----------
  const prepassResults: Array<Record<string, unknown>> = [];
  const syntheticEvents: PersistentSignalEvent[] = [];
  for (const spec of SYNTHETIC_SPECS) {
    const placeholder = syntheticEvent({ ...spec, entry: 1 });
    const collected = await collectScannerPostBars({
      events: [placeholder], fetchCandles, evaluatedAtIso: nowIso, maxEvents: 1,
    });
    const row = collected.provenance[0]!;
    const firstBar = row.bars[0];
    prepassResults.push({
      market: spec.market, symbol: spec.symbol, granularity: spec.granularity,
      source: row.source, sessionModel: row.sessionModel,
      fetched: row.fetched, accepted: row.accepted,
      fetchFailed: row.fetchFailed, fetchError: row.fetchError,
      requestedFromIso: row.requestedFromIso, requestedToIso: row.requestedToIso,
      sessionBreakGaps: row.sessionBreakGaps, unverifiedGaps: row.unverifiedGaps,
      gapSamples: row.gapSamples.slice(0, 4),
      completeThroughIso: row.completeThroughIso,
      firstAcceptedBarIso: firstBar?.timestamp ?? null,
      firstAcceptedClose: firstBar?.close ?? null,
      derivedEntry: firstBar ? Number((firstBar.close).toFixed(6)) : null,
    });
    if (firstBar) {
      syntheticEvents.push(syntheticEvent({ ...spec, entry: Number(firstBar.close.toFixed(6)) }));
    }
  }

  // ---------- (C) 시장별 배치 집계(항등식) ----------
  const repoB = new MemoryRepository();
  for (const event of syntheticEvents) await persistSignalEvent(repoB, event);
  const syntheticBatch = syntheticEvents.length
    ? await runScannerOutcomeBatchFromSource({
      repository: repoB, ownerId: OWNER, events: syntheticEvents, evaluatedAtIso: nowIso, fetchCandles, maxEvents: syntheticEvents.length,
    })
    : null;
  const syntheticOutcomes = await repoB.listOutcomes(OWNER);

  const marketOfSignal = new Map(syntheticEvents.map((event) => [event.signalId, String(event.snapshot.market)]));
  const marketBreakdown = (items: readonly { signalId: string; status: string }[]): Record<string, number> => summarize(
    items.reduce((acc, item) => {
      const key = `${marketOfSignal.get(item.signalId) ?? 'UNKNOWN'}:${item.status}`;
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {} as Record<string, number>),
  );

  const provenanceTotals = atNow.provenance.reduce((acc, row) => {
    acc.fetched += row.fetched; acc.accepted += row.accepted;
    acc.droppedPreCutoff += row.droppedPreCutoff; acc.droppedUnclosed += row.droppedUnclosed;
    acc.droppedInvalid += row.droppedInvalid; acc.duplicatesCollapsed += row.duplicatesCollapsed;
    acc.duplicateConflicts += row.duplicateConflicts; acc.reordered += row.reordered;
    if (row.fetchFailed) acc.fetchFailed += 1;
    return acc;
  }, { fetched: 0, accepted: 0, droppedPreCutoff: 0, droppedUnclosed: 0, droppedInvalid: 0, duplicatesCollapsed: 0, duplicateConflicts: 0, reordered: 0, fetchFailed: 0 });

  const result = {
    probe: 'probe-signal-eval-4market-post-bars',
    round: 19,
    contract: 'P3-SIGNAL-EVAL-4MARKET-POST-BARS',
    readOnly: true,
    writesPerformed: 0,
    evaluatedAtIso: nowIso,
    sources: {
      CRYPTO_FUTURES: BITGET_POST_BARS_SOURCE,
      CRYPTO_SPOT: UPBIT_POST_BARS_SOURCE,
      KR_STOCK: YAHOO_POST_BARS_SOURCE,
      US_STOCK: YAHOO_POST_BARS_SOURCE,
      sessionModels: { KR_STOCK: sessionModelOf('KR_STOCK'), US_STOCK: sessionModelOf('US_STOCK'), CRYPTO_SPOT: sessionModelOf('CRYPTO_SPOT'), CRYPTO_FUTURES: sessionModelOf('CRYPTO_FUTURES') },
      limits: POST_BARS_LIMITS,
    },
    round18Preservation: { reproduction, preservation, idempotency },
    futuresBatch: {
      scope: { candidateEvents: events.length, requestedEvents: Math.min(events.length, MAX_EVENTS) },
      candles: provenanceTotals,
      batch: {
        inputEvents: atNow.report.inputEvents,
        uniqueEvents: atNow.report.uniqueEvents,
        duplicateEvents: atNow.report.duplicateEvents,
        duplicateConflicts: atNow.report.duplicateConflicts,
        resolved: atNow.report.resolved,
        alreadyResolved: atNow.report.alreadyResolved,
        pending: atNow.report.pending,
        missing: atNow.report.missing,
        conflicts: atNow.report.conflicts,
        errors: atNow.report.errors,
        accountedEvents: atNow.report.accountedEvents,
        accountingIdentityHolds: atNow.report.accountingIdentityHolds,
        statusCounts: summarize(atNow.report.items.reduce((acc, item) => { acc[item.status] = (acc[item.status] ?? 0) + 1; return acc; }, {} as Record<string, number>)),
        sourceFailures: atNow.sourceFailures,
        skippedOutsideLookback: atNow.skippedOutsideLookback,
        truncatedEvents: atNow.truncatedEvents,
      },
    },
    krUsSpotSource: {
      syntheticSignalLevels: true,
      note: '스캐너 자연 후보는 CRYPTO_FUTURES에만 존재한다. KR/US/SPOT 표본은 원천 연결·세션/공백 검증용이며 전략 성과가 아니다.',
      prepass: prepassResults,
      batch: syntheticBatch ? {
        inputEvents: syntheticBatch.report.inputEvents,
        resolved: syntheticBatch.report.resolved,
        alreadyResolved: syntheticBatch.report.alreadyResolved,
        pending: syntheticBatch.report.pending,
        missing: syntheticBatch.report.missing,
        conflicts: syntheticBatch.report.conflicts,
        errors: syntheticBatch.report.errors,
        accountedEvents: syntheticBatch.report.accountedEvents,
        accountingIdentityHolds: syntheticBatch.report.accountingIdentityHolds,
        statusCounts: summarize(syntheticBatch.report.items.reduce((acc, item) => { acc[item.status] = (acc[item.status] ?? 0) + 1; return acc; }, {} as Record<string, number>)),
        marketStatus: marketBreakdown(syntheticBatch.report.items),
      } : null,
      outcomes: syntheticOutcomes.map((row) => ({ signalId: row.signalId, outcome: row.outcome, targetBeforeStop: row.targetBeforeStop, grossPnl: row.grossPnl, netPnl: row.netPnl, netReturnPercent: row.netReturnPercent })),
      provenance: (syntheticBatch?.provenance ?? []).map((row) => ({
        market: row.market, symbol: row.symbol, sessionModel: row.sessionModel, source: row.source,
        directionPolicy: row.directionPolicy, accepted: row.accepted,
        sessionBreakGaps: row.sessionBreakGaps, unverifiedGaps: row.unverifiedGaps,
        skippedReason: row.skippedReason, completeThroughIso: row.completeThroughIso,
      })),
    },
    notClaimed: ['승률', '수익성', '예측력', '전략 우위', '4시장 사후 평가 완성'],
    limitations: [
      'KR/US 공휴일 달력이 없어 장중 공백(HOLIDAY/HALT/데이터 누락)을 확정 구분하지 못한다 — UNVERIFIED_MISSING으로 정직하게 남긴다.',
      'Yahoo/KRX 조기폐장(반일장)은 세션 스펙에 없어 장외로 오분류될 수 있다.',
      'KR/US/SPOT은 자연 스캐너 표본이 없어 합성 신호 레벨로 원천만 검증했다.',
      '15m Virgin Holdout(2026-09-01~2026-10-09) 창은 열지 않았다.',
    ],
    note: '캔들 확보 ≠ 평가 가능 ≠ Outcome 확정 ≠ 수익성. 시장별 원천 연결만 검증했고 성과는 주장하지 않는다.',
  };
  writeFileSync('/root/seungjae20260713/tools/app-audit/out/probe-signal-eval-4market-post-bars.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify({
    reproduction: result.round18Preservation.reproduction,
    preservation: result.round18Preservation.preservation,
    idempotency: result.round18Preservation.idempotency,
    futuresBatch: result.futuresBatch.batch,
    krUsSpot: {
      prepass: result.krUsSpotSource.prepass.map((row) => ({ market: row.market, source: row.source, accepted: row.accepted, gaps: [row.sessionBreakGaps, row.unverifiedGaps], error: row.fetchError })),
      batch: result.krUsSpotSource.batch,
      outcomes: result.krUsSpotSource.outcomes,
    },
  }, null, 2));
}

void main();
