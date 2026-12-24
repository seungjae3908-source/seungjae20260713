import test from 'node:test';
import assert from 'node:assert/strict';
import {
  publicCyclePageDecision,
  currentPublicCyclePublication,
  publicExecutionEvidence,
} from '../src/public-cycle-progress-v2.mjs';

function page(overrides = {}) {
  return { cards: [], failures: [], outcome: 'VALID_ZERO_SIGNAL', dataState: 'complete',
    universe: { source: 'krx-symbol-master', totalCount: 2000, cursor: 0, nextCursor: 5, partial: false, stale: false },
    execution: { requestedCount: 5, startedCount: 5, completedCount: 5, providerErrorCount: 0, timeoutCount: 0,
      partial: false, timedOut: false, cancelled: false, duplicate: false }, ...overrides };
}

test('incomplete roster rotates only a fully completed research page; it cannot publish candidates', () => {
  const p = page(); p.universe.partial = true;
  assert.deepEqual(publicCyclePageDecision(p, 'KR_STOCK', 0), {
    status: 'BLOCKED_DATA', nextCursor: 5, blockedObservationOnly: true, reason: 'BLOCKED_RESEARCH_ROTATION_ONLY',
  });
  p.execution.completedCount = 4;
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 0).nextCursor, 0);
  p.execution.completedCount = 5; p.execution.providerErrorCount = 1;
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 0).nextCursor, 0);
});

test('cursor jumps, unknown/cross-market rosters, premature end and stale pages fail closed', () => {
  for (const mutate of [p => p.universe.nextCursor = 6, p => p.universe.nextCursor = null,
    p => p.universe.source = 'upbit-public', p => p.universe.stale = true,
    p => p.execution.timeoutCount = 1, p => p.failures.push({ reason: 'provider_error' })]) {
    const p = page(); mutate(p);
    const result = publicCyclePageDecision(p, 'KR_STOCK', 0);
    assert.equal(result.nextCursor, 0); assert.notEqual(result.status, 'VALID_NO_TRADE');
  }
  const p = page(); p.universe.cursor = 1995; p.universe.nextCursor = null;
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 1995).nextCursor, 0);
  p.universe.cursor = 2000; p.execution.requestedCount = p.execution.startedCount = p.execution.completedCount = 0;
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 2005).reason, 'ROSTER_SHRUNK_RESTART');
});

test('invalid candle evidence may progress research but never becomes a valid no-trade or candidate page', () => {
  const p = page({ failures: [{ reason: 'invalid_data' }], dataState: 'untrusted' });
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 0).status, 'BLOCKED_DATA');
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 0).nextCursor, 5);
  p.outcome = 'CANDIDATES_AVAILABLE';
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 0).status, 'SEARCH_FAILURE');
});

test('legacy crypto execution evidence counts completed public data without inventing invalid rows', () => {
  assert.deepEqual(publicExecutionEvidence({ completedCount: 10 }, []), {
    providerAcceptedCount: 10,
    dataSuccessCount: 10,
    insufficientDataCount: 0,
    filteredByStrategyCount: 0,
    staleCount: 0,
  });
  assert.deepEqual(publicExecutionEvidence({ completedCount: 5 }, [
    { reason: 'invalid_data' }, { reason: 'provider_error' },
  ]), {
    providerAcceptedCount: 5,
    dataSuccessCount: 4,
    insufficientDataCount: 1,
    filteredByStrategyCount: 0,
    staleCount: 0,
  });
});

test('explicit producer counters take precedence and malformed counters fail to conservative values', () => {
  assert.deepEqual(publicExecutionEvidence({
    completedCount: 8,
    providerAcceptedCount: 7,
    dataSuccessCount: 6,
    insufficientDataCount: 1,
    filteredByStrategyCount: 2,
    staleCount: 3,
  }, [{ reason: 'invalid_data' }]), {
    providerAcceptedCount: 7,
    dataSuccessCount: 6,
    insufficientDataCount: 1,
    filteredByStrategyCount: 2,
    staleCount: 3,
  });
  assert.deepEqual(publicExecutionEvidence({ completedCount: -1 }, [{ reason: 'invalid_data' }]), {
    providerAcceptedCount: 0,
    dataSuccessCount: 0,
    insufficientDataCount: 0,
    filteredByStrategyCount: 0,
    staleCount: 0,
  });
});

