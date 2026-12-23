import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_NOTIFICATION_TYPES } from './notification.service';
import {
  TELEGRAM_NOTIFICATION_PREFERENCES_MARKER,
  isTelegramManagedNotificationType,
  mergePushEnabledTypes,
} from './notification-types-merge';
import {
  NOTIFICATION_PREFERENCE_KEYS,
  type NotificationPreferences,
} from '../features/user-broker-telegram/user-broker-telegram.types';
import {
  enabledTypesWithTelegramPreferences,
  notificationPreferencesFromEnabledTypes,
} from '../features/user-broker-telegram/user-broker-telegram.repository';

const defaults: readonly string[] = DEFAULT_NOTIFICATION_TYPES;

function prefs(overrides: Partial<NotificationPreferences> = {}): NotificationPreferences {
  return {
    ORDER_SUBMITTED: true,
    ORDER_PARTIALLY_FILLED: true,
    ORDER_FILLED: true,
    ORDER_CANCELLED: false,
    ORDER_REJECTED: true,
    POSITION_OPENED: true,
    POSITION_INCREASED: true,
    POSITION_REDUCED: true,
    POSITION_CLOSED: true,
    TAKE_PROFIT_FILLED: true,
    STOP_FILLED: true,
    MANUAL_PORTFOLIO_ENTRY: true,
    ...overrides,
  } as NotificationPreferences;
}

test('telegram marker and event keys are recognised as telegram-managed types', () => {
  assert.equal(isTelegramManagedNotificationType(TELEGRAM_NOTIFICATION_PREFERENCES_MARKER), true);
  for (const key of NOTIFICATION_PREFERENCE_KEYS) {
    assert.equal(isTelegramManagedNotificationType(key), true, key);
  }
  assert.equal(isTelegramManagedNotificationType('news_positive'), false);
});

test('D6: push save keeps the telegram marker that the client never sends', () => {
  const existing = [TELEGRAM_NOTIFICATION_PREFERENCES_MARKER, 'ORDER_FILLED', 'STOP_FILLED'];
  const merged = mergePushEnabledTypes({
    incoming: ['news_positive', 'system'],
    existing,
    defaultTypes: defaults,
  });

  assert.deepEqual(merged, ['news_positive', 'system', TELEGRAM_NOTIFICATION_PREFERENCES_MARKER, 'ORDER_FILLED', 'STOP_FILLED']);
  assert.ok(merged.includes(TELEGRAM_NOTIFICATION_PREFERENCES_MARKER));
});

test('D6: a user-disabled telegram event stays disabled after a push save', () => {
  // 텔레그램에서 ORDER_CANCELLED 만 끈 상태
  const stored = enabledTypesWithTelegramPreferences(DEFAULT_NOTIFICATION_TYPES, prefs());
  assert.equal(stored.includes('ORDER_CANCELLED'), false);

  const before = notificationPreferencesFromEnabledTypes(stored);
  assert.equal(before.ORDER_CANCELLED, false);

  // 푸시 화면이 저장(클라이언트는 푸시 타입만 보낸다)
  const merged = mergePushEnabledTypes({
    incoming: ['news_positive', 'news_negative', 'disclosure_positive', 'disclosure_negative',
      'ai_strong_buy', 'ai_sell_signal', 'golden_cross', 'volume_surge', 'capital_event',
      'price_target', 'auto_trade', 'system'],
    existing: stored,
    defaultTypes: defaults,
  });

  const after = notificationPreferencesFromEnabledTypes(merged);
  assert.equal(after.ORDER_CANCELLED, false, 'disabled telegram alert must NOT be resurrected');
  assert.equal(after.ORDER_FILLED, true);
});

test('push types remain the client authority: unchecking a push type removes it', () => {
  const existing = [...DEFAULT_NOTIFICATION_TYPES];
  const merged = mergePushEnabledTypes({
    incoming: ['system'],
    existing,
    defaultTypes: defaults,
  });

  assert.deepEqual(merged, ['system']);
});

test('merge is idempotent and de-duplicates while keeping first occurrence order', () => {
  const existing = [TELEGRAM_NOTIFICATION_PREFERENCES_MARKER, 'system', 'ORDER_FILLED', 'ORDER_FILLED'];
  const once = mergePushEnabledTypes({ incoming: ['system', 'news_positive'], existing, defaultTypes: defaults });
  const twice = mergePushEnabledTypes({ incoming: once, existing: once, defaultTypes: defaults });

  assert.deepEqual(once, ['system', 'news_positive', TELEGRAM_NOTIFICATION_PREFERENCES_MARKER, 'ORDER_FILLED']);
  assert.deepEqual(twice, once);
});

test('malformed stored values never throw and never invent telegram settings', () => {
  for (const existing of [null, undefined, 'not-an-array', 42, {}, [null, 3, '', '  ']]) {
    const merged = mergePushEnabledTypes({ incoming: ['system'], existing, defaultTypes: defaults });
    assert.deepEqual(merged, ['system'], JSON.stringify(existing));
  }
});

test('unknown future keys outside the push allowlist are preserved, not silently dropped', () => {
  const merged = mergePushEnabledTypes({
    incoming: ['system'],
    existing: ['future_channel_v2', TELEGRAM_NOTIFICATION_PREFERENCES_MARKER],
    defaultTypes: defaults,
  });

  assert.deepEqual(merged, ['system', 'future_channel_v2', TELEGRAM_NOTIFICATION_PREFERENCES_MARKER]);
});

test('push route contract: PUT reads before write and merges instead of replacing', async () => {
  const { readFileSync } = await import('node:fs');
  const path = await import('node:path');
  const source = readFileSync(path.join(process.cwd(), 'api-server/src/routes/push.ts'), 'utf8');
  const putBlock = source.slice(
    source.indexOf("router.put('/notifications/preferences'"),
    source.indexOf("router.post('/push/subscribe'"),
  );

  assert.match(putBlock, /mergePushEnabledTypes\(/);
  assert.match(putBlock, /\.select\('enabled_types'\)/);
  assert.match(putBlock, /\.eq\('member_id', req\.member!\.id\)/);
  assert.ok(
    putBlock.indexOf(".select('enabled_types')") < putBlock.indexOf('mergePushEnabledTypes('),
    'the existing row must be read before merging',
  );
  assert.match(putBlock, /NOTIFICATION_PREFERENCES_READ_FAILED/);
});
