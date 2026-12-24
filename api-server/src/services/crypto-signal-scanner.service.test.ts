import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CRYPTO_SCANNER_DEADLINE_MS,
  createCryptoSignalScannerService,
  CryptoPublicRequestGate,
  normalizeCryptoScannerCandles,
  orderflowImbalanceFromSizes,
  upbitOrderbookImbalance,
  upbitScannerCandleTimestamp,
  type CryptoCandle,
  type CryptoScannerProviders,
  type CryptoTicker,
  type CryptoUniverse,
} from './crypto-signal-scanner.service';
import {
  evaluateCryptoWilliamsDailyCandles,
  type CryptoWilliamsDailyCandle,
} from './crypto-williams-atr-scanner-overlay.service';
import { resolveScannerCanonicalPaperIdentity } from './scanner-canonical-paper-identity.service';
import { evaluateScannerDataQuality } from './scanner-data-quality.service';

const now = () => Date.now();

test('Upbit bucket time is UTC and does not use the last-trade timestamp', () => {
  assert.equal(upbitScannerCandleTimestamp('2026-10-11T00:00:00'), Date.parse('2026-10-11T00:00:00Z'));
  assert.equal(upbitScannerCandleTimestamp('2026-10-11T00:00:00Z'), Date.parse('2026-10-11T00:00:00Z'));
  assert.ok(Number.isNaN(upbitScannerCandleTimestamp(undefined)));
});

test('public request pacing serializes concurrent start slots and honours abort/backoff', async () => {
  const gate = new CryptoPublicRequestGate(20);
  const starts: number[] = [];
  const controller = new AbortController();
  await Promise.all(Array.from({ length: 4 }, () => gate.run(controller.signal, (startedAt) => {
    starts.push(startedAt);
  })));
  for (let index = 1; index < starts.length; index++) assert.ok(starts[index] - starts[index - 1] >= 20);
  const cooldownAt = performance.now();
  gate.backoff(25);
  const resumedAt = await gate.run(controller.signal, (startedAt) => startedAt);
  assert.ok(resumedAt >= cooldownAt + 25, '429 cooldown cannot be bypassed by a queued start');
  gate.backoff(1000);
  let startedDuringBackoff = false;
  const forbiddenStart = () => { startedDuringBackoff = true; };
  const aborted = gate.run(controller.signal, forbiddenStart);
  controller.abort(new Error('test-cancel'));
  await assert.rejects(aborted, /test-cancel/);
  await assert.rejects(gate.run(controller.signal, forbiddenStart), /test-cancel/);
  assert.equal(startedDuringBackoff, false);
});

test('changing 24h volume rank cannot skip or duplicate symbols between cursor pages', async () => {
  const rows = ['F', 'E', 'D', 'C', 'B', 'A'].map(ticker);
  const service = createCryptoSignalScannerService(providers({
    getUniverse: async () => universe(rows),
  }));
  const first = await service.scan({ ...request('spot'), batchSize: 5 });
  rows.reverse();
  const second = await service.scan({ ...request('spot'), batchSize: 5, cursor: first.universe.nextCursor! });
  const names = [...first.cards, ...second.cards].map((row) => row.symbol);
  assert.equal(new Set(names).size, 6);
  assert.equal(names.length, 6);
  assert.match(first.universe.rosterId!, /^[a-f0-9]{64}$/);
  assert.equal(first.universe.rosterId, second.universe.rosterId);
  rows.push(ticker('NEW_LISTING'));
  const changed = await service.scan({ ...request('spot'), batchSize: 5 });
  assert.notEqual(changed.universe.rosterId, first.universe.rosterId);
});

test('normalization excludes an unfinished bucket but cannot hide bad OHLC, duplicates or future bars', () => {
  const current = Date.now();
  const valid: CryptoCandle = { time: current - 10 * 60_000, open: 100, high: 101, low: 99, close: 100,
    volume: 100, quoteVolume: null };
  const rows = [valid, { ...valid, high: 90 }, { ...valid, time: current - 60_000 },
    { ...valid, time: current + 5 * 60_000 }];
  const result = normalizeCryptoScannerCandles(rows, current, '5m');
  assert.equal(result.length, 3);
  assert.equal(result[1].high, 90);
  assert.equal(rows[1].high, 90, 'do not mutate provider evidence');
  const quality = evaluateScannerDataQuality({ symbol: 'BTC', timeframe: '5m', candles: result, now: current });
  assert.equal(quality.state, 'DATA_UNTRUSTED');
  for (const code of ['INVALID_OHLC', 'DUPLICATE_CANDLE', 'FUTURE_TIMESTAMP']) {
    assert.ok(quality.issues.some((issue) => issue.code === code), code);
  }
});

