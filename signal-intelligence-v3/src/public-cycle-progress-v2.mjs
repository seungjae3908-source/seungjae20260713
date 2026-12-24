// Research cursor progress is never candidate, OOS, profitability or Paper authority.
const sources = {
  KR_STOCK: ['krx-symbol-master'],
  US_STOCK: ['finnhub-symbol-master', 'nasdaq-trader-public-directory'],
  CRYPTO_SPOT: ['upbit-public'], CRYPTO_FUTURES: ['bitget-public'],
};
const count = value => Number.isSafeInteger(value) && value >= 0;
const lanes = ['KR', 'US', 'SPOT', 'FUTURES'].flatMap(m =>
  ['SCALPING_15M', m === 'SPOT' ? 'SWING_4H' : 'SWING_60M', 'MID_LONG_1D'].map(p => `${m}_${p}`));
const marketForLane = lane => ({ KR: 'KR_STOCK', US: 'US_STOCK', SPOT: 'CRYPTO_SPOT', FUTURES: 'CRYPTO_FUTURES' })[lane?.split('_')[0]];

// Stock producers publish the detailed counters directly. The older crypto
// response contract only publishes completed work plus per-symbol failures.
// Derive a conservative equivalent instead of turning an omitted optional
// field into a false zero in public-cycle evidence.
export function publicExecutionEvidence(execution, failures = []) {
  const completed = count(execution?.completedCount) ? execution.completedCount : 0;
  const invalidData = Math.min(completed, Array.isArray(failures)
    ? failures.filter(failure => failure?.reason === 'invalid_data').length : 0);
  const value = (candidate, fallback) => count(candidate) ? candidate : fallback;
  return {
    providerAcceptedCount: value(execution?.providerAcceptedCount, completed),
    dataSuccessCount: value(execution?.dataSuccessCount, Math.max(0, completed - invalidData)),
    insufficientDataCount: value(execution?.insufficientDataCount, invalidData),
    filteredByStrategyCount: value(execution?.filteredByStrategyCount, 0),
    staleCount: value(execution?.staleCount, 0),
  };
}

// 개별 종목이 시세 공급자 오류·타임아웃으로 빠져도, 그 실패를 기록한 채로
// 나머지 종목 페이지를 출판한다(대표 지시 2026-12-24: 한 종목 실패로 페이지 전체를
// 보류하지 말 것). 단, 우주(universe) 단위 실패·알 수 없는 실패·완료율 미달은 계속 막는다.
export const PUBLIC_PAGE_MIN_COMPLETION_RATIO = 0.6;
export const PUBLIC_PAGE_PARTIAL_REASON = 'VERIFIED_BATCH_PARTIAL_SYMBOLS';
const PER_SYMBOL_FAILURE_REASONS = new Set(['provider_error', 'timeout']);
function isSymbolFailure(failure) {
  return typeof failure?.symbol === 'string' && failure.symbol.trim() !== '' && failure.symbol !== '*'
    && PER_SYMBOL_FAILURE_REASONS.has(failure?.reason);
}

