import test from 'node:test';
import assert from 'node:assert/strict';
import { computeCryptoMarketRegime, marketRegimeAllowsSide } from './crypto-market-regime.service';

function candles(closes: number[], lastOpenMs = 1_700_000_000_000) {
  return closes.map((close, i) => ({ openTimeMs: lastOpenMs + i * 300_000, close }));
}

test('시장 레짐: 상승 추세·양봉 우세·BTC 상승이면 risk_on, 숏 진입 금지', () => {
  const closes = [...new Array(80).fill(100), ...Array.from({ length: 20 }, (_, i) => 100 + i)];
  const regime = computeCryptoMarketRegime({
    btcCandles: candles(closes), btcChange24hPct: 2.5,
    symbolChanges: [
      { symbol: 'ETHUSDT', change24hPct: 3 }, { symbol: 'SOLUSDT', change24hPct: 4 },
      { symbol: 'XRPUSDT', change24hPct: 1 }, { symbol: 'DOGEUSDT', change24hPct: -0.5 },
    ],
  });
  assert.equal(regime.regime, 'risk_on');
  assert.equal(regime.btcTrend, 'up');
  assert.equal(regime.breadthUpPct, 75);
  assert.equal(marketRegimeAllowsSide('risk_on', 'short').allowed, false);
  assert.equal(marketRegimeAllowsSide('risk_on', 'long').allowed, true);
});

test('시장 레짐: BTC 급락 -4% 이하면 즉시 risk_off, 롱 진입 금지', () => {
  const regime = computeCryptoMarketRegime({
    btcCandles: candles(new Array(100).fill(100)), btcChange24hPct: -4.5,
    symbolChanges: [
      { symbol: 'ETHUSDT', change24hPct: -2 }, { symbol: 'SOLUSDT', change24hPct: -3 },
      { symbol: 'XRPUSDT', change24hPct: -1 }, { symbol: 'DOGEUSDT', change24hPct: -0.5 },
    ],
  });
  assert.equal(regime.regime, 'risk_off');
  assert.equal(marketRegimeAllowsSide('risk_off', 'long').allowed, false);
  assert.equal(marketRegimeAllowsSide('risk_off', 'short').allowed, true);
});

test('시장 레짐: 데이터가 없으면 neutral(판단 보류)', () => {
  const regime = computeCryptoMarketRegime({ btcCandles: [], btcChange24hPct: null, symbolChanges: [] });
  assert.equal(regime.regime, 'neutral');
  assert.equal(marketRegimeAllowsSide(null, 'long').allowed, true);
});
