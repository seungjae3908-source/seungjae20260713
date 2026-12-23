import test from 'node:test';
import assert from 'node:assert/strict';
import { filterRegularSessionCandles, isRegularSessionCandle } from './regular-session-candles';

test('국내 60분봉에서 장외(16:00~19:00) 봉을 제거하고 정규장 봉만 남긴다', () => {
  const rows = [
    { time: '20261222130000', volume: 124353 },
    { time: '20261222140000', volume: 122834 },
    { time: '20261222150000', volume: 132135 },
    { time: '20261222160000', volume: 3372 },
    { time: '20261222170000', volume: 1949 },
    { time: '20261222180000', volume: 2026 },
    { time: '20261222190000', volume: 4095 },
  ];
  const filtered = filterRegularSessionCandles(rows, 'Asia/Seoul');
  assert.deepEqual(filtered.map((row) => row.time), [
    '20261222130000', '20261222140000', '20261222150000',
  ]);
});

test('국내 정규장 경계(09:00 포함, 15:30 제외)와 시각 해석 불가 봉은 그대로 둔다', () => {
  assert.equal(isRegularSessionCandle('20261222090000', 'Asia/Seoul'), true);
  assert.equal(isRegularSessionCandle('20261222153000', 'Asia/Seoul'), false);
  assert.equal(isRegularSessionCandle('20261222152900', 'Asia/Seoul'), true);
  assert.equal(isRegularSessionCandle('corrupt-time', 'Asia/Seoul'), true);
  assert.equal(isRegularSessionCandle('2026-12-22T06:00:00.000Z', 'Asia/Seoul'), true); // 15:00 KST
  assert.equal(isRegularSessionCandle('2026-12-22T07:00:00.000Z', 'Asia/Seoul'), false); // 16:00 KST
});

test('미국 정규장(09:30~16:00 ET) 봉만 남긴다', () => {
  const rows = [
    { time: '2026-12-22T14:30:00.000Z' }, // 09:30 ET
    { time: '2026-12-22T20:30:00.000Z' }, // 15:30 ET
    { time: '2026-12-22T21:00:00.000Z' }, // 16:00 ET(장외)
  ];
  assert.deepEqual(
    filterRegularSessionCandles(rows, 'America/New_York').map((row) => row.time),
    ['2026-12-22T14:30:00.000Z', '2026-12-22T20:30:00.000Z'],
  );
});
