import test from 'node:test';
import assert from 'node:assert/strict';
import { applyNoiseFilterToCard } from './scanner-noise-filter.service';
import type { ScannerSignalCard } from './scanner-signal.types';

function card(over: Partial<ScannerSignalCard> = {}): ScannerSignalCard {
  return {
    signalId: 'sig-1',
    assetClass: 'coin_spot',
    market: 'UPBIT_KRW',
    exchange: 'UPBIT',
    symbol: 'KRW-BTC',
    name: 'BTC',
    currency: 'KRW',
    assetType: 'CRYPTO_SPOT',
    listingStatus: 'LISTED',
    price: 100,
    changePercent: 1,
    direction: 'LONG',
    signalState: 'WATCHING',
    score: 82,
    confidence: 80,
    dataCompleteness: 90,
    riskScore: 20,
    riskLevel: 'LOW',
    liquidity: 2_000_000_000,
    volume: 100,
    tradingValue: 2_000_000_000,
    spreadPercent: 0.05,
    volatilityPercent: 1.2,
    matched: ['추세 일치'],
    notMatched: [],
    unverified: [],
    evidence: [],
    pricePlan: { entryZone: null, invalidation: 97, stopLoss: 97, targets: [104], riskReward: 2 },
    dataState: 'complete',
    dataSources: ['upbit-public'],
    observedAt: '2026-12-15T04:00:00.000Z',
    expiresAt: '2026-12-15T04:10:00.000Z',
    strongSignalEligible: true,
    warnings: [],
    strategyMode: 'scalping',
    signalGrade: 'A',
    ...over,
  };
}

function candles(count: number, stepMs: number, endMs: number, driftPct: number): Array<{ ts: string; open: number; high: number; low: number; close: number; volume: number }> {
  const out = [];
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    const open = price;
    const close = price * (1 + driftPct / 100) + Math.sin(i / 3) * 0.02;
    out.push({
      ts: new Date(endMs - (count - i) * stepMs).toISOString(),
      open, high: Math.max(open, close) * 1.004, low: Math.min(open, close) * 0.996, close,
      volume: i === count - 1 ? 4000 : 1000,
    });
    price = close;
  }
  return out;
}

test('노이즈 필터 통과 카드는 signalQuality(pass)를 달고 등급을 유지한다', () => {
  const nowMs = Date.parse('2026-12-15T13:00:00Z'); // 22:00 KST — 코인 저유동 시간대 아님
  const entry = candles(120, 300_000, nowMs, 0.06);
  const context = candles(300, 900_000, nowMs, 0.06);
  // 실증 우위 게이트를 충족하는 조합: 선물 · 5m · 롱 · 상위추세 정렬 · ATR<3%.
  const result = applyNoiseFilterToCard({
    card: card({ assetClass: 'coin_futures', market: 'BITGET', exchange: 'BITGET', symbol: 'BTCUSDT', assetType: 'CRYPTO_FUTURES', currency: 'USDT' }),
    lane: 'FUTURES', timeframe: '5m', candles: entry, contextCandles: context, nowMs,
  });
  assert.equal(result.signalQuality?.pass, true, result.signalQuality?.reasons.join(' | '));
  assert.equal(result.signalGrade, 'A');
  assert.equal(result.strongSignalEligible, true);
});

test('노이즈 필터 실패 카드는 삭제하지 않고 관찰(B)로 내리며 근거를 남긴다', () => {
  const nowMs = Date.parse('2026-12-15T13:00:00Z');
  const entry = candles(120, 60_000, nowMs, 0.04);
  const context = candles(300, 900_000, nowMs, -0.05); // 상위 추세 하락 → 롱 불일치
  const result = applyNoiseFilterToCard({
    card: card({ signalGrade: 'S' }), lane: 'SPOT', timeframe: '1m', candles: entry, contextCandles: context, nowMs,
  });
  assert.equal(result.signalQuality?.pass, false);
  assert.equal(result.signalGrade, 'B');
  assert.equal(result.strongSignalEligible, false);
  assert.ok(result.warnings.some((warning) => warning.includes('NOISE_FILTER')));
  assert.ok(result.evidence.some((item) => item.key === 'signal-noise-filter'));
});

