/**
 * P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE — 읽기 전용 검증 probe.
 *
 * 실제 Bitget/Upbit/Yahoo 응답으로 확인한다.
 *  1) volume/turnover 보존: 0 / null / 미제공 분리, 거래소별 단위(기초자산 vs 주식, quote turnover)
 *  2) 무거래 봉 실측: Bitget MEMEUSDT 15m에 실제 volume=0 봉이 존재 → 봉이 존재하는 0 거래는 NO_TRADE(결측 아님)
 *  3) 전달 유실 재현: 0 거래 봉 1개 + 정상 봉 1개를 1차 응답에서 제거 → 재조회 시 noTrade 1 / missingConfirmed 1
 *  4) volume>0이어도 무효 OHLC는 버린다(계약 확인) / volume 미제공·null은 NO_TRADE로 확정하지 않는다
 *  5) 원장 연계: volume/turnover/volumeHash 보존, barHash 불변, 재시작 재사용, 변조 감지
 *  6) 18차 확정 11건 보존 + 저장 Outcome 불변
 * 애플리케이션 원장/DB/거래 경로 무접촉(원장은 temp만). 봉 합성·보간·look-ahead 없음.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { planScannerSignalEvents } from '../../../api-server/src/services/scanner-natural-signal.service';
import {
  BITGET_POST_BARS_SOURCE,
  YAHOO_POST_BARS_SOURCE,
  barHashOf as unusedBarHash,
  collectScannerPostBars,
  createBitgetPostSignalCandleFetcher,
  createFourMarketPostSignalCandleFetcher,
  createUpbitPostSignalCandleFetcher,
  createYahooPostSignalCandleFetcher,
  normalizePostSignalBars,
  parseBitgetCandles,
  volumeEvidenceHashOf,
  volumeStateOf,
  volumeUnitOf,
  turnoverUnitOf,
} from '../../../api-server/src/services/scanner-post-bars.service';
import { missingSlotsOf, recoverMissingBars, runScannerOutcomeBatchWithRecovery } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';
import { barHashOf, createRecoveryLedgerStore, inspectRecoveryLedger, rawBarsFromRecord, readRecoveryLedger, recoveryReportFromRecord } from '../../../api-server/src/services/scanner-recovery-ledger.service';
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
const OWNER = 'probe-owner-24';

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

function runChild(ledgerPath: string, inputPath: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['--no-install', 'tsx', `${REPO}/tools/app-audit/out/recovery-ledger-child.ts`, 'resume', ledgerPath, inputPath], { cwd: REPO, env: { ...process.env, NODE_OPTIONS: '' } });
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

function probeEvent(granularity: string, signalIso: string, entry: number): PersistentSignalEvent {
  const signalId = `probe24-${createHash('sha256').update(['CRYPTO_FUTURES', 'MEMEUSDT', granularity].join('|')).digest('hex').slice(0, 24)}`;
  const snapshot = createImmutableSignalSnapshot({
    signalId, timestamp: signalIso, market: 'CRYPTO_FUTURES', symbol: 'MEMEUSDT', symbolName: 'MEME/USDT',
    strategyHorizon: 'SWING', direction: 'LONG', signalScore: 0, displayConfidence: null,
    referencePrice: entry, entryPrice: entry, stopLoss: entry * 0.98, target1: entry * 1.02, target2: null,
    riskReward: 1, timeframes: [granularity], strategyProfileVersion: 'probe-volume-evidence-v1',
    indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {},
    volatilityContext: {}, trendContext: {}, marketRegime: 'UNKNOWN', liquidityContext: {},
    aiValidatorResult: null, riskEngineResult: null, dataProvenance: ['probe:volume-evidence'],
    dataTimestamp: signalIso,
  });
  return buildPersistentSignalEvent({
    ownerId: OWNER, signalId, snapshot,
    identity: {
      strategyFamily: 'probe-volume-evidence', strategyVersion: granularity,
      parameterHash: createHash('sha256').update('probe-volume-evidence').digest('hex'),
      researchCodeSha: createHash('sha256').update('probe-signal-eval-no-trade-evidence.ts').digest('hex').slice(0, 40),
      costPolicyVersion: 'probe-cost-unmodeled-v1', executionPolicyVersion: 'probe-signal-only-v1',
    },
    featureCutoffTimestamp: signalIso, profitFirstEvidence: null,
    dataHealth: { syntheticSignalLevels: true },
    providerProvenance: ['probe:volume-evidence'],
    createdAt: signalIso,
  });
}

async function main() {
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe24-volume-'));
  const bitget = createBitgetPostSignalCandleFetcher({});
  const fromMs = nowMs - 20 * 60 * 60_000;
  const BAR_MS = 900_000;

  // ---- 1) 실제 Bitget MEMEUSDT 15m: volume=0 봉이 실제로 존재한다 ----
  const real = await bitget({ symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', limit: 200, fromMs, toMs: nowMs });
  const bars = real.filter((row) => barMsOf(row) + BAR_MS <= nowMs);
  if (bars.length < 20) throw new Error(`PROBE_ABORT: not enough real bars (${bars.length})`);
  const zeroBars = bars.filter((row) => volumeStateOf(row) === 'ZERO');
  if (zeroBars.length === 0) throw new Error('PROBE_ABORT: this round needs a real zero-volume bar');
  const firstMs = barMsOf(bars[0]!);
  const floorIso = new Date(firstMs - BAR_MS).toISOString();
  const base = (source: readonly typeof bars[number][]) => normalizePostSignalBars({
    signalId: 'probe24-volume', symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m',
    source: BITGET_POST_BARS_SOURCE, floorIso, evaluatedAtIso: nowIso, observedAtIso: nowIso, bars: source,
  });
  const baseline = base(bars);
  const volumeBaseline = {
    fetched: real.length, accepted: baseline.accepted,
    evidence: baseline.volumeEvidence,
    zeroVolumeBars: zeroBars.length,
    zeroVolumeExamples: zeroBars.slice(0, 3).map((row) => ({ iso: new Date(barMsOf(row)).toISOString(), volume: row.volume, turnover: row.turnover, close: row.close })),
    continuityGaps: baseline.continuityGaps,
    note: '원천이 0 거래 봉을 실제로 제공한다 → "봉 부재"를 무거래로 단정할 수 없다(보수적 판정 근거).',
  };

  // ---- 2) 0 거래 봉 + 정상 봉을 1차 응답에서 제거 → 재조회 ----
  // 첫 봉/마지막 봉을 건드리면 '상장 경계'나 '형성 중' 문제가 생기므로, 중간에 있는 0 거래 봉을 고른다.
  const zeroIndex = bars.findIndex((row, index) =>
    index >= 1 && index + 1 <= bars.length - 2
    && volumeStateOf(row) === 'ZERO'
    && volumeStateOf(bars[index + 1]!) === 'POSITIVE'
    && barMsOf(row) + 3 * BAR_MS < nowMs,
  );
  if (zeroIndex < 0) throw new Error('PROBE_ABORT: no mid-series zero-volume bar with a positive neighbour');
  const normalIndex = zeroIndex + 1;
  const zeroBar = bars[zeroIndex]!;
  const normalBar = bars[normalIndex]!;
  if (volumeStateOf(normalBar) !== 'POSITIVE') throw new Error('PROBE_ABORT: expected a positive-volume neighbour');
  const dropped = bars.filter((_, index) => index !== zeroIndex && index !== normalIndex);
  const withGap = base(dropped);
  const slots = missingSlotsOf(withGap).slots;
  if (slots.length !== 2) throw new Error(`PROBE_ABORT: expected 2 candidates, got ${slots.length}`);
  const recovery = await recoverMissingBars({ provenance: withGap, fetchCandles: bitget, evaluatedAtIso: nowIso });
  const split = {
    candidates: slots.map((slot) => new Date(slot).toISOString()),
    stages: recovery.report.stages,
    identity: {
      detected: recovery.report.missingSlotsBefore,
      sum: (recovery.report.stages!.missingConfirmed) + (recovery.report.stages!.noTrade) + (recovery.report.stages!.unverified) + (recovery.report.stages!.sourceUnavailable),
      recoveredIdentity: recovery.report.recoveredCount + recovery.report.residualCount + recovery.report.unresolvedCount,
    },
    zeroVolumeRecovered: recovery.report.volumeEvidence?.recoveredZeroVolume,
    withVolumeRecovered: recovery.report.volumeEvidence?.recoveredWithVolume,
    recoveredValues: recovery.report.recovered.map((row) => ({ slotIso: row.slotIso, volume: row.volume, turnover: row.turnover, volumeState: row.volumeState })),
    zeroBarTruth: { iso: new Date(barMsOf(zeroBar)).toISOString(), volume: zeroBar.volume },
    normalBarTruth: { iso: new Date(barMsOf(normalBar)).toISOString(), volume: normalBar.volume },
    note: '0 거래 봉은 NO_TRADE(결측 아님)로, 정상 봉은 MISSING(전달 유실 확인)으로 분리된다.',
  };

  // ---- 3) volume 미제공·null은 NO_TRADE가 아니다 / volume>0 무효 OHLC ----
  const anonymous = await recoverMissingBars({
    provenance: withGap, evaluatedAtIso: nowIso,
    fetchCandles: async () => slots.map((slot) => ({ timestamp: slot, open: 1, high: 1.1, low: 0.9, close: 1 })),
  });
  const nullVolume = await recoverMissingBars({
    provenance: withGap, evaluatedAtIso: nowIso,
    fetchCandles: async () => slots.map((slot) => ({ timestamp: slot, open: 1, high: 1.1, low: 0.9, close: 1, volume: null })),
  });
  const invalidWithVolume = base([
    { ...bars[0]!, high: 0.5, low: 2 },
    bars[1]!,
  ]);
  const semantic = {
    missingVolume: { stages: anonymous.report.stages, evidence: anonymous.report.volumeEvidence },
    nullVolume: { stages: nullVolume.report.stages, evidence: nullVolume.report.volumeEvidence },
    invalidOhlcWithPositiveVolume: { fetched: invalidWithVolume.fetched, accepted: invalidWithVolume.accepted, droppedInvalid: invalidWithVolume.droppedInvalid },
    note: '미제공/null은 0으로 바꾸지도, NO_TRADE로 확정하지도 않는다. volume>0도 무효 OHLC를 구제하지 않는다.',
  };

  // ---- 4) 거래소별 단위 ----
  const upbit = createUpbitPostSignalCandleFetcher({});
  const spot = await upbit({ symbol: 'KRW-BTC', market: 'CRYPTO_SPOT', granularity: '15m', limit: 20, fromMs: nowMs - 6 * 60 * 60_000, toMs: nowMs });
  const yahoo = createYahooPostSignalCandleFetcher({});
  const kr = await yahoo({ symbol: '005930', market: 'KR_STOCK', granularity: '1h', limit: 30, fromMs: nowMs - 3 * 86_400_000, toMs: nowMs });
  const units = {
    futures: { unit: volumeUnitOf('CRYPTO_FUTURES'), turnoverUnit: turnoverUnitOf('CRYPTO_FUTURES'), sample: { volume: bars[0]!.volume, turnover: bars[0]!.turnover } },
    spot: { unit: volumeUnitOf('CRYPTO_SPOT'), turnoverUnit: turnoverUnitOf('CRYPTO_SPOT'), sample: spot[0] ? { volume: spot[0].volume, turnover: spot[0].turnover } : null },
    stock: { unit: volumeUnitOf('KR_STOCK'), turnoverUnit: turnoverUnitOf('KR_STOCK'), sample: kr[0] ? { volume: kr[0].volume, turnover: kr[0].turnover } : null },
    note: '기초자산 수량(코인)·주식 수량(주)·거래대금(quote)은 단위가 달라 직접 비교하지 않는다.',
  };

  // ---- 5) 원장 연계: volume 보존·barHash 불변·재시작 재사용·변조 감지 ----
  const ledgerPath = path.join(tmpDir, 'volume.jsonl');
  const ledger = createRecoveryLedgerStore({ path: ledgerPath });
  const recorded = await recoverMissingBars({ provenance: withGap, fetchCandles: bitget, evaluatedAtIso: nowIso, ledger });
  const [record] = readRecoveryLedger(ledgerPath);
  const trueZeroBar = bars.find((row) => barMsOf(row) === Date.parse(record!.recovered[0]!.normalizedIso))!;
  const resumeInput = path.join(tmpDir, 'resume.json');
  fs.writeFileSync(resumeInput, JSON.stringify({ provenance: withGap, evaluatedAtIso: nowIso }));
  const child = await runChild(ledgerPath, resumeInput);
  const restored = rawBarsFromRecord(record!);
  const tamperedVolume = { ...record!, recovered: record!.recovered.map((row) => ({ ...row, volume: (row.volume ?? 0) + 5 })) };
  const tamperPath = path.join(tmpDir, 'tampered.jsonl');
  fs.writeFileSync(tamperPath, `${JSON.stringify(tamperedVolume)}\n`);
  let tamperError: string | null = null;
  try { rawBarsFromRecord(readRecoveryLedger(tamperPath)[0]!); } catch (thrown) { tamperError = thrown instanceof Error ? thrown.message : String(thrown); }
  const ledgerLink = {
    recorded: recorded.ledger.recorded,
    evidenceKind: record!.evidenceKind,
    stages: record!.stages,
    volumeEvidence: record!.volumeEvidence,
    recoveredVolumes: record!.recovered.map((row) => ({ slotIso: row.normalizedIso, volume: row.volume, turnover: row.turnover, volumeState: row.volumeState })),
    volumeHashPresent: record!.recovered.every((row) => typeof row.volumeHash === 'string'),
    barHashUnchangedByVolume: record!.recovered.every((row) => {
      const truth = bars.find((bar) => barMsOf(bar) === Date.parse(row.normalizedIso));
      return truth ? barHashOf(truth) === row.barHash : false;
    }),
    volumeValuesMatchSource: record!.recovered.every((row) => {
      const truth = bars.find((bar) => barMsOf(bar) === Date.parse(row.normalizedIso));
      return truth ? row.volume === truth.volume && row.turnover === truth.turnover : false;
    }),
    zeroVolumeTruth: { volume: trueZeroBar.volume, turnover: trueZeroBar.turnover },
    restored: restored.map((row) => ({ volume: row.volume, turnover: row.turnover })),
    reportRoundTrip: recoveryReportFromRecord(record!).volumeEvidence,
    restart: { childPid: child.pid, reused: child.reused, fetches: child.fetches, recordsAfter: inspectRecoveryLedger(ledgerPath).rows.length, duplicateKeys: inspectRecoveryLedger(ledgerPath).duplicateKeys },
    tamperDetected: tamperError,
  };

  // ---- 6) 18차 확정 보존 ----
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
  const batchLedgerPath = path.join(tmpDir, 'batch.jsonl');
  const first = await runScannerOutcomeBatchWithRecovery({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: evaluatedAt18,
    fetchCandles: createFourMarketPostSignalCandleFetcher({}), maxEvents: 12, maxRecoverySignals: 3,
    ledger: createRecoveryLedgerStore({ path: batchLedgerPath }),
  });
  const firstOutcomes = await repo.listOutcomes(OWNER);
  const firstById = new Map(firstOutcomes.map((row) => [row.signalId, row.outcome]));
  const firstBytes = new Map(firstOutcomes.map((row) => [row.signalId, JSON.stringify(row)]));
  const second = await runScannerOutcomeBatchWithRecovery({
    repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: nowIso,
    fetchCandles: createFourMarketPostSignalCandleFetcher({}), maxEvents: 12, maxRecoverySignals: 3,
    ledger: createRecoveryLedgerStore({ path: batchLedgerPath }),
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
    recoveryTotals: first.recoveryTotals,
    volumeEvidence: first.recovery.map((row) => ({ signalId: row.signalId, evidenceKind: row.evidenceKind, stages: row.stages, volume: row.volumeEvidence })),
    rerun: { conflicts: second.report.conflicts, pending: second.report.pending, storedOutcomesUnchanged: [...firstBytes.keys()].filter((id) => secondBytes.get(id) === firstBytes.get(id)).length, storedOutcomeTotal: firstBytes.size },
  };

  const checks = {
    zeroNullMissingSplit: baseline.volumeEvidence?.zero === zeroBars.length
      && baseline.volumeEvidence?.positive === baseline.accepted - zeroBars.length
      && baseline.volumeEvidence?.provided === baseline.accepted
      && baseline.volumeEvidence?.checkedBars === baseline.accepted,
    zeroVolumeBarAccepted: baseline.accepted === bars.length && zeroBars.length > 0,
    noTradeVsMissingSplit: split.stages?.noTrade === 1 && split.stages?.missingConfirmed === 1
      && split.identity.detected === split.identity.sum
      && split.identity.detected === split.identity.recoveredIdentity,
    noTradeNotClaimedWithoutVolume: semantic.missingVolume.stages?.noTrade === 0
      && semantic.nullVolume.stages?.noTrade === 0
      && semantic.missingVolume.evidence?.recoveredMissingField === 2
      && semantic.nullVolume.evidence?.recoveredNullVolume === 2,
    invalidOhlcNotRescuedByVolume: semantic.invalidOhlcWithPositiveVolume.droppedInvalid === 1,
    unitsSeparated: units.futures.unit === 'BASE_ASSET' && units.stock.unit === 'SHARES'
      && units.futures.turnoverUnit === 'QUOTE_ASSET' && units.stock.turnoverUnit === null,
    ledgerPreservesVolume: ledgerLink.recorded === true && ledgerLink.volumeValuesMatchSource === true
      && ledgerLink.barHashUnchangedByVolume === true && ledgerLink.volumeHashPresent === true
      && ledgerLink.restart.reused === true && ledgerLink.restart.fetches === 0 && ledgerLink.restart.recordsAfter === 1,
    tamperDetected: typeof ledgerLink.tamperDetected === 'string' && /VOLUME_HASH_MISMATCH/u.test(ledgerLink.tamperDetected),
    round18Preserved: [...round18Samples.keys()].every((id) => firstById.get(id) === round18Samples.get(id))
      && round18Preservation.rerun.storedOutcomesUnchanged === round18Preservation.rerun.storedOutcomeTotal,
  };

  const result = {
    probe: 'probe-signal-eval-no-trade-evidence',
    round: 24,
    contract: 'P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE',
    readOnlyForApplication: true,
    writesPerformed: 0,
    tempLedgerWrites: { performed: true, location: path.basename(tmpDir), note: '검증용 원장은 temp에만 기록(애플리케이션/DB/거래 경로 무접촉).' },
    realSource: { market: 'CRYPTO_FUTURES', symbol: 'MEMEUSDT', source: BITGET_POST_BARS_SOURCE, fetched: real.length, accepted: bars.length },
    volumeBaseline,
    split,
    semantic,
    units,
    ledgerLink,
    round18Preservation,
    checks,
    notClaimed: ['승률', '수익성', '예측력', '전략 우위', 'NO_TRADE=결측 아님의 일반화'],
    limitations: [
      'NO_TRADE는 "원천이 0 거래 봉을 제공했을 때"만 쓴다. 봉 자체가 없으면 이웃 volume이 0이어도 UNVERIFIED로 남긴다.',
      '원천이 무거래 구간의 봉을 생략하는 경우와 전달 유실은 여전히 완전히 구분되지 않는다(0 거래 봉이 제공되는 원천에서만 일부 구분 가능).',
      'Bitget MEMEUSDT 단일 심볼·최근 약 20시간 실측이며, 다른 거래소·심볼의 0 거래 정책은 별도 확인이 필요하다.',
      'Upbit KRW 시장 6종 표본에서는 0 거래 봉이 관측되지 않았다(최소 volume 1.9e-07).',
      '1차 응답 유실은 실제 봉을 빼서 재현했다.',
      '15m Virgin Holdout(2026-09-01~2026-10-09) 창은 열지 않았다.',
    ],
  };
  fs.writeFileSync(`${REPO}/tools/app-audit/out/probe-signal-eval-no-trade-evidence.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ checks, volumeBaseline: { fetched: volumeBaseline.fetched, accepted: volumeBaseline.accepted, evidence: volumeBaseline.evidence, zeroVolumeBars: volumeBaseline.zeroVolumeBars, zeroExamples: volumeBaseline.zeroVolumeExamples }, split, semantic, units, ledgerLink: { ...ledgerLink, restored: ledgerLink.restored }, round18Preservation: { ...round18Preservation, volumeEvidence: round18Preservation.volumeEvidence.slice(0, 3) } }, null, 2));
}

void main();