function ticker(symbol: string): CryptoTicker {
  return {
    symbol,
    name: symbol,
    price: 120,
    changePercent: 4,
    volume: 2_000_000,
    tradingValue: 20_000_000_000,
    bid: 119.9,
    ask: 120.1,
    fundingRate: 0.0001,
    openInterest: 5_000_000,
    timestamp: Date.now(),
    warning: false,
  };
}

function candles(count = 40, current = Date.now()): CryptoCandle[] {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + index * 0.5;
    return {
      time: current - (count - index) * 60_000,
      open: close - 0.2,
      high: close + 1,
      low: close - 1,
      close,
      volume: index === count - 1 ? 300_000 : 100_000,
      quoteVolume: 10_000_000,
    };
  });
}

function williamsLongDailyCandles(): CryptoWilliamsDailyCandle[] {
  const start = Date.UTC(2026, 6, 1);
  return Array.from({ length: 17 }, (_, index) => {
    if (index === 16) {
      return {
        time: start + index * 24 * 60 * 60_000,
        open: 120,
        high: 126,
        low: 119,
        close: 125,
      };
    }
    const close = 100 + index;
    return {
      time: start + index * 24 * 60 * 60_000,
      open: close - 1,
      high: close + 2,
      low: close - 2,
      close,
    };
  });
}

function williamsShortDailyCandles(): CryptoWilliamsDailyCandle[] {
  const start = Date.UTC(2026, 6, 1);
  return Array.from({ length: 17 }, (_, index) => {
    if (index === 16) {
      return {
        time: start + index * 24 * 60 * 60_000,
        open: 110,
        high: 111,
        low: 106,
        close: 107,
      };
    }
    const close = 130 - index;
    return {
      time: start + index * 24 * 60 * 60_000,
      open: close + 1,
      high: close + 2,
      low: close - 2,
      close,
    };
  });
}

function universe(rows: CryptoTicker[], source: CryptoUniverse['source'] = 'upbit-public'): CryptoUniverse {
  return { rows, source, providerErrorCount: 0 };
}

function request(market: 'spot' | 'futures' = 'spot') {
  return {
    memberId: 'member-1',
    market,
    timeframe: '15m' as const,
    condition: 'trend' as const,
    cursor: 0,
    batchSize: 10,
    minimumScore: 0,
    maximumRiskScore: 100,
  };
}

function providers(overrides: Partial<CryptoScannerProviders> = {}): CryptoScannerProviders {
  return {
    getUniverse: async (market) => universe(
      [ticker('BTC'), ticker('ETH')],
      market === 'spot' ? 'upbit-public' : 'bitget-public',
    ),
    getCandles: async () => candles(),
    getSpread: async (_market, row) => ({ bid: row.bid, ask: row.ask }),
    now,
    ...overrides,
  };
}

test('Upbit spot scanner uses public data and never emits SHORT or order flags', async () => {
  const service = createCryptoSignalScannerService(providers());
  const result = await service.scan(request('spot'));
  assert.equal(result.assetClass, 'coin_spot');
  assert.equal(result.orderSubmitted, false);
  assert.equal(result.exchangeRequestSent, false);
  assert.equal(result.execution.providerErrorCount, 0);
  assert.ok(result.cards.length > 0);
  assert.ok(result.cards.every((card) => card.direction !== 'SHORT'));
  assert.ok(result.cards.every((card) => card.warnings.includes('현물 Scanner에는 숏·레버리지를 적용하지 않습니다.')));
});

