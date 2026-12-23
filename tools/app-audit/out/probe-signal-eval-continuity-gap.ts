/**
 * P3-SIGNAL-EVAL-CONTINUITY-GAP — 읽기 전용 검증 probe.
 *
 * 실제 Bitget 15m/1h 봉으로 다음을 확인한다.
 *  1) 3단계 판정: GAP_DETECTED(후보) → SOURCE_VERIFIED(원천 확인) → MISSING(확인된 결측) / UNVERIFIED_MISSING(확인 불가)
 *  2) 5대 추가 확인: ① granularity(15m vs 1h, 위상 불일치) ② 상장 이전 구간 ③ 거래소 점검·레이트리밋 분리
 *     ④ 중복·역순 봉 ⑤ 복구 원장(barHash·원본/정규화 timestamp) 연계
 *  3) 18차 확정 11건 보존 + 원장 재사용(재시작) 후 중복 0
 * 원장은 temp 디렉터리에만 쓴다. 봉 합성·보간·look-ahead 없음.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import {
  BITGET_POST_BARS_SOURCE,
  collectScannerPostBars,
  continuityCandidatesOf,
  createBitgetPostSignalCandleFetcher,
  createFourMarketPostSignalCandleFetcher,
  normalizePostSignalBars,
  type PostBarsFetcher,
  type RawSourceBar,
} from '../../../api-server/src/services/scanner-post-bars.service';
import { classifySourceFailure, missingSlotsOf, recoverMissingBars, runScannerOutcomeBatchWithRecovery } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import { barHashOf, createRecoveryLedgerStore, inspectRecoveryLedger, readRecoveryLedger, recoveryReportFromRecord, rawBarsFromRecord } from '../../../api-server/src/services/scanner-recovery-ledger.service';
import { createImmutableSignalSnapshot } from '../../../api-server/src/services/signal-performance-learning.service';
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
const OWNER = 'probe-owner-23';
const MAX_EVENTS = 12;
const SYMBOL = 'BTCUSDT';
const BAR_MS_15M = 900_000;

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

function runChild(mode: 'resume', ledgerPath: string, inputPath: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['--no-install', 'tsx', `${REPO}/tools/app-audit/out/recovery-ledger-child.ts`, mode, ledgerPath, inputPath], { cwd: REPO, env: { ...process.env, NODE_OPTIONS: '' } });
    let out = ''; let err = '';
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    child.stderr.on('data', (chunk) => { err += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) { reject(new Error(`CHILD_FAILED:${code}:${err.slice(0, 300)}`)); return; }
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`CHILD_BAD_OUTPUT:${out.slice(0, 300)}`)); }
    });
  });
}

function barMsOf(row: RawSourceBar): number {
  return typeof row.timestamp === 'number' ? row.timestamp : Date.parse(String(row.timestamp));
}

function probeEvent(granularity: string, signalIso: string, entry: number): PersistentSignalEvent {
  const signalId = `probe23-${createHash('sha256').update(['CRYPTO_FUTURES', SYMBOL, granularity].join('|')).digest('hex').slice(0, 24)}`;
  const snapshot = createImmutableSignalSnapshot({
    signalId, timestamp: signalIso, market: 'CRYPTO_FUTURES', symbol: SYMBOL, symbolName: 'BTC/USDT',
    strategyHorizon: 'SWING', direction: 'LONG', signalScore: 0, displayConfidence: null,
    referencePrice: entry, entryPrice: entry, stopLoss: entry * 0.98, target1: entry * 1.02, target2: null,
    riskReward: 1, timeframes: [granularity], strategyProfileVersion: 'probe-continuity-gap-v1',
    indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {},
    volatilityContext: {}, trendContext: {}, marketRegime: 'UNKNOWN', liquidityContext: {},
    aiValidatorResult: null, riskEngineResult: null, dataProvenance: ['probe:continuity-gap'],
    dataTimestamp: signalIso,
  });
  return buildPersistentSignalEvent({
    ownerId: OWNER, signalId, snapshot,
    identity: {
      strategyFamily: 'probe-continuity-gap', strategyVersion: granularity,
      parameterHash: createHash('sha256').update('probe-continuity-gap').digest('hex'),
      researchCodeSha: createHash('sha256').update('probe-signal-eval-continuity-gap.ts').digest('hex').slice(0, 40),
      costPolicyVersion: 'probe-cost-unmodeled-v1', executionPolicyVersion: 'probe-signal-only-v1',
    },
    featureCutoffTimestamp: signalIso, profitFirstEvidence: null,
    dataHealth: { syntheticSignalLevels: true },
    providerProvenance: ['probe:continuity-gap'],
    createdAt: signalIso,
  });
}

async function main() {
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe23-continuity-'));
  const bitget = createBitgetPostSignalCandleFetcher({});
  const fromMs = nowMs - 20 * 60 * 60_000;

  // ---- 1) 실제 Bitget 15m 봉 ----
  const real15 = await bitget({ symbol: SYMBOL, market: 'CRYPTO_FUTURES', granularity: '15m', limit: 200, fromMs, toMs: nowMs });
  const bars15 = real15.filter((row) => barMsOf(row) + BAR_MS_15M <= nowMs);
  if (bars15.length < 10) throw new Error(`PROBE_ABORT: not enough real 15m bars (${bars15.length})`);

  const firstMs = barMsOf(bars15[0]!);
  const floorIso15 = new Date(firstMs - BAR_MS_15M).toISOString();
  const base = (bars: readonly RawSourceBar[], requestedFromIso = floorIso15) => normalizePostSignalBars({
    signalId: 'probe23-continuity', symbol: SYMBOL, market: 'CRYPTO_FUTURES', granularity: '15m',
    source: BITGET_POST_BARS_SOURCE, floorIso: floorIso15, evaluatedAtIso: nowIso, observedAtIso: nowIso, bars,
  });

  const observedBaseline = base(bars15);
  const baseline = {
    fetched: real15.length, accepted: observedBaseline.accepted, bars: bars15.length,
    continuityGaps: observedBaseline.continuityGaps, phaseMismatchGaps: observedBaseline.phaseMismatchGaps,
    missingGaps: observedBaseline.missingGaps, unverifiedGaps: observedBaseline.unverifiedGaps,
    preListingBoundary: observedBaseline.preListingBoundary,
    note: '실 원천이 실제로 연속인 구간의 기준선 — 여기서 후보가 나오면 오탐이다.',
  };

  // ---- 2) 1차 응답에서 연속 2봉 '전달 유실' 재현 → GAP_DETECTED ----
  const dropStart = Math.max(2, Math.floor(bars15.length / 2));
  const dropped = bars15.filter((_, index) => index !== dropStart && index !== dropStart + 1);
  const withGap = base(dropped);
  const slotInfo = missingSlotsOf(withGap);
  if (slotInfo.slots.length !== 2) throw new Error(`PROBE_ABORT: expected 2 continuity candidates, got ${slotInfo.slots.length}`);
  const gapDetected = {
    accepted: withGap.accepted,
    continuityGaps: withGap.continuityGaps,
    candidates: slotInfo.slots.map((slot) => new Date(slot).toISOString()),
    gapSample: withGap.gapSamples[0],
    stage: withGap.gapSamples[0]?.stage,
    confirmation: 'GAP_DETECTED는 후보일 뿐 — 이 시점에는 MISSING이 아니다(재조회 전).',
  };

  // ---- 3) 원천 재조회로 2/2 확인 → MISSING 확정(복구) ----
  const recovered15 = await recoverMissingBars({ provenance: withGap, fetchCandles: bitget, evaluatedAtIso: nowIso });
  const recoveryFull = {
    evidenceKind: recovered15.report.evidenceKind,
    stages: recovered15.report.stages,
    missingSlotsBefore: recovered15.report.missingSlotsBefore,
    recoveredCount: recovered15.report.recoveredCount,
    residualCount: recovered15.report.residualCount,
    unresolvedCount: recovered15.report.unresolvedCount,
    identityHolds: recovered15.report.missingSlotsBefore === recovered15.report.recoveredCount + recovered15.report.residualCount + recovered15.report.unresolvedCount,
    slots: recovered15.report.recovered.map((row) => ({ slotIso: row.slotIso, sourceTimestamp: row.sourceTimestamp })),
    note: '원천이 봉을 확인해 준 슬롯만 MISSING(과거 결측)으로 확정하고 복구한다.',
  };

  // ---- 4) 부분 확인: 3봉 유실 + 1봉만 확인 → 1 확정 / 2 미확인 ----
  const dropped3 = bars15.filter((_, index) => index !== dropStart && index !== dropStart + 1 && index !== dropStart + 2);
  const withGap3 = base(dropped3);
  const slots3 = missingSlotsOf(withGap3).slots;
  const onlyFirst: PostBarsFetcher = async () => {
    const slotMs = slots3[0]!;
    const match = bars15.find((row) => barMsOf(row) === slotMs);
    return match ? [match] : [];
  };
  const partial = await recoverMissingBars({ provenance: withGap3, fetchCandles: onlyFirst, evaluatedAtIso: nowIso });

  // ---- 5) granularity / 위상 불일치 ----
  const real1h = await bitget({ symbol: SYMBOL, market: 'CRYPTO_FUTURES', granularity: '1h', limit: 200, fromMs, toMs: nowMs });
  const bars1h = real1h.filter((row) => barMsOf(row) + 3_600_000 <= nowMs);
  const scan1h = continuityCandidatesOf(
    bars1h.map((row) => ({ timestamp: new Date(barMsOf(row)).toISOString(), high: row.high, low: row.low, close: row.close })),
    3_600_000,
  );
  // 실 15m 봉 두 개(간격 15분)를 10분 봉으로 해석하면 정수배가 아니다 → 슬롯 추측 금지.
  const phaseProbe = continuityCandidatesOf(
    bars15.slice(0, 2).map((row) => ({ timestamp: new Date(barMsOf(row)).toISOString(), high: row.high, low: row.low, close: row.close })),
    600_000,
  );
  const granularity = {
    real: { fifteenMinuteBars: bars15.length, hourlyBars: bars1h.length },
    fifteenMinuteCandidates: slotInfo.slots.length,
    hourlyScan: { gaps: scan1h.gaps, candidateSlots: scan1h.candidateSlots, phaseMismatchGaps: scan1h.phaseMismatchGaps },
    phaseMismatchProbe: { deltaMs: barMsOf(bars15[1]!) - barMsOf(bars15[0]!), assumedBarMs: 600_000, candidateSlots: phaseProbe.candidateSlots, phaseMismatchGaps: phaseProbe.phaseMismatchGaps },
    note: '간격이 봉 크기의 정수배가 아니면 슬롯을 만들지 않는다(추측 금지).',
  };

  // ---- 6) 상장/데이터 시작 경계 ----
  const wideRequest = base(bars15, new Date(firstMs - 6 * 60 * 60_000).toISOString());
  const listing = {
    requestedFromIso: wideRequest.requestedFromIso,
    firstBarIso: wideRequest.firstBarIso,
    preListingBoundary: wideRequest.preListingBoundary,
    candidates: missingSlotsOf(wideRequest).slots.length,
    note: '첫 관측 봉 이전 구간은 상장·데이터 시작 경계일 수 있어 누락으로 세지 않는다.',
  };

  // ---- 7) 거래소 점검/레이트리밋 분리 ----
  const failures = [] as Array<{ message: string; kind: string; recovered: number; residual: number; unresolved: number }>;
  for (const message of ['BITGET_HTTP_429_TOO_MANY_REQUESTS', 'BITGET_503_SERVICE_UNAVAILABLE_UNDER_MAINTENANCE', 'request timeout ETIMEDOUT']) {
    const result = await recoverMissingBars({
      provenance: withGap, evaluatedAtIso: nowIso,
      fetchCandles: async () => { throw new Error(message); },
    });
    failures.push({
      message, kind: classifySourceFailure(message),
      recovered: result.report.recoveredCount, residual: result.report.residualCount, unresolved: result.report.unresolvedCount,
    });
  }

  // ---- 8) 중복·역순 봉 ----
  const messy: RawSourceBar[] = [...bars15.slice(0, 6)].reverse();
  messy.push({ ...messy[messy.length - 1]! }); // 완전 중복
  messy.push({ ...messy[0]!, close: messy[0]!.close + 1, high: messy[0]!.high + 2 }); // 같은 시각·다른 값
  const messyProvenance = base(messy);
  const ordering = {
    fetched: messyProvenance.fetched, accepted: messyProvenance.accepted,
    reordered: messyProvenance.reordered, duplicatesCollapsed: messyProvenance.duplicatesCollapsed,
    duplicateConflicts: messyProvenance.duplicateConflicts,
    sortedAscending: messyProvenance.bars.every((row, index) => index === 0 || Date.parse(messyProvenance.bars[index - 1]!.timestamp) < Date.parse(row.timestamp)),
    candidatesAfterCleanup: missingSlotsOf(messyProvenance).slots.length,
    note: '연속성 계산은 정렬·중복 제거된 집합에서만 수행한다(충돌 봉은 첫 봉 유지).',
  };

  // ---- 9) 복구 원장 연계 + 재시작 재사용 ----
  const ledgerPath = path.join(tmpDir, 'continuity.jsonl');
  const ledger = createRecoveryLedgerStore({ path: ledgerPath });
  const recorded = await recoverMissingBars({ provenance: withGap, fetchCandles: bitget, evaluatedAtIso: nowIso, ledger });
  const [record] = readRecoveryLedger(ledgerPath);
  const resumeInput = path.join(tmpDir, 'resume.json');
  fs.writeFileSync(resumeInput, JSON.stringify({ provenance: withGap, evaluatedAtIso: nowIso }));
  const child = await runChild('resume', ledgerPath, resumeInput);
  const restored = rawBarsFromRecord(record!);
  const ledgerLink = {
    recorded: recorded.ledger.recorded,
    evidenceKind: record!.evidenceKind,
    stages: record!.stages,
    barHashMatchesSource: record!.recovered.every((row) => {
      const match = bars15.find((bar) => barMsOf(bar) === Date.parse(row.normalizedIso));
      return match ? barHashOf(match) === row.barHash : false;
    }),
    sourceTimestampsKept: record!.recovered.map((row) => ({ sourceTimestamp: row.sourceTimestamp, normalizedIso: row.normalizedIso })),
    identityHolds: record!.missingSlotsBefore === record!.recoveredCount + record!.residualCount + record!.unresolvedCount,
    reportRoundTrip: recoveryReportFromRecord(record!).stages,
    restart: { childPid: child.pid, reused: child.reused, fetches: child.fetches, recoveredCount: child.recoveredCount, recordsAfter: inspectRecoveryLedger(ledgerPath).rows.length, duplicateKeys: inspectRecoveryLedger(ledgerPath).duplicateKeys },
    rawBarsRestored: restored.length,
  };

  // ---- 10) 18차 확정 11건 보존(연속성 복구를 배치에 연결한 상태) ----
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
  const futures = [...deduped.filter((row) => round18Samples.has(row.signalId)), ...deduped.filter((row) => !round18Samples.has(row.signalId))].slice(0, MAX_EVENTS);

  const repo = new MemoryRepository();
  for (const row of futures) await persistSignalEvent(repo, row);
  const futuresFetcher = createFourMarketPostSignalCandleFetcher({});
  const batchLedgerPath = path.join(tmpDir, 'batch.jsonl');
  const first = await runScannerOutcomeBatchWithRecovery({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: evaluatedAt18,
    fetchCandles: futuresFetcher, maxEvents: MAX_EVENTS, maxRecoverySignals: 3, ledger: createRecoveryLedgerStore({ path: batchLedgerPath }),
  });
  const firstOutcomes = await repo.listOutcomes(OWNER);
  const firstById = new Map(firstOutcomes.map((row) => [row.signalId, row.outcome]));
  const firstBytes = new Map(firstOutcomes.map((row) => [row.signalId, JSON.stringify(row)]));
  const second = await runScannerOutcomeBatchWithRecovery({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: nowIso,
    fetchCandles: futuresFetcher, maxEvents: MAX_EVENTS, maxRecoverySignals: 3, ledger: createRecoveryLedgerStore({ path: batchLedgerPath }),
  });
  const secondBytes = new Map((await repo.listOutcomes(OWNER)).map((row) => [row.signalId, JSON.stringify(row)]));
  const round18Preservation = {
    evaluatedAtIso: evaluatedAt18,
    recordedResolved: round18.batch.resolved,
    replayResolved: first.report.resolved,
    matched: [...round18Samples.entries()].filter(([id, outcome]) => firstById.get(id) === outcome).length,
    mismatched: [...round18Samples.entries()].filter(([id, outcome]) => firstById.has(id) && firstById.get(id) !== outcome).length,
    notReplayed: [...round18Samples.keys()].filter((id) => !firstById.has(id)),
    accountingIdentityHolds: first.report.accountingIdentityHolds,
    inputEvents: first.report.inputEvents,
    accountedEvents: first.report.accountedEvents,
    counts: { resolved: first.report.resolved, pending: first.report.pending, missing: first.report.missing, conflicts: first.report.conflicts, errors: first.report.errors },
    recoveryTotals: first.recoveryTotals,
    recoveryEvidenceKinds: first.recovery.map((row) => ({ signalId: row.signalId, evidenceKind: row.evidenceKind, stages: row.stages })),
    ledgerTotals: first.ledgerTotals,
    ledgerRecords: inspectRecoveryLedger(batchLedgerPath).rows.length,
    rerun: {
      alreadyResolved: second.report.alreadyResolved, conflicts: second.report.conflicts, pending: second.report.pending,
      ledgerTotals: second.ledgerTotals,
      storedOutcomesUnchanged: [...firstBytes.keys()].filter((id) => secondBytes.get(id) === firstBytes.get(id)).length,
      storedOutcomeTotal: firstBytes.size,
    },
  };

  const checks = {
    baselineHasNoFalseGap: baseline.continuityGaps === 0 && baseline.missingGaps === 0,
    threeStages: gapDetected.stage === 'GAP_DETECTED'
      && recoveryFull.stages?.missingConfirmed === 2 && recoveryFull.stages?.unverified === 0
      && recoveryFull.identityHolds,
    partialSplit: partial.report.stages?.missingConfirmed === 1 && partial.report.stages?.unverified === 2
      && partial.report.missingSlotsBefore === partial.report.recoveredCount + partial.report.residualCount + partial.report.unresolvedCount,
    granularity: granularity.phaseMismatchProbe.candidateSlots === 0 && granularity.phaseMismatchProbe.phaseMismatchGaps === 1,
    listing: listing.preListingBoundary === true && listing.candidates === 0,
    failures: failures.every((row) => row.recovered === 0 && row.residual === 0 && row.unresolved === 2)
      && failures.map((row) => row.kind).join(',') === 'RATE_LIMITED,SOURCE_MAINTENANCE,TIMEOUT',
    ordering: ordering.reordered > 0 && ordering.duplicatesCollapsed === 1 && ordering.duplicateConflicts === 1 && ordering.sortedAscending && ordering.candidatesAfterCleanup === 0,
    ledgerLink: ledgerLink.recorded === true && ledgerLink.barHashMatchesSource === true && ledgerLink.identityHolds === true
      && ledgerLink.evidenceKind === 'CONTINUITY' && ledgerLink.restart.reused === true && ledgerLink.restart.fetches === 0
      && ledgerLink.restart.recordsAfter === 1 && ledgerLink.restart.duplicateKeys.length === 0,
    round18Preserved: [...round18Samples.keys()].every((id) => firstById.get(id) === round18Samples.get(id))
      && round18Preservation.rerun.storedOutcomesUnchanged === round18Preservation.rerun.storedOutcomeTotal,
  };

  const result = {
    probe: 'probe-signal-eval-continuity-gap',
    round: 23,
    contract: 'P3-SIGNAL-EVAL-CONTINUITY-GAP',
    readOnlyForApplication: true,
    writesPerformed: 0,
    tempLedgerWrites: { performed: true, location: path.basename(tmpDir), note: '검증용 원장은 temp 디렉터리에만 기록했다(애플리케이션/DB/거래 경로 무접촉).' },
    realSource: { market: 'CRYPTO_FUTURES', symbol: SYMBOL, sources: { fifteenMinute: BITGET_POST_BARS_SOURCE, hourly: BITGET_POST_BARS_SOURCE }, fetched15m: real15.length, fetched1h: real1h.length, windowFromIso: new Date(fromMs).toISOString(), evaluatedAtIso: nowIso },
    baseline,
    gapDetected,
    recoveryFull,
    partial,
    granularity,
    listing,
    failures,
    ordering,
    ledgerLink,
    round18Preservation,
    checks,
    notClaimed: ['승률', '수익성', '예측력', '전략 우위', '연속성 후보=결측 확정'],
    limitations: [
      '연속성 후보는 "관측된 두 봉 사이 간격"만 근거로 한다. 원천이 무거래 구간의 봉을 원래 생략하는지 여부는 이 probe로 확정할 수 없다(그래서 원천이 봉을 확인해 준 슬롯만 MISSING으로 확정한다).',
      '1차 응답 유실은 실제 봉을 빼서 재현했다(원천 자체는 정상). 운영에서의 유실 빈도는 알 수 없다.',
      'Bitget 실측 구간은 최근 약 20시간이며, 심볼은 BTCUSDT 하나다.',
      '복구 원장은 여전히 스케줄러·API·DB에 연결하지 않았다(오프라인 계약만).',
      '15m Virgin Holdout(2026-09-01~2026-10-09) 창은 열지 않았다.',
    ],
  };
  fs.writeFileSync(`${REPO}/tools/app-audit/out/probe-signal-eval-continuity-gap.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ checks, baseline, gapDetected: { continuityGaps: gapDetected.continuityGaps, candidates: gapDetected.candidates, stage: gapDetected.stage }, recoveryFull, partial: { stages: partial.report.stages, counts: { r: partial.report.recoveredCount, res: partial.report.residualCount, u: partial.report.unresolvedCount } }, granularity, listing, failures, ordering, ledgerLink: { ...ledgerLink, sourceTimestampsKept: ledgerLink.sourceTimestampsKept.slice(0, 2) }, round18Preservation: { ...round18Preservation, recoveryEvidenceKinds: round18Preservation.recoveryEvidenceKinds.slice(0, 4) } }, null, 2));
}

void main();
