import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  TRADABLE_BAR_RATIO_MEANING,
  normalizePostSignalBars,
  tradableBarRatioOf,
} from './scanner-post-bars.service';

/**
 * P3-SIGNAL-EVAL-TRADABLE-BAR-RATIO (26차)
 * 분모 = 평가 구간의 고유 원천 봉 슬롯(MISSING 슬롯 포함, 관측된 봉 수가 아님)
 * 분자 = volume POSITIVE + 유효 OHLC
 * 주 분류는 상호 배타적이며 합이 분모와 같다. 중복/미래/구간 밖 봉은 별도 집계.
 */

const FLOOR = '2026-12-02T15:30:00.000Z';      // 확정봉
const EVAL = '2026-12-02T16:45:00.000Z';       // 4 슬롯: 15:45 / 16:00 / 16:15 / 16:30

function raw(timestamp: string, close: number, volume: number | null | undefined, extra: Partial<{ open: number; high: number; low: number }> = {}) {
  return {
    timestamp,
    open: extra.open ?? close,
    high: extra.high ?? close + 1,
    low: extra.low ?? close - 1,
    close,
    ...(volume === undefined ? {} : { volume }),
  };
}

function normalize(bars: ReturnType<typeof raw>[], opts: { market?: string; floorIso?: string; evaluatedAtIso?: string } = {}) {
  return normalizePostSignalBars({
    signalId: 'ratio-test', symbol: 'MEMEUSDT', market: opts.market ?? 'CRYPTO_FUTURES', granularity: '15m',
    source: 'test', floorIso: opts.floorIso ?? FLOOR, evaluatedAtIso: opts.evaluatedAtIso ?? EVAL, bars,
  });
}

function ratioOf(provenance: ReturnType<typeof normalize>) {
  const ratio = provenance.tradableBarRatio;
  assert.ok(ratio, 'tradableBarRatio must be recorded');
  return ratio;
}

