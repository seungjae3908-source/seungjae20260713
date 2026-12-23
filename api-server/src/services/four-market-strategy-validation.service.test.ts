import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateFourMarketWalkForward,
  validateLaneWalkForward,
  type StrategyTrade,
} from './four-market-strategy-validation.service';

function series(lane: StrategyTrade['lane'], pnls: number[]): StrategyTrade[] {
  return pnls.map((pnl, index) => ({
    id: `${lane}-${index}`,
    lane,
    closedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    netPnl: pnl,
  }));
}

test('워크포워드: 표본이 최소보다 적으면 INSUFFICIENT(승격 불가)', () => {
  const result = validateLaneWalkForward('CRYPTO_FUTURES', series('CRYPTO_FUTURES', Array.from({ length: 10 }, () => 1)));
  assert.equal(result.status, 'INSUFFICIENT');
  assert.equal(result.allowedForPaperForward, false);
  assert.match(result.reasons[0]!, /^MIN_TRADES:/);
});

test('워크포워드: 검증 구간이 모두 양수 순손익·승률 50% 이상이면 PROMOTE_CANDIDATE', () => {
  const pnls = [...Array.from({ length: 12 }, () => 1), ...Array.from({ length: 18 }, (_, i) => (i % 3 === 0 ? -0.5 : 1.5))];
  const result = validateLaneWalkForward('KR_STOCK', series('KR_STOCK', pnls));
  assert.equal(result.status, 'PROMOTE_CANDIDATE');
  assert.equal(result.allowedForPaperForward, true);
  assert.equal(result.folds.length, 3);
  assert.ok((result.overallTestNetPnl ?? 0) > 0);
});

test('워크포워드: 검증 구간 순손익이 음수면 REJECT', () => {
  const pnls = [...Array.from({ length: 12 }, () => 1), ...Array.from({ length: 18 }, (_, i) => (i % 2 === 0 ? -1 : 0.2))];
  const result = validateLaneWalkForward('US_STOCK', series('US_STOCK', pnls));
  assert.equal(result.status, 'REJECT');
  assert.equal(result.allowedForPaperForward, false);
  assert.ok(result.reasons.length > 0);
});

test('4시장 검증: 시장별로 분리 판정하고 데이터 없는 시장은 보류한다', () => {
  const trades = [
    ...series('CRYPTO_FUTURES', [...Array.from({ length: 12 }, () => 1), ...Array.from({ length: 18 }, (_, i) => (i % 3 === 0 ? -0.5 : 1.5))]),
  ];
  const result = validateFourMarketWalkForward(trades, { now: new Date(Date.UTC(2026, 11, 19)) });
  assert.equal(result.lanes.length, 4);
  assert.equal(result.lanes.find((row) => row.lane === 'CRYPTO_FUTURES')?.status, 'PROMOTE_CANDIDATE');
  assert.equal(result.lanes.find((row) => row.lane === 'CRYPTO_SPOT')?.status, 'INSUFFICIENT');
  assert.equal(result.allLanesReady, false);
  assert.equal(result.executionAuthority, 'NONE');
});
