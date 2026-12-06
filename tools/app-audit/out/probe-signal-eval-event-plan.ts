/**
 * P3-SIGNAL-EVAL-EVENT-PRODUCER — 읽기 전용 계획/멱등 probe.
 *
 * 실제 스캐너 이력과 산출물을 새 이벤트 생산자에 통과시켜
 *  - 이벤트화되는 표본 / 결측으로 건너뛴 표본 수
 *  - 결정론적 signalId 로 재실행해도 중복이 생기지 않는지(메모리 저장소)
 *  - 사후 확정이 조기 생성되지 않는지(확정 봉 이전 평가 거부)
 * 를 확인한다. 디스크에 아무것도 쓰지 않는다.
 *
 * 실행: npx --no-install tsx tools/app-audit/out/probe-signal-eval-event-plan.ts
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  buildScannerSignalOutcome,
  planScannerSignalEvents,
  type ScannerSignalEventPlan,
} from '../../../api-server/src/services/scanner-natural-signal.service';
import {
  persistSignalEvent,
  persistSignalOutcome,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from '../../../api-server/src/services/signal-performance-persistence.service';

const SCAN_PATH = '/root/futures_scan_latest.json';
const HISTORY_PATH = '/root/signals_history.jsonl';
const CODE_PATH = '/root/futures_signal_scanner.mjs';
const CODE_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';

class MemoryRepository implements SignalPerformanceRepository {
  private signals = new Map<string, PersistentSignalEvent>();
  private outcomes = new Map<string, PersistentSignalOutcome>();
  async getSignal(owner: string, id: string) { return this.signals.get(`${owner}:${id}`) ?? null; }
  async insertSignal(value: PersistentSignalEvent) { this.signals.set(`${value.ownerId}:${value.signalId}`, value); }
  async getOutcome(owner: string, id: string) { return this.outcomes.get(`${owner}:${id}`) ?? null; }
  async insertOutcome(value: PersistentSignalOutcome) { this.outcomes.set(`${value.ownerId}:${value.outcomeId}`, value); }
  async listSignals(owner: string) { return [...this.signals.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
  async listOutcomes(owner: string) { return [...this.outcomes.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
}

function readJson(path: string): any { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } }
function readJsonl(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

const scan = readJson(SCAN_PATH);
const history = readJsonl(HISTORY_PATH).filter((row) => Array.isArray(row.candidates));

function planOf(cycle: any): ScannerSignalEventPlan | { error: string } {
  try {
    return planScannerSignalEvents({
      scan: cycle,
      ownerId: 'audit',
      createdAtIso: String(cycle.scannedAt),
      researchCodeSha: CODE_SHA,
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function main() {
// 1) 이력 전체 계획 (읽기 전용)
const skippedReasons: Record<string, number> = {};
const seenIds = new Set<string>();
let plannedEvents = 0;
let duplicateIds = 0;
let planErrors = 0;
const errorCodes: Record<string, number> = {};
for (const cycle of history) {
  const planned = planOf(cycle);
  if ('error' in planned) { planErrors += 1; errorCodes[planned.error] = (errorCodes[planned.error] ?? 0) + 1; continue; }
  for (const event of planned.events) {
    plannedEvents += 1;
    if (seenIds.has(event.signalId)) duplicateIds += 1;
    seenIds.add(event.signalId);
  }
  for (const skip of planned.skipped) {
    for (const reason of skip.missing) skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
  }
}

// 2) 현재 산출물로 멱등성 확인 (메모리 저장소, 디스크 쓰기 없음)
const repo = new MemoryRepository();
let inserted = 0;
let unchanged = 0;
let currentPlan: ScannerSignalEventPlan | { error: string } | null = null;
if (scan) {
  currentPlan = planOf(scan);
  if (!('error' in currentPlan)) {
    for (const event of currentPlan.events) {
      if ((await persistSignalEvent(repo, event)).inserted) inserted += 1; else unchanged += 1;
      if ((await persistSignalEvent(repo, event)).inserted) inserted += 1; else unchanged += 1;
    }
  }
}

// 3) 사후 확정 거부 확인 (확정 봉 이전 시각)
let premature = 'NOT_CHECKED';
let outcomeCreated = 0;
if (currentPlan && !('error' in currentPlan) && currentPlan.events.length > 0) {
  const event = currentPlan.events[0]!;
  const floor = Math.max(Date.parse(event.snapshot.timestamp), Date.parse(event.snapshot.dataTimestamp));
  try {
    buildScannerSignalOutcome({
      event, ownerId: 'audit',
      evaluatedAtIso: new Date(floor + 60_000).toISOString(),
      bars: [],
    });
    premature = 'CREATED_WITHOUT_WAIT';
  } catch (error) {
    premature = error instanceof Error ? error.message : String(error);
  }
  try {
    const outcome = buildScannerSignalOutcome({
      event, ownerId: 'audit',
      evaluatedAtIso: new Date(floor + 3_600_000).toISOString(),
      bars: [{ timestamp: new Date(floor + 900_000).toISOString(), high: event.snapshot.target1 ?? event.snapshot.entryPrice, low: event.snapshot.stopLoss ?? event.snapshot.entryPrice, close: event.snapshot.entryPrice }],
    });
    await persistSignalOutcome(repo, outcome);
    outcomeCreated = 1;
  } catch {
    outcomeCreated = 0;
  }
}

console.log(JSON.stringify({
  probe: 'P3-SIGNAL-EVAL-EVENT-PRODUCER',
  generatedAtIso: new Date().toISOString(),
  readOnly: true,
  writesPerformed: 0,
  sources: {
    scan: { path: SCAN_PATH, exists: existsSync(SCAN_PATH), scannedAt: scan?.scannedAt ?? null, candidates: (scan?.candidates ?? []).length },
    history: { path: HISTORY_PATH, cycles: history.length },
    scannerCode: { path: CODE_PATH, exists: existsSync(CODE_PATH), sha256: CODE_SHA },
  },
  historyPlan: {
    plannedEvents,
    uniqueSignalIds: seenIds.size,
    duplicateIds,
    skippedReasons,
    planErrors,
    errorCodes,
  },
  currentScan: currentPlan == null ? null : ('error' in currentPlan ? { error: currentPlan.error } : {
    plannedEvents: currentPlan.events.length,
    skipped: currentPlan.skipped,
    events: currentPlan.events.map((event) => ({
      signalId: event.signalId,
      symbol: event.snapshot.symbol,
      direction: event.snapshot.direction,
      entry: event.snapshot.entryPrice,
      stop: event.snapshot.stopLoss,
      target: event.snapshot.target1,
      signalTimestamp: event.snapshot.timestamp,
      dataTimestamp: event.snapshot.dataTimestamp,
      featureCutoff: event.featureCutoffTimestamp,
      horizon: event.snapshot.strategyHorizon,
      regime: event.snapshot.marketRegime,
      executionAuthority: event.executionAuthority,
    })),
  }),
  idempotency: { inserted, unchanged, note: '같은 이벤트를 두 번 기록하면 두 번째는 inserted=false(중복 없음)' },
  outcomeGuard: { premature, outcomeCreated },
  notes: [
    '메모리 저장소만 사용했고 어떤 원장/파일도 쓰지 않았다.',
    'Outcome은 확정 봉 이후 평가에서만 생성되며, 비용/수량 모델이 없으므로 netPnl·netReturnPercent는 null이다.',
    'KR/US/SPOT 피드는 보호 대상 검색기 생산이므로 이 생산자 경로에 아직 연결되지 않았다(MISSING 유지).',
  ],
  executionAuthority: 'NONE',
}, null, 2));
}

void main();