describe('tradable bar ratio (P3-SIGNAL-EVAL-TRADABLE-BAR-RATIO)', () => {
  it('counts every unique slot in the window, including the ones with no observed bar', () => {
    const provenance = normalize([
      raw('2026-12-02T15:45:00.000Z', 101, 10),
      // 16:00 슬롯은 원천에서 오지 않았다 — 분모에서 빠지면 안 된다.
      raw('2026-12-02T16:15:00.000Z', 103, 12),
      raw('2026-12-02T16:30:00.000Z', 104, 13),
    ]);
    const ratio = ratioOf(provenance);
    assert.equal(ratio.denominatorSlots, 4);
    assert.equal(ratio.numeratorTradable, 3);
    assert.equal(ratio.missingSlots, 1);
    assert.equal(ratio.ratio, 0.75);
    assert.equal(provenance.accepted, 3, 'the observed bar count alone is not the denominator');
  });

  it('keeps zero, null and missing volume bars in the denominator but out of the numerator', () => {
    const provenance = normalize([
      raw('2026-12-02T15:45:00.000Z', 101, 10),
      raw('2026-12-02T16:00:00.000Z', 102, 0),
      raw('2026-12-02T16:15:00.000Z', 103, null),
      raw('2026-12-02T16:30:00.000Z', 104, undefined),
    ]);
    const ratio = ratioOf(provenance);
    assert.equal(ratio.denominatorSlots, 4);
    assert.deepEqual([ratio.positive, ratio.zero, ratio.nullValue, ratio.missingVolumeField], [1, 1, 1, 1]);
    assert.equal(ratio.numeratorTradable, 1);
    assert.equal(ratio.ratio, 0.25);
    assert.equal(ratio.missingSlots, 0);
  });

  it('keeps the primary classes mutually exclusive and equal to the denominator', () => {
    const provenance = normalize([
      raw('2026-12-02T15:45:00.000Z', 101, 10),
      raw('2026-12-02T16:00:00.000Z', 102, 0),
      // 무효 OHLC(high < low) — 품질 속성으로 분리하고 복합 상태로 집계하지 않는다.
      raw('2026-12-02T16:15:00.000Z', 103, 5, { high: 100, low: 110 }),
      // 16:30 슬롯은 관측 자체가 없다.
    ]);
    const ratio = ratioOf(provenance);
    assert.equal(ratio.positive, 1);
    assert.equal(ratio.zero, 1);
    assert.equal(ratio.nullValue, 0);
    assert.equal(ratio.missingVolumeField, 0);
    assert.equal(ratio.invalidOhlcSlots, 1);
    assert.equal(ratio.missingSlots, 1);
    assert.equal(
      ratio.positive + ratio.zero + ratio.nullValue + ratio.missingVolumeField + ratio.invalidOhlcSlots + ratio.missingSlots,
      ratio.denominatorSlots,
      'exclusive classes must add up to the denominator',
    );
    assert.equal(ratio.ratio, 0.25);
  });

  it('never lets a positive volume rescue an invalid OHLC bar into the numerator', () => {
    const provenance = normalize([
      raw('2026-12-02T15:45:00.000Z', 101, 500, { high: 100, low: 110 }),
      raw('2026-12-02T16:00:00.000Z', 101, 10),
      raw('2026-12-02T16:15:00.000Z', 102, 11),
      raw('2026-12-02T16:30:00.000Z', 103, 12),
    ]);
    const ratio = ratioOf(provenance);
    assert.equal(ratio.numeratorTradable, 3);
    assert.equal(ratio.invalidOhlcSlots, 1);
    assert.equal(ratio.denominatorSlots, 4);
  });

  it('keeps duplicate bars out of the denominator and reports them separately', () => {
    const provenance = normalize([
      raw('2026-12-02T15:45:00.000Z', 101, 10),
      raw('2026-12-02T15:45:00.000Z', 101, 10), // 동일 봉 중복
      raw('2026-12-02T16:00:00.000Z', 102, 11),
      raw('2026-12-02T16:15:00.000Z', 103, 12),
      raw('2026-12-02T16:30:00.000Z', 104, 13),
    ]);
    const ratio = ratioOf(provenance);
    assert.equal(provenance.duplicatesCollapsed, 1);
    assert.equal(ratio.denominatorSlots, 4);
    assert.equal(ratio.duplicateSlotsCollapsed, 1);
    assert.equal(ratio.ratio, 1);
  });

  it('excludes bars before the cutoff and unclosed/future bars from both parts', () => {
    const provenance = normalize([
      raw('2026-12-02T15:15:00.000Z', 100, 10), // 확정봉 이전
      raw('2026-12-02T15:45:00.000Z', 101, 10),
      raw('2026-12-02T16:00:00.000Z', 102, 11),
      raw('2026-12-02T16:15:00.000Z', 103, 12),
      raw('2026-12-02T16:30:00.000Z', 104, 13),
      raw('2026-12-02T16:45:00.000Z', 105, 14), // 아직 마감 전(구간 밖)
    ]);
    const ratio = ratioOf(provenance);
    assert.equal(ratio.denominatorSlots, 4);
    assert.equal(ratio.outsideWindowBars, 1);
    assert.equal(ratio.futureOrUnclosedBars, 1);
    assert.equal(ratio.ratio, 1);
    assert.equal(provenance.droppedPreCutoff, 1);
    assert.equal(provenance.droppedUnclosed, 1);
  });

  it('records null and a reason instead of 0% when the window has no slot', () => {
    const provenance = normalize([], { floorIso: EVAL, evaluatedAtIso: EVAL });
    const ratio = ratioOf(provenance);
    assert.equal(ratio.denominatorSlots, 0);
    assert.equal(ratio.ratio, null);
    assert.equal(ratio.unavailableReason, 'NO_EXPECTED_SLOTS');
  });

  it('refuses to guess when the evaluation window is too wide', () => {
    const starts = Array.from({ length: 10 }, (_, index) => index * 900_000);
    const ratio = tradableBarRatioOf({
      expectedSlotStarts: starts,
      observed: starts.slice(0, 6).map((ms) => ({ ms, volumeState: 'POSITIVE' as const })),
      maxSlots: 5,
    });
    assert.equal(ratio.ratio, null);
    assert.equal(ratio.unavailableReason, 'EVALUATION_WINDOW_TOO_WIDE');
    assert.equal(ratio.denominatorSlots, 10, 'the denominator is still reported honestly');
    assert.equal(ratio.numeratorTradable, 6);
  });

  it('uses the exchange calendar so overnight hours are not counted as missing slots', () => {
    // US_STOCK(NASDAQ) 15m, 2026-12-02(수) 12:00–13:00 ET — 확정봉(12:00) 이후 3 슬롯
    const provenance = normalizePostSignalBars({
      signalId: 'ratio-us', symbol: 'AAPL', market: 'US_STOCK', exchange: 'NASDAQ', granularity: '15m',
      source: 'yahoo-public:chart', floorIso: '2026-12-02T17:00:00.000Z', evaluatedAtIso: '2026-12-02T18:00:00.000Z',
      bars: [
        raw('2026-12-02T17:15:00.000Z', 101, 10_000),
        // 17:30 슬롯 결측
        raw('2026-12-02T17:45:00.000Z', 103, 12_000),
      ],
    });
    const ratio = ratioOf(provenance);
    assert.equal(provenance.calendarId, 'NASDAQ');
    assert.equal(ratio.denominatorSlots, 3, 'overnight hours are outside the session and not counted as missing');
    assert.equal(ratio.missingSlots, 1);
    assert.equal(ratio.ratio, 0.6667);
  });

  it('does not treat a phase-mismatched observation as wholesale missing data', () => {
    // 봉이 15:45가 아니라 15:37에 오는 경우에도 관측 위상으로 격자를 맞춘다(0%로 단정하지 않는다).
    const provenance = normalize([
      raw('2026-12-02T15:37:00.000Z', 101, 10),
      raw('2026-12-02T15:52:00.000Z', 102, 11),
      raw('2026-12-02T16:07:00.000Z', 103, 12),
      raw('2026-12-02T16:22:00.000Z', 104, 13),
    ]);
    const ratio = ratioOf(provenance);
    assert.equal(ratio.numeratorTradable, 4);
    assert.equal(ratio.missingSlots, 0);
    assert.equal(ratio.ratio, 1);
  });

  it('labels the ratio as post-hoc data evidence, not tradability or profitability', () => {
    const provenance = normalize([raw('2026-12-02T15:45:00.000Z', 101, 10)]);
    const ratio = ratioOf(provenance);
    assert.equal(ratio.meaning, 'POST_HOC_DATA_EVIDENCE_ONLY');
    assert.equal(TRADABLE_BAR_RATIO_MEANING, 'POST_HOC_DATA_EVIDENCE_ONLY');
    assert.equal('profitProbability' in ratio, false);
    assert.equal('winRate' in ratio, false);
  });

  it('rounds the ratio to four decimals and never exceeds 1', () => {
    const provenance = normalize([
      raw('2026-12-02T15:45:00.000Z', 101, 10),
      raw('2026-12-02T16:00:00.000Z', 102, 11),
      raw('2026-12-02T16:15:00.000Z', 103, 0),
    ]);
    const ratio = ratioOf(provenance);
    assert.equal(ratio.denominatorSlots, 4);
    assert.equal(ratio.ratio, 0.5);
    assert.equal(ratio.ratio! <= 1, true);
  });
});
