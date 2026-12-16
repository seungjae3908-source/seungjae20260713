import test from 'node:test';
import assert from 'node:assert/strict';
import { closedBarCacheFresh } from './closed-bar-cache';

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
