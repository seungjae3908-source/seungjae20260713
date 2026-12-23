/**
 * P3-SIGNAL-EVAL-TRADABLE-BAR-RATIO — 읽기 전용 probe (26차).
 *
 * 실제 Bitget 공개 캔들로 확인한다.
 *  1) 분모 = 평가 구간의 고유 슬롯(관측 봉 수가 아님) — 실제 봉 1개를 응답에서 빼도 분모·분자·missing이 정확히 갈린다.
 *  2) 분자 = POSITIVE + 유효 OHLC. ZERO/NULL/미제공 봉은 분모에는 남고 분자에서 빠진다.
 *  3) 무효 OHLC 슬롯은 missing이 아니라 invalidOhlcSlots로 분리(복합 상태 집계 오류 방지).
 *  4) 지평선이 넓어 셀 수 없으면 0%가 아니라 null + EVALUATION_WINDOW_TOO_WIDE.
 *  5) 18차 확정 11건 보존 + 저장 Outcome 바이트 불변.
 * 애플리케이션/DB/거래 경로 무접촉. 봉 합성·보간·look-ahead 없음.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBitgetPostSignalCandleFetcher, createFourMarketPostSignalCandleFetcher, normalizePostSignalBars, tradableBarRatioOf, volumeStateOf } from '../../../api-server/src/services/scanner-post-bars.service';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import { runScannerOutcomeBatchWithRecovery } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import { createRecoveryLedgerStore } from '../../../api-server/src/services/scanner-recovery-ledger.service';
import { persistSignalEvent, type PersistentSignalEvent, type PersistentSignalOutcome, type SignalPerformanceRepository } from '../../../api-server/src/services/signal-performance-persistence.service';

const REPO = '/root/seungjae20260713';
const ROUND18_PATH = `${REPO}/tools/app-audit/out/probe-signal-eval-post-bars.json`;
const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const OWNER = 'probe-owner-26';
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

async function main() {
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const real = await createBitgetPostSignalCandleFetcher({})({ symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', limit: 200, fromMs: nowMs - 20 * 60 * 60_000, toMs: nowMs });
  const bars = real.filter((row) => barMsOf(row) + BAR_MS <= nowMs);
  if (bars.length < 20) throw new Error(`PROBE_ABORT: not enough real bars (${bars.length})`);

  const firstMs = barMsOf(bars[0]!);
  const floorIso = new Date(firstMs - BAR_MS).toISOString();
  const base = (source: readonly typeof bars[number][], floor = floorIso) => normalizePostSignalBars({
    signalId: 'probe26-ratio', symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m',
    source: 'bitget-public:history-candles', floorIso: floor, evaluatedAtIso: nowIso, observedAtIso: nowIso, bars: source,
  });

  const baseline = base(bars);
  const ratio = baseline.tradableBarRatio!;

  // 1) 실제 봉 1개를 응답에서 제거: 분모는 그대로, missing만 증가해야 한다.
  const dropIndex = bars.findIndex((row, index) => index >= 2 && index < bars.length - 2);
  const dropped = bars.filter((_, index) => index !== dropIndex);
  const afterDrop = base(dropped);
  const dropRatio = afterDrop.tradableBarRatio!;

  // 2) 무효 OHLC 슬롯: 같은 시각 슬롯에 high<low 복사본을 넣어 품질 속성 분리만 확인한다(시장 데이터 합성 아님).
  const corruptIndex = bars.findIndex((row, index) => index >= 2 && index < bars.length - 2 && volumeStateOf(row) === 'POSITIVE');
  const corrupted = bars.map((row, index) => index === corruptIndex ? { ...row, high: row.low - 1 } : row);
  const afterCorrupt = base(corrupted);
  const corruptRatio = afterCorrupt.tradableBarRatio!;

  // 3) 넓은 구간: 슬롯 상한을 넘으면 null + 사유.
  const tooWide = tradableBarRatioOf({
    expectedSlotStarts: Array.from({ length: 30 }, (_, index) => firstMs + index * BAR_MS),
    observed: [{ ms: firstMs, volumeState: 'POSITIVE' }],
    maxSlots: 10,
  });

  // 4) 18차 확정 보존.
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
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'probe26-ratio-'));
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

  const identity = (r: typeof ratio) => r.positive + r.zero + r.nullValue + r.missingVolumeField + r.invalidOhlcSlots + r.missingSlots === r.denominatorSlots;
  const checks = {
    denominatorIsSlotsNotBars: ratio.denominatorSlots >= baseline.accepted && ratio.denominatorSlots > 0,
    missingSlotSurvivesDrop: dropRatio.denominatorSlots === ratio.denominatorSlots
      && dropRatio.missingSlots === ratio.missingSlots + 1
      && dropRatio.numeratorTradable === ratio.numeratorTradable,
    zeroNullMissingOutOfNumerator: ratio.numeratorTradable === ratio.positive
      && ratio.positive + ratio.zero + ratio.nullValue + ratio.missingVolumeField === baseline.accepted,
    invalidOhlcSeparated: corruptRatio.invalidOhlcSlots === 1
      && corruptRatio.missingSlots === ratio.missingSlots
      && identity(corruptRatio),
    exclusiveClasses: identity(ratio) && identity(dropRatio),
    tooWideIsNullNotZero: tooWide.ratio === null && tooWide.unavailableReason === 'EVALUATION_WINDOW_TOO_WIDE',
    noProfitClaim: ratio.meaning === 'POST_HOC_DATA_EVIDENCE_ONLY',
    round18Preserved: [...round18Samples.keys()].every((id) => firstById.get(id) === round18Samples.get(id))
      && round18Preservation.rerun.storedOutcomesUnchanged === round18Preservation.rerun.storedOutcomeTotal,
  };

  const output = {
    generatedAtIso: nowIso,
    source: { symbol: 'MEMEUSDT', granularity: '15m', fetched: real.length, accepted: baseline.accepted, zeroVolumeBars: bars.filter((row) => volumeStateOf(row) === 'ZERO').length },
    baseline: ratio,
    afterDrop: { dropIndex, denominatorSlots: dropRatio.denominatorSlots, numerator: dropRatio.numeratorTradable, missingSlots: dropRatio.missingSlots, ratio: dropRatio.ratio, accepted: afterDrop.accepted },
    afterCorrupt: { invalidOhlcSlots: corruptRatio.invalidOhlcSlots, missingSlots: corruptRatio.missingSlots, ratio: corruptRatio.ratio },
    tooWide: { denominatorSlots: tooWide.denominatorSlots, ratio: tooWide.ratio, reason: tooWide.unavailableReason },
    round18Preservation,
    checks,
  };
  const outPath = `${REPO}/tools/app-audit/out/probe-signal-eval-tradable-bar-ratio.json`;
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ outPath, checks, baseline: { d: ratio.denominatorSlots, n: ratio.numeratorTradable, ratio: ratio.ratio, missing: ratio.missingSlots }, drop: output.afterDrop, round18: { matched: round18Preservation.matched, mismatched: round18Preservation.mismatched } }, null, 2));
}

void main().catch((error) => { console.error(error); process.exit(1); });
