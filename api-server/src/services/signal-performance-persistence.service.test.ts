import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createImmutableSignalSnapshot, type SignalPerformanceMarket } from './signal-performance-learning.service';
import {
  buildPersistentSignalEvent, buildPersistentSignalOutcome, buildSignalPerformanceReadModel,
  createPaperLoopSignalLearningAdapter, PaperJournalSignalPerformanceRepository, persistSignalEvent, persistSignalOutcome, profitFirstPerformanceEvidence,
  signalEvaluability,
  type PersistentSignalEvent, type PersistentSignalOutcome, type SignalPerformanceReadModel, type SignalPerformanceRepository,
} from './signal-performance-persistence.service';

class MemoryRepository implements SignalPerformanceRepository {
  constructor(private readonly store = { signals: new Map<string, PersistentSignalEvent>(), outcomes: new Map<string, PersistentSignalOutcome>() }) {}
  shared() { return this.store; }
  async getSignal(owner: string, id: string) { return this.store.signals.get(`${owner}:${id}`) ?? null; }
  async insertSignal(value: PersistentSignalEvent) { this.store.signals.set(`${value.ownerId}:${value.signalId}`, value); }
  async getOutcome(owner: string, id: string) { return this.store.outcomes.get(`${owner}:${id}`) ?? null; }
  async insertOutcome(value: PersistentSignalOutcome) { this.store.outcomes.set(`${value.ownerId}:${value.outcomeId}`, value); }
  async listSignals(owner: string) { return [...this.store.signals.entries()].filter(([key]) => key.startsWith(`${owner}:`)).map(([, value]) => value); }
  async listOutcomes(owner: string) { return [...this.store.outcomes.entries()].filter(([key]) => key.startsWith(`${owner}:`)).map(([, value]) => value); }
}

const snapshot = createImmutableSignalSnapshot({ signalId: 'sig-1', timestamp: '2026-08-15T00:00:00.000Z', market: 'CRYPTO_FUTURES', symbol: 'BTCUSDT', symbolName: null, strategyHorizon: 'SWING', direction: 'LONG', signalScore: 80, displayConfidence: null, referencePrice: 100, entryPrice: 100, stopLoss: 95, target1: 105, target2: null, riskReward: 1, timeframes: ['1h'], strategyProfileVersion: 'family:v1', indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {}, volatilityContext: {}, trendContext: {}, marketRegime: 'SIDEWAYS', liquidityContext: {}, aiValidatorResult: null, riskEngineResult: { status: 'PASS' }, dataProvenance: ['BITGET_PUBLIC'], dataTimestamp: '2026-08-14T23:59:00.000Z' });
const identity = { strategyFamily: 'family', strategyVersion: 'v1', parameterHash: 'params-a', researchCodeSha: 'a'.repeat(40), costPolicyVersion: 'cost-v1', executionPolicyVersion: 'execution-v1' };
function event(ownerId = 'user-a', overrides = {}) { return buildPersistentSignalEvent({ ownerId, signalId: snapshot.signalId, snapshot, identity: { ...identity, ...overrides }, featureCutoffTimestamp: snapshot.dataTimestamp, profitFirstEvidence: null, dataHealth: { status: 'READY' }, providerProvenance: ['BITGET_PUBLIC'], createdAt: '2026-08-15T00:00:01.000Z' }); }
function outcome(source: 'PAPER' | 'SHADOW', status: 'WIN' | 'LOSS' | 'NEUTRAL' | 'EXPIRED' = 'WIN', values: Partial<Omit<PersistentSignalOutcome, 'schemaVersion' | 'executionAuthority'>> = {}) { return buildPersistentSignalOutcome({ ownerId: 'user-a', outcomeId: `${source}-${status}`, signalId: 'sig-1', source, outcome: status, entryTime: '2026-08-15T00:01:00.000Z', exitTime: '2026-08-15T01:01:00.000Z', resolvedAt: '2026-08-15T01:01:01.000Z', resolutionSource: `${source}_CANONICAL`, mfePercent: 6, maePercent: -2, targetBeforeStop: status === 'WIN', grossPnl: 5, totalCost: 1, netPnl: 4, grossReturnPercent: 5, netReturnPercent: 4, holdingDurationMs: 3_600_000, ...values }, event()); }

