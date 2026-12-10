/**
 * P3-SIGNAL-EVAL-ZERO-VOLUME-BAR-HANDLING — 읽기 전용 probe (25차).
 *
 * 실제 Bitget 공개 캔들로 확인한다.
 *  1) 실측 0 거래 봉(ZERO)의 OHLC만으로 목표/손절 도달을 확정하지 않는다(EXPIRED, touch는 기록만).
 *  2) ZERO 이후 양수 거래량 봉으로 시간 순서대로 이어서 평가한다(건너뜀·역순 없음).
 *  3) ZERO 봉이 반대편 배리어를 건드리면 targetBeforeStop=null(순서 불명)로 남긴다.
 *  4) NULL(명시적 null)은 무거래가 아니라 불확실로 분리한다.
 *  5) 18차 확정 11건 보존 + 저장 Outcome 바이트 불변(덮어쓰기 금지, 차이는 CONFLICT).
 * 애플리케이션/DB/거래 경로 무접촉. 봉 합성·보간·look-ahead 없음.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createBitgetPostSignalCandleFetcher,
  createFourMarketPostSignalCandleFetcher,
  normalizePostSignalBars,
  volumeStateOf,
} from '../../../api-server/src/services/scanner-post-bars.service';
import { buildScannerSignalOutcomeWithEvidence, planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import { runScannerOutcomeBatchWithRecovery } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import { createRecoveryLedgerStore } from '../../../api-server/src/services/scanner-recovery-ledger.service';
import { createImmutableSignalSnapshot, evaluateSignalOutcome } from '../../../api-server/src/services/signal-performance-learning.service';
import {
  buildPersistentSignalEvent,
  persistSignalEvent,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from '../../../api-server/src/services/signal-performance-persistence.service';

const REPO = '/root/seungjae20260713';
const ROUND18_PATH = `${REPO}/tools/app-audit/out/probe-signal-eval-post-bars.json`;
const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const OWNER = 'probe-owner-25';
const BAR_MS = 900_000;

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

function readJsonl(file: string): any[] {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function barMsOf(row: { timestamp: string | number }): number {
  return typeof row.timestamp === 'number' ? row.timestamp : Date.parse(String(row.timestamp));
}

function probeEvent(input: {
  signalId: string; signalIso: string; entry: number; stop: number; target: number;
}): PersistentSignalEvent {
  const snapshot = createImmutableSignalSnapshot({
    signalId: input.signalId, timestamp: input.signalIso, market: 'CRYPTO_FUTURES', symbol: 'MEMEUSDT',
    symbolName: null, strategyHorizon: 'SCALP', direction: 'LONG', signalScore: 50, displayConfidence: null,
    referencePrice: input.entry, entryPrice: input.entry, stopLoss: input.stop, target1: input.target, target2: null,
    riskReward: 1, timeframes: ['15m'], strategyProfileVersion: 'futures-scan-second-stage:15m',
    indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {}, volatilityContext: {},
    trendContext: {}, marketRegime: 'UNKNOWN', liquidityContext: {}, aiValidatorResult: null, riskEngineResult: null,
    dataProvenance: ['probe:zero-volume'], dataTimestamp: input.signalIso,
  } as any);
  return buildPersistentSignalEvent({
    ownerId: OWNER, signalId: input.signalId, snapshot, identity: {
      strategyFamily: 'futures-scan-second-stage', strategyVersion: '15m', parameterHash: 'probe25-parameter-hash',
      researchCodeSha: RESEARCH_SHA.slice(0, 40),
      costPolicyVersion: 'scanner-eval-cost-unmodeled-v1', executionPolicyVersion: 'scanner-eval-signal-only-v1',
      directionPolicy: 'LONG_SHORT', executionAuthority: 'NONE',
    } as any,
    featureCutoffTimestamp: input.signalIso, profitFirstEvidence: null,
    dataHealth: { syntheticSignalLevels: true }, providerProvenance: ['probe:zero-volume'], createdAt: input.signalIso,
  } as any);
}

async function main() {
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const bitget = createBitgetPostSignalCandleFetcher({});
  const fromMs = nowMs - 20 * 60 * 60_000;

  const real = await bitget({ symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', limit: 200, fromMs, toMs: nowMs });
  const bars = real.filter((row) => barMsOf(row) + BAR_MS <= nowMs);
  if (bars.length < 20) throw new Error(`PROBE_ABORT: not enough real bars (${bars.length})`);
  const zeroIndex = bars.findIndex((row, index) =>
    index >= 1 && index + 2 <= bars.length - 1
    && volumeStateOf(row) === 'ZERO'
    && volumeStateOf(bars[index + 1]!) === 'POSITIVE'
    && barMsOf(row) + 3 * BAR_MS < nowMs);
  if (zeroIndex < 0) throw new Error('PROBE_ABORT: no usable zero-volume bar with a positive follower');

  const zeroBar = bars[zeroIndex]!;
  const zeroMs = barMsOf(zeroBar);
  // 신호 시점은 0 거래 봉 '직전' 봉 시각 — 0 거래 봉 자체는 사후 봉이어야 한다(확정봉 이전 사용 금지).
  const floorIso = new Date(zeroMs - 2 * BAR_MS).toISOString();
  const signalIso = new Date(zeroMs - BAR_MS).toISOString();
  const normalized = normalizePostSignalBars({
    signalId: 'probe25-zero', symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m',
    source: 'bitget-public:history-candles', floorIso, evaluatedAtIso: nowIso, observedAtIso: nowIso, bars,
  });
  const byVolume = new Map(normalized.bars.map((row) => [row.timestamp, row.volumeState]));

  // 신호 레벨은 실제 0 거래 봉의 OHLC에서만 만든다(가격을 발명하지 않는다).
  const entry = zeroBar.close;
  const target = Number(zeroBar.high);
  const stop = Number((zeroBar.low * 0.98).toFixed(8));

  // (1) 0 거래 봉 단독: 목표 터치가 있지만 WIN으로 확정하지 않는다.
  const single = buildScannerSignalOutcomeWithEvidence({
    event: probeEvent({ signalId: 'probe25-single', signalIso, entry, stop, target }),
    bars: normalized.bars.filter((row) => Date.parse(row.timestamp) === zeroMs),
    evaluatedAtIso: new Date(zeroMs + BAR_MS).toISOString(),
    ownerId: OWNER,
  });

  // (2) ZERO 이후 실제 후속 봉으로 이어서 평가(시간 순서 보존).
  const followedEvent = probeEvent({ signalId: 'probe25-followed', signalIso, entry, stop, target });
  const followedEval = evaluateSignalOutcome({
    snapshot: followedEvent.snapshot as any,
    bars: normalized.bars.filter((row) => Date.parse(row.timestamp) >= zeroMs),
    evaluationHorizon: '15m', evaluatedAt: nowIso, expiredWhenNoDecisiveHit: true,
  });
  const followed = buildScannerSignalOutcomeWithEvidence({
    event: probeEvent({ signalId: 'probe25-followed', signalIso, entry, stop, target }),
    bars: normalized.bars.filter((row) => Date.parse(row.timestamp) >= zeroMs),
    evaluatedAtIso: nowIso,
    ownerId: OWNER,
  });
  const afterOrder = normalized.bars
    .filter((row) => Date.parse(row.timestamp) > zeroMs)
    .map((row) => Date.parse(row.timestamp));
  const ascending = afterOrder.every((ms, index) => index === 0 || ms > afterOrder[index - 1]!);

  // (3) 0 거래 봉이 손절을 먼저 건드린 상황 → 반대편 배리어 터치 기록 + targetBeforeStop null.
  const opposite = buildScannerSignalOutcomeWithEvidence({
    event: probeEvent({
      signalId: 'probe25-opposite', signalIso,
      entry, stop: Number((Number(zeroBar.high) * 1.001).toFixed(8)), target,
    }),
    bars: normalized.bars.filter((row) => Date.parse(row.timestamp) >= zeroMs),
    evaluatedAtIso: new Date(zeroMs + BAR_MS).toISOString(),
    ownerId: OWNER,
  });

  // (4) NULL 봉은 불확실로 분리(무거래 아님).
  const nullBar = normalized.bars.find((row) => row.volumeState === 'NULL');
  const nullResult = nullBar == null ? null : buildScannerSignalOutcomeWithEvidence({
    event: probeEvent({ signalId: 'probe25-null', signalIso: nullBar.timestamp, entry, stop, target }),
    bars: [nullBar],
    evaluatedAtIso: new Date(Date.parse(nullBar.timestamp) + BAR_MS).toISOString(),
    ownerId: OWNER,
  });

  // (5) 18차 확정 보존 — 동일 입력 재실행 후 바이트 비교.
  const round18 = JSON.parse(fs.readFileSync(ROUND18_PATH, 'utf8'));
  const evaluatedAt18 = String(round18.scope.evaluatedAtIso);
  const round18Samples = new Map<string, string>((round18.resolvedSamples as Array<{ signalId: string; outcome: string }>).map((row) => [row.signalId, row.outcome]));
  const history = readJsonl(HISTORY_PATH).filter((row) => Array.isArray(row.candidates));
  const latest = JSON.parse(fs.readFileSync(SCAN_PATH, 'utf8'));
  const plans: PersistentSignalEvent[] = [];
  for (const cycle of history.slice(-200)) {
    try { plans.push(...planScannerSignalEvents({ scan: cycle, ownerId: OWNER, createdAtIso: String(cycle.scannedAt), researchCodeSha: RESEARCH_SHA }).events); } catch { /* noop */ }
  }
  try { plans.push(...planScannerSignalEvents({ scan: latest, ownerId: OWNER, createdAtIso: String(latest.scannedAt), researchCodeSha: RESEARCH_SHA }).events); } catch { /* noop */ }
  const seen = new Set<string>();
  const deduped: PersistentSignalEvent[] = [];
  for (const planned of plans) { if (seen.has(planned.signalId)) continue; seen.add(planned.signalId); deduped.push(planned); }
  const futures = [...deduped.filter((row) => round18Samples.has(row.signalId)), ...deduped.filter((row) => !round18Samples.has(row.signalId))].slice(0, 12);

  const repo = new MemoryRepository();
  for (const row of futures) await persistSignalEvent(repo, row);
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'probe25-zero-'));
  const ledgerPath = path.join(tmpDir, 'batch.jsonl');
  const first = await runScannerOutcomeBatchWithRecovery({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: evaluatedAt18,
    fetchCandles: createFourMarketPostSignalCandleFetcher({}), maxEvents: 12, maxRecoverySignals: 3,
    ledger: createRecoveryLedgerStore({ path: ledgerPath }),
  });
  const firstOutcomes = await repo.listOutcomes(OWNER);
  const firstById = new Map(firstOutcomes.map((row) => [row.signalId, row.outcome]));
  const firstBytes = new Map(firstOutcomes.map((row) => [row.signalId, JSON.stringify(row)]));
  const second = await runScannerOutcomeBatchWithRecovery({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: nowIso,
    fetchCandles: createFourMarketPostSignalCandleFetcher({}), maxEvents: 12, maxRecoverySignals: 3,
    ledger: createRecoveryLedgerStore({ path: ledgerPath }),
  });
  const secondBytes = new Map((await repo.listOutcomes(OWNER)).map((row) => [row.signalId, JSON.stringify(row)]));
  const round18Preservation = {
    recordedResolved: round18.batch.resolved,
    replayResolved: first.report.resolved,
    matched: [...round18Samples.entries()].filter(([id, outcome]) => firstById.get(id) === outcome).length,
    mismatched: [...round18Samples.entries()].filter(([id, outcome]) => firstById.has(id) && firstById.get(id) !== outcome).length,
    notReplayed: [...round18Samples.keys()].filter((id) => !firstById.has(id)),
    accountingIdentityHolds: first.report.accountingIdentityHolds,
    counts: { resolved: first.report.resolved, pending: first.report.pending, missing: first.report.missing, conflicts: first.report.conflicts, errors: first.report.errors },
    zeroVolumeReasons: first.report.items.filter((item) => item.reasons.length > 0).map((item) => ({ signalId: item.signalId, status: item.status, reasons: item.reasons })),
    rerun: {
      conflicts: second.report.conflicts, pending: second.report.pending,
      storedOutcomesUnchanged: [...firstBytes.keys()].filter((id) => secondBytes.get(id) === firstBytes.get(id)).length,
      storedOutcomeTotal: firstBytes.size,
    },
  };

  const checks = {
    zeroBarNotDecisive: single.outcome.outcome === 'EXPIRED'
      && single.volumeEvidence.zeroVolumeBarsSkipped === 1
      && single.volumeEvidence.untradableTouches.length === 1
      && single.volumeEvidence.untradableTouches[0]!.target1Hit === true
      && single.volumeEvidence.untradableTouches.length === single.volumeEvidence.zeroVolumeBarsSkipped,
    continuesInOrder: ascending
      && followed.volumeEvidence.zeroVolumeBarsSkipped >= 1
      && (followedEval.decisiveVolumeState ?? 'POSITIVE') === 'POSITIVE'
      && (followedEval.barsEvaluatedAfterUntradable ?? 0) > 0,
    oppositeBarrierUnknown: opposite.outcome.targetBeforeStop === null
      && opposite.volumeEvidence.untradableOppositeBarrierTouch === true,
    nullIsUncertaintyNotNoTrade: nullResult == null
      ? true
      : nullResult.volumeEvidence.zeroVolumeBarsSkipped === 0 && nullResult.volumeEvidence.unverifiedVolumeBarsSkipped === 1,
    contract15Preserved: single.outcome.grossPnl === null && single.outcome.netPnl === null && single.outcome.netReturnPercent === null,
    round18Preserved: [...round18Samples.keys()].every((id) => firstById.get(id) === round18Samples.get(id))
      && round18Preservation.rerun.storedOutcomesUnchanged === round18Preservation.rerun.storedOutcomeTotal,
    noSyntheticBars: normalized.duplicatesCollapsed === 0 && normalized.duplicateConflicts === 0 && normalized.droppedInvalid === 0,
  };

  const output = {
    generatedAtIso: nowIso,
    source: { symbol: 'MEMEUSDT', granularity: '15m', fetched: real.length, accepted: normalized.accepted, zeroVolumeBars: bars.filter((row) => volumeStateOf(row) === 'ZERO').length },
    zeroBar: { iso: signalIso, volume: zeroBar.volume, turnover: zeroBar.turnover, ohlc: { open: zeroBar.open, high: zeroBar.high, low: zeroBar.low, close: zeroBar.close }, normalizedState: byVolume.get(signalIso) },
    single: { outcome: single.outcome.outcome, target1Hit: single.outcome.target1Hit, evidence: single.volumeEvidence },
    followed: {
      outcome: followed.outcome.outcome, target1Hit: followed.outcome.target1Hit,
      usableBars: followed.outcome.usableBars, firstBars: normalized.bars.filter((row) => Date.parse(row.timestamp) >= zeroMs).slice(0, 3).map((row) => [row.timestamp, row.volumeState]),
      decisiveVolumeState: followedEval.decisiveVolumeState ?? null,
      barsEvaluatedAfterUntradable: followedEval.barsEvaluatedAfterUntradable ?? 0,
      zeroSkipped: followed.volumeEvidence.zeroVolumeBarsSkipped, reasonCodes: followed.volumeEvidence.reasonCodes,
      ascendingTimestamps: ascending,
    },
    opposite: { outcome: opposite.outcome.outcome, targetBeforeStop: opposite.outcome.targetBeforeStop, evidence: { untradableOppositeBarrierTouch: opposite.volumeEvidence.untradableOppositeBarrierTouch, reasonCodes: opposite.volumeEvidence.reasonCodes } },
    nullCase: nullResult == null ? null : { outcome: nullResult.outcome.outcome, zero: nullResult.volumeEvidence.zeroVolumeBarsSkipped, unverified: nullResult.volumeEvidence.unverifiedVolumeBarsSkipped },
    round18Preservation,
    checks,
  };
  const outPath = `${REPO}/tools/app-audit/out/probe-signal-eval-zero-volume-bar-handling.json`;
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ outPath, checks, single: output.single.outcome, followed: output.followed, round18: { matched: round18Preservation.matched, mismatched: round18Preservation.mismatched, rerun: round18Preservation.rerun } }, null, 2));
}

void main().catch((error) => { console.error(error); process.exit(1); });
