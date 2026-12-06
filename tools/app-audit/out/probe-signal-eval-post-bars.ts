/**
 * P3-SIGNAL-EVAL-POST-BARS-SOURCE — 읽기 전용 원천 연결 probe.
 *
 * 실제 공개 캔들(Bitget history-candles, USDT-FUTURES)을 조회해 사후 Outcome 배치를 실행한다.
 * 애플리케이션 원장/파일에는 쓰지 않는다(메모리 저장소만). 봉 합성·보간 없음.
 */
import { readFileSync } from 'node:fs';
import {
  BITGET_POST_BARS_SOURCE,
  POST_BARS_LIMITS,
  createBitgetPostSignalCandleFetcher,
  runScannerOutcomeBatchFromSource,
} from '../../../api-server/src/services/scanner-post-bars.service';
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

async function main() {
  const history = readJsonl(HISTORY_PATH).filter((row) => Array.isArray(row.candidates));
  const latest = JSON.parse(readFileSync(SCAN_PATH, 'utf8'));
  const ownerId = 'probe-owner';

  // 최신 스캔(가장 최근 확정봉) + 직전 사이클 이벤트를 함께 평가한다.
  const plans: PersistentSignalEvent[] = [];
  for (const cycle of history.slice(-40)) {
    try {
      const planned = planScannerSignalEvents({
        scan: cycle, ownerId, createdAtIso: String(cycle.scannedAt), researchCodeSha: RESEARCH_SHA,
      });
      plans.push(...planned.events);
    } catch { /* 계획 단계 거부는 이 probe의 관심사가 아니다 */ }
  }
  try {
    const current = planScannerSignalEvents({
      scan: latest, ownerId, createdAtIso: String(latest.scannedAt), researchCodeSha: RESEARCH_SHA,
    });
    plans.push(...current.events);
  } catch { /* noop */ }

  const seen = new Set<string>();
  const events: PersistentSignalEvent[] = [];
  for (const event of plans) { if (seen.has(event.signalId)) continue; seen.add(event.signalId); events.push(event); }

  const repo = new MemoryRepository();
  for (const event of events) await persistSignalEvent(repo, event);

  const evaluatedAtIso = new Date().toISOString();
  const fetchCandles = createBitgetPostSignalCandleFetcher({});
  const source = await runScannerOutcomeBatchFromSource({
    repository: repo, ownerId, events, evaluatedAtIso,
    fetchCandles, maxEvents: MAX_EVENTS, maxBarsPerEvent: POST_BARS_LIMITS.maxBarsPerEvent,
  });

  const provenanceTotals = source.provenance.reduce((acc, row) => {
    acc.fetched += row.fetched;
    acc.accepted += row.accepted;
    acc.droppedPreCutoff += row.droppedPreCutoff;
    acc.droppedUnclosed += row.droppedUnclosed;
    acc.droppedInvalid += row.droppedInvalid;
    acc.duplicatesCollapsed += row.duplicatesCollapsed;
    acc.duplicateConflicts += row.duplicateConflicts;
    acc.reordered += row.reordered;
    if (row.fetchFailed) acc.fetchFailed += 1;
    if (row.skippedReason) acc.skipped[row.skippedReason] = (acc.skipped[row.skippedReason] ?? 0) + 1;
    return acc;
  }, { fetched: 0, accepted: 0, droppedPreCutoff: 0, droppedUnclosed: 0, droppedInvalid: 0, duplicatesCollapsed: 0, duplicateConflicts: 0, reordered: 0, fetchFailed: 0, skipped: {} } as any);

  const outcomes = await repo.listOutcomes(ownerId);
  const result = {
    probe: 'probe-signal-eval-post-bars',
    round: 18,
    contract: 'P3-SIGNAL-EVAL-POST-BARS-SOURCE',
    readOnly: true,
    writesPerformed: 0,
    source: {
      label: BITGET_POST_BARS_SOURCE,
      endpoint: 'GET /api/v2/mix/market/history-candles?productType=USDT-FUTURES',
      limits: POST_BARS_LIMITS,
    },
    scope: {
      evaluatedAtIso,
      candidateEvents: events.length,
      requestedEvents: Math.min(events.length, MAX_EVENTS),
      truncatedEvents: source.truncatedEvents,
    },
    candles: {
      fetched: provenanceTotals.fetched,
      accepted: provenanceTotals.accepted,
      droppedPreCutoff: provenanceTotals.droppedPreCutoff,
      droppedUnclosed: provenanceTotals.droppedUnclosed,
      droppedInvalid: provenanceTotals.droppedInvalid,
      duplicatesCollapsed: provenanceTotals.duplicatesCollapsed,
      duplicateConflicts: provenanceTotals.duplicateConflicts,
      reordered: provenanceTotals.reordered,
      fetchFailed: provenanceTotals.fetchFailed,
      skippedReasons: provenanceTotals.skipped,
      completeThrough: source.provenance.map((row) => row.completeThroughIso).filter(Boolean).sort().at(-1) ?? null,
    },
    batch: {
      inputEvents: source.report.inputEvents,
      uniqueEvents: source.report.uniqueEvents,
      duplicateEvents: source.report.duplicateEvents,
      duplicateConflicts: source.report.duplicateConflicts,
      resolved: source.report.resolved,
      alreadyResolved: source.report.alreadyResolved,
      pending: source.report.pending,
      missing: source.report.missing,
      conflicts: source.report.conflicts,
      errors: source.report.errors,
      accountedEvents: source.report.accountedEvents,
      accountingIdentityHolds: source.report.accountingIdentityHolds,
      statusCounts: source.report.items.reduce((acc, item) => { acc[item.status] = (acc[item.status] ?? 0) + 1; return acc; }, {} as Record<string, number>),
      sourceFailures: source.sourceFailures,
      skippedOutsideLookback: source.skippedOutsideLookback,
    },
    resolvedSamples: outcomes.map((row) => ({
      signalId: row.signalId,
      outcome: row.outcome,
      targetBeforeStop: row.targetBeforeStop,
      mfePercent: row.mfePercent,
      maePercent: row.maePercent,
      grossPnl: row.grossPnl,
      totalCost: row.totalCost,
      netPnl: row.netPnl,
      netReturnPercent: row.netReturnPercent,
      resolutionSource: row.resolutionSource,
    })),
    notClaimed: ['승률', '수익성', '예측력', '전략 우위'],
    note: '캔들 확보 ≠ 평가 가능 ≠ Outcome 확정 ≠ 수익성. 확정 표본이 소수라 성과를 주장하지 않는다.',
  };
  console.log(JSON.stringify(result, null, 2));
}

void main();
