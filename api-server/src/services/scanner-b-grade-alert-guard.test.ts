import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyScannerSignalLifecycle,
  clearScannerSignalLifecycleForTests,
  scannerCardAlertEligible,
} from './scanner-signal-lifecycle.service';
import {
  deliverScannerTelegramAlerts,
  scannerAlertNotificationEligible,
  scannerInAppNotificationInput,
  scannerTelegramInput,
} from './scanner-telegram-delivery.service';
import type { ScannerAlertCandidate, ScannerSignalCard } from './scanner-signal.types';

function card(overrides: Partial<ScannerSignalCard> = {}): ScannerSignalCard {
  const observedAt = new Date('2026-12-15T13:00:00.000Z').toISOString();
  return {
    signalId: 'sig:b-guard',
    assetClass: 'stock',
    market: 'KR',
    exchange: 'KRX',
    symbol: '005930',
    name: '삼성전자',
    currency: 'KRW',
    assetType: 'STOCK',
    listingStatus: 'LISTED',
    price: 100,
    changePercent: 1,
    direction: 'LONG',
    signalState: 'CANDIDATE',
    score: 85,
    confidence: 82,
    dataCompleteness: 90,
    riskScore: 25,
    riskLevel: 'LOW',
    liquidity: 1_000_000_000,
    volume: 100_000,
    tradingValue: 10_000_000,
    spreadPercent: 0.05,
    volatilityPercent: 2,
    matched: ['추세 정렬'],
    notMatched: [],
    unverified: [],
    evidence: [{
      key: '추세 정렬',
      label: '추세 정렬',
      status: 'matched',
      source: 'market-candles',
      observedAt,
      reasons: ['1H·4H·1D 정렬'],
    }],
    pricePlan: {
      entryZone: { from: 98, to: 100 },
      invalidation: 95,
      stopLoss: 95,
      targets: [108, 112],
      riskReward: 1.6,
    },
    dataState: 'complete',
    dataSources: ['market-quote', 'market-candles'],
    observedAt,
    expiresAt: new Date('2026-12-16T13:00:00.000Z').toISOString(),
    strongSignalEligible: true,
    warnings: [],
    signalGrade: 'A',
    ...overrides,
  };
}

function alert(overrides: Partial<ScannerAlertCandidate> = {}): ScannerAlertCandidate {
  return {
    idempotencyKey: 'key-1',
    signalId: 'sig:b-guard',
    assetClass: 'stock',
    market: 'KR',
    symbol: '005930',
    direction: 'LONG',
    state: 'APPROVAL_PENDING',
    entryZone: { from: 98, to: 100 },
    stopLoss: 95,
    targets: [108, 112],
    expiresAt: new Date('2026-12-16T13:00:00.000Z').toISOString(),
    evidence: ['1H·4H·1D 정렬'],
    orderSubmitted: false,
    exchangeRequestSent: false,
    signalGrade: 'A',
    signalQualityPass: true,
    ...overrides,
  };
}

test('B/C/D 등급과 노이즈 필터 탈락은 알림 자격에서 제외된다', () => {
  assert.equal(scannerCardAlertEligible(card({ signalGrade: 'S' })), true);
  assert.equal(scannerCardAlertEligible(card({ signalGrade: 'A' })), true);
  assert.equal(scannerCardAlertEligible(card({ signalGrade: 'B' })), false);
  assert.equal(scannerCardAlertEligible(card({ signalGrade: 'C' })), false);
  assert.equal(scannerCardAlertEligible(card({ signalGrade: 'D' })), false);
  assert.equal(scannerCardAlertEligible(card({ signalGrade: 'S', signalQuality: { pass: false } as never })), false);
  assert.equal(scannerCardAlertEligible(card({ strongSignalEligible: false })), false);

  assert.equal(scannerAlertNotificationEligible({ signalGrade: 'A', signalQualityPass: true }), true);
  assert.equal(scannerAlertNotificationEligible({ signalGrade: 'B', signalQualityPass: true }), false);
  assert.equal(scannerAlertNotificationEligible({ signalGrade: 'S', signalQualityPass: false }), false);
});

test('B등급 카드는 라이프사이클을 반복 관찰해도 APPROVAL_PENDING 알림을 만들지 않는다', () => {
  clearScannerSignalLifecycleForTests();
  const now = Date.parse('2026-12-15T13:00:00.000Z');
  for (let index = 0; index < 7; index += 1) {
    const result = applyScannerSignalLifecycle('member-b', [card({
      signalGrade: 'B',
      strongSignalEligible: false,
      observedAt: new Date(now + index * 1_000).toISOString(),
    })], now + index * 1_000);
    assert.equal(result.cards[0].signalState, 'CANDIDATE');
    assert.equal(result.alerts.length, 0);
  }
});

test('전달 계층에서도 B등급·필터 탈락 알림은 텔레그램/인앱으로 나가지 않는다', async () => {
  assert.equal(scannerInAppNotificationInput(alert({ signalGrade: 'B' }), { memberId: 'm1' }), null);
  assert.equal(scannerInAppNotificationInput(alert({ signalQualityPass: false }), { memberId: 'm1' }), null);
  assert.ok(scannerInAppNotificationInput(alert(), { memberId: 'm1' }) != null);
  assert.equal(scannerTelegramInput(alert({ signalGrade: 'B' })), null);
  assert.equal(scannerTelegramInput(alert({ signalQualityPass: false })), null);

  const sentTelegram: unknown[] = [];
  const sentInApp: unknown[] = [];
  const sentHolding: unknown[] = [];
  await deliverScannerTelegramAlerts(
    [alert({ signalGrade: 'B' }), alert({ signalQualityPass: false, idempotencyKey: 'key-2' })],
    async (input) => {
      sentTelegram.push(input);
      return { ok: true, attempts: 1 };
    },
    () => 'chat-1',
    { memberId: 'm1' },
    (async (item: unknown) => {
      sentHolding.push(item);
      return { ok: true, attempted: 0, delivered: 0, failed: 0, skipped: 0 };
    }) as never,
    async (input) => {
      sentInApp.push(input);
      return { ok: true } as never;
    },
  );
  assert.equal(sentTelegram.length, 0);
  assert.equal(sentInApp.length, 0);
  assert.equal(sentHolding.length, 0);
});