function snapshot() {
  const markets = { KR: ['KR_STOCK', 'krx-symbol-master'], US: ['US_STOCK', 'nasdaq-trader-public-directory'],
    SPOT: ['CRYPTO_SPOT', 'upbit-public'], FUTURES: ['CRYPTO_FUTURES', 'bitget-public'] };
  const coverage = Object.entries(markets).flatMap(([prefix, [market, source]]) =>
    ['SCALPING_15M', prefix === 'SPOT' ? 'SWING_4H' : 'SWING_60M', 'MID_LONG_1D'].map(p => ({
      laneId: `${prefix}_${p}`, market, sourceCycleId: 'now', status: 'VALID_NO_TRADE', universeSource: source,
      rosterId: 'a'.repeat(64),
      universePartial: false, universeStale: false, universeProviderErrors: 0, responseDataState: 'complete',
      providerErrors: 0, timeouts: 0, cursorBefore: 0, cursorAfter: 5, totalUniverse: 2000,
      pageExecution: { requestedCount: 5, startedCount: 5, completedCount: 5, failuresObserved: 0,
        partial: false, timedOut: false, cancelled: false },
    })));
  const rows = ['now', 'old'].map(cycle => ({ id: cycle, market: 'KR_STOCK',
    provenance: { laneId: 'KR_SCALPING_15M', cursor: 0, sourceCycleId: cycle, rosterId: 'a'.repeat(64) } }));
  return { rosterBindingVersion: 1, sourceCycleId: 'now', coverage, rows, lists: { krBuy: rows }, events: rows.map(r => ({ id: r.id })) };
}

test('retained historical rows cannot be reissued as current signals or events even at the same cursor', () => {
  const s = snapshot();
  const result = currentPublicCyclePublication(s);
  assert.equal(result.currentPageReady, true);
  assert.deepEqual(result.lists.krBuy.map(r => r.id), ['now']);
  assert.deepEqual(result.events.map(r => r.id), ['now']);
  s.coverage[0].universePartial = true;
  assert.equal(currentPublicCyclePublication(s).currentPageReady, false);
  assert.deepEqual(currentPublicCyclePublication(s).lists.krBuy, []);
  s.coverage[0] = s.coverage[1];
  assert.deepEqual(currentPublicCyclePublication(s).events, []);
});

test('a changed or previously unbound roster restarts the cursor without publishing a page', () => {
  const p = page(); p.universe.rosterId = 'a'.repeat(64); p.universe.cursor = 20; p.universe.nextCursor = 25;
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 20, 'a'.repeat(64)).nextCursor, 25);
  for (const previous of [null, 'b'.repeat(64)]) {
    const decision = publicCyclePageDecision(p, 'KR_STOCK', 20, previous);
    assert.equal(decision.nextCursor, 0); assert.equal(decision.status, 'BLOCKED_DATA');
    assert.equal(decision.reason, 'ROSTER_CHANGED_RESTART');
  }
  delete p.universe.rosterId;
  assert.equal(publicCyclePageDecision(p, 'KR_STOCK', 20, 'a'.repeat(64)).reason, 'ROSTER_ID_UNAVAILABLE');
});

test('current publication requires current roster binding, not just matching cycle and numeric cursor', () => {
  const s = snapshot(); s.rows[0].provenance.rosterId = 'b'.repeat(64);
  assert.deepEqual(currentPublicCyclePublication(s).events, []);
  delete s.rosterBindingVersion;
  assert.equal(currentPublicCyclePublication(s).currentPageReady, false);
  assert.deepEqual(currentPublicCyclePublication(s).lists.krBuy, []);
});

// ── 2026-12-24 대표 지시: 한 종목 실패로 페이지 전체를 보류하지 않는다 ──
test('a page with per-symbol provider failures publishes the rest and records the failed symbols', () => {
  const p = page({
    cards: [{ signalId: 's1' }],
    outcome: 'CANDIDATES_AVAILABLE',
    dataState: 'partial',
    failures: ['005930', '000660', '005380', '068270', '051910'].map((symbol) => ({ symbol, reason: 'provider_error', message: 'x' })),
    execution: { requestedCount: 20, startedCount: 20, completedCount: 15, providerErrorCount: 5, timeoutCount: 0,
      partial: true, timedOut: false, cancelled: false, duplicate: false },
    universe: { source: 'krx-symbol-master', totalCount: 2000, cursor: 0, nextCursor: 20, partial: false, stale: false },
  });
  const decision = publicCyclePageDecision(p, 'KR_STOCK', 0);
  assert.equal(decision.status, 'CANDIDATES_AVAILABLE');
  assert.equal(decision.reason, 'VERIFIED_BATCH_PARTIAL_SYMBOLS');
  assert.equal(decision.nextCursor, 20);
  assert.equal(decision.blockedObservationOnly, false);
  assert.deepEqual(decision.failedSymbols, ['005930', '000660', '005380', '068270', '051910']);
  assert.equal(decision.failedSymbolCount, 5);
});

