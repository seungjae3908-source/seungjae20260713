import test from 'node:test';
import assert from 'node:assert/strict';
import { candleTimeMs } from './candle-time-parse';
import { parseCandleTimestamp } from './candle-timestamp';

test('키움 YYYYMMDD 날짜를 UTC 자정으로 파싱한다(국내 이벤트 스터디 0건 원인)', () => {
  assert.equal(candleTimeMs('20240708'), Date.UTC(2024, 6, 8));
  assert.equal(parseCandleTimestamp('20240708'), '2024-07-08T00:00:00.000Z');
});

test('ISO·epoch·키움 분봉 시각도 그대로 처리한다', () => {
  assert.equal(candleTimeMs('2024-07-08T13:30:00.000Z'), Date.UTC(2024, 6, 8, 13, 30));
  assert.equal(candleTimeMs(1_720_000_000), 1_720_000_000_000);
  assert.equal(candleTimeMs('202407081030'), Date.UTC(2024, 6, 8, 10, 30));
  assert.ok(Number.isNaN(candleTimeMs('not-a-date')));
});
