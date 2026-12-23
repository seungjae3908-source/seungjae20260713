/**
 * P3-SIGNAL-EVAL-RATIO-AWARE-SAMPLE-STATUS — 읽기 전용 probe (27차).
 *
 * 실제 18차 replay 표본으로 확인한다.
 *  1) 데이터 근거(ratio) · 독립 Outcome 수 · 통계적 충분성을 분리해 표본 상태를 낸다.
 *  2) 중복 Outcome 레코드는 독립 표본으로 세지 않는다.
 *  3) ratio=null 사유는 정상 표본이 아니라 INSUFFICIENT_DATA_EVIDENCE로 남는다.
 *  4) 비율 크기(0.05든 1.0이든)로 정상/불량을 판정하지 않는다(임의 임계값 금지).
 *  5) 18차 확정 11건 보존 + 저장 Outcome 바이트 불변.
 * 애플리케이션/DB/거래 경로 무접촉. 봉 합성·보간·look-ahead 없음.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createFourMarketPostSignalCandleFetcher, ratioDiagnosticsOf, tradableBarRatioOf } from '../../../api-server/src/services/scanner-post-bars.service';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import { runScannerOutcomeBatchWithRecovery } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import { createRecoveryLedgerStore } from '../../../api-server/src/services/scanner-recovery-ledger.service';
import { classifyRatioAwareSample, type RatioEvidenceEntry } from '../../../api-server/src/services/signal-ratio-aware-sample.service';
import { buildSignalPerformanceReadModel, persistSignalEvent, type PersistentSignalEvent, type PersistentSignalOutcome, type SignalPerformanceRepository } from '../../../api-server/src/services/signal-performance-persistence.service';

const REPO = '/root/seungjae20260713';
const ROUND18_PATH = `${REPO}/tools/app-audit/out/probe-signal-eval-post-bars.json`;
const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const OWNER = 'probe-owner-27';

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

async function main() {
  const nowIso = new Date().toISOString();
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
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'probe27-sample-'));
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

  const evidenceBySignalId: Record<string, RatioEvidenceEntry> = {};
  for (const row of first.provenance) {
    if (evidenceBySignalId[row.signalId]) continue;
    const ratio = row.tradableBarRatio;
    evidenceBySignalId[row.signalId] = ratio
      ? { ratio: ratio.ratio, unavailableReason: ratio.unavailableReason, denominatorSlots: ratio.denominatorSlots }
      : { ratio: null, unavailableReason: 'NO_RATIO_PROVENANCE', denominatorSlots: null };
  }
  const status = classifyRatioAwareSample({ outcomes: firstOutcomes.map((row) => ({ signalId: row.signalId })), evidenceBySignalId, minimumSampleSize: 30 });
  const duplicated = classifyRatioAwareSample({ outcomes: [...firstOutcomes, ...firstOutcomes, ...firstOutcomes, ...firstOutcomes], evidenceBySignalId, minimumSampleSize: 30 });
  const noEvidence = classifyRatioAwareSample({ outcomes: firstOutcomes.map((row) => ({ signalId: row.signalId })), minimumSampleSize: 30 });
  const nullReasonStatus = classifyRatioAwareSample({
    outcomes: [{ signalId: 'x1' }, { signalId: 'x2' }],
    evidenceBySignalId: { x1: { ratio: 0.9 }, x2: { ratio: null, unavailableReason: 'EVALUATION_WINDOW_TOO_WIDE' } },
    minimumSampleSize: 2,
  });
  const lowRatioStatus = classifyRatioAwareSample({
    outcomes: [{ signalId: 'l1' }, { signalId: 'l2' }],
    evidenceBySignalId: { l1: { ratio: 0.05 }, l2: { ratio: 0.01 } },
    minimumSampleSize: 2,
  });
  const tooWideProbe = tradableBarRatioOf({
    expectedSlotStarts: Array.from({ length: 50 }, (_, index) => index * 900_000),
    observed: [{ ms: 0, volumeState: 'POSITIVE' }],
    maxSlots: 10,
  });
  const diagnostics = ratioDiagnosticsOf(first.provenance);
  const readModel = await buildSignalPerformanceReadModel(repo, OWNER, { source: 'SHADOW', minimumSampleSize: 30, ratioEvidence: evidenceBySignalId });

  const round18Preservation = {
    recordedResolved: round18.batch.resolved,
    replayResolved: first.report.resolved,
    matched: [...round18Samples.entries()].filter(([id, outcome]) => firstById.get(id) === outcome).length,
    mismatched: [...round18Samples.entries()].filter(([id, outcome]) => firstById.has(id) && firstById.get(id) !== outcome).length,
    notReplayed: [...round18Samples.keys()].filter((id) => !firstById.has(id)),
    accountingIdentityHolds: first.report.accountingIdentityHolds,
    counts: { resolved: first.report.resolved, pending: first.report.pending, missing: first.report.missing, conflicts: first.report.conflicts, errors: first.report.errors },
    rerun: {
      conflicts: second.report.conflicts, pending: second.report.pending,
      storedOutcomesUnchanged: [...firstBytes.keys()].filter((id) => secondBytes.get(id) === firstBytes.get(id)).length,
      storedOutcomeTotal: firstBytes.size,
    },
  };

  const checks = {
    axesSeparated: status.dataEvidence === 'COMPLETE' ? status.statisticalSufficiency === 'INSUFFICIENT_SAMPLE' && status.verdict === 'INSUFFICIENT_SAMPLE' : status.verdict !== 'READY_FOR_REVIEW',
    duplicatesNotIndependent: duplicated.independentOutcomes === status.independentOutcomes && duplicated.duplicateOutcomeRecords === status.outcomeRecords * 3,
    noEvidenceIsUnverified: noEvidence.verdict === 'UNVERIFIED' && noEvidence.ratioDistribution === null,
    nullRatioReasonSeparated: nullReasonStatus.verdict === 'INSUFFICIENT_DATA_EVIDENCE' && nullReasonStatus.ratioCoverage.nullReasons.EVALUATION_WINDOW_TOO_WIDE === 1,
    tooWideIsNull: tooWideProbe.ratio === null && tooWideProbe.unavailableReason === 'EVALUATION_WINDOW_TOO_WIDE',
    lowRatioNotRejected: lowRatioStatus.verdict === 'READY_FOR_REVIEW',
    readModelExposes: readModel.ratioAwareSample.verdict === status.verdict && readModel.ratioAwareSample.independentOutcomes === status.independentOutcomes,
    diagnosticsUnique: diagnostics.uniqueSignals === new Set(first.provenance.map((row) => row.signalId)).size,
    round18Preserved: [...round18Samples.keys()].every((id) => firstById.get(id) === round18Samples.get(id))
      && round18Preservation.rerun.storedOutcomesUnchanged === round18Preservation.rerun.storedOutcomeTotal,
  };

  const output = {
    generatedAtIso: nowIso,
    sample: { events: futures.length, outcomes: firstOutcomes.length, provenanceRows: first.provenance.length, uniqueSignals: diagnostics.uniqueSignals },
    status,
    duplicated: { records: duplicated.outcomeRecords, independent: duplicated.independentOutcomes, duplicates: duplicated.duplicateOutcomeRecords, verdict: duplicated.verdict },
    noEvidence: { verdict: noEvidence.verdict, dataEvidence: noEvidence.dataEvidence },
    nullReason: { verdict: nullReasonStatus.verdict, reasons: nullReasonStatus.ratioCoverage.nullReasons },
    lowRatio: { verdict: lowRatioStatus.verdict, distribution: lowRatioStatus.ratioDistribution },
    tooWide: { ratio: tooWideProbe.ratio, reason: tooWideProbe.unavailableReason, denominator: tooWideProbe.denominatorSlots },
    diagnostics,
    readModel: { evidenceState: readModel.evidenceState, ratioAwareSample: readModel.ratioAwareSample },
    round18Preservation,
    checks,
  };
  const outPath = `${REPO}/tools/app-audit/out/probe-signal-eval-ratio-aware-sample-status.json`;
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ outPath, checks, status: { verdict: status.verdict, dataEvidence: status.dataEvidence, sufficiency: status.statisticalSufficiency, independent: status.independentOutcomes, records: status.outcomeRecords, distribution: status.ratioDistribution }, round18: { matched: round18Preservation.matched, mismatched: round18Preservation.mismatched } }, null, 2));
}

void main().catch((error) => { console.error(error); process.exit(1); });