test('a page that timed out on a few symbols still publishes when at least 60% completed', () => {
  const p = page({
    outcome: 'VALID_ZERO_SIGNAL', dataState: 'partial',
    failures: [...['A', 'B', 'C'].map((symbol) => ({ symbol, reason: 'provider_error' })), ...['D', 'E', 'F'].map((symbol) => ({ symbol, reason: 'timeout' }))],
    execution: { requestedCount: 20, startedCount: 20, completedCount: 14, providerErrorCount: 3, timeoutCount: 3,
      partial: true, timedOut: true, cancelled: false, duplicate: false },
    universe: { source: 'krx-symbol-master', totalCount: 2000, cursor: 0, nextCursor: 20, partial: false, stale: false },
  });
  const decision = publicCyclePageDecision(p, 'KR_STOCK', 0);
  assert.equal(decision.status, 'VALID_NO_TRADE');
  assert.equal(decision.reason, 'VERIFIED_BATCH_PARTIAL_SYMBOLS');
  assert.equal(decision.failedSymbolCount, 6);
});

test('below 60% completion, inconsistent counters, unknown failures and universe failures still fail closed', () => {
  const base = () => page({
    dataState: 'partial',
    failures: Array.from({ length: 9 }, (_, i) => ({ symbol: `S${i}`, reason: 'provider_error' })),
    execution: { requestedCount: 20, startedCount: 20, completedCount: 11, providerErrorCount: 9, timeoutCount: 0,
      partial: true, timedOut: false, cancelled: false, duplicate: false },
    universe: { source: 'krx-symbol-master', totalCount: 2000, cursor: 0, nextCursor: 20, partial: false, stale: false },
  });
  const tooFew = publicCyclePageDecision(base(), 'KR_STOCK', 0);
  assert.equal(tooFew.status, 'SEARCH_FAILURE');
  assert.equal(tooFew.nextCursor, 0);

  const mismatch = base();
  mismatch.execution.completedCount = 14; mismatch.execution.providerErrorCount = 5;
  assert.equal(publicCyclePageDecision(mismatch, 'KR_STOCK', 0).status, 'SEARCH_FAILURE');

  const unknown = base();
  unknown.execution.completedCount = 15; unknown.execution.providerErrorCount = 5;
  unknown.failures = Array.from({ length: 5 }, (_, i) => ({ symbol: `S${i}`, reason: 'weird_reason' }));
  assert.equal(publicCyclePageDecision(unknown, 'KR_STOCK', 0).status, 'SEARCH_FAILURE');

  const universeFailure = base();
  universeFailure.failures.push({ symbol: '*', reason: 'provider_error' });
  assert.equal(publicCyclePageDecision(universeFailure, 'KR_STOCK', 0).status, 'SEARCH_FAILURE');
});

test('current publication accepts a lane whose per-symbol failures are recorded and consistent', () => {
  const s = snapshot();
  const lane = s.coverage[0];
  lane.status = 'CANDIDATES_AVAILABLE';
  lane.cursorRotationReason = 'VERIFIED_BATCH_PARTIAL_SYMBOLS';
  lane.responseDataState = 'partial';
  lane.providerErrors = 5;
  lane.failedSymbolCount = 5;
  lane.failedSymbols = ['A', 'B', 'C', 'D', 'E'];
  lane.pageExecution = { requestedCount: 20, startedCount: 20, completedCount: 15, failuresObserved: 5,
    partial: true, timedOut: false, cancelled: false };
  lane.cursorAfter = 20;
  const ok = currentPublicCyclePublication(s);
  assert.equal(ok.currentPageReady, true);
  assert.deepEqual(ok.events.map((e) => e.id), ['now']);

  // 실패 기록과 숫자가 어긋나면 출판하지 않는다.
  const broken = snapshot();
  const lane2 = broken.coverage[0];
  Object.assign(lane2, {
    status: 'CANDIDATES_AVAILABLE', cursorRotationReason: 'VERIFIED_BATCH_PARTIAL_SYMBOLS', responseDataState: 'partial',
    providerErrors: 5, failedSymbolCount: 5, cursorAfter: 20,
    pageExecution: { requestedCount: 20, startedCount: 20, completedCount: 12, failuresObserved: 5, partial: true, timedOut: false, cancelled: false },
  });
  assert.equal(currentPublicCyclePublication(broken).currentPageReady, false);

  // 60% 미만 완료는 부분 페이지로도 출판하지 않는다.
  const low = snapshot();
  const lane3 = low.coverage[0];
  Object.assign(lane3, {
    status: 'VALID_NO_TRADE', cursorRotationReason: 'VERIFIED_BATCH_PARTIAL_SYMBOLS', responseDataState: 'partial',
    providerErrors: 10, failedSymbolCount: 10, cursorAfter: 20,
    pageExecution: { requestedCount: 20, startedCount: 20, completedCount: 10, failuresObserved: 10, partial: true, timedOut: false, cancelled: false },
  });
  assert.equal(currentPublicCyclePublication(low).currentPageReady, false);
});
