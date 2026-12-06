/**
 * P3-SIGNAL-EVAL-WIDE-WINDOW-SLOT-COUNTING — 읽기 전용 probe (28차).
 *
 * 실제 Bitget 캔들 시각을 기준으로 경계·메모리 보호·시장별 격자를 확인한다.
 *  1) 1,999 / 2,000 슬롯은 정상, 2,001 슬롯은 ratio=null(EVALUATION_WINDOW_TOO_WIDE)이되 수치는 보존.
 *  2) 0 슬롯은 NO_EXPECTED_SLOTS.
 *  3) 1년 창(35,040 슬롯)은 배열 생성 없이 산술로 계수(시간 측정).
 *  4) 주식 세션 달력은 야간을 결측으로 세지 않고, 400일 초과는 CALENDAR_WINDOW_TOO_WIDE(분모 null).
 *  5) 실제 80봉을 30일 광폭 창에 넣어도 관측 분류는 보존되고 ratio만 null.
 *  6) 18차 확정 11건 보존 + 저장 Outcome 바이트 불변.
 * 애플리케이션/DB/거래 경로 무접촉. 합성 봉·보간·look-ahead 없음.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  calendarSlotSchedule,
  continuousSlotSchedule,
  createBitgetPostSignalCandleFetcher,
  createFourMarketPostSignalCandleFetcher,
  normalizePostSignalBars,
  tradableBarRatioFromSchedule,
} from '../../../api-server/src/services/scanner-post-bars.service';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import { runScannerOutcomeBatchWithRecovery } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import { createRecoveryLedgerStore } from '../../../api-server/src/services/scanner-recovery-ledger.service';
import { persistSignalEvent, type PersistentSignalEvent, type PersistentSignalOutcome, type SignalPerformanceRepository } from '../../../api-server/src/services/signal-performance-persistence.service';

const REPO = '/root/seungjae20260713';
const ROUND18_PATH = `${REPO}/tools/app-audit/out/probe-signal-eval-post-bars.json`;
const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const OWNER = 'probe-owner-28';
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
const nowMs = Date.now();

async function main() {
  const nowIso = new Date().toISOString();
  const real = await createBitgetPostSignalCandleFetcher({})({ symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', limit: 200, fromMs: nowMs - 20 * 60 * 60_000, toMs: nowMs });
  const bars = real.filter((row) => barMsOf(row) + BAR_MS <= nowMs);
  if (bars.length < 20) throw new Error(`PROBE_ABORT: not enough real bars (${bars.length})`);
  const floorMs = barMsOf(bars[0]!) - BAR_MS;

  const boundary = (slots: number) => {
    const schedule = continuousSlotSchedule({ floorMs, evaluatedMs: floorMs + (slots + 1) * BAR_MS, barMs: BAR_MS });
    const ratio = tradableBarRatioFromSchedule({ schedule, observed: [{ ms: floorMs + BAR_MS, volumeState: 'POSITIVE' }] });
    return { slots, denominator: ratio.denominatorSlots, ratio: ratio.ratio, reason: ratio.unavailableReason, counting: ratio.slotCounting };
  };
  const b1999 = boundary(1999);
  const b2000 = boundary(2000);
  const b2001 = boundary(2001);
  const zero = (() => {
    const schedule = continuousSlotSchedule({ floorMs, evaluatedMs: floorMs, barMs: BAR_MS });
    const ratio = tradableBarRatioFromSchedule({ schedule, observed: [] });
    return { denominator: ratio.denominatorSlots, ratio: ratio.ratio, reason: ratio.unavailableReason };
  })();

  const wideStart = Date.now();
  const wideSchedule = continuousSlotSchedule({ floorMs, evaluatedMs: floorMs + 35_041 * BAR_MS, barMs: BAR_MS });
  const wideElapsed = Date.now() - wideStart;
  const wideRatio = tradableBarRatioFromSchedule({ schedule: wideSchedule, observed: [{ ms: floorMs + BAR_MS, volumeState: 'POSITIVE' }] });

  const sessionSchedule = calendarSlotSchedule({
    calendarId: 'NASDAQ',
    floorMs: Date.parse('2026-12-02T17:00:00.000Z'),
    evaluatedMs: Date.parse('2026-12-03T17:00:00.000Z'),
    barMs: BAR_MS,
  });
  const guardSchedule = calendarSlotSchedule({
    calendarId: 'NYSE',
    floorMs: Date.parse('2020-01-01T00:00:00.000Z'),
    evaluatedMs: Date.parse('2026-12-31T00:00:00.000Z'),
    barMs: BAR_MS,
  });
  const guardRatio = tradableBarRatioFromSchedule({ schedule: guardSchedule, observed: [] });

  const realWide = normalizePostSignalBars({
    signalId: 'probe28-wide', symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m',
    source: 'bitget-public:history-candles', floorIso: new Date(floorMs - 30 * 86_400_000).toISOString(),
    evaluatedAtIso: nowIso, observedAtIso: nowIso, bars,
  });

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
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'probe28-wide-'));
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
    rerun: {
      conflicts: second.report.conflicts, pending: second.report.pending,
      storedOutcomesUnchanged: [...firstBytes.keys()].filter((id) => secondBytes.get(id) === firstBytes.get(id)).length,
      storedOutcomeTotal: firstBytes.size,
    },
  };

  const checks = {
    boundary1999: b1999.denominator === 1999 && b1999.ratio !== null && b1999.counting === 'ARITHMETIC',
    boundary2000: b2000.denominator === 2000 && b2000.ratio !== null,
    boundary2001: b2001.denominator === 2001 && b2001.ratio === null && b2001.reason === 'EVALUATION_WINDOW_TOO_WIDE',
    zeroSlots: zero.denominator === 0 && zero.ratio === null && zero.reason === 'NO_EXPECTED_SLOTS',
    wideIsArithmetic: wideSchedule.slotCount === 35_040 && wideSchedule.counting === 'ARITHMETIC' && wideElapsed < 100,
    wideKeepsCounts: wideRatio.denominatorSlots === 35_040 && wideRatio.positive === 1 && wideRatio.unavailableReason === 'EVALUATION_WINDOW_TOO_WIDE',
    calendarSessions: sessionSchedule.slotCount === 25 && sessionSchedule.slotCount < 96,
    calendarGuard: guardSchedule.slotCount === null && guardRatio.ratio === null && guardRatio.unavailableReason === 'CALENDAR_WINDOW_TOO_WIDE' && guardRatio.denominatorSlots === null,
    realWideKeepsClasses: realWide.accepted === bars.length && realWide.tradableBarRatio?.positive === bars.filter((row) => (row.volume ?? 0) > 0).length
      && realWide.tradableBarRatio?.ratio === null,
    // 확정 결과가 하나라도 바뀌면 실패. 원천 가용성으로 재조회가 안 된 건은 notReplayed로 정직하게 남긴다(23차 F3).
    round18Preserved: round18Preservation.mismatched === 0
      && round18Preservation.matched + round18Preservation.notReplayed.length === round18Samples.size
      && round18Preservation.rerun.storedOutcomesUnchanged === round18Preservation.rerun.storedOutcomeTotal,
  };

  const output = {
    generatedAtIso: nowIso,
    source: { symbol: 'MEMEUSDT', fetched: real.length, accepted: bars.length },
    boundaries: { b1999, b2000, b2001, zero },
    wide: { slots: wideSchedule.slotCount, elapsedMs: wideElapsed, denominator: wideRatio.denominatorSlots, reason: wideRatio.unavailableReason },
    calendar: { sessionSlots: sessionSchedule.slotCount, guard: { slots: guardSchedule.slotCount, denominator: guardRatio.denominatorSlots, reason: guardRatio.unavailableReason } },
    realWide: { accepted: realWide.accepted, denominator: realWide.tradableBarRatio?.denominatorSlots, ratio: realWide.tradableBarRatio?.ratio, reason: realWide.tradableBarRatio?.unavailableReason, classes: realWide.tradableBarRatio && { positive: realWide.tradableBarRatio.positive, zero: realWide.tradableBarRatio.zero, null: realWide.tradableBarRatio.nullValue, missingField: realWide.tradableBarRatio.missingVolumeField } },
    round18Preservation,
    checks,
  };
  const outPath = `${REPO}/tools/app-audit/out/probe-signal-eval-wide-window-slot-counting.json`;
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ outPath, checks, boundaries: output.boundaries, wide: output.wide, round18: { matched: round18Preservation.matched, mismatched: round18Preservation.mismatched } }, null, 2));
}

void main().catch((error) => { console.error(error); process.exit(1); });
