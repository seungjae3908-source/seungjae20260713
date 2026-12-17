import test from 'node:test';
import assert from 'node:assert/strict';
import { closedBarCacheFresh, closedBarCacheFreshForMarket } from './closed-bar-cache';

test('마지막 봉 마감 이후 저장된 캔들은 다음 봉 마감 전까지 재사용한다', () => {
  const t = (h: number, m: number) => Date.UTC(2026, 11, 16, h, m, 0);
  // 15m: 10:16 저장 → 10:15 마감봉 포함 → 10:29까지 유효, 10:30 새 봉 마감 후 무효
  assert.equal(closedBarCacheFresh(t(10, 16), '15m', t(10, 29)), true);
  assert.equal(closedBarCacheFresh(t(10, 16), '15m', t(10, 30)), false);
  // 10:14 저장은 10:15 마감봉을 못 담았으므로 10:16 시점에 이미 무효
  assert.equal(closedBarCacheFresh(t(10, 14), '15m', t(10, 16)), false);
  // 마감 직후 1초 유예: 10:15:00.5 저장은 아직 불안정
  assert.equal(closedBarCacheFresh(t(10, 15) + 500, '15m', t(10, 16)), false);
  assert.equal(closedBarCacheFresh(t(10, 15) + 1_500, '15m', t(10, 20)), true);
  // 알 수 없는 시간봉·비정상 값은 캐시하지 않는다
  assert.equal(closedBarCacheFresh(t(10, 16), '7m', t(10, 17)), false);
  assert.equal(closedBarCacheFresh(0, '1H', t(10, 17)), false);
});

test('미국 장 마감 뒤에는 5분 경계가 지나도 마감 후 저장한 완료봉 캐시를 재사용한다', () => {
  const et = (isoLocal: string) => Date.parse(`${isoLocal}-05:00`);
  const saved = et('2026-12-16T16:05:00');
  // 20:20 ET(휴장)에도 16:00 마감 이후 저장한 캐시는 유효
  assert.equal(closedBarCacheFreshForMarket(saved, '5m', 'US', et('2026-12-16T20:20:00')), true);
  // 마감 전(15:50) 저장한 캐시는 마감봉을 못 담았으므로 무효
  assert.equal(closedBarCacheFreshForMarket(et('2026-12-16T15:50:00'), '5m', 'US', et('2026-12-16T20:20:00')), false);
  // 장중에는 기존처럼 봉 경계마다 만료된다
  assert.equal(closedBarCacheFreshForMarket(et('2026-12-16T11:16:00'), '5m', 'US', et('2026-12-16T11:20:00')), false);
  assert.equal(closedBarCacheFreshForMarket(et('2026-12-16T11:16:00'), '5m', 'US', et('2026-12-16T11:19:00')), true);
});

test('주말 미국 휴장은 금요일 마감 시각 기준으로 캐시를 판정한다', () => {
  const et = (isoLocal: string) => Date.parse(`${isoLocal}-05:00`);
  const saturdayNoon = et('2026-12-19T12:00:00');
  assert.equal(closedBarCacheFreshForMarket(et('2026-12-18T16:05:00'), '5m', 'US', saturdayNoon), true);
  assert.equal(closedBarCacheFreshForMarket(et('2026-12-18T15:50:00'), '5m', 'US', saturdayNoon), false);
  assert.equal(closedBarCacheFreshForMarket(et('2026-12-17T16:05:00'), '5m', 'US', saturdayNoon), false);
});

test('국내 장 마감 후에는 15:30 마감 기준, 장 시작 전에는 직전 영업일 마감 기준으로 판정한다', () => {
  const kst = (isoLocal: string) => Date.parse(`${isoLocal}+09:00`);
  assert.equal(closedBarCacheFreshForMarket(kst('2026-12-17T15:31:00'), '5m', 'KR', kst('2026-12-17T17:00:00')), true);
  assert.equal(closedBarCacheFreshForMarket(kst('2026-12-17T15:25:00'), '5m', 'KR', kst('2026-12-17T17:00:00')), false);
  assert.equal(closedBarCacheFreshForMarket(kst('2026-12-16T15:31:00'), '5m', 'KR', kst('2026-12-17T08:00:00')), true);
  assert.equal(closedBarCacheFreshForMarket(kst('2026-12-16T14:00:00'), '5m', 'KR', kst('2026-12-17T08:00:00')), false);
});