describe('persistent signal performance learning', () => {
  it('persists signal and outcome exactly once across reconnect', async () => { const first = new MemoryRepository(); const e = event(); assert.equal((await persistSignalEvent(first, e)).inserted, true); assert.equal((await persistSignalEvent(first, e)).inserted, false); const o = outcome('PAPER'); assert.equal((await persistSignalOutcome(first, o)).inserted, true); const reconnect = new MemoryRepository(first.shared()); assert.equal((await persistSignalOutcome(reconnect, o)).inserted, false); assert.equal((await reconnect.listOutcomes('user-a')).length, 1); });
  it('restores records through the canonical Paper Journal repository adapter', async () => {
    const rows = new Map<string, any>();
    const journal: any = {
      async getRecord(user: string, kind: string, id: string) { return structuredClone(rows.get(`${user}:${kind}:${id}`) ?? null); },
      async upsertRecord(user: string, record: any, serverTime: string) { const stored = { ...structuredClone(record), createdAt: serverTime, serverUpdatedAt: serverTime }; rows.set(`${user}:${record.kind}:${record.id}`, stored); return structuredClone(stored); },
      async listSnapshot(user: string) { return [...rows.entries()].filter(([key]) => key.startsWith(`${user}:`)).map(([, value]) => structuredClone(value)); },
    };
    const first = new PaperJournalSignalPerformanceRepository(journal, 'user-a');
    await persistSignalEvent(first, event()); await persistSignalOutcome(first, outcome('PAPER'));
    const reconnect = new PaperJournalSignalPerformanceRepository(journal, 'user-a');
    assert.equal((await reconnect.listSignals('user-a')).length, 1); assert.equal((await reconnect.listOutcomes('user-a')).length, 1);
    await assert.rejects(() => reconnect.listSignals('user-b'), /USER_ISOLATION/);
  });
  it('rejects outcome without signal and conflicting identity', async () => { const repo = new MemoryRepository(); await assert.rejects(() => persistSignalOutcome(repo, outcome('PAPER')), /WITHOUT_EVENT/); await persistSignalEvent(repo, event()); await assert.rejects(() => persistSignalEvent(repo, event('user-a', { parameterHash: 'params-b' })), /IDENTITY_CONFLICT/); });
  it('separates research SHA and parameter dimensions instead of mixing', async () => { const repo = new MemoryRepository(); await persistSignalEvent(repo, event()); const changedSnapshot = { ...snapshot, signalId: 'sig-2' }; await persistSignalEvent(repo, buildPersistentSignalEvent({ ...event(), signalId: 'sig-2', snapshot: changedSnapshot, identity: { ...identity, parameterHash: 'params-b', researchCodeSha: 'b'.repeat(40) } })); assert.equal((await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER', parameterHash: 'params-a' })).totalSignals, 1); assert.equal((await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER', researchCodeSha: 'b'.repeat(40) })).totalSignals, 1); });
  it('keeps zero/unresolved sample metrics N/A and Profit-First not evidenced', async () => { const repo = new MemoryRepository(); await persistSignalEvent(repo, event()); const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER' }); assert.equal(model.unresolvedSignals, 1); assert.equal(model.hitRate, null); assert.equal(model.profitFactor, null); assert.equal(profitFirstPerformanceEvidence(model).status, 'NOT_EVIDENCED'); });
  it('keeps Paper and Shadow outcomes in separate read models', async () => { const repo = new MemoryRepository(); await persistSignalEvent(repo, event()); await persistSignalOutcome(repo, outcome('PAPER')); await persistSignalOutcome(repo, outcome('SHADOW')); assert.equal((await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER', minimumSampleSize: 1 })).sampleSize, 1); assert.equal((await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'SHADOW', minimumSampleSize: 1 })).sampleSize, 1); });
  it('aggregates WIN LOSS NEUTRAL EXPIRED, costs, MFE/MAE and net-loss after gross win', async () => { const repo = new MemoryRepository(); await persistSignalEvent(repo, event()); for (const row of [outcome('PAPER', 'WIN'), outcome('PAPER', 'LOSS', { outcomeId: 'loss', grossPnl: 2, totalCost: 3, netPnl: -1, grossReturnPercent: 2, netReturnPercent: -1 }), outcome('PAPER', 'NEUTRAL'), outcome('PAPER', 'EXPIRED')]) await persistSignalOutcome(repo, row); const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER', minimumSampleSize: 4 }); assert.deepEqual([model.wins, model.losses, model.neutral, model.expired], [1, 1, 1, 1]); assert.equal(model.netProfitableRate, 75); assert.equal(model.averageMfe, 6); assert.equal(model.averageMae, -2); assert.equal(model.totalCosts, 6); assert.ok(model.hitRateWilson95); assert.equal(profitFirstPerformanceEvidence(model).status, 'EVIDENCED'); });
  it('enforces user isolation and caller-versioned recent policy', async () => { const repo = new MemoryRepository(); await persistSignalEvent(repo, event('user-a')); await persistSignalEvent(repo, event('user-b')); assert.equal((await repo.listSignals('user-a')).length, 1); const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER', recentPolicy: { version: 'recent-v1', since: '2026-08-15T00:00:00.000Z' } }); assert.equal(model.recentPolicyVersion, 'recent-v1'); assert.equal(model.totalSignals, 1); });
  it('rejects future leakage and temporal outcome inversion', () => { assert.throws(() => buildPersistentSignalEvent({ ...event(), featureCutoffTimestamp: '2026-08-15T00:01:00.000Z' }), /FUTURE_LEAKAGE/); assert.throws(() => outcome('PAPER', 'WIN', { exitTime: '2026-08-15T00:00:30.000Z' }), /TEMPORAL_ORDER/); });
  it('connects canonical Paper producer events exactly once and fail-closes identity drift', async () => {
    const repo = new MemoryRepository();
    const adapter = createPaperLoopSignalLearningAdapter(repo, 'user-a');
    const loopIdentity = { strategyId: 'family', strategyVersion: 'v1', parameterHash: 'params-a', researchCodeSha: 'a'.repeat(40), costPolicyVersion: 'cost-v1', executionPolicyVersion: 'execution-v1' };
    const signalInput: any = {
      cycle: { evaluatedAtMs: Date.parse('2026-08-15T00:00:01.000Z') },
      identity: loopIdentity,
      candidate: { signal: { signalId: 'sig-1', learningSnapshot: snapshot }, profitEvidence: { status: 'READY' }, riskEvidence: { status: 'APPROVED' }, execution: { dataEvidence: { provider: 'BITGET_PUBLIC', provenance: 'public' } } },
      sample: { status: 'OPEN', identity: { signalId: 'sig-1' } },
    };
    assert.equal((await adapter.persistSignal(signalInput)).inserted, true);
    assert.equal((await adapter.persistSignal(signalInput)).inserted, false);
    const settlementInput: any = {
      cycle: { evaluatedAtMs: Date.parse('2026-08-15T01:01:00.000Z') },
      identity: loopIdentity,
      position: { signalId: 'sig-1' },
      settlement: {
        settlementId: 'paper-settlement-1', outcome: 'LOSS',
        entryEvaluatedAtMs: Date.parse('2026-08-15T00:01:00.000Z'), settledAtMs: Date.parse('2026-08-15T01:01:00.000Z'), holdingMs: 3_600_000,
        strategyId: 'family', strategyVersion: 'v1', parameterHash: 'params-a', researchCodeSha: 'a'.repeat(40), costPolicyVersion: 'cost-v1',
        mfePercent: 2, maePercent: -3, grossPnl: 2, totalExplicitCost: 3, netPnl: -1, grossReturnPercent: 2, netReturnPercent: -1,
      },
    };
    assert.equal((await adapter.persistOutcome(settlementInput)).inserted, true);
    assert.equal((await adapter.persistOutcome(settlementInput)).inserted, false);
    const paper = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER', minimumSampleSize: 1 });
    assert.equal(paper.sampleSize, 1); assert.equal(paper.netProfitableRate, 0); assert.equal(paper.totalCosts, 3);
    await assert.rejects(() => adapter.persistOutcome({ ...settlementInput, identity: { ...loopIdentity, parameterHash: 'drifted' } }), /IDENTITY_MISMATCH/);
  });
});

// ── P3-4MARKET-SIGNAL-EVAL: 4시장 자연 표본 · 평가가능/MISSING 분리 ──────────────
type SignalSpec = Readonly<{ signalId: string; market: SignalPerformanceMarket; direction?: string; stopLoss?: number | null; target1?: number | null }>;

function makeSnapshot(spec: SignalSpec) {
  return createImmutableSignalSnapshot({
    signalId: spec.signalId, timestamp: '2026-08-15T00:00:00.000Z', market: spec.market,
    symbol: spec.market === 'CRYPTO_FUTURES' ? 'BTCUSDT' : 'SAMPLE', symbolName: null,
    strategyHorizon: 'SWING', direction: (spec.direction ?? (spec.market === 'CRYPTO_FUTURES' ? 'LONG' : 'BUY')) as any,
    signalScore: 80, displayConfidence: null, referencePrice: 100, entryPrice: 100,
    stopLoss: spec.stopLoss === undefined ? 95 : spec.stopLoss,
    target1: spec.target1 === undefined ? 105 : spec.target1,
    target2: null, riskReward: 1, timeframes: ['1h'], strategyProfileVersion: 'family:v1',
    indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {}, volatilityContext: {}, trendContext: {},
    marketRegime: 'SIDEWAYS', liquidityContext: {}, aiValidatorResult: null, riskEngineResult: { status: 'PASS' },
    dataProvenance: ['BITGET_PUBLIC'], dataTimestamp: '2026-08-14T23:59:00.000Z',
  } as any);
}

function makeEvent(spec: SignalSpec) {
  const snap = makeSnapshot(spec);
  return buildPersistentSignalEvent({ ownerId: 'user-a', signalId: snap.signalId, snapshot: snap, identity, featureCutoffTimestamp: snap.dataTimestamp, profitFirstEvidence: null, dataHealth: { status: 'READY' }, providerProvenance: ['BITGET_PUBLIC'], createdAt: '2026-08-15T00:00:01.000Z' });
}

function makeOutcome(signal: PersistentSignalEvent, status: 'WIN' | 'LOSS' | 'NEUTRAL' | 'EXPIRED', values: Partial<Omit<PersistentSignalOutcome, 'schemaVersion' | 'executionAuthority'>> = {}) {
  return buildPersistentSignalOutcome({ ownerId: 'user-a', outcomeId: `${signal.signalId}-${status}`, signalId: signal.signalId, source: 'PAPER', outcome: status, entryTime: '2026-08-15T00:01:00.000Z', exitTime: '2026-08-15T01:01:00.000Z', resolvedAt: '2026-08-15T01:01:01.000Z', resolutionSource: 'PAPER_CANONICAL', mfePercent: 6, maePercent: -2, targetBeforeStop: status === 'WIN', grossPnl: 5, totalCost: 1, netPnl: 4, grossReturnPercent: 5, netReturnPercent: 4, holdingDurationMs: 3_600_000, ...values }, signal);
}

function marketRow(model: SignalPerformanceReadModel, market: SignalPerformanceMarket) {
  const row = model.markets.find((entry) => entry.market === market);
  assert.ok(row, `${market} breakdown must always be present`);
  return row;
}

describe('4-market signal-eval sample accounting', () => {
  it('separates natural, evaluable, pending and MISSING samples per market instead of collapsing them', async () => {
    const repo = new MemoryRepository();
    const krEvaluable = makeEvent({ signalId: 'kr-eval', market: 'KR_STOCK' });
    const krMissing = makeEvent({ signalId: 'kr-missing', market: 'KR_STOCK', stopLoss: null, target1: null });
    const usWin = makeEvent({ signalId: 'us-win', market: 'US_STOCK' });
    const spotEvaluable = makeEvent({ signalId: 'spot-eval', market: 'CRYPTO_SPOT' });
    const futLong = makeEvent({ signalId: 'fut-long', market: 'CRYPTO_FUTURES', direction: 'LONG' });
    const futShort = makeEvent({ signalId: 'fut-short', market: 'CRYPTO_FUTURES', direction: 'SHORT' });
    for (const signal of [krEvaluable, krMissing, usWin, spotEvaluable, futLong, futShort]) await persistSignalEvent(repo, signal);
    await persistSignalOutcome(repo, makeOutcome(usWin, 'WIN'));

    const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER' });
    assert.deepEqual(model.markets.map((row) => row.market), ['KR_STOCK', 'US_STOCK', 'CRYPTO_SPOT', 'CRYPTO_FUTURES']);
    assert.equal(model.totalSignals, 6);
    assert.equal(model.evaluableSignals, 5);
    assert.equal(model.missingSignals, 1);
    assert.equal(model.pendingSignals, 4);
    assert.equal(model.resolvedSignals, 1);

    const kr = marketRow(model, 'KR_STOCK');
    assert.deepEqual([kr.naturalSignals, kr.evaluableSignals, kr.missingSignals, kr.pendingSignals, kr.sampleSize], [2, 1, 1, 1, 0]);
    assert.deepEqual(kr.missingReasons, { STOP_LOSS_MISSING: 1, TARGET1_MISSING: 1 });
    assert.equal(kr.evidenceState, 'INSUFFICIENT_SAMPLE');
    assert.equal(kr.hitRate, null);

    const us = marketRow(model, 'US_STOCK');
    assert.deepEqual([us.naturalSignals, us.evaluableSignals, us.missingSignals, us.pendingSignals, us.sampleSize, us.wins], [1, 1, 0, 0, 1, 1]);
    assert.equal(us.evidenceState, 'PARTIAL');
    assert.equal(us.hitRate, null, 'a 1-sample market must not publish a hit rate');

    const spot = marketRow(model, 'CRYPTO_SPOT');
    assert.deepEqual([spot.naturalSignals, spot.evaluableSignals, spot.missingSignals, spot.pendingSignals], [1, 1, 0, 1]);

    const futures = marketRow(model, 'CRYPTO_FUTURES');
    assert.deepEqual([futures.naturalSignals, futures.evaluableSignals, futures.missingSignals, futures.pendingSignals, futures.sampleSize], [2, 2, 0, 2, 0]);
    assert.equal(futures.directionPolicy, 'LONG_SHORT');
    assert.equal(model.directionIntegrity.violations, 0);
  });

  it('keeps MISSING samples out of win/loss/zero buckets and reports the missing reason codes', async () => {
    const repo = new MemoryRepository();
    await persistSignalEvent(repo, makeEvent({ signalId: 'kr-no-stop', market: 'KR_STOCK', stopLoss: null }));
    const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER' });
    assert.equal(model.evaluableSignals, 0);
    assert.equal(model.missingSignals, 1);
    assert.deepEqual(model.missingReasons, { STOP_LOSS_MISSING: 1 });
    assert.deepEqual([model.wins, model.losses, model.neutral, model.expired], [0, 0, 0, 0]);
    assert.equal(model.sampleSize, 0);
    assert.equal(model.hitRate, null);
    assert.equal(model.tpBeforeSlRate, null);
    assert.equal(model.evidenceState, 'INSUFFICIENT_SAMPLE');
    assert.equal(profitFirstPerformanceEvidence(model).status, 'NOT_EVIDENCED');
    const kr = marketRow(model, 'KR_STOCK');
    assert.equal(kr.missingSignals, 1);
    assert.equal(kr.sampleSize, 0);
    assert.equal(kr.hitRate, null);
    assert.equal(kr.evidenceState, 'INSUFFICIENT_SAMPLE');
  });

  it('flags negative directions on LONG-only markets while allowing SHORT on CRYPTO_FUTURES', async () => {
    const repo = new MemoryRepository();
    for (const spec of [
      { signalId: 'kr-sell', market: 'KR_STOCK', direction: 'SELL' },
      { signalId: 'us-short', market: 'US_STOCK', direction: 'SHORT' },
      { signalId: 'spot-sell', market: 'CRYPTO_SPOT', direction: 'SELL' },
      { signalId: 'fut-short', market: 'CRYPTO_FUTURES', direction: 'SHORT' },
      { signalId: 'fut-long', market: 'CRYPTO_FUTURES', direction: 'LONG' },
      { signalId: 'kr-buy', market: 'KR_STOCK', direction: 'BUY' },
    ] as SignalSpec[]) await persistSignalEvent(repo, makeEvent(spec));

    const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER' });
    assert.equal(model.directionIntegrity.violations, 3);
    assert.equal(marketRow(model, 'KR_STOCK').unsupportedDirectionSignals, 1);
    assert.equal(marketRow(model, 'US_STOCK').unsupportedDirectionSignals, 1);
    assert.equal(marketRow(model, 'CRYPTO_SPOT').unsupportedDirectionSignals, 1);
    assert.equal(marketRow(model, 'CRYPTO_FUTURES').unsupportedDirectionSignals, 0, 'SHORT is a supported futures direction');
    assert.equal(model.directionIntegrity.byMarket.KR_STOCK!.directionPolicy, 'LONG_ONLY');
    assert.equal(model.directionIntegrity.byMarket.CRYPTO_FUTURES!.directionPolicy, 'LONG_SHORT');
    assert.deepEqual([...model.directionIntegrity.byMarket.CRYPTO_FUTURES!.observedDirections].sort(), ['LONG', 'SHORT']);
    assert.deepEqual([...model.directionIntegrity.byMarket.KR_STOCK!.observedDirections].sort(), ['BUY', 'SELL']);
    assert.equal(model.directionIntegrity.byMarket.KR_STOCK!.unsupportedSignals, 1);
  });

  it('counts only the evidence that actually exists instead of substituting zero', async () => {
    const repo = new MemoryRepository();
    const withEvidence = makeEvent({ signalId: 'sig-a', market: 'US_STOCK' });
    const withoutEvidence = makeEvent({ signalId: 'sig-b', market: 'US_STOCK' });
    await persistSignalEvent(repo, withEvidence);
    await persistSignalEvent(repo, withoutEvidence);
    await persistSignalOutcome(repo, makeOutcome(withEvidence, 'WIN'));
    await persistSignalOutcome(repo, makeOutcome(withoutEvidence, 'LOSS', {
      mfePercent: null, maePercent: null, targetBeforeStop: null,
      grossPnl: null, totalCost: null, netPnl: null, grossReturnPercent: null, netReturnPercent: null,
    }));

    const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER', minimumSampleSize: 2 });
    assert.deepEqual(model.outcomeCoverage, { withTargetBeforeStop: 1, withNetReturn: 1, withMfeMae: 1 });
    assert.equal(model.totalCosts, null, 'a partially reported cost column must not be summed into a fake total');
    assert.equal(model.averageMfe, 6);
    assert.equal(model.sampleSize, 2);
    assert.deepEqual([model.wins, model.losses], [1, 1]);
    assert.equal(model.hitRate, 50);
  });

  it('reports every market row even when a market has no natural sample', async () => {
    const repo = new MemoryRepository();
    const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'PAPER' });
    assert.equal(model.markets.length, 4);
    for (const row of model.markets) {
      assert.deepEqual([row.naturalSignals, row.evaluableSignals, row.missingSignals, row.sampleSize], [0, 0, 0, 0]);
      assert.equal(row.evidenceState, 'INSUFFICIENT_SAMPLE');
      assert.equal(row.hitRate, null);
    }
  });

  it('reports invalid prices and unparsable timestamps as MISSING reasons', () => {
    const valid = makeSnapshot({ signalId: 'sig-valid', market: 'KR_STOCK' });
    assert.deepEqual(signalEvaluability(valid), { evaluable: true, reasons: [] });
    const broken = signalEvaluability({ ...valid, entryPrice: 0, stopLoss: -5, target1: 0, timestamp: 'nope', dataTimestamp: 'bad' } as any);
    assert.equal(broken.evaluable, false);
    assert.deepEqual([...broken.reasons].sort(), ['DATA_TIMESTAMP_INVALID', 'ENTRY_PRICE_INVALID', 'SIGNAL_TIMESTAMP_INVALID', 'STOP_LOSS_INVALID', 'TARGET1_INVALID']);
    const absent = signalEvaluability({ ...valid, stopLoss: null, target1: null } as any);
    assert.deepEqual([...absent.reasons].sort(), ['STOP_LOSS_MISSING', 'TARGET1_MISSING']);
  });
});
