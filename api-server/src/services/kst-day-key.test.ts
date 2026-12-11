import assert from 'node:assert/strict';
import test from 'node:test';
import { kstDayKey, sameKstDay } from './kst-day-key';

test('KST 자정 경계: 같은 순간의 UTC 날짜와 KST 날짜는 다를 수 있다', () => {
  // KST 2026-12-10 05:27 == UTC 2026-12-09 20:27
  assert.equal(kstDayKey('2026-12-09T20:27:00Z'), '2026-12-10');
  assert.equal(kstDayKey('2026-12-09T20:27:00Z')?.slice(0, 10), '2026-12-10');
});

test('KST 00:30 과 KST 09:30 은 같은 KST 하루다', () => {
  assert.equal(sameKstDay('2026-12-10T00:30:00+09:00', '2026-12-10T09:30:00+09:00'), true);
});

test('KST 09:00 에는 한도가 초기화되지 않는다 (UTC 로 세면 초기화되던 구간)', () => {
  const before = '2026-12-10T08:59:59+09:00';
  const after = '2026-12-10T09:00:01+09:00';
  assert.equal(sameKstDay(before, after), true);
});

test('전날 KST 23:30 과 오늘 KST 00:30 은 다른 하루다', () => {
  assert.equal(sameKstDay('2026-12-09T23:30:00+09:00', '2026-12-10T00:30:00+09:00'), false);
});

test('잘못된 시각은 null/false 로 닫힌다', () => {
  assert.equal(kstDayKey('not-a-date'), null);
  assert.equal(sameKstDay('not-a-date', '2026-12-10T00:30:00+09:00'), false);
});
