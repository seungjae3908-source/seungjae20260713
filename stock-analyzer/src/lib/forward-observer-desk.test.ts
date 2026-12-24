import test from 'node:test';
import assert from 'node:assert/strict';
import {
  blockerLabel,
  describePoolStatus,
  formatNetReturn,
  isValidForwardObserverDesk,
  laneLabel,
  marketOrderRows,
} from './forward-observer-desk.ts';

function payload() {
  return {
    ok: true,
    schemaVersion: 'forward-observer-desk-v1',
    generatedAt: '2026-12-24T07:03:11.985Z',
    stale: false,
    staleReason: null,
    note: { heading: '관찰 데스크', lead: '기록만 합니다.' },
    disclaimer: '모의 기록입니다. 실제 주문이 아니고 수익을 보장하지 않습니다.',
    totals: { observed: 65, pending: 65, settled: 0, pools: 3 },
    byMarket: [
      { market: 'KR_STOCK', observed: 19, pending: 19, settled: 0 },
      { market: 'CRYPTO_FUTURES', observed: 43, pending: 43, settled: 0 },
    ],
    pools: [{
      identityKey: 'KR_STOCK_SWING_V1_BUY|signal-profile-v1|fd70f187c8|KR_STOCK|60m|3|BUY',
      strategyId: 'KR_STOCK_SWING_V1_BUY', strategyVersion: 'signal-profile-v1', parameterHashShort: 'fd70f187c8',
      market: 'KR_STOCK', timeframe: '60m', horizon: 3, direction: 'BUY',
      observed: 19, pending: 19, settled: 0, sampleSize: 0, minimumSampleSize: 30, recentSampleSize: null,
      status: 'INSUFFICIENT_SAMPLE', reasons: ['NO_SETTLED_OBSERVATION'],
      costBps: null, expectedNetReturn: null, recentNetReturn: null, lastObservedAt: '2026-12-24T06:00:00.000Z',
    }],
    lastCycle: {
      generatedAt: '2026-12-24T07:03:11.985Z',
      lanes: [{
        laneId: 'US_SWING_60M', market: 'US_STOCK', outcome: 'CANDIDATES_AVAILABLE', scannedCards: 2,
        recorded: 0, noTrade: 2, blocked: 0, blockers: { SCANNER_SIGNAL_TERMINAL_STATE: 2 },
        symbolFailures: 3, failedSymbols: ['AACI', 'AACO', 'AADR'],
      }],
    },
    admission: { minimumSampleSize: 30, recentWindow: 10 },
    costTable: {
      approved: true, sha256Short: '65524bd1487a', approvedAt: '2026-12-14T08:03:28.849Z',
      approvedBy: '대표', intent: 'OBSERVATION ONLY',
    },
    executionAuthority: 'NONE',
    profitabilityClaimAllowed: false,
  };
}

test('desk response contract accepts the server shape and rejects drift', () => {
  assert.equal(isValidForwardObserverDesk(payload()), true);
  assert.equal(isValidForwardObserverDesk({ ...payload(), ok: false }), false);
  assert.equal(isValidForwardObserverDesk({ ...payload(), totalObserved: 3 }), true, 'extra fields are additive');
  assert.equal(isValidForwardObserverDesk({ ...payload(), totals: { observed: '3', pending: 0, settled: 0, pools: 0 } }), false);
  assert.equal(isValidForwardObserverDesk({ ...payload(), pools: [{ ...payload().pools[0], expectedNetReturn: 'n/a' }] }), false);
  assert.equal(isValidForwardObserverDesk({ ...payload(), profitabilityClaimAllowed: true }), false);
  assert.equal(isValidForwardObserverDesk({ ...payload(), executionAuthority: 'LIVE' }), false);
  assert.equal(isValidForwardObserverDesk(null), false);
});

test('missing numbers are shown as 아직 없음, never as zero or a fabricated return', () => {
  assert.equal(formatNetReturn(null), '아직 없음');
  assert.equal(formatNetReturn(undefined), '아직 없음');
  assert.equal(formatNetReturn(0), '0.00%');
  assert.equal(formatNetReturn(0.0035), '+0.35%');
  assert.equal(formatNetReturn(-0.0012), '-0.12%');
});

test('pool status speaks plainly and an unavailable cost table is never turned into a verdict', () => {
  const base = { sampleSize: 0, minimumSampleSize: 30, reasons: ['NO_SETTLED_OBSERVATION'] };
  assert.equal(describePoolStatus({ ...base, status: 'INSUFFICIENT_SAMPLE' }).title, '기록 모으는 중');
  assert.equal(describePoolStatus({ ...base, status: 'PROMOTED' }).title, '알림 후보 통과');
  assert.equal(describePoolStatus({ ...base, status: 'DEMOTED' }).title, '최근 결과가 나빠 보류');
  assert.equal(describePoolStatus({ ...base, status: 'OBSERVE_ONLY' }).title, '구경만 하는 중');
  assert.equal(describePoolStatus({ ...base, status: 'INSUFFICIENT_SAMPLE', reasons: ['APPROVED_COST_TABLE_UNAVAILABLE'] }).title, '비용표 확인 필요');
});

test('lane and blocker labels explain the last cycle in Korean', () => {
  const row = payload().lastCycle.lanes[0]!;
  assert.equal(laneLabel({ ...row, laneId: 'KR_SWING_60M', market: 'KR_STOCK' }), '국내주식 스윙 1시간봉');
  assert.equal(laneLabel({ ...row, laneId: 'SPOT_SWING_4H', market: 'CRYPTO_SPOT' }), '코인 현물 스윙 4시간봉');
  assert.equal(blockerLabel('SCANNER_SIGNAL_TERMINAL_STATE'), '이미 끝난 신호(장 마감 등)라 관찰 안 함');
  assert.equal(blockerLabel('DATA_EVIDENCE_STALE'), '자료가 오래됨(장 마감 등)');
  assert.equal(blockerLabel('SOME_NEW_CODE'), 'SOME_NEW_CODE', 'an unknown reason stays visible instead of being hidden');
  assert.deepEqual(marketOrderRows(payload().byMarket).map((line) => line.market), ['KR_STOCK', 'CRYPTO_FUTURES']);
});
