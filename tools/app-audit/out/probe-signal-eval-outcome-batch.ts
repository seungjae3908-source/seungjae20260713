/**
 * P3-SIGNAL-EVAL-OUTCOME-BATCH — 읽기 전용 배치 재집계 probe.
 *
 * 실제 산출물(/root/signals_history.jsonl, /root/futures_scan_latest.json)만 읽는다.
 * 저장은 프로세스 메모리(MemoryRepository)에서만 일어나며 애플리케이션 원장/파일에는 쓰지 않는다.
 * 사후 봉 OHLC는 이 오프라인 산출물에 없으므로 만들어 넣지 않는다 → 실제 데이터는 PENDING으로 남는다.
 * 합성 봉은 계약(멱등·충돌·항등식) 시연에만 쓰고 결과에 SYNTHETIC으로 표시한다.
 */
import { readFileSync } from 'node:fs';
import { runScannerOutcomeBatch } from '../../../api-server/src/services/scanner-signal-outcome-batch.service';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import {
  persistSignalEvent,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from '../../../api-server/src/services/signal-performance-persistence.service';

const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';

class MemoryRepository implements SignalPerformanceRepository {
  signals = new Map<string, PersistentSignalEvent>();
  outcomes = new Map<string, PersistentSignalOutcome>();
  async getSignal(owner: string, id: string) { return this.signals.get(`${owner}:${id}`) ?? null; }
  async insertSignal(value: PersistentSignalEvent) { this.signals.set(`${value.ownerId}:${value.signalId}`, value); }
  async getOutcome(owner: string, id: string) { return this.outcomes.get(`${owner}:${id}`) ?? null; }
  async insertOutcome(value: PersistentSignalOutcome) { this.outcomes.set(`${value.ownerId}:${value.outcomeId}`, value); }
  async listSignals(owner: string) { return [...this.signals.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
  async listOutcomes(owner: string) { return [...this.outcomes.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
}

function readJsonl(path: string): any[] {
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

async function main() {
  const history = readJsonl(HISTORY_PATH).filter((row) => Array.isArray(row.candidates));
  const latest = JSON.parse(readFileSync(SCAN_PATH, 'utf8'));

  const instances: PersistentSignalEvent[] = [];
  let planErrors = 0;
  const skipped: Record<string, number> = {};
  for (const cycle of history) {
    try {
      const planned = planScannerSignalEvents({
        scan: cycle, ownerId: 'probe-owner', createdAtIso: String(cycle.scannedAt), researchCodeSha: RESEARCH_SHA,
      });
      instances.push(...planned.events);
      for (const row of planned.skipped) for (const reason of row.missing) skipped[reason] = (skipped[reason] ?? 0) + 1;
    } catch { planErrors += 1; }
  }

  const lastMs = Math.max(...history.map((row) => Date.parse(row.scannedAt)));
  const evaluatedAtIso = new Date(lastMs + 3_600_000).toISOString();

  // 1) 실제 데이터 + 실제 사후 봉 없음 → 확정하지 않는다(임의 봉 생성 금지).
  const realReport = await runScannerOutcomeBatch({
    repository: new MemoryRepository(), ownerId: 'probe-owner', events: instances,
    barsFor: () => [], evaluatedAtIso,
  });

  const codes: Record<string, number> = {};
  for (const item of realReport.items) { const key = item.code ?? item.status; codes[key] = (codes[key] ?? 0) + 1; }

  // 2) 계약 시연(합성 봉, 메모리 저장소) — 멱등/충돌/항등식.
  const syntheticRepo = new MemoryRepository();
  const latestPlan = planScannerSignalEvents({
    scan: latest, ownerId: 'probe-owner', createdAtIso: new Date(Date.now()).toISOString(), researchCodeSha: RESEARCH_SHA,
  });
  for (const event of latestPlan.events) await persistSignalEvent(syntheticRepo, event);
  const floors = latestPlan.events.map((event) => Math.max(Date.parse(event.snapshot.timestamp), Date.parse(event.snapshot.dataTimestamp)));
  const floor = floors.length ? Math.max(...floors) : 0;
  const syntheticEvaluatedAt = new Date(floor + 2 * 15 * 60_000).toISOString();
  const barsFor = (event: PersistentSignalEvent) => {
    const start = Math.max(Date.parse(event.snapshot.timestamp), Date.parse(event.snapshot.dataTimestamp)) + 15 * 60_000;
    const entry = Number(event.snapshot.entryPrice);
    const target = Number(event.snapshot.target1);
    const stop = Number(event.snapshot.stopLoss);
    // 가격 스케일과 무관하게 유효한 봉이 되도록 비율 오프셋을 쓴다(절대 +1은 소액 가격을 음수로 만든다).
    return [
      { timestamp: new Date(start).toISOString(), high: Math.max(target, entry) * 1.01, low: Math.min(stop, entry) * 0.99, close: entry },
    ];
  };
  const run1 = await runScannerOutcomeBatch({ repository: syntheticRepo, ownerId: 'probe-owner', events: latestPlan.events, barsFor, evaluatedAtIso: syntheticEvaluatedAt });
  const run2 = await runScannerOutcomeBatch({ repository: syntheticRepo, ownerId: 'probe-owner', events: latestPlan.events, barsFor, evaluatedAtIso: syntheticEvaluatedAt });
  // 같은 signalId를 createdAt만 바꿔 한 번 더 넣는다 → 접지 않고 DUPLICATE_EVENT_DIFFERS로 보고해야 한다.
  const first = latestPlan.events[0]!;
  const drifted = { ...first, createdAt: new Date(Date.parse(first.createdAt) + 60_000).toISOString() };
  const run3 = await runScannerOutcomeBatch({
    repository: syntheticRepo, ownerId: 'probe-owner', events: [first, drifted], barsFor, evaluatedAtIso: syntheticEvaluatedAt,
  });
  const stored = await syntheticRepo.listOutcomes('probe-owner');

  const result = {
    probe: 'probe-signal-eval-outcome-batch',
    round: 16,
    contract: 'P3-SIGNAL-EVAL-OUTCOME-BATCH',
    readOnly: true,
    writesPerformed: 0,
    generatedFrom: { historyPath: HISTORY_PATH, scanPath: SCAN_PATH },
    realData: {
      historyCycles: history.length,
      plannedEventInstances: instances.length,
      uniqueSignalIds: new Set(instances.map((event) => event.signalId)).size,
      collapsedDuplicateInstances: instances.length - new Set(instances.map((event) => event.signalId)).size,
      skippedReasonCounts: skipped,
      planErrors,
      evaluatedAtIso,
      postSignalBarsAvailable: 0,
      batch: {
        inputEvents: realReport.inputEvents,
        uniqueEvents: realReport.uniqueEvents,
        duplicateEvents: realReport.duplicateEvents,
        duplicateConflicts: realReport.duplicateConflicts,
        resolved: realReport.resolved,
        alreadyResolved: realReport.alreadyResolved,
        pending: realReport.pending,
        missing: realReport.missing,
        conflicts: realReport.conflicts,
        errors: realReport.errors,
        accountedEvents: realReport.accountedEvents,
        accountingIdentityHolds: realReport.accountingIdentityHolds,
        statusOrCodeCounts: codes,
      },
      note: '실제 이력에는 사후 OHLC가 없으므로 봉을 합성하지 않았다 → 확정 0건, 전부 PENDING(NO_POST_SIGNAL_BARS). 같은 signalId의 재게시는 createdAt 차이로 DUPLICATE_EVENT_DIFFERS 충돌로 드러난다.',
    },
    syntheticContractDemo: {
      label: 'SYNTHETIC_BARS_MEMORY_ONLY',
      latestScanCandidates: latestPlan.events.length,
      run1: { inputEvents: run1.inputEvents, resolved: run1.resolved, alreadyResolved: run1.alreadyResolved, conflicts: run1.conflicts, accountingIdentityHolds: run1.accountingIdentityHolds },
      run2: { resolved: run2.resolved, alreadyResolved: run2.alreadyResolved, outcomesInMemory: stored.length },
      run3DriftedDuplicate: {
        inputEvents: run3.inputEvents,
        uniqueEvents: run3.uniqueEvents,
        duplicateEvents: run3.duplicateEvents,
        duplicateConflicts: run3.duplicateConflicts,
        conflicts: run3.conflicts,
        alreadyResolved: run3.alreadyResolved,
        accountingIdentityHolds: run3.accountingIdentityHolds,
        codes: [...new Set(run3.items.map((item) => item.code))],
      },
      storedOutcomeFields: stored[0] ? {
        outcome: stored[0].outcome,
        targetBeforeStop: stored[0].targetBeforeStop,
        grossPnl: stored[0].grossPnl,
        totalCost: stored[0].totalCost,
        netPnl: stored[0].netPnl,
        netReturnPercent: stored[0].netReturnPercent,
        outcomeIdPrefix: stored[0].outcomeId,
      } : null,
      profitabilityClaimed: run2.profitabilityClaimed,
      executionAuthority: run2.executionAuthority,
    },
    notClaimed: ['승률', '수익성', '전략 우위', '실거래 성과'],
  };
  console.log(JSON.stringify(result, null, 2));
}

void main();
