import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectFourMarketValidationTrades,
  cryptoFuturesTradesFromLearning,
  mapMlMarketToLane,
  parseMlLedgerRows,
} from './four-market-strategy-validation-source.service';

test('ML 원장 변환: 시장 코드 매핑과 청산 완료·netPct 유효 행만 남긴다', () => {
  assert.equal(mapMlMarketToLane('KR'), 'KR_STOCK');
  assert.equal(mapMlMarketToLane('US'), 'US_STOCK');
  assert.equal(mapMlMarketToLane('SPOT'), 'CRYPTO_SPOT');
  assert.equal(mapMlMarketToLane('FUTURES'), 'CRYPTO_FUTURES');
  assert.equal(mapMlMarketToLane('UNKNOWN'), null);
  const text = [
    JSON.stringify({ id: 'US:MSFT:long:1', market: 'US', status: 'STOP', netPct: -2.06, exitTs: '2026-12-14T14:30:00.000Z' }),
    JSON.stringify({ id: 'KR:1', market: 'KR', status: 'EXPIRED', netPct: 0.1, settledAt: '2026-12-15T00:00:00.000Z' }),
    JSON.stringify({ id: 'US:OPEN', market: 'US', status: 'OPEN', netPct: null, exitTs: null }),
    JSON.stringify({ id: 'BAD', market: 'XX', status: 'TAKE', netPct: 1, exitTs: '2026-12-14T14:30:00.000Z' }),
    '{not json',
    '',
  ].join('\n');
  const parsed = parseMlLedgerRows(text);
  assert.equal(parsed.trades.length, 2);
  assert.equal(parsed.skipped, 3);
  assert.deepEqual(parsed.trades[0], { id: 'US:MSFT:long:1', lane: 'US_STOCK', closedAt: '2026-12-14T14:30:00.000Z', netPnl: -2.06 });
  assert.equal(parsed.trades[1]!.lane, 'KR_STOCK');
});

test('거미줄 학습원장 변환: live 청산만 비용 반영 순손익으로 사용한다', () => {
  const rows = [
    { id: 'live-1', mode: 'live', status: 'closed', closedAt: '2026-12-19T11:43:37.532Z', pnlUsdt: -0.3979, costs: { netPnlUsdt: -0.5 } },
    { id: 'paper-1', mode: 'paper', status: 'closed', closedAt: '2026-12-19T11:43:37.532Z', pnlUsdt: 1 },
    { id: 'live-2', mode: 'live', status: 'open', closedAt: null, pnlUsdt: null },
    { id: 'live-3', mode: 'live', status: 'closed', closedAt: '2026-12-19T12:00:00.000Z', pnlUsdt: 2.5 },
  ];
  const parsed = cryptoFuturesTradesFromLearning(rows);
  assert.equal(parsed.trades.length, 2);
  assert.equal(parsed.trades[0]!.id, 'grid:live-1');
  assert.equal(parsed.trades[0]!.netPnl, -0.5);
  assert.equal(parsed.trades[1]!.netPnl, 2.5);
  assert.equal(parsed.skipped, 0);
});

test('4시장 수집: 코인선물은 학습원장 live 청산이 있으면 그 시장만 대체한다', () => {
  const mlText = [
    JSON.stringify({ id: 'KR:1', market: 'KR', status: 'EXPIRED', netPct: 1, exitTs: '2026-12-15T00:00:00.000Z' }),
    JSON.stringify({ id: 'F:1', market: 'FUTURES', status: 'TAKE', netPct: 3, exitTs: '2026-12-15T00:00:00.000Z' }),
  ].join('\n');
  const collected = collectFourMarketValidationTrades({
    mlLedgerText: mlText,
    learningRecords: [
      { id: 'live-1', mode: 'live', status: 'closed', closedAt: '2026-12-19T11:43:37.532Z', pnlUsdt: 1, costs: { netPnlUsdt: 0.8 } },
    ],
  });
  assert.equal(collected.trades.filter((row) => row.lane === 'CRYPTO_FUTURES').length, 1);
  assert.equal(collected.trades.find((row) => row.lane === 'CRYPTO_FUTURES')!.id, 'grid:live-1');
  assert.equal(collected.sources.countsByLane.KR_STOCK, 1);
  assert.equal(collected.sources.countsByLane.CRYPTO_FUTURES, 1);
  assert.ok(collected.sources.notes.includes('CRYPTO_FUTURES_SOURCE=GRID_LIVE_LEARNING'));

  const fallback = collectFourMarketValidationTrades({ mlLedgerText: mlText, learningRecords: [] });
  assert.equal(fallback.trades.filter((row) => row.lane === 'CRYPTO_FUTURES').length, 1);
  assert.equal(fallback.trades.find((row) => row.lane === 'CRYPTO_FUTURES')!.id, 'F:1');
  assert.ok(fallback.sources.notes.includes('CRYPTO_FUTURES_SOURCE=ML_LEDGER'));
});