test('illiquid gapped candles are excluded as insufficient data without blocking response dataState', async () => {
  const service = createCryptoSignalScannerService(providers({
    getUniverse: async () => universe([ticker('BTC'), ticker('THIN')]),
    getCandles: async (_market, symbol) => symbol === 'THIN'
      ? candles(30).map((row, index) => ({ ...row, time: Date.now() - 60_000 - (29 - index) * 45 * 60_000 }))
      : candles(),
  }));
  const result = await service.scan(request('spot'));
  assert.equal(result.dataState, 'complete');
  assert.equal(result.cards.some((card) => card.symbol === 'THIN'), false);
  assert.equal(result.execution.insufficientDataCount, 1);
  assert.ok(result.cards.some((card) => card.symbol === 'BTC'));
});

test('Forward observer Spot caps public batch at five symbols without relaxing timeouts or admission', async () => {
  let candleCalls = 0;
  let spreadCalls = 0;
  const rows = Array.from({ length: 12 }, (_, index) => ticker(`COIN${index}`));
  const service = createCryptoSignalScannerService(providers({
    getUniverse: async () => universe(rows),
    getCandles: async () => {
      candleCalls += 1;
      return candles();
    },
    getSpread: async (_market, row) => {
      spreadCalls += 1;
      return { bid: row.bid, ask: row.ask };
    },
  }));

  const result = await service.scan({
    ...request('spot'),
    memberId: 'forward-observer-public-only',
    timeframe: '60m',
    strategyMode: 'swing',
    batchSize: 20,
  });

  assert.equal(result.execution.requestedCount, 5);
  assert.equal(result.execution.startedCount, 5);
  assert.equal(result.universe.nextCursor, 5);
  assert.ok(candleCalls <= 10);
  assert.equal(spreadCalls, 5);
  assert.equal(result.execution.partial, false);
  assert.equal(result.execution.providerErrorCount, 0);
});

test('scanner expiry is derived from the authoritative observed timestamp without clock drift', async () => {
  const observedAtMs = Date.parse('2026-08-27T07:30:00.000Z');
  const evaluationAtMs = observedAtMs + 12_345;
  const service = createCryptoSignalScannerService(providers({
    getUniverse: async () => universe([
      { ...ticker('BTCUSDT'), timestamp: observedAtMs },
    ], 'bitget-public'),
    getCandles: async () => candles(40, observedAtMs),
    now: () => evaluationAtMs,
  }));

  const result = await service.scan({
    ...request('futures'),
    timeframe: '60m',
    strategyMode: 'swing',
  });

  assert.equal(result.cards.length, 1);
  const card = result.cards[0]!;
  assert.equal(Date.parse(card.observedAt), observedAtMs);
  assert.equal(Date.parse(card.expiresAt) - Date.parse(card.observedAt), 3 * 60 * 60_000);

  const resolution = resolveScannerCanonicalPaperIdentity({
    card: { ...card, direction: 'LONG', action: 'LONG' },
    market: 'CRYPTO_FUTURES',
    researchCodeSha: '19f4254661ff4b6b781d5c92fdb65c478220a7ea',
  });
  assert.deepEqual(resolution.blockers, []);
  assert.equal(resolution.paperCandidate?.signal.signalId, card.signalId);
  assert.equal(resolution.paperCandidate?.signal.timestampMs, observedAtMs);
  assert.equal(resolution.paperCandidate?.signal.ttlMs, 3 * 60 * 60_000);
  assert.equal(resolution.paperCandidate?.signal.timeframe, '60m');
  assert.equal(resolution.paperCandidate?.signal.horizon, 3);
});

