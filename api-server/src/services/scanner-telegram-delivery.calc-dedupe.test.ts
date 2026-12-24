import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deliverScannerCalcTelegramAlerts,
  scannerCalcAlertDedupeKey,
  scannerCalcAlertDuplicateWindowMs,
} from './scanner-telegram-delivery.service';

const ROOM_ENV = {
  TELEGRAM_KR_STOCK_CHAT_ID: '-1001',
  TELEGRAM_US_STOCK_CHAT_ID: '-1002',
  TELEGRAM_CRYPTO_SPOT_CHAT_ID: '-1003',
  TELEGRAM_CRYPTO_FUTURES_CHAT_ID: '-1004',
  TELEGRAM_PERSONAL_HOLDINGS_CHAT_ID: '-1005',
  TELEGRAM_AUTO_TRADING_CHAT_ID: '-1006',
};

function withRoomEnv<T>(fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(ROOM_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, ROOM_ENV);
  return fn().finally(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function futuresCard(overrides: Record<string, unknown> = {}) {
  return {
    assetClass: 'coin_futures',
    market: 'BITGET_USDT_FUTURES',
    symbol: 'AAOIUSDT',
    direction: 'SHORT',
    currency: 'USDT',
    price: 12.5,
    observedAt: '2026-12-24T01:42:00.000Z',
    expiresAt: '2026-12-24T04:42:00.000Z',
    dataState: 'complete',
    score: 80,
    signalQuality: { pass: false, qualityScore: 80, reasons: [] },
    pricePlan: { entryZone: { from: 12.5, to: 12.55 }, stopLoss: 13, targets: [11.8, 11.2] },
    ...overrides,
  } as never;
}

test('계산 알림 중복키는 가격·관측시각이 바뀌어도 같은 종목·방향이면 동일하다', () => {
  const first = scannerCalcAlertDedupeKey({ market: 'BITGET_USDT_FUTURES', symbol: 'AAOIUSDT', direction: 'SHORT' });
  const second = scannerCalcAlertDedupeKey({ market: 'BITGET_USDT_FUTURES', symbol: 'AAOIUSDT', direction: 'SHORT' });
  assert.equal(first, second);
  assert.equal(first, 'calc:BITGET_USDT_FUTURES:AAOIUSDT:SHORT');
  const flipped = scannerCalcAlertDedupeKey({ market: 'BITGET_USDT_FUTURES', symbol: 'AAOIUSDT', direction: 'LONG' });
  assert.notEqual(first, flipped);
});

test('계산 알림 중복창은 카드 만료시각까지(최소 1시간, 최대 24시간)로 확장된다', () => {
  const now = Date.parse('2026-12-24T01:42:00.000Z');
  assert.equal(scannerCalcAlertDuplicateWindowMs({ expiresAt: '2026-12-24T04:42:00.000Z' }, now), 3 * 60 * 60_000);
  assert.equal(scannerCalcAlertDuplicateWindowMs({ expiresAt: '2026-12-24T01:50:00.000Z' }, now), 60 * 60_000);
  assert.equal(scannerCalcAlertDuplicateWindowMs({ expiresAt: '2026-12-30T00:00:00.000Z' }, now), 24 * 60 * 60_000);
  assert.equal(scannerCalcAlertDuplicateWindowMs({ expiresAt: 'invalid' }, now), 45 * 60_000);
});

test('같은 신호가 가격만 바뀌어 반복 통과해도 발송 dedupeKey는 하나로 고정된다', async () => {
  await withRoomEnv(async () => {
    const captured: Array<Record<string, unknown>> = [];
    const sender = async (input: Record<string, unknown>) => {
      captured.push(input);
      return { ok: true, skipped: undefined } as never;
    };
    const first = futuresCard({ price: 12.5, observedAt: '2026-12-24T01:42:00.000Z' });
    const second = futuresCard({
      price: 12.2,
      observedAt: '2026-12-24T02:44:00.000Z',
      pricePlan: { entryZone: { from: 12.2, to: 12.25 }, stopLoss: 12.7, targets: [11.5, 10.9] },
    });
    await deliverScannerCalcTelegramAlerts([first], {}, sender as never);
    await deliverScannerCalcTelegramAlerts([second], {}, sender as never);
    assert.equal(captured.length, 2);
    assert.equal(captured[0]!.dedupeKey, 'calc:BITGET_USDT_FUTURES:AAOIUSDT:SHORT');
    assert.equal(captured[1]!.dedupeKey, captured[0]!.dedupeKey);
    assert.ok(Number(captured[1]!.duplicateWindowMs) >= 60 * 60_000);
  });
});
