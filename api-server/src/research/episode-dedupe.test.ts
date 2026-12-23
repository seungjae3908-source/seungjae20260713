import test from 'node:test';
import assert from 'node:assert/strict';
import { episodeKey, episodeWindowMs, selectIndependentEpisodes } from './episode-dedupe';

const rows = [
  { lane: 'SPOT', symbol: 'ARK', timeframe: '4H', direction: 'LONG', ts: Date.parse('2026-12-16T00:00:00Z'), net: 1 },
  { lane: 'SPOT', symbol: 'ARK', timeframe: '4H', direction: 'LONG', ts: Date.parse('2026-12-16T04:00:00Z'), net: 1 },
  { lane: 'SPOT', symbol: 'ARK', timeframe: '4H', direction: 'LONG', ts: Date.parse('2026-12-16T08:00:00Z'), net: 1 },
  { lane: 'SPOT', symbol: 'ARK', timeframe: '4H', direction: 'SHORT', ts: Date.parse('2026-12-16T00:30:00Z'), net: 0 },
  { lane: 'SPOT', symbol: 'ARK', timeframe: '5m', direction: 'LONG', ts: Date.parse('2026-12-16T00:30:00Z'), net: 1 },
];

test('에피소드 창은 시간봉 지평(5m=2h, 4H=24h)과 일치한다', () => {
  assert.equal(episodeWindowMs('5m'), 2 * 3_600_000);
  assert.equal(episodeWindowMs('4H'), 24 * 3_600_000); // 4H 보조지표 되돌림은 24시간 지평에서만 우위 확인
  assert.equal(episodeWindowMs('15m'), 4 * 3_600_000);
  assert.equal(episodeWindowMs('1H'), 6 * 3_600_000);
});

test('같은 종목·시간봉·방향의 겹치는 신호는 한 표본만 남긴다', () => {
  const { selected, skipped } = selectIndependentEpisodes(rows, {
    keyOf: (row) => episodeKey(row),
    atMsOf: (row) => row.ts,
    windowMsOf: (row) => episodeWindowMs(row.timeframe),
  });
  // ARK 4H LONG: 24시간 지평이므로 00:00 하나만 남고 04:00·08:00 은 중복 제거
  // SHORT 와 5m 항목은 다른 키라 각각 유지
  assert.equal(selected.filter((row) => row.timeframe === '4H' && row.direction === 'LONG').length, 1);
  assert.equal(selected.filter((row) => row.direction === 'SHORT').length, 1);
  assert.equal(selected.filter((row) => row.timeframe === '5m').length, 1);
  assert.equal(selected.length, 3);
  assert.equal(skipped, 2);
});

test('기존 라벨 시각(initialLast)이 있으면 그 지평 안의 신규 표본도 건너뛴다', () => {
  const initialLast = new Map([[episodeKey(rows[0]), rows[0].ts]]);
  const { selected, skipped } = selectIndependentEpisodes(rows, {
    keyOf: (row) => episodeKey(row),
    atMsOf: (row) => row.ts,
    windowMsOf: (row) => episodeWindowMs(row.timeframe),
    initialLast,
  });
  // 4H 지평이 24시간이므로 00:00 이후 04:00·08:00 모두 지평 안 → 신규 4H 표본 없음
  assert.equal(selected.filter((row) => row.timeframe === '4H' && row.direction === 'LONG').length, 0);
  assert.equal(selected.length, 2);
  assert.equal(skipped, 3); // 00:00 은 기존 라벨과 같은 시각, 04:00·08:00 은 24시간 지평 안
});

test('pass 상태가 다른 기록은 전용 키로 구분된다', () => {
  const failKey = episodeKey({ ...rows[0], pass: false });
  const passKey = episodeKey({ ...rows[0], pass: true });
  assert.notEqual(failKey, passKey);
  assert.equal(episodeKey(rows[0]), 'SPOT:ARK:4H:LONG');
});
