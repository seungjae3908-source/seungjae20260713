import test from 'node:test';
import assert from 'node:assert/strict';
import { exitSessionDecision, exitMarkMaxAgeMs, usEquityCalendarId } from './member-auto-trading-exit-session.service';

const at = (iso: string) => Date.parse(iso);

test('crypto lanes are always open for protective exits', () => {
  for (const market of ['CRYPTO_SPOT', 'CRYPTO_FUTURES'] as const) {
    const d = exitSessionDecision({ market, nowMs: at('2026-12-12T03:00:00+09:00') });
    assert.equal(d.allowed, true);
    assert.equal(d.status, 'ALWAYS_OPEN');
    assert.equal(d.calendarId, null);
  }
});

test('KR stock exits are blocked outside the KRX session and on weekends', () => {
  const inside = exitSessionDecision({ market: 'KR_STOCK', nowMs: at('2026-12-11T10:00:00+09:00') });
  assert.equal(inside.allowed, true);
  assert.equal(inside.calendarId, 'KRX');
  assert.equal(inside.status, 'SESSION');

  const afterClose = exitSessionDecision({ market: 'KR_STOCK', nowMs: at('2026-12-11T20:00:00+09:00') });
  assert.equal(afterClose.allowed, false);
  assert.equal(afterClose.code, 'BACKGROUND_EXIT_MARKET_CLOSED');

  const weekend = exitSessionDecision({ market: 'KR_STOCK', nowMs: at('2026-12-12T10:00:00+09:00') });
  assert.equal(weekend.allowed, false);
  assert.equal(weekend.status, 'OUTSIDE_SESSION');
});

test('US stock exits follow the exchange session, not the KR clock', () => {
  assert.equal(usEquityCalendarId('nasdaq'), 'NASDAQ');
  assert.equal(usEquityCalendarId(undefined), 'NYSE');
  const open = exitSessionDecision({
    market: 'US_STOCK', stockExchange: 'NASDAQ', nowMs: at('2026-12-11T23:30:00+09:00'),
  });
  assert.equal(open.allowed, true);
  const closed = exitSessionDecision({
    market: 'US_STOCK', stockExchange: 'NASDAQ', nowMs: at('2026-12-12T08:00:00+09:00'),
  });
  assert.equal(closed.allowed, false);
});

test('calendar coverage gaps never invent a closed market', () => {
  const d = exitSessionDecision({ market: 'KR_STOCK', nowMs: at('2031-06-10T10:00:00+09:00') });
  assert.equal(d.allowed, true);
  assert.equal(d.status, 'UNKNOWN_CALENDAR');
  assert.equal(d.code, 'BACKGROUND_EXIT_CALENDAR_UNKNOWN');
});

test('operator override restores after-hours exits explicitly', () => {
  const d = exitSessionDecision({
    market: 'KR_STOCK', nowMs: at('2026-12-11T20:00:00+09:00'), allowOutsideSession: true,
  });
  assert.equal(d.allowed, true);
  assert.equal(d.code, 'BACKGROUND_EXIT_SESSION_OPEN');
});

test('invalid clock fails closed instead of guessing a session', () => {
  assert.throws(() => exitSessionDecision({ market: 'KR_STOCK', nowMs: Number.NaN }),
    /BACKGROUND_EXIT_CLOCK_INVALID/);
});

test('mark freshness defaults per market and accepts a bounded env override', () => {
  assert.equal(exitMarkMaxAgeMs('KR_STOCK'), 60_000);
  assert.equal(exitMarkMaxAgeMs('CRYPTO_FUTURES'), 30_000);
  process.env.MEMBER_AUTO_US_STOCK_MARK_MAX_AGE_MS = '180000';
  try { assert.equal(exitMarkMaxAgeMs('US_STOCK'), 180_000); } finally {
    delete process.env.MEMBER_AUTO_US_STOCK_MARK_MAX_AGE_MS;
  }
  process.env.MEMBER_AUTO_US_STOCK_MARK_MAX_AGE_MS = '5';
  try { assert.equal(exitMarkMaxAgeMs('US_STOCK'), 60_000); } finally {
    delete process.env.MEMBER_AUTO_US_STOCK_MARK_MAX_AGE_MS;
  }
});
