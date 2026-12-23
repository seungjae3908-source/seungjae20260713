/**
 * P3-SIGNAL-EVAL-GRANULARITY-ISOLATION — 읽기 전용 probe (29차).
 *
 * 실제 Bitget 5m / 15m / 1h 캔들을 각각 정규화해, granularity가 다른 표본이
 * 한 덩어리로 합쳐지지 않는지 확인한다.
 *  1) 5m(300,000ms) / 15m(900,000ms) / 1h(3,600,000ms) 그룹이 각자의 슬롯·비율을 갖는다.
 *  2) 그룹을 합친 단일 ratio는 만들지 않는다(combinedRatio=null).
 *  3) 같은 signalId가 5m·1h에 모두 있어도 전역 독립 표본은 1건으로 센다(항등식).
 *  4) 모르는 라벨(7m)·barMs 불일치는 그룹을 추측하지 않고 INSUFFICIENT/UNVERIFIED로 남긴다.
 *  5) 18차 확정 11건 보존 + 저장 Outcome 바이트 불변.
 * 애플리케이션/DB/거래 경로 무접촉. 합성 봉·보간·look-ahead 없음.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createBitgetPostSignalCandleFetcher,
  createFourMarketPostSignalCandleFetcher,
  normalizePostSignalBars,
  type PostBarProvenance,
} from '../../../api-server/src/services/scanner-post-bars.service';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import { runScannerOutcomeBatchWithRecovery } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import { createRecoveryLedgerStore } from '../../../api-server/src/services/scanner-recovery-ledger.service';
import { persistSignalEvent, type PersistentSignalEvent, type PersistentSignalOutcome, type SignalPerformanceRepository } from '../../../api-server/src/services/signal-performance-persistence.service';
import { classifyGranularityIsolatedSample, granularityIsolationFromProvenance } from '../../../api-server/src/services/signal-granularity-isolation.service';

const REPO = '/root/seungjae20260713';
const ROUND18_PATH = `${REPO}/tools/app-audit/out/probe-signal-eval-post-bars.json`;
const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const OWNER = 'probe-owner-29';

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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchBars(granularity: string, barMs: number, lookbackMs: number) {
  const nowMs = Date.now();
  const rows = await createBitgetPostSignalCandleFetcher({})({
    symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity, limit: 200,
    fromMs: nowMs - lookbackMs, toMs: nowMs,
  });
  const closed = rows.filter((row) => (typeof row.timestamp === 'number' ? row.timestamp : Date.parse(String(row.timestamp))) + barMs <= nowMs);
  const floorMs = (typeof closed[0]!.timestamp === 'number' ? closed[0]!.timestamp as number : Date.parse(String(closed[0]!.timestamp))) - barMs;
  return { closed, floorMs, nowMs };
}

async function main() {
  const nowIso = new Date().toISOString();
  const lookback = 30 * 60 * 60_000;
  const m5 = await fetchBars('5m', 300_000, lookback);
  await sleep(200);
  const m15 = await fetchBars('15m', 900_000, lookback);
  await sleep(200);
  const h1 = await fetchBars('1h', 3_600_000, 10 * 24 * 60 * 60_000);
  if ([m5, m15, h1].some((set) => set.closed.length < 10)) throw new Error('PROBE_ABORT: not enough real bars');

  const normalize = (signalId: string, granularity: string, set: { closed: any[]; floorMs: number; nowMs: number }) => normalizePostSignalBars({
    signalId, symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity,
    source: 'bitget-public:history-candles',
    floorIso: new Date(set.floorMs).toISOString(), evaluatedAtIso: nowIso, observedAtIso: nowIso,
    bars: set.closed,
  });
  const p5 = normalize('probe29-5m', '5m', m5);
  const p15 = normalize('probe29-15m', '15m', m15);
  const p1h = normalize('probe29-1h', '1h', h1);
  const provenance: PostBarProvenance[] = [p5, p15, p1h];

  // 실제 3개 granularity의 provenance만으로 분리 집계.
  const fromProvenance = granularityIsolationFromProvenance(provenance, { minimumSampleSize: 30 });
  // 같은 signalId를 5m·1h에 중복 배치 + 모르는 라벨 + barMs 불일치를 더해 계약을 확인한다.
  const syntheticRows = [
    { signalId: 'probe29-shared', granularity: '5m', ...(p5.tradableBarRatio ?? {}) },
    { signalId: 'probe29-shared', granularity: '1h', ...(p1h.tradableBarRatio ?? {}) },
    { signalId: 'probe29-15m', granularity: '15m', ...(p15.tradableBarRatio ?? {}) },
    { signalId: 'probe29-unknown-label', granularity: '7m' },
    { signalId: 'probe29-bad-barms', granularity: '5m', barMs: 900_000 },
  ];
  const withDuplicates = classifyGranularityIsolatedSample({ outcomes: syntheticRows, minimumSampleSize: 1 });

  // 18차 확정 보존.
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
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'probe29-granularity-'));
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
    granularityIsolation: {
      groups: first.granularityIsolation.groups.map((group) => ({
        granularity: group.granularity, barMs: group.barMs, outcomes: group.independentOutcomes, samples: group.outcomeRecords,
      })),
      combinedRatio: first.granularityIsolation.combinedRatio,
      independentOutcomes: first.granularityIsolation.totals.independentOutcomes,
    },
    rerun: {
      conflicts: second.report.conflicts, pending: second.report.pending,
      storedOutcomesUnchanged: [...firstBytes.keys()].filter((id) => secondBytes.get(id) === firstBytes.get(id)).length,
      storedOutcomeTotal: firstBytes.size,
    },
  };

  const groupOf = (status: typeof fromProvenance, label: string) => status.groups.find((group) => group.granularity === label);
  const g5 = groupOf(fromProvenance, '5m');
  const g15 = groupOf(fromProvenance, '15m');
  const g1h = groupOf(fromProvenance, '1h');
  const checks = {
    groupsSeparated: !!g5 && !!g15 && !!g1h
      && g5.barMs === 300_000 && g15.barMs === 900_000 && g1h.barMs === 3_600_000,
    perGroupRatiosOwnDenominator: !!g5 && !!g15 && !!g1h
      && g5.ratio.denominatorSlotsTotal === p5.tradableBarRatio?.denominatorSlots
      && g15.ratio.denominatorSlotsTotal === p15.tradableBarRatio?.denominatorSlots
      && g1h.ratio.denominatorSlotsTotal === p1h.tradableBarRatio?.denominatorSlots,
    noCombinedRatio: fromProvenance.combinedRatio === null && fromProvenance.combinedRatioReason === 'MIXED_GRANULARITY_AGGREGATION_NOT_ALLOWED',
    crossDuplicateCountedOnce: withDuplicates.totals.independentOutcomes === 4
      && withDuplicates.crossGranularityDuplicateSignals === 1
      && withDuplicates.identity.holds,
    ambiguousGroupsFlagged: withDuplicates.groups.filter((group) => group.sampleIndependence === 'CROSS_GRANULARITY_AMBIGUOUS')
      .map((group) => group.granularity).sort().join(',') === '1h,5m',
    unknownLabelUnassigned: withDuplicates.unassigned.outcomeRecords === 1 && withDuplicates.unassigned.reason === 'GRANULARITY_UNKNOWN_OR_MISSING',
    barMsMismatchFlagged: (groupOf(withDuplicates, '5m')?.barMsMismatches ?? 0) === 1,
    descriptiveOnly: fromProvenance.meaning === 'GRANULARITY_ISOLATED_DESCRIPTIVE_ONLY'
      && fromProvenance.notJudged.includes('PROFITABILITY') && fromProvenance.combinedRatio === null,
    // 확정 결과가 하나라도 바뀌면 실패. 원천 가용성으로 재조회가 안 된 건은 notReplayed로 정직하게 남긴다(23차 F3).
    round18Preserved: round18Preservation.mismatched === 0
      && round18Preservation.matched + round18Preservation.notReplayed.length === round18Samples.size
      && round18Preservation.rerun.storedOutcomesUnchanged === round18Preservation.rerun.storedOutcomeTotal,
  };

  const output = {
    generatedAtIso: nowIso,
    source: {
      symbol: 'MEMEUSDT',
      bars: { '5m': m5.closed.length, '15m': m15.closed.length, '1h': h1.closed.length },
      provenanceRatios: provenance.map((row) => ({
        signalId: row.signalId, granularity: row.granularity, accepted: row.accepted,
        denominator: row.tradableBarRatio?.denominatorSlots, ratio: row.tradableBarRatio?.ratio,
        positive: row.tradableBarRatio?.positive, zero: row.tradableBarRatio?.zero,
      })),
    },
    groups: fromProvenance.groups.map((group) => ({
      granularity: group.granularity, barMs: group.barMs,
      independentOutcomes: group.independentOutcomes, outcomeRecords: group.outcomeRecords,
      denominatorSlotsTotal: group.ratio.denominatorSlotsTotal, withRatio: group.ratio.withRatio,
      nullReasons: group.ratio.nullReasons, ratioDistribution: group.ratioDistribution,
      sampleIndependence: group.sampleIndependence, dataEvidence: group.dataEvidence, verdict: group.verdict,
    })),
    combinedRatio: fromProvenance.combinedRatio,
    combinedRatioReason: fromProvenance.combinedRatioReason,
    totals: fromProvenance.totals,
    identity: fromProvenance.identity,
    duplicateProbe: {
      totals: withDuplicates.totals,
      identity: withDuplicates.identity,
      crossGranularityDuplicateSignals: withDuplicates.crossGranularityDuplicateSignals,
      crossGranularityDuplicateRecords: withDuplicates.crossGranularityDuplicateRecords,
      unassigned: withDuplicates.unassigned,
      groups: withDuplicates.groups.map((group) => ({
        granularity: group.granularity, barMsMismatches: group.barMsMismatches,
        sampleIndependence: group.sampleIndependence, verdict: group.verdict,
      })),
    },
    round18Preservation,
    checks,
  };
  const outPath = `${REPO}/tools/app-audit/out/probe-signal-eval-granularity-isolation.json`;
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ outPath, checks, groups: output.groups, totals: output.totals, identity: output.identity, round18: { matched: round18Preservation.matched, mismatched: round18Preservation.mismatched } }, null, 2));
}

void main().catch((error) => { console.error(error); process.exit(1); });