test('목표 폭이 비용×3 미만이면 통과 카드도 관찰로 내린다', () => {
  const nowMs = Date.parse('2026-12-15T13:00:00Z');
  const entry = candles(120, 300_000, nowMs, 0.06);
  const context = candles(300, 900_000, nowMs, 0.06);
  const result = applyNoiseFilterToCard({
    card: card({ pricePlan: { entryZone: null, invalidation: 99, stopLoss: 99, targets: [100.2], riskReward: 1 } }),
    lane: 'SPOT', timeframe: '5m', candles: entry, contextCandles: context, nowMs,
  });
  assert.equal(result.signalQuality?.pass, false);
  assert.ok(result.signalQuality?.reasons.some((reason) => reason.includes('COST_FLOOR')));
});

test('적용된 카드에는 13인 연구위원회 결과가 함께 붙는다', () => {
  const nowMs = Date.parse('2026-12-15T13:00:00Z');
  const entry = candles(120, 300_000, nowMs, 0.06);
  const context = candles(300, 900_000, nowMs, 0.06);
  const result = applyNoiseFilterToCard({
    card: card(), lane: 'SPOT', timeframe: '5m', candles: entry, contextCandles: context, nowMs,
  });
  assert.equal(result.agentCommittee?.agentsTotal, 13);
  assert.equal(result.agentCommittee?.opinions.length, 13);
  assert.ok(result.agentCommittee?.chairNote.length);
});

test('재기동으로 메모리 중복맵이 비어도 디스크에 최근 기록된 같은 에피소드는 다시 쓰지 않는다', async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { __resetShadowRecorderForTest } = await import('./scanner-noise-filter.service');
  const dir = await mkdtemp(path.join(tmpdir(), 'shadow-seed-'));
  const prev = process.env.SIGNAL_LEARNING_DIR;
  const prevRecord = process.env.SIGNAL_SHADOW_RECORD;
  process.env.SIGNAL_LEARNING_DIR = dir;
  process.env.SIGNAL_SHADOW_RECORD = '1';
  try {
    const nowIso = new Date().toISOString();
    const seeded = {
      id: 'FUTURES:BTCUSDT:5m:LONG:seed', at: nowIso, lane: 'FUTURES', symbol: 'BTCUSDT', timeframe: '5m',
      direction: 'LONG', pass: true,
    };
    await writeFile(path.join(dir, 'candidates.jsonl'), `${JSON.stringify(seeded)}\n`, 'utf8');
    __resetShadowRecorderForTest();
    const nowMs = Date.parse('2026-12-15T13:00:00Z');
    const entry = candles(120, 300_000, nowMs, 0.06);
    const context = candles(300, 900_000, nowMs, 0.06);
    const result = applyNoiseFilterToCard({
      card: card({ assetClass: 'coin_futures', market: 'BITGET', exchange: 'BITGET', symbol: 'BTCUSDT', assetType: 'CRYPTO_FUTURES', currency: 'USDT' }),
      lane: 'FUTURES', timeframe: '5m', candles: entry, contextCandles: context, nowMs,
    });
    assert.equal(result.signalQuality?.pass, true, result.signalQuality?.reasons.join(' | '));
    await new Promise((resolve) => setTimeout(resolve, 80));
    const lines = (await readFile(path.join(dir, 'candidates.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1, '시드된 최근 에피소드는 중복 기록되지 않아야 한다');
  } finally {
    if (prev == null) delete process.env.SIGNAL_LEARNING_DIR;
    else process.env.SIGNAL_LEARNING_DIR = prev;
    if (prevRecord == null) delete process.env.SIGNAL_SHADOW_RECORD;
    else process.env.SIGNAL_SHADOW_RECORD = prevRecord;
    __resetShadowRecorderForTest();
    await rm(dir, { recursive: true, force: true });
  }
});
