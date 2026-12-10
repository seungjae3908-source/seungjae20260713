/**
 * P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY — 읽기 전용 복구 검증 probe.
 *
 *  1) 실 공개 캔들(Yahoo 1h, KR 005930)에서 MISSING 갭을 만들고 재조회로 복구한다.
 *     - 원천 응답의 원본 timestamp와 정규화 timestamp를 함께 남긴다.
 *     - 1차 응답에서 1봉이 유실된 상황을 재현한다(원천 데이터를 조작·합성하지 않고 '전달 누락'만 흉내낸다).
 *  2) 재조회가 실패(HTTP 429)하는 경우: 잔여 결측이 아니라 '판정 보류'로 분리되는지 확인한다.
 *  3) 18차 확정 11건 보존: 같은 평가 시각 재실행에서 11/11 동일, 재실행 시 중복 삽입 없음.
 * 애플리케이션 원장/파일에 쓰지 않는다(메모리 저장소만). 봉 합성·보간 없음.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { planScannerSignalEvents, sha256Hex } from '../../../api-server/src/services/scanner-natural-signal.service';
import {
  YAHOO_POST_BARS_SOURCE,
  collectScannerPostBars,
  createYahooPostSignalCandleFetcher,
  normalizePostSignalBars,
  type PostBarsFetcher,
  type RawSourceBar,
} from '../../../api-server/src/services/scanner-post-bars.service';
import { createFourMarketPostSignalCandleFetcher, runScannerOutcomeBatchFromSource } from '../../../api-server/src/services/scanner-post-bars.service';
import { missingSlotsOf, recoverMissingBars } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import { createImmutableSignalSnapshot } from '../../../api-server/src/services/signal-performance-learning.service';
import {
  buildPersistentSignalEvent,
  persistSignalEvent,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from '../../../api-server/src/services/signal-performance-persistence.service';

const ROUND18_PATH = '/root/seungjae20260713/tools/app-audit/out/probe-signal-eval-post-bars.json';
const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const PROBE_RESEARCH_SHA = sha256Hex('probe-signal-eval-missing-bar-recovery.ts').slice(0, 40);
const OWNER = 'probe-owner';
const MAX_EVENTS = 12;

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

function krEvent(granularity: string, signalIso: string, entry: number): PersistentSignalEvent {
  const signalId = `probe21-${sha256Hex(['KR_STOCK', '005930', granularity].join('|')).slice(0, 24)}`;
  const snapshot = createImmutableSignalSnapshot({
    signalId, timestamp: signalIso, market: 'KR_STOCK', symbol: '005930', symbolName: '삼성전자',
    strategyHorizon: 'SWING', direction: 'LONG', signalScore: 0, displayConfidence: null,
    referencePrice: entry, entryPrice: entry, stopLoss: entry * 0.97, target1: entry * 1.03, target2: null,
    riskReward: 1, timeframes: [granularity], strategyProfileVersion: 'probe-recovery-source-only-v1',
    indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {},
    volatilityContext: {}, trendContext: {}, marketRegime: 'UNKNOWN', liquidityContext: {},
    aiValidatorResult: null, riskEngineResult: null, dataProvenance: ['probe:recovery-source-only'],
    dataTimestamp: signalIso,
  });
  return buildPersistentSignalEvent({
    ownerId: OWNER, signalId, snapshot,
    identity: {
      strategyFamily: 'probe-recovery-source-only', strategyVersion: granularity,
      parameterHash: sha256Hex('probe-recovery-source-only'), researchCodeSha: PROBE_RESEARCH_SHA,
      costPolicyVersion: 'probe-cost-unmodeled-v1', executionPolicyVersion: 'probe-signal-only-v1',
    },
    featureCutoffTimestamp: signalIso, profitFirstEvidence: null,
    dataHealth: { syntheticSignalLevels: true },
    providerProvenance: ['probe:missing-bar-recovery', 'first-query-truncation:simulated-delivery-loss'],
    createdAt: signalIso,
  });
}

async function main() {
  const nowIso = new Date().toISOString();
  const yahoo = createYahooPostSignalCandleFetcher({});
  const signalIso = '2026-12-01T01:00:00.000Z'; // 10:00 KST

  // ---- 1) 실제 원천에서 봉을 한 번 받아 기준 집합을 만든다 ----
  const event = krEvent('1h', signalIso, 195_000);
  const base = await collectScannerPostBars({
    events: [event], fetchCandles: yahoo, evaluatedAtIso: nowIso, maxEvents: 1,
  });
  const baseProvenance = base.provenance[0]!;
  const realBars: RawSourceBar[] = baseProvenance.bars.map((row) => ({
    sourceTimestamp: row.timestamp, timestamp: row.timestamp,
    open: row.close, high: row.high, low: row.low, close: row.close,
  }));

  // ---- 2) 1차 응답에서 봉 1개를 '전달 누락'시킨 provenance ----
  const dropped = realBars.length > 2 ? realBars.filter((_, index) => index !== 2) : realBars;
  const firstPass = normalizePostSignalBars({
    signalId: event.signalId, symbol: '005930', market: 'KR_STOCK', granularity: '1h',
    source: YAHOO_POST_BARS_SOURCE, floorIso: signalIso,
    evaluatedAtIso: nowIso, observedAtIso: nowIso, bars: dropped,
  });
  const slots = missingSlotsOf(firstPass);

  // 재조회는 실제 Yahoo 원천을 다시 부른다(조작 없음).
  const recovery = slots.slots.length > 0
    ? await recoverMissingBars({ provenance: firstPass, fetchCandles: yahoo, evaluatedAtIso: nowIso })
    : null;

  // ---- 3) 재조회 실패(429) 분리 ----
  const failingFetcher: PostBarsFetcher = async () => { throw new Error('YAHOO_HTTP_429'); };
  const failedRecovery = slots.slots.length > 0
    ? await recoverMissingBars({ provenance: firstPass, fetchCandles: failingFetcher, evaluatedAtIso: nowIso })
    : null;

  // ---- 4) 18차 확정 보존 ----
  const round18 = JSON.parse(readFileSync(ROUND18_PATH, 'utf8'));
  const evaluatedAt18 = String(round18.scope.evaluatedAtIso);
  const round18Samples = new Map<string, string>((round18.resolvedSamples as Array<{ signalId: string; outcome: string }>).map((row) => [row.signalId, row.outcome]));
  const history = readJsonl(HISTORY_PATH).filter((row) => Array.isArray(row.candidates));
  const latest = JSON.parse(readFileSync(SCAN_PATH, 'utf8'));
  const plans: PersistentSignalEvent[] = [];
  for (const cycle of history.slice(-200)) {
    try { plans.push(...planScannerSignalEvents({ scan: cycle, ownerId: OWNER, createdAtIso: String(cycle.scannedAt), researchCodeSha: RESEARCH_SHA }).events); } catch { /* noop */ }
  }
  try { plans.push(...planScannerSignalEvents({ scan: latest, ownerId: OWNER, createdAtIso: String(latest.scannedAt), researchCodeSha: RESEARCH_SHA }).events); } catch { /* noop */ }
  const seen = new Set<string>();
  const deduped: PersistentSignalEvent[] = [];
  for (const planned of plans) { if (seen.has(planned.signalId)) continue; seen.add(planned.signalId); deduped.push(planned); }
  const futures = [...deduped.filter((row) => round18Samples.has(row.signalId)), ...deduped.filter((row) => !round18Samples.has(row.signalId))].slice(0, MAX_EVENTS);

  const repo = new MemoryRepository();
  for (const row of futures) await persistSignalEvent(repo, row);
  const futuresFetcher = createFourMarketPostSignalCandleFetcher({});
  const replay = await runScannerOutcomeBatchFromSource({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: evaluatedAt18, fetchCandles: futuresFetcher, maxEvents: MAX_EVENTS,
  });
  const replayOutcomes = await repo.listOutcomes(OWNER);
  const replayById = new Map(replayOutcomes.map((row) => [row.signalId, row.outcome]));
  const beforeNow = new Map(replayOutcomes.map((row) => [row.signalId, JSON.stringify(row)]));

  const second = await runScannerOutcomeBatchFromSource({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: nowIso, fetchCandles: futuresFetcher, maxEvents: MAX_EVENTS,
  });
  const afterNow = new Map((await repo.listOutcomes(OWNER)).map((row) => [row.signalId, JSON.stringify(row)]));
  const preserved = [...beforeNow.keys()].filter((id) => afterNow.get(id) === beforeNow.get(id));

  const result = {
    probe: 'probe-signal-eval-missing-bar-recovery',
    round: 21,
    contract: 'P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY',
    readOnly: true,
    writesPerformed: 0,
    evaluatedAtIso: nowIso,
    realSource: {
      market: 'KR_STOCK', symbol: '005930', granularity: '1h', source: YAHOO_POST_BARS_SOURCE,
      calendarId: baseProvenance.calendarId, calendarVersion: baseProvenance.calendarVersion,
      fetched: baseProvenance.fetched, accepted: baseProvenance.accepted,
      forcedDeliveryLoss: dropped.length !== realBars.length,
      note: '1차 응답에서 봉 1개를 유실시킨 상황만 재현했다. 재조회는 실제 Yahoo 원천을 그대로 다시 호출한다.',
    },
    firstPass: {
      accepted: firstPass.accepted, missingGaps: firstPass.missingGaps,
      sessionBreakGaps: firstPass.sessionBreakGaps, unverifiedGaps: firstPass.unverifiedGaps,
      predictedMissingSlots: slots.slots.length,
      gapSamples: firstPass.gapSamples.map((row) => ({ fromIso: row.fromIso, toIso: row.toIso, classification: row.classification, expectedBars: row.expectedBars })),
    },
    recovery: recovery ? {
      missingSlotsBefore: recovery.report.missingSlotsBefore,
      recoveredCount: recovery.report.recoveredCount,
      residualCount: recovery.report.residualCount,
      unresolvedCount: recovery.report.unresolvedCount,
      recovered: recovery.report.recovered,
      residualSlots: recovery.report.residualSlots,
      attempts: recovery.report.attempts,
      idempotencyKey: recovery.report.idempotencyKey,
    } : null,
    recoveryOnFetchFailure: failedRecovery ? {
      recoveredCount: failedRecovery.report.recoveredCount,
      residualCount: failedRecovery.report.residualCount,
      unresolvedCount: failedRecovery.report.unresolvedCount,
      fetchError: failedRecovery.report.attempts[0]?.fetchError ?? null,
      note: 'HTTP 429는 실제 결측이 아니라 판정 보류로 분리된다.',
    } : null,
    round18Preservation: {
      evaluatedAtIso: evaluatedAt18,
      recordedResolved: round18.batch.resolved,
      replayResolved: replay.report.resolved,
      matched: [...round18Samples.entries()].filter(([id, outcome]) => replayById.get(id) === outcome).length,
      mismatched: [...round18Samples.entries()].filter(([id, outcome]) => replayById.has(id) && replayById.get(id) !== outcome).length,
      notReplayed: [...round18Samples.keys()].filter((id) => !replayById.has(id)),
      pendingItems: replay.report.items.filter((item) => item.status === 'PENDING').map((item) => ({ signalId: item.signalId, symbol: item.symbol, code: item.code, reasons: item.reasons })),
      errorItems: replay.report.items.filter((item) => item.status === 'ERROR').map((item) => ({ signalId: item.signalId, code: item.code })),
      accountingIdentityHolds: replay.report.accountingIdentityHolds,
      inputEvents: replay.report.inputEvents,
      accountedEvents: replay.report.accountedEvents,
      rerunAtNewerEvaluation: {
        resolved: second.report.resolved,
        conflicts: second.report.conflicts,
        alreadyResolved: second.report.alreadyResolved,
        pending: second.report.pending,
        storedOutcomesUnchanged: preserved.length,
        storedOutcomeTotal: beforeNow.size,
      },
    },
    notClaimed: ['승률', '수익성', '예측력', '전략 우위', '복구율 일반화'],
    limitations: [
      'MISSING 재현은 1차 응답 1봉 유실로 만들었다(원천 자체는 정상). 실 운영에서 이런 유실이 얼마나 흔한지는 이 probe로 알 수 없다.',
      'KR/US는 자연 스캐너 표본이 없다 — 신호 레벨은 원천 연결·복구 검증용 합성값이다.',
      '복구는 읽기 전용이며 Outcome을 새로 만들지 않는다(같은 배치 재실행은 ALREADY_RESOLVED/CONFLICT).',
      '15m Virgin Holdout(2026-09-01~2026-10-09) 창은 열지 않았다.',
    ],
  };
  writeFileSync('/root/seungjae20260713/tools/app-audit/out/probe-signal-eval-missing-bar-recovery.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify({
    firstPass: result.firstPass,
    recovery: result.recovery && {
      missingSlotsBefore: result.recovery.missingSlotsBefore,
      recoveredCount: result.recovery.recoveredCount,
      residualCount: result.recovery.residualCount,
      unresolvedCount: result.recovery.unresolvedCount,
      recovered: result.recovery.recovered,
      attempts: result.recovery.attempts,
    },
    recoveryOnFetchFailure: result.recoveryOnFetchFailure,
    round18Preservation: result.round18Preservation,
  }, null, 2));
}

void main();
