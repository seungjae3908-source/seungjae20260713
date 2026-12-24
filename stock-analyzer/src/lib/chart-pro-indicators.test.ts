import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adx,
  atrSeries,
  cciSeries,
  donchian,
  ichimoku,
  lastValue,
  mfiSeries,
  stochastic,
  superTrend,
  williamsR,
  type ProCandle,
} from './chart-pro-indicators.ts';

function makeCandles(count: number, trend = 0.4): ProCandle[] {
  return Array.from({ length: count }, (_, i) => {
    const base = 100 + i * trend + Math.sin(i / 4) * 2;
    const open = base - 0.3;
    const close = base + Math.sin(i / 3) * 0.4;
    return { time: 1_700_000_000 + i * 86_400, open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close, volume: 1_000 + (i % 7) * 100 };
  });
}

test('ATR은 워밍업 구간이 null이고 이후 양수다', () => {
  const c = makeCandles(40);
  const atr = atrSeries(c, 14);
  assert.equal(atr[0], null);
  assert.equal(atr[13], null);
  assert.ok((atr[14] ?? 0) > 0);
  assert.ok((lastValue(atr) ?? 0) > 0);
});

test('슈퍼트렌드는 상승 추세에서 방향 1, 급락 후 방향 -1로 뒤집힌다', () => {
  const up = makeCandles(60, 0.5);
  const s1 = superTrend(up, 10, 3);
  assert.equal(s1.direction[40], 1);
  assert.ok((s1.line[40] ?? Infinity) < up[40].close);
  const down = [...up, ...Array.from({ length: 20 }, (_, k) => { const px = up[up.length - 1].close - (k + 1) * 4; return { time: 1_700_000_000 + (60 + k) * 86_400, open: px + 1, high: px + 1.5, low: px - 1.5, close: px, volume: 2_000 }; })];
  const s2 = superTrend(down, 10, 3);
  assert.equal(s2.direction[s2.direction.length - 1], -1);
});

test('일목균형표는 기준선이 26봉 이동평균 중간값 범위 안에 있고 선행스팬은 26봉 뒤로 이동한다', () => {
  const c = makeCandles(120);
  const ich = ichimoku(c);
  assert.equal(ich.kijun[24], null);
  assert.ok(ich.kijun[30] != null);
  // 선행스팬 A[i] = (전환[ i-26 ] + 기준[ i-26 ])/2
  const i = 100;
  const expectedA = ((ich.tenkan[i - 26] as number) + (ich.kijun[i - 26] as number)) / 2;
  assert.ok(Math.abs((ich.spanA[i] as number) - expectedA) < 1e-9);
  assert.equal(ich.spanA[10], null);
});

test('스토캐스틱 K/D는 0~100, 상승 추세 끝에서 높다', () => {
  const c = makeCandles(80, 0.8);
  const st = stochastic(c);
  for (const v of st.k) if (v != null) assert.ok(v >= 0 && v <= 100);
  for (const v of st.d) if (v != null) assert.ok(v >= 0 && v <= 100);
  assert.ok((lastValue(st.k) ?? 0) > 50);
});

test('ADX/DI는 0~100이고 시드 이후 값이 있다', () => {
  const c = makeCandles(120);
  const a = adx(c, 14);
  assert.ok(lastValue(a.adx) != null);
  for (const v of [...a.adx, ...a.pdi, ...a.ndi]) if (v != null) assert.ok(v >= 0 && v <= 100);
});

test('CCI는 워밍업 후 계산되고 상승 추세에서 양수다', () => {
  const c = makeCandles(80, 0.8);
  const cci = cciSeries(c, 20);
  assert.equal(cci[18], null);
  assert.ok(cci[19] != null);
  assert.ok((lastValue(cci) ?? 0) > 0);
});

test('윌리엄스 %R은 -100~0 범위다', () => {
  const c = makeCandles(60);
  const wr = williamsR(c, 14);
  for (const v of wr) if (v != null) assert.ok(v >= -100 && v <= 0);
  assert.ok(wr[20] != null);
});

test('MFI는 0~100, 거래량이 일정하면 값이 나온다', () => {
  const c = makeCandles(60);
  const mfi = mfiSeries(c, 14);
  assert.ok(mfi[15] != null);
  for (const v of mfi) if (v != null) assert.ok(v >= 0 && v <= 100);
});

test('돈치안 채널은 직전 N봉 고가 최대/저가 최소와 같다', () => {
  const c = makeCandles(60, 0.2);
  const d = donchian(c, 20);
  const i = 50;
  const hi = Math.max(...c.slice(i - 20, i).map((x) => x.high));
  const lo = Math.min(...c.slice(i - 20, i).map((x) => x.low));
  assert.equal(d.upper[i], hi);
  assert.equal(d.lower[i], lo);
  assert.equal(d.middle[i], (hi + lo) / 2);
});

test('캔들이 너무 적으면 모두 null을 돌려준다', () => {
  const c = makeCandles(5);
  const a = adx(c, 14);
  assert.ok(a.adx.every((v) => v == null));
  assert.ok(atrSeries(c, 14).every((v) => v == null));
  assert.ok(ichimoku(c).kijun.every((v) => v == null));
});
