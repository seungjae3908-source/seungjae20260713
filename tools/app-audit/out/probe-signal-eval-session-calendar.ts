/**
 * P3-SIGNAL-EVAL-SESSION-CALENDAR — 읽기 전용 거래 달력 검증 probe.
 *
 *  1) 달력 자체(휴장일·조기폐장·DST·미확인 연도) 판정을 실제 날짜로 확인한다.
 *  2) KR/US 실 캔들(Yahoo 1h)의 공백을 달력 기준으로 3분류(SESSION_BREAK/MISSING/UNVERIFIED)한다.
 *  3) 18차 확정 11건이 같은 평가 시각 재실행에서 그대로 재현되는지 확인한다(보존).
 * 애플리케이션 원장/파일에 쓰지 않는다(메모리 저장소만). 봉 합성·보간 없음.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { planScannerSignalEvents, sha256Hex } from '../../../api-server/src/services/scanner-natural-signal.service';
import {
  collectScannerPostBars,
  createFourMarketPostSignalCandleFetcher,
  runScannerOutcomeBatchFromSource,
  sessionModelOf,
} from '../../../api-server/src/services/scanner-post-bars.service';
import {
  calendarDayOf,
  calendarSpecOf,
  classifyWithCalendar,
  expectedMissingBars,
  listCalendars,
  resolveExchangeCalendar,
  tradingMinutesBetween,
  zonedMinutesToUtcMs,
} from '../../../api-server/src/services/market-trading-calendar';
import { createImmutableSignalSnapshot, type SignalPerformanceMarket } from '../../../api-server/src/services/signal-performance-learning.service';
import {
  buildPersistentSignalEvent,
  persistSignalEvent,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from '../../../api-server/src/services/signal-performance-persistence.service';

const HISTORY_PATH = '/root/signals_history.jsonl';
const SCAN_PATH = '/root/futures_scan_latest.json';
const ROUND18_PATH = '/root/seungjae20260713/tools/app-audit/out/probe-signal-eval-post-bars.json';
const RESEARCH_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const PROBE_RESEARCH_SHA = sha256Hex('probe-signal-eval-session-calendar.ts').slice(0, 40);
const OWNER = 'probe-owner';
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

function syntheticEvent(input: { market: SignalPerformanceMarket; symbol: string; granularity: string; signalIso: string; entry: number }) {
  const signalId = `probe20-${sha256Hex([input.market, input.symbol, input.granularity].join('|')).slice(0, 24)}`;
  const snapshot = createImmutableSignalSnapshot({
    signalId, timestamp: input.signalIso, market: input.market, symbol: input.symbol,
    symbolName: input.symbol, strategyHorizon: 'SWING', direction: 'LONG', signalScore: 0,
    displayConfidence: null, referencePrice: input.entry, entryPrice: input.entry,
    stopLoss: input.entry * 0.97, target1: input.entry * 1.03, target2: null, riskReward: 1,
    timeframes: [input.granularity], strategyProfileVersion: 'probe-calendar-source-only-v1',
    indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {},
    volatilityContext: {}, trendContext: {}, marketRegime: 'UNKNOWN', liquidityContext: {},
    aiValidatorResult: null, riskEngineResult: null,
    dataProvenance: ['probe:calendar-source-only'], dataTimestamp: input.signalIso,
  });
  return buildPersistentSignalEvent({
    ownerId: OWNER, signalId, snapshot,
    identity: {
      strategyFamily: 'probe-calendar-source-only', strategyVersion: input.granularity,
      parameterHash: sha256Hex('probe-calendar-source-only'), researchCodeSha: PROBE_RESEARCH_SHA,
      costPolicyVersion: 'probe-cost-unmodeled-v1', executionPolicyVersion: 'probe-signal-only-v1',
    },
    featureCutoffTimestamp: input.signalIso,
    profitFirstEvidence: null, dataHealth: { syntheticSignalLevels: true },
    providerProvenance: ['probe:session-calendar', 'synthetic-signal-levels:source-connectivity-only'],
    createdAt: input.signalIso,
  });
}

const at = (iso: string) => Date.parse(iso);

async function main() {
  const nowIso = new Date().toISOString();
  const fetchCandles = createFourMarketPostSignalCandleFetcher({});

  // ---------- 1) 달력 판정(오프라인) ----------
  const calendarFacts = {
    calendars: listCalendars().map((spec) => ({ ...spec })),
    krx: ['2026-12-01', '2026-12-25', '2026-03-02', '2026-10-05', '2027-01-05'].map((date) => ({ date, ...calendarDayOf('KRX', at(`${date}T02:00:00Z`)) })),
    nyse: ['2026-11-26', '2026-11-27', '2026-12-24', '2026-12-25', '2026-07-02', '2026-07-03'].map((date) => ({ date, ...calendarDayOf('NYSE', at(`${date}T15:00:00Z`)) })),
    nasdaq: ['2026-11-27', '2026-12-24'].map((date) => ({ date, ...calendarDayOf('NASDAQ', at(`${date}T15:00:00Z`)) })),
    dst: {
      preSpringForward: new Date(zonedMinutesToUtcMs('America/New_York', 2026, 3, 6, 570)).toISOString(),
      postSpringForward: new Date(zonedMinutesToUtcMs('America/New_York', 2026, 3, 9, 570)).toISOString(),
      postFallBack: new Date(zonedMinutesToUtcMs('America/New_York', 2026, 11, 2, 570)).toISOString(),
      krxSummer: new Date(zonedMinutesToUtcMs('Asia/Seoul', 2026, 7, 6, 540)).toISOString(),
    },
    gapFacts: {
      krxOvernightExpectedBars: expectedMissingBars('KRX', at('2026-12-01T06:30:00Z'), at('2026-12-02T00:00:00Z'), 900_000),
      krxHolidayExpectedBars: expectedMissingBars('KRX', at('2026-12-24T06:30:00Z'), at('2026-12-28T00:00:00Z'), 900_000),
      krxUncoveredYear: expectedMissingBars('KRX', at('2027-01-05T00:30:00Z'), at('2027-01-05T01:00:00Z'), 900_000),
      krxSessionMinutes: tradingMinutesBetween('KRX', at('2026-12-01T00:00:00Z'), at('2026-12-01T06:30:00Z')).minutes,
      usEarlyCloseMinutes: tradingMinutesBetween('NYSE', at('2026-11-27T14:30:00Z'), at('2026-11-27T21:00:00Z')).minutes,
    },
    resolutions: {
      usUnknownExchange: resolveExchangeCalendar({ market: 'US_STOCK' }),
      usNasdaq: resolveExchangeCalendar({ market: 'US_STOCK', exchange: 'NASDAQ' }),
      kr: resolveExchangeCalendar({ market: 'KR_STOCK' }),
      spot: resolveExchangeCalendar({ market: 'CRYPTO_SPOT' }),
    },
  };

  // ---------- 2) 실 캔들 공백 3분류 ----------
  const specs = [
    { market: 'KR_STOCK' as SignalPerformanceMarket, symbol: '005930', granularity: '1h', signalIso: '2026-12-01T01:00:00.000Z' },
    { market: 'US_STOCK' as SignalPerformanceMarket, symbol: 'AAPL', granularity: '1h', signalIso: '2026-12-01T15:00:00.000Z' },
  ];
  const marketEvidence: Array<Record<string, unknown>> = [];
  const syntheticEvents: PersistentSignalEvent[] = [];
  for (const spec of specs) {
    const placeholder = syntheticEvent({ ...spec, entry: 1 });
    const collected = await collectScannerPostBars({ events: [placeholder], fetchCandles, evaluatedAtIso: nowIso, maxEvents: 1 });
    const row = collected.provenance[0]!;
    marketEvidence.push({
      market: spec.market, symbol: spec.symbol, source: row.source,
      calendarId: row.calendarId, calendarVersion: row.calendarVersion, calendarConfidence: row.calendarConfidence,
      calendarResolution: row.calendarResolution,
      accepted: row.accepted, fetched: row.fetched, fetchFailed: row.fetchFailed, fetchError: row.fetchError,
      sessionBreakGaps: row.sessionBreakGaps, missingGaps: row.missingGaps, unverifiedGaps: row.unverifiedGaps,
      gapSamples: row.gapSamples.slice(0, 6),
      completeThroughIso: row.completeThroughIso,
      sessionModel: sessionModelOf(spec.market),
      sessionVerdicts: {
        outsideRegular: classifyWithCalendar(row.calendarId === 'KRX' ? 'KRX' : 'NYSE', at(spec.market === 'KR_STOCK' ? '2026-12-01T07:00:00Z' : '2026-12-01T21:30:00Z')),
      },
    });
    if (row.bars[0]) syntheticEvents.push(syntheticEvent({ ...spec, entry: Number(row.bars[0].close.toFixed(6)) }));
  }

  // ---------- 3) 18차 확정 보존(재현) ----------
  const round18 = JSON.parse(readFileSync(ROUND18_PATH, 'utf8'));
  const evaluatedAt18 = String(round18.scope.evaluatedAtIso);
  const round18Samples = new Map<string, string>((round18.resolvedSamples as Array<{ signalId: string; outcome: string }>).map((row) => [row.signalId, row.outcome]));
  const history = readJsonl(HISTORY_PATH).filter((row) => Array.isArray(row.candidates));
  const latest = JSON.parse(readFileSync(SCAN_PATH, 'utf8'));
  const plans: PersistentSignalEvent[] = [];
  for (const cycle of history.slice(-200)) {
    try { plans.push(...planScannerSignalEvents({ scan: cycle, ownerId: OWNER, createdAtIso: String(cycle.scannedAt), researchCodeSha: RESEARCH_SHA }).events); } catch { /* noop */ }
  }
  try { plans.push(...planScannerSignalEvents({ scan: latest, ownerId: OWNER, createdAtIso: String(latest.scannedAt), researchCodeSha: RESEARCH_SHA }).events); } catch { /* noop */ }
  const seen = new Set<string>();
  const deduped: PersistentSignalEvent[] = [];
  for (const event of plans) { if (seen.has(event.signalId)) continue; seen.add(event.signalId); deduped.push(event); }
  const futures = [...deduped.filter((event) => round18Samples.has(event.signalId)), ...deduped.filter((event) => !round18Samples.has(event.signalId))].slice(0, MAX_EVENTS);

  const repo = new MemoryRepository();
  for (const event of futures) await persistSignalEvent(repo, event);
  const replay = await runScannerOutcomeBatchFromSource({ repository: repo, ownerId: OWNER, events: futures, evaluatedAtIso: evaluatedAt18, fetchCandles, maxEvents: MAX_EVENTS });
  const replayOutcomes = await repo.listOutcomes(OWNER);
  const replayById = new Map(replayOutcomes.map((row) => [row.signalId, row.outcome]));

  // 시장별(합성) 배치 회계
  const repo2 = new MemoryRepository();
  for (const event of syntheticEvents) await persistSignalEvent(repo2, event);
  const syntheticBatch = syntheticEvents.length
    ? await runScannerOutcomeBatchFromSource({ repository: repo2, ownerId: OWNER, events: syntheticEvents, evaluatedAtIso: nowIso, fetchCandles, maxEvents: syntheticEvents.length })
    : null;

  const result = {
    probe: 'probe-signal-eval-session-calendar',
    round: 20,
    contract: 'P3-SIGNAL-EVAL-SESSION-CALENDAR',
    readOnly: true,
    writesPerformed: 0,
    evaluatedAtIso: nowIso,
    calendarFacts,
    marketEvidence,
    round18Preservation: {
      evaluatedAtIso: evaluatedAt18,
      recordedResolved: round18.batch.resolved,
      replayResolved: replay.report.resolved,
      matched: [...round18Samples.entries()].filter(([id, outcome]) => replayById.get(id) === outcome).length,
      mismatched: [...round18Samples.entries()].filter(([id, outcome]) => replayById.has(id) && replayById.get(id) !== outcome).length,
      notReplayed: [...round18Samples.keys()].filter((id) => !replayById.has(id)),
      replayOutcomeCounts: replayOutcomes.reduce((acc, row) => { acc[row.outcome] = (acc[row.outcome] ?? 0) + 1; return acc; }, {} as Record<string, number>),
      accountingIdentityHolds: replay.report.accountingIdentityHolds,
      accountedEvents: replay.report.accountedEvents,
      inputEvents: replay.report.inputEvents,
    },
    syntheticBatch: syntheticBatch ? {
      inputEvents: syntheticBatch.report.inputEvents,
      resolved: syntheticBatch.report.resolved,
      pending: syntheticBatch.report.pending,
      missing: syntheticBatch.report.missing,
      conflicts: syntheticBatch.report.conflicts,
      errors: syntheticBatch.report.errors,
      accountedEvents: syntheticBatch.report.accountedEvents,
      accountingIdentityHolds: syntheticBatch.report.accountingIdentityHolds,
      statusCounts: syntheticBatch.report.items.reduce((acc, item) => { acc[item.status] = (acc[item.status] ?? 0) + 1; return acc; }, {} as Record<string, number>),
      provenance: syntheticBatch.provenance.map((row) => ({ market: row.market, calendarId: row.calendarId, missingGaps: row.missingGaps, sessionBreakGaps: row.sessionBreakGaps, unverifiedGaps: row.unverifiedGaps })),
    } : null,
    notClaimed: ['승률', '수익성', '예측력', '전략 우위', '달력 100% 검증'],
    limitations: [
      'KRX 휴장일은 큐레이션(2025–2026)이며 KRX 공고와 재검증이 필요하다. 커버리지 밖 연도는 UNKNOWN_CALENDAR다.',
      '실 데이터로 관측한 것은 2026-12-01~03 구간이며, 성탄절/추수감사절 휴장 공백은 실측이 아니라 달력 판정으로만 확인했다.',
      'KR/US 자연 스캐너 표본이 없어 시장 배치는 합성 신호 레벨(원천 연결 전용)이다.',
      '15m Virgin Holdout(2026-09-01~2026-10-09) 창은 열지 않았다.',
    ],
  };
  writeFileSync('/root/seungjae20260713/tools/app-audit/out/probe-signal-eval-session-calendar.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify({
    calendarFacts: {
      krx: result.calendarFacts.krx.map((row: any) => `${row.date}:${row.status}`),
      nyse: result.calendarFacts.nyse.map((row: any) => `${row.date}:${row.status}`),
      gapFacts: result.calendarFacts.gapFacts,
      dst: result.calendarFacts.dst,
    },
    marketEvidence: marketEvidence.map((row: any) => ({ market: row.market, calendarId: row.calendarId, accepted: row.accepted, gaps: [row.sessionBreakGaps, row.missingGaps, row.unverifiedGaps], samples: row.gapSamples })),
    round18Preservation: result.round18Preservation,
    syntheticBatch: result.syntheticBatch && { ...result.syntheticBatch, provenance: undefined },
  }, null, 2));
}

void main();