export function publicCyclePageDecision(response, market, cursor, expectedRosterId) {
  const hold = (status, reason) => ({ status, nextCursor: cursor, blockedObservationOnly: false, reason });
  const u = response?.universe, e = response?.execution;
  if (!count(cursor) || !u || !e || !Array.isArray(response.cards) || !Array.isArray(response.failures)) {
    return hold('SEARCH_FAILURE', 'MALFORMED_SOURCE_PAGE');
  }
  const providerErrors = count(e.providerErrorCount) ? e.providerErrorCount : 0;
  const timeouts = count(e.timeoutCount) ? e.timeoutCount : 0;
  const invalidDataFailures = response.failures.filter(f => f?.reason === 'invalid_data');
  const symbolFailures = response.failures.filter(isSymbolFailure);
  const hardFailure = response.failures.some(f => f?.reason !== 'invalid_data' && !isSymbolFailure(f));
  if (hardFailure
    || (u.providerErrorCount != null && u.providerErrorCount !== 0)
    || u.stale !== false || response.dataState === 'stale' || response.dataState === 'unavailable'
    || e.cancelled !== false || e.duplicate !== false
    || ['PROVIDER_FAILURE', 'REQUEST_TIMEOUT', 'SYMBOL_MAPPING_FAILURE', 'UNIVERSE_EMPTY'].includes(response.outcome)) {
    return hold('SEARCH_FAILURE', 'PROVIDER_OR_STALE_PAGE');
  }
  const trustedSource = sources[market]?.includes(u.source) === true;
  const floor = market === 'KR_STOCK' ? 500 : market === 'US_STOCK' ? 1_000 : 1;
  if (!trustedSource || !count(u.totalCount) || u.totalCount < floor) {
    return hold('BLOCKED_DATA', 'ROSTER_NOT_ATTESTED');
  }
  // New producers bind a numeric cursor to the exact ordered roster. A list
  // insertion/removal/source change cannot silently skip or repeat symbols.
  // The three-argument legacy diagnostic remains non-authoritative; current
  // full-profile publication requires the binding contract below.
  if (expectedRosterId !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(u.rosterId ?? '')) return hold('BLOCKED_DATA', 'ROSTER_ID_UNAVAILABLE');
    if (cursor > 0 && expectedRosterId !== u.rosterId) {
      return { status: 'BLOCKED_DATA', nextCursor: 0, blockedObservationOnly: true, reason: 'ROSTER_CHANGED_RESTART' };
    }
  }
  // A listing removal can leave the persisted cursor beyond the current roster.
  if (cursor >= u.totalCount && u.cursor === u.totalCount
    && e.requestedCount === 0 && e.startedCount === 0 && e.completedCount === 0) {
    return { status: 'BLOCKED_DATA', nextCursor: 0, blockedObservationOnly: true, reason: 'ROSTER_SHRUNK_RESTART' };
  }
  const requested = e.requestedCount, started = e.startedCount, completed = e.completedCount;
  const completeCounts = count(requested) && requested > 0 && started === requested && count(completed) && completed <= requested;
  if (u.cursor !== cursor || !completeCounts) {
    return hold('SEARCH_FAILURE', 'PAGE_NOT_COMPLETED');
  }
  const strictComplete = completed === requested && providerErrors === 0 && timeouts === 0
    && e.timedOut !== true && e.partial !== true && response.failures.length === 0;
  // 종목 단위 실패만 있는 부분 페이지: 실패 종목을 기록하고 나머지를 출판한다.
  const symbolPartial = !strictComplete && invalidDataFailures.length === 0 && symbolFailures.length > 0
    && completed + symbolFailures.length === requested
    && completed / requested >= PUBLIC_PAGE_MIN_COMPLETION_RATIO
    && (providerErrors + timeouts) > 0
    && (providerErrors + timeouts) <= symbolFailures.length;
  // 공급자 오류·타임아웃 숫자만 있고 실패 목록이 이를 설명하지 못하면 부분 페이지라도 받지 않는다.
  if (!strictComplete && !symbolPartial && symbolFailures.length === 0
    && (providerErrors > 0 || timeouts > 0 || e.timedOut === true)) {
    return hold('SEARCH_FAILURE', 'PROVIDER_OR_STALE_PAGE');
  }
  if (!strictComplete && !symbolPartial && invalidDataFailures.length === 0
    && (completed !== requested || response.failures.length > 0)) {
    return hold('SEARCH_FAILURE', 'PAGE_NOT_COMPLETED');
  }
  if (!strictComplete && !symbolPartial && completed !== requested) {
    return hold('SEARCH_FAILURE', 'PAGE_NOT_COMPLETED');
  }
  const end = cursor + requested;
  if (end > u.totalCount || (u.nextCursor === null ? end !== u.totalCount : u.nextCursor !== end || end >= u.totalCount)) {
    return hold('SEARCH_FAILURE', 'CURSOR_EVIDENCE_MISMATCH');
  }
  if ((response.outcome === 'VALID_ZERO_SIGNAL' && response.cards.length > 0)
    || (response.outcome === 'CANDIDATES_AVAILABLE' && response.cards.length === 0)) {
    return hold('SEARCH_FAILURE', 'OUTCOME_CARD_MISMATCH');
  }
  if (symbolPartial) {
    const failedSymbols = symbolFailures.map(f => String(f.symbol).slice(0, 30));
    return {
      status: response.cards.length ? 'CANDIDATES_AVAILABLE' : 'VALID_NO_TRADE',
      nextCursor: u.nextCursor === null ? 0 : end,
      blockedObservationOnly: false,
      reason: PUBLIC_PAGE_PARTIAL_REASON,
      failedSymbols,
      failedSymbolCount: symbolFailures.length,
    };
  }
  const blocked = u.partial !== false || e.partial !== false || response.dataState !== 'complete' || response.failures.length > 0;
  return {
    status: blocked ? 'BLOCKED_DATA' : response.cards.length ? 'CANDIDATES_AVAILABLE' : 'VALID_NO_TRADE',
    nextCursor: u.nextCursor === null ? 0 : end,
    blockedObservationOnly: blocked,
    reason: blocked ? 'BLOCKED_RESEARCH_ROTATION_ONLY' : 'VERIFIED_BATCH',
  };
}

