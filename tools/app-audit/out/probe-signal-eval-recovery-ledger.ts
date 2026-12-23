/**
 * P3-SIGNAL-EVAL-RECOVERY-LEDGER — 읽기 전용 검증 probe.
 *
 * 5대 필수 검증을 실제 파일·실제 프로세스로 확인한다(원장은 temp 디렉터리에만 기록, 애플리케이션 무접촉).
 *   A. 원자성: rename 실패를 주입하면 이전 원장 바이트가 그대로이고 temp 잔여물 0, 재시도는 성공.
 *   B. 동시 실행: 같은 idempotencyKey를 4개 child 프로세스가 동시에 append → 레코드 정확히 1개.
 *   C. 손상 대응: JSONL에 손상 줄을 넣으면 조용히 빈 상태가 아니라 corruptLines/truncatedTail로 노출하고 read는 예외.
 *   D. 프로세스 재시작: 부모가 원장 저장 → child 프로세스가 새로 열어 재조회·동일 복구 재실행
 *      → 원천 재호출 0, 복구 결과 동일, 원장 바이트 동일·중복 0.
 *   E. 원장-데이터 정합성: 원장 barHash를 실제 원천 재조회 봉과 독립 대조, 값 변조 시 '성공' 기록 거부.
 *  + 18차 확정 11건 보존(같은 평가 시각 재실행 11/11, 더 늦은 시각 재실행은 저장값 불변).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import {
  YAHOO_POST_BARS_SOURCE,
  collectScannerPostBars,
  createFourMarketPostSignalCandleFetcher,
  createYahooPostSignalCandleFetcher,
  normalizePostSignalBars,
  type PostBarsFetcher,
  type RawSourceBar,
} from '../../../api-server/src/services/scanner-post-bars.service';
import { missingSlotsOf, recoverMissingBars, runScannerOutcomeBatchWithRecovery } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import {
  RECOVERY_LEDGER_VERSION,
  barHashOf,
  createRecoveryLedgerStore,
  inspectRecoveryLedger,
  readRecoveryLedger,
  summarizeRecoveryLedger,
} from '../../../api-server/src/services/scanner-recovery-ledger.service';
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
const OWNER = 'probe-owner-22';
const MAX_EVENTS = 12;
const BAR_MS_1H = 3_600_000;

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

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readJsonl(file: string): any[] {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function runChild(mode: 'append' | 'resume', ledgerPath: string, inputPath: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['--no-install', 'tsx', `${REPO}/tools/app-audit/out/recovery-ledger-child.ts`, mode, ledgerPath, inputPath], {
      cwd: REPO, env: { ...process.env, NODE_OPTIONS: '' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    child.stderr.on('data', (chunk) => { err += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) { reject(new Error(`CHILD_${mode}_FAILED:${code}:${err.slice(0, 400)}`)); return; }
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`CHILD_${mode}_BAD_OUTPUT:${out.slice(0, 400)}`)); }
    });
  });
}

function krProbeEvent(granularity: string, signalIso: string, entry: number): PersistentSignalEvent {
  const signalId = `probe22-${createHash('sha256').update(['KR_STOCK', '005930', granularity].join('|')).digest('hex').slice(0, 24)}`;
  const snapshot = createImmutableSignalSnapshot({
    signalId, timestamp: signalIso, market: 'KR_STOCK', symbol: '005930', symbolName: '삼성전자',
    strategyHorizon: 'SWING', direction: 'LONG', signalScore: 0, displayConfidence: null,
    referencePrice: entry, entryPrice: entry, stopLoss: entry * 0.97, target1: entry * 1.03, target2: null,
    riskReward: 1, timeframes: [granularity], strategyProfileVersion: 'probe-recovery-ledger-v1',
    indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {},
    volatilityContext: {}, trendContext: {}, marketRegime: 'UNKNOWN', liquidityContext: {},
    aiValidatorResult: null, riskEngineResult: null, dataProvenance: ['probe:recovery-ledger'],
    dataTimestamp: signalIso,
  });
  return buildPersistentSignalEvent({
    ownerId: OWNER, signalId, snapshot,
    identity: {
      strategyFamily: 'probe-recovery-ledger', strategyVersion: granularity,
      parameterHash: createHash('sha256').update('probe-recovery-ledger').digest('hex'),
      researchCodeSha: createHash('sha256').update('probe-signal-eval-recovery-ledger.ts').digest('hex').slice(0, 40),
      costPolicyVersion: 'probe-cost-unmodeled-v1', executionPolicyVersion: 'probe-signal-only-v1',
    },
    featureCutoffTimestamp: signalIso, profitFirstEvidence: null,
    dataHealth: { syntheticSignalLevels: true },
    providerProvenance: ['probe:recovery-ledger', 'first-query-truncation:simulated-delivery-loss'],
    createdAt: signalIso,
  });
}

async function main() {
  const nowIso = new Date().toISOString();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe22-ledger-'));
  const yahoo = createYahooPostSignalCandleFetcher({});
  const signalIso = '2026-12-01T01:00:00.000Z';

  // ---- 실 원천 기준 집합 → 1봉 전달 유실 → 복구 ----
  const event = krProbeEvent('1h', signalIso, 195_000);
  const base = await collectScannerPostBars({ events: [event], fetchCandles: yahoo, evaluatedAtIso: nowIso, maxEvents: 1 });
  const baseProvenance = base.provenance[0]!;
  const realBars: RawSourceBar[] = baseProvenance.bars.map((row) => ({
    sourceTimestamp: row.timestamp, timestamp: row.timestamp, open: row.close, high: row.high, low: row.low, close: row.close,
  }));
  const dropped = realBars.length > 2 ? realBars.filter((_, index) => index !== 2) : realBars;
  const firstPass = normalizePostSignalBars({
    signalId: event.signalId, symbol: '005930', market: 'KR_STOCK', granularity: '1h',
    source: YAHOO_POST_BARS_SOURCE, floorIso: signalIso, evaluatedAtIso: nowIso, observedAtIso: nowIso, bars: dropped,
  });
  const slots = missingSlotsOf(firstPass);
  const recovery = slots.slots.length > 0
    ? await recoverMissingBars({ provenance: firstPass, fetchCandles: yahoo, evaluatedAtIso: nowIso })
    : null;
  if (!recovery || recovery.report.recoveredCount === 0) {
    throw new Error('PROBE_ABORT: calendar-proven MISSING slot was not recovered from the real source');
  }

  // ---- A. 원자성 ----
  const atomicPath = path.join(tmpDir, 'atomic.jsonl');
  const atomic = createRecoveryLedgerStore({ path: atomicPath });
  atomic.append({ report: recovery.report, bars: recovery.recoveredBars, barMs: BAR_MS_1H, source: YAHOO_POST_BARS_SOURCE });
  const atomicBefore = sha256File(atomicPath);
  const failing = createRecoveryLedgerStore({
    path: atomicPath,
    fs: { ...fs, renameSync: () => { throw new Error('EIO'); } } as unknown as typeof fs,
  });
  const otherReport = { ...recovery.report, idempotencyKey: 'recover-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
  let atomicityError: string | null = null;
  try { failing.append({ report: otherReport, bars: recovery.recoveredBars, barMs: BAR_MS_1H }); } catch (thrown) {
    atomicityError = thrown instanceof Error ? thrown.message : String(thrown);
  }
  const atomicity = {
    injectedFailure: atomicityError,
    ledgerUnchanged: sha256File(atomicPath) === atomicBefore,
    tempFilesLeft: fs.readdirSync(tmpDir).filter((name) => name.includes('.tmp-')).length,
    retryInserted: atomic.append({ report: otherReport, bars: recovery.recoveredBars, barMs: BAR_MS_1H }).inserted,
    recordsAfterRetry: readRecoveryLedger(atomicPath).length,
  };

  // ---- B. 동시 실행(별도 프로세스 4개, 같은 키) ----
  const concurrentPath = path.join(tmpDir, 'concurrent.jsonl');
  const appendInput = path.join(tmpDir, 'append-input.json');
  fs.writeFileSync(appendInput, JSON.stringify({
    report: recovery.report, bars: recovery.recoveredBars, barMs: BAR_MS_1H, source: YAHOO_POST_BARS_SOURCE,
  }));
  const concurrent = await Promise.all([0, 1, 2, 3].map(() => runChild('append', concurrentPath, appendInput)));
  const concurrentRows = inspectRecoveryLedger(concurrentPath).rows;

  // ---- C. 손상 대응 ----
  const corruptPath = path.join(tmpDir, 'corrupt.jsonl');
  fs.copyFileSync(atomicPath, corruptPath);
  fs.appendFileSync(corruptPath, '{"schemaVersion":"recovery-ledger-v1","sequence":3,\n', 'utf8');
  const corruptInspection = inspectRecoveryLedger(corruptPath);
  let corruptReadError: string | null = null;
  try { readRecoveryLedger(corruptPath); } catch (thrown) { corruptReadError = thrown instanceof Error ? `${thrown.name}:${thrown.message}` : String(thrown); }
  const corruption = {
    corruptLines: corruptInspection.corruptLines,
    truncatedTail: corruptInspection.truncatedTail,
    parsedRowsKept: corruptInspection.rows.length,
    readError: corruptReadError,
    filePreserved: fs.readFileSync(corruptPath, 'utf8').includes('"sequence":3'),
  };

  // ---- D. 프로세스 재시작 ----
  const mainPath = path.join(tmpDir, 'main.jsonl');
  const parentStore = createRecoveryLedgerStore({ path: mainPath });
  const parentAppend = parentStore.append({ report: recovery.report, bars: recovery.recoveredBars, barMs: BAR_MS_1H, source: YAHOO_POST_BARS_SOURCE });
  const ledgerBeforeRestart = sha256File(mainPath);
  const resumeInput = path.join(tmpDir, 'resume-input.json');
  fs.writeFileSync(resumeInput, JSON.stringify({ provenance: firstPass, evaluatedAtIso: nowIso }));
  const child1 = await runChild('resume', mainPath, resumeInput);
  const ledgerAfterRestart = sha256File(mainPath);
  const child2 = await runChild('resume', mainPath, resumeInput);
  const parentBarsJson = JSON.stringify(recovery.recoveredBars);
  const restart = {
    parentPid: process.pid,
    parentInserted: parentAppend.inserted,
    ledgerSha256BeforeRestart: ledgerBeforeRestart,
    ledgerSha256AfterRestart: ledgerAfterRestart,
    ledgerBytesIdentical: ledgerBeforeRestart === ledgerAfterRestart,
    childProcesses: [child1, child2].map((row) => ({
      pid: row.pid, startedAt: row.startedAt, recordsBefore: row.recordsBefore, reused: row.reused, recorded: row.recorded,
      fetches: row.fetches, idempotencyKey: row.idempotencyKey, recoveredCount: row.recoveredCount,
      missingSlotsBefore: row.missingSlotsBefore, ledgerError: row.ledgerError,
    })),
    sameIdempotencyKey: child1.idempotencyKey === recovery.report.idempotencyKey && child2.idempotencyKey === recovery.report.idempotencyKey,
    sameRecoveredBars: JSON.stringify(child1.recoveredBars) === parentBarsJson && JSON.stringify(child2.recoveredBars) === parentBarsJson,
    noRefetch: child1.fetches === 0 && child2.fetches === 0,
    recordsAfterRestart: inspectRecoveryLedger(mainPath).rows.length,
    duplicateKeys: inspectRecoveryLedger(mainPath).duplicateKeys,
  };

  // ---- E. 원장-실제 데이터 정합성(독립 재조회 대조 + 변조 거부) ----
  const fresh = await yahoo({
    symbol: '005930', market: 'KR_STOCK', granularity: '1h', limit: 200,
    fromMs: Date.parse(recovery.report.recovered[0]!.normalizedIso) - BAR_MS_1H,
    toMs: Date.parse(recovery.report.recovered.at(-1)!.normalizedIso) + BAR_MS_1H,
  });
  const freshByMs = new Map<number, RawSourceBar>();
  for (const row of fresh) {
    const ms = typeof row.timestamp === 'number' ? row.timestamp : Date.parse(String(row.timestamp));
    if (Number.isFinite(ms)) freshByMs.set(ms, row);
  }
  const integrity = {
    ledgerBars: parentAppend.record.recovered.length,
    matchedAgainstSource: 0,
    hashMismatch: [] as string[],
    sourceMissing: [] as string[],
  };
  for (const row of parentAppend.record.recovered) {
    const ms = Date.parse(row.normalizedIso);
    const sourceBar = freshByMs.get(ms);
    if (!sourceBar) { integrity.sourceMissing.push(row.normalizedIso); continue; }
    if (barHashOf(sourceBar) === row.barHash) integrity.matchedAgainstSource += 1;
    else integrity.hashMismatch.push(row.normalizedIso);
  }
  const tamperPath = path.join(tmpDir, 'tamper.jsonl');
  const tamperStore = createRecoveryLedgerStore({ path: tamperPath });
  const tamperedBars = recovery.recoveredBars.map((row, index) => index === 0 ? { ...row, close: row.close + 1 } : row);
  let tamperError: string | null = null;
  try { tamperStore.append({ report: recovery.report, bars: tamperedBars, barMs: BAR_MS_1H }); } catch (thrown) { tamperError = thrown instanceof Error ? thrown.message : String(thrown); }
  const tamper = { rejected: tamperError, ledgerCreated: fs.existsSync(tamperPath) };

  const ledgerSummary = summarizeRecoveryLedger(readRecoveryLedger(mainPath));

  // ---- 18차 확정 11건 보존(원장을 배치에 연결한 상태) ----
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
    fetchCandles: futuresFetcher, maxEvents: MAX_EVENTS, ledger: createRecoveryLedgerStore({ path: batchLedgerPath }),
  });
  const firstOutcomes = await repo.listOutcomes(OWNER);
  const firstById = new Map(firstOutcomes.map((row) => [row.signalId, row.outcome]));
  const firstBytes = new Map(firstOutcomes.map((row) => [row.signalId, JSON.stringify(row)]));
  const second = await runScannerOutcomeBatchWithRecovery({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: nowIso,
    fetchCandles: futuresFetcher, maxEvents: MAX_EVENTS, ledger: createRecoveryLedgerStore({ path: batchLedgerPath }),
  });
  const secondOutcomes = await repo.listOutcomes(OWNER);
  const secondBytes = new Map(secondOutcomes.map((row) => [row.signalId, JSON.stringify(row)]));
  const batchLedgerRows = inspectRecoveryLedger(batchLedgerPath).rows;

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
    ledgerTotals: first.ledgerTotals,
    ledgerRecords: batchLedgerRows.length,
    ledgerSummary: summarizeRecoveryLedger(batchLedgerRows),
    rerunAtNewerEvaluation: {
      resolved: second.report.resolved, alreadyResolved: second.report.alreadyResolved,
      conflicts: second.report.conflicts, pending: second.report.pending,
      ledgerTotals: second.ledgerTotals,
      storedOutcomesUnchanged: [...firstBytes.keys()].filter((id) => secondBytes.get(id) === firstBytes.get(id)).length,
      storedOutcomeTotal: firstBytes.size,
    },
  };

  const checks = {
    atomicity: atomicity.injectedFailure !== null && atomicity.ledgerUnchanged && atomicity.tempFilesLeft === 0 && atomicity.retryInserted === true && atomicity.recordsAfterRetry === 2,
    concurrency: concurrent.filter((row) => row.inserted === true).length === 1
      && concurrent.filter((row) => row.inserted === false).length === 3
      && concurrentRows.length === 1
      && inspectRecoveryLedger(concurrentPath).duplicateKeys.length === 0,
    corruption: corruption.corruptLines.length === 1 && corruption.truncatedTail === true && corruption.filePreserved === true && corruption.readError !== null,
    restart: restart.ledgerBytesIdentical && restart.sameIdempotencyKey && restart.sameRecoveredBars && restart.noRefetch
      && restart.recordsAfterRestart === 1 && restart.duplicateKeys.length === 0,
    dataIntegrity: integrity.hashMismatch.length === 0 && integrity.sourceMissing.length === 0
      && integrity.matchedAgainstSource === integrity.ledgerBars && tamper.rejected !== null && tamper.ledgerCreated === false,
    identity: ledgerSummary.identityHolds
      && recovery.report.missingSlotsBefore === recovery.report.recoveredCount + recovery.report.residualCount + recovery.report.unresolvedCount,
    round18Preserved: [...round18Samples.keys()].every((id) => firstById.get(id) === round18Samples.get(id))
      && round18Preservation.rerunAtNewerEvaluation.storedOutcomesUnchanged === round18Preservation.rerunAtNewerEvaluation.storedOutcomeTotal,
  };

  const result = {
    probe: 'probe-signal-eval-recovery-ledger',
    round: 22,
    contract: 'P3-SIGNAL-EVAL-RECOVERY-LEDGER',
    readOnlyForApplication: true,
    writesPerformed: 0,
    tempLedgerWrites: {
      performed: true,
      location: 'os.tmpdir()/probe22-ledger-*',
      files: fs.readdirSync(tmpDir).filter((name) => !name.includes('.lock')),
      note: '검증용 원장은 temp 디렉터리에만 기록했다. 애플리케이션/운영 원장·DB·거래 경로에는 쓰지 않았다.',
    },
    ledgerVersion: RECOVERY_LEDGER_VERSION,
    realSource: {
      market: 'KR_STOCK', symbol: '005930', granularity: '1h', source: YAHOO_POST_BARS_SOURCE,
      calendarId: baseProvenance.calendarId, calendarVersion: baseProvenance.calendarVersion,
      calendarConfidence: baseProvenance.calendarConfidence,
      fetched: baseProvenance.fetched, accepted: baseProvenance.accepted,
      forcedDeliveryLoss: dropped.length !== realBars.length,
      missingSlotsPredicted: slots.slots.length,
      missingGaps: firstPass.missingGaps, sessionBreakGaps: firstPass.sessionBreakGaps, unverifiedGaps: firstPass.unverifiedGaps,
    },
    recovery: {
      missingSlotsBefore: recovery.report.missingSlotsBefore,
      recoveredCount: recovery.report.recoveredCount,
      residualCount: recovery.report.residualCount,
      unresolvedCount: recovery.report.unresolvedCount,
      slots: recovery.report.recovered.map((row) => ({ slotIso: row.slotIso, sourceTimestamp: row.sourceTimestamp, normalizedIso: row.normalizedIso })),
      idempotencyKey: recovery.report.idempotencyKey,
    },
    fiveChecks: { atomicity, concurrency: { ...concurrent }, corruption, restart, dataIntegrity: integrity, tamper, identityHolds: ledgerSummary.identityHolds },
    checks,
    round18Preservation,
    separateMetrics: {
      ledgerRecordCount: ledgerSummary.records,
      ledgerRecoveredBars: ledgerSummary.recoveredBars,
      ledgerResidualSlots: ledgerSummary.residualSlots,
      ledgerUnresolvedSlots: ledgerSummary.unresolvedSlots,
      outcomeResolved: round18Preservation.counts.resolved,
      note: '복구 원장 건수와 Outcome 확정 건수는 서로 다른 지표다(복구 ≠ 성과).',
    },
    notClaimed: ['승률', '수익성', '예측력', '전략 우위', '복구율 일반화'],
    limitations: [
      'MISSING 재현은 1차 응답 1봉 유실로 만들었다(원천 자체는 정상). 실제 운영에서 이런 유실 빈도는 이 probe로 알 수 없다.',
      'KR/US는 자연 스캐너 표본이 없다 — 신호 레벨은 원천 연결·복원 검증용 합성값이다(전략 성과 아님).',
      '원장은 파일 기반(JSONL)이며 스케줄러·API 라우트에 연결하지 않았다. 오프라인 계약만 검증했다.',
      '프로세스 재시작은 같은 호스트에서 child 프로세스를 새로 띄우는 방식으로 검증했다(전체 노드 재부팅·컨테이너 재배치 아님).',
      '15m Virgin Holdout(2026-09-01~2026-10-09) 창은 열지 않았다.',
    ],
  };
  fs.writeFileSync(`${REPO}/tools/app-audit/out/probe-signal-eval-recovery-ledger.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ checks, fiveChecks: result.fiveChecks, round18Preservation, separateMetrics: result.separateMetrics }, null, 2));
}

void main();