test('one slow crypto symbol is reported as timeout and partial instead of disappearing', async () => {
  const service = createCryptoSignalScannerService(providers({
    getCandles: async (_market, symbol, _timeframe, signal) => {
      if (symbol !== 'ETH') return candles();
      return await new Promise<CryptoCandle[]>((_resolve, reject) => {
        const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  }));
  const result = await service.scan(request('spot'));
  assert.equal(result.execution.partial, true);
  assert.equal(result.execution.timeoutCount, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].symbol, 'ETH');
  assert.equal(result.failures[0].reason, 'timeout');
  assert.ok(result.cards.some((card) => card.symbol === 'BTC'));
});

test('일시 timeout 난 종목은 남은 예산 안에서 한 번 재시도해 페이지 완주로 회복한다', async () => {
  // 2026-12-24 06:32 KST 실측: 선물 1D 페이지 후미 5종목이 timeout → 페이지 전체가
  // SEARCH_FAILURE → 레인 미검증 → 스냅샷 신선도 false → 신호검색기 멈춤 알림.
  // 일시적인 종목 timeout 을 페이지 실패로 확정하지 않도록 재시도로 회복시킨다.
  let hungAttempts = 0;
  const service = createCryptoSignalScannerService(providers({
    getUniverse: async () => universe([ticker('AAA'), ticker('BBB')], 'bitget-public'),
    getCandles: async (_market, symbol, _timeframe, signal) => {
      if (symbol !== 'BBB' || hungAttempts > 0) return candles();
      hungAttempts += 1;
      return await new Promise<CryptoCandle[]>((_resolve, reject) => {
        const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  }));
  const result = await service.scan({ ...request('futures'), timeframe: '1D' });
  assert.equal(hungAttempts, 1, '첫 시도에서 한 번만 멈춘다');
  assert.equal(result.execution.requestedCount, 2);
  assert.equal(result.execution.completedCount, 2);
  assert.equal(result.execution.timeoutCount, 0);
  assert.equal(result.execution.partial, false);
  assert.equal(result.execution.timedOut, false);
  assert.deepEqual(result.failures, []);
  assert.equal(result.dataState, 'complete');
  assert.ok(result.cards.some((card) => card.symbol === 'BBB'));
});

test('provider outage returns last-good result as stale without READY alert', async () => {
  let failUniverse = false;
  const service = createCryptoSignalScannerService(providers({
    getUniverse: async () => {
      if (failUniverse) throw new Error('provider down');
      return universe([ticker('BTC')]);
    },
  }));
  const first = await service.scan(request('spot'));
  assert.equal(first.dataState, 'complete');
  failUniverse = true;
  const fallback = await service.scan(request('spot'));
  assert.equal(fallback.dataState, 'stale');
  assert.equal(fallback.universe.stale, true);
  assert.equal(fallback.alerts.length, 0);
  assert.ok(fallback.cards.every((card) => card.score <= 49 && !card.strongSignalEligible));
  assert.equal(fallback.failures[0].reason, 'provider_error');
});

test('caller abort stops the crypto scanner instead of returning a late success', async () => {
  const controller = new AbortController();
  const service = createCryptoSignalScannerService(providers({
    getCandles: async (_market, _symbol, _timeframe, signal) => await new Promise<CryptoCandle[]>((_resolve, reject) => {
      const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  }));
  const pending = service.scan({ ...request('futures'), signal: controller.signal });
  setTimeout(() => controller.abort(new Error('test abort')), 20);
  await assert.rejects(pending, /test abort/);
});

test('Williams spot overlay uses completed KST09 sessions and produces LONG with ATR stop', () => {
  const evaluation = evaluateCryptoWilliamsDailyCandles({
    market: 'spot',
    candles: williamsLongDailyCandles(),
    currentPrice: 125,
  });
  assert.equal(evaluation.status, 'ENTRY');
  assert.equal(evaluation.direction, 'LONG');
  assert.equal(evaluation.previousHigh, 117);
  assert.equal(evaluation.previousLow, 113);
  assert.equal(evaluation.sessionOpen, 120);
  assert.equal(evaluation.longTarget, 122);
  assert.ok((evaluation.stopPrice ?? 0) < 125);
});

test('Williams current-session high/low cannot leak into MA5, ATR14 or prior range', () => {
  const baseline = williamsLongDailyCandles();
  const first = evaluateCryptoWilliamsDailyCandles({ market: 'spot', candles: baseline, currentPrice: 125 });
  const mutated = baseline.map((row, index) => index === baseline.length - 1
    ? { ...row, high: 1_000_000, low: 0.01, close: 125 }
    : row);
  const second = evaluateCryptoWilliamsDailyCandles({ market: 'spot', candles: mutated, currentPrice: 125 });
  assert.equal(second.previousHigh, first.previousHigh);
  assert.equal(second.previousLow, first.previousLow);
  assert.equal(second.movingAverage, first.movingAverage);
  assert.equal(second.atr, first.atr);
  assert.equal(second.longTarget, first.longTarget);
});

test('Williams futures permits SHORT while spot keeps SHORT disabled', () => {
  const rows = williamsShortDailyCandles();
  const futures = evaluateCryptoWilliamsDailyCandles({ market: 'futures', candles: rows, currentPrice: 107 });
  assert.equal(futures.status, 'ENTRY');
  assert.equal(futures.direction, 'SHORT');
  assert.ok((futures.stopPrice ?? 0) > 107);

  const spot = evaluateCryptoWilliamsDailyCandles({ market: 'spot', candles: rows, currentPrice: 107 });
  assert.equal(spot.status, 'NO_ENTRY');
  assert.equal(spot.direction, null);
  assert.ok(spot.reasons.includes('spot_short_disabled'));
});


test('crypto scanner deadline leaves room under the browser app API timeout', () => {
  // 번들(CJS) 실행에서는 import.meta.url 이 없어 new URL(..., import.meta.url) 이 실패한다.
  const locate = (relative: string): string => {
    let dir = process.cwd();
    for (let depth = 0; depth < 5; depth += 1) {
      const candidate = path.join(dir, relative);
      if (existsSync(candidate)) return candidate;
      dir = path.dirname(dir);
    }
    throw new Error(`repository file not found: ${relative}`);
  };
  const source = readFileSync(locate('stock-analyzer/src/lib/auth-bootstrap.ts'), 'utf8');
  const match = source.match(/APP_API_REQUEST_TIMEOUT_MS\s*=\s*([\d_]+)/);
  assert.ok(match, 'browser API timeout constant must exist');
  const browserDeadlineMs = Number(match[1].replaceAll('_', ''));
  assert.ok(browserDeadlineMs - CRYPTO_SCANNER_DEADLINE_MS >= 2_000);
});


test('호가 잔량 불균형은 -1..+1로 정규화하고 잔량이 없으면 null이다', () => {
  assert.equal(orderflowImbalanceFromSizes(60, 40), 0.2);
  assert.equal(orderflowImbalanceFromSizes(10, 30), -0.5);
  assert.equal(orderflowImbalanceFromSizes(0, 0), null);
  assert.equal(orderflowImbalanceFromSizes(null, 10), null);
  assert.equal(upbitOrderbookImbalance([
    { bid_size: 30, ask_size: 10 },
    { bid_size: 30, ask_size: 10 },
    { bid_size: 30, ask_size: 10 },
    { bid_size: 30, ask_size: 10 },
    { bid_size: 30, ask_size: 10 },
    { bid_size: 0, ask_size: 10_000 },
  ]), 0.5, '상위 5호가만 사용한다');
  assert.equal(upbitOrderbookImbalance([]), null);
});

test('호가 매수세 우위는 롱 점수를 더하고 매도세 우위는 사유에 남는다', async () => {
  const scanWith = async (orderflowImbalance: number | null) => {
    const service = createCryptoSignalScannerService(providers({
      getSpread: async (_market, row) => ({ bid: row.bid, ask: row.ask, orderflowImbalance }),
    }));
    const result = await service.scan(request('spot'));
    return result.cards.find((card) => card.symbol === 'BTC')!;
  };
  const neutral = await scanWith(null);
  const bidHeavy = await scanWith(0.5);
  const askHeavy = await scanWith(-0.5);
  assert.equal(bidHeavy.orderflowImbalance, 0.5);
  assert.equal(askHeavy.orderflowImbalance, -0.5);
  assert.equal(neutral.orderflowImbalance, null);
  const bidCondition = bidHeavy.evidence.find((item) => item.key === 'trend');
  assert.ok(bidCondition?.reasons.some((line) => line.includes('호가 매수세 우위')), '롱 카드 사유에 매수세 우위가 남아야 한다');
  const neutralCondition = neutral.evidence.find((item) => item.key === 'trend');
  assert.ok(!neutralCondition?.reasons.some((line) => line.includes('호가')));
  assert.ok(bidHeavy.matched.includes('수급·호가 불균형'));
  assert.ok(askHeavy.unverified.includes('수급·호가 불균형') === false);
  assert.ok(askHeavy.matched.includes('수급·호가 불균형'), '유의미한 불균형은 matched로 표시한다');
  const askCondition = askHeavy.evidence.find((item) => item.key === 'trend');
  assert.ok(!askCondition?.reasons.some((line) => line.includes('호가 매수세')));
  const askEvidence = askHeavy.evidence.find((item) => item.key === 'orderflow');
  assert.ok(askEvidence?.reasons.some((line) => line.includes('매도 75%')), askEvidence?.reasons.join(' / '));
});