// Only this cycle's fully verified pages may publish new lists/events.
// Retained history remains available in rows for research, never fresh alerts.
export function currentPublicCyclePublication(snapshot) {
  const empty = () => ({ lists: Object.fromEntries(Object.keys(snapshot?.lists ?? {}).map(k => [k, []])), events: [], currentPageReady: false });
  const coverage = snapshot?.coverage, cycle = snapshot?.sourceCycleId;
  if (snapshot?.rosterBindingVersion !== 1 || typeof cycle !== 'string' || !cycle || !Array.isArray(coverage) || coverage.length !== 12
    || new Set(coverage.map(r => r?.laneId)).size !== 12 || coverage.some(r => !lanes.includes(r?.laneId))) return empty();
  const verified = coverage.filter(r => {
    const e = r.pageExecution;
    const expectedEnd = r.cursorBefore + e?.requestedCount;
    const base = r.sourceCycleId === cycle && marketForLane(r.laneId) === r.market
      && /^[a-f0-9]{64}$/.test(r.rosterId ?? '') && r.cursorRotationReason !== 'ROSTER_CHANGED_RESTART'
      && sources[r.market]?.includes(r.universeSource)
      && ['CANDIDATES_AVAILABLE', 'VALID_NO_TRADE'].includes(r.status)
      && r.universePartial === false && r.universeStale === false
      && r.universeProviderErrors === 0
      && r.cursorRotatedBlockedOnly !== true && count(r.cursorBefore)
      && count(r.totalUniverse) && r.totalUniverse >= (r.market === 'KR_STOCK' ? 500 : r.market === 'US_STOCK' ? 1000 : 1)
      && count(e?.requestedCount) && e.requestedCount > 0
      && e.startedCount === e.requestedCount
      && expectedEnd <= r.totalUniverse
      && r.cursorAfter === (expectedEnd === r.totalUniverse ? 0 : expectedEnd);
    if (!base) return false;
    const strict = r.responseDataState === 'complete'
      && r.providerErrors === 0 && r.timeouts === 0
      && e.completedCount === e.requestedCount
      && e.failuresObserved === 0 && e.partial === false && e.timedOut === false && e.cancelled === false;
    if (strict) return true;
    // 종목 단위 실패가 기록된 부분 페이지: 실패 종목을 기록한 채 나머지 페이지를 내보낸다.
    if (r.cursorRotationReason !== PUBLIC_PAGE_PARTIAL_REASON) return false;
    if (!['complete', 'partial'].includes(r.responseDataState)) return false;
    if (!count(e.completedCount) || !count(e.failuresObserved) || e.failuresObserved < 1) return false;
    if (e.completedCount + e.failuresObserved !== e.requestedCount) return false;
    if (e.completedCount / e.requestedCount < PUBLIC_PAGE_MIN_COMPLETION_RATIO) return false;
    if ((count(r.providerErrors) ? r.providerErrors : 0) + (count(r.timeouts) ? r.timeouts : 0) > e.failuresObserved) return false;
    if (e.cancelled !== false) return false;
    if (count(r.failedSymbolCount) && r.failedSymbolCount !== e.failuresObserved) return false;
    return true;
  });
  const byLane = new Map(verified.map(r => [r.laneId, r]));
  const allowed = new Set((snapshot.rows ?? []).filter(row => {
    const p = row?.provenance, lane = byLane.get(p?.laneId);
    return lane && row.market === lane.market && p.sourceCycleId === cycle && p.cursor === lane.cursorBefore && p.rosterId === lane.rosterId;
  }).map(row => row.id));
  return {
    lists: Object.fromEntries(Object.entries(snapshot.lists ?? {}).map(([key, rows]) => [key, rows.filter(row => allowed.has(row.id))])),
    events: (snapshot.events ?? []).filter(event => allowed.has(event.id)),
    currentPageReady: verified.length === 12,
  };
}
