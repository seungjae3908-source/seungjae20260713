import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calendarSlotSchedule,
  continuousSlotSchedule,
  normalizePostSignalBars,
  tradableBarRatioFromSchedule,
} from './scanner-post-bars.service';

/**
 * P3-SIGNAL-EVAL-WIDE-WINDOW-SLOT-COUNTING (28차)
 * 슬롯 수를 산술로 먼저 계산하고 배열을 만들지 않는다.
 * 경계: 1,999 / 2,000 정상, 2,001 → EVALUATION_WINDOW_TOO_WIDE(수치는 보존), 0 → NO_EXPECTED_SLOTS.
 */

const BAR_MS = 900_000; // 15m
const FLOOR = Date.parse('2026-12-02T00:00:00.000Z');

function scheduleOf(slots: number) {
  // floor 이후 슬롯 n개: evaluated = floor + (n+1)*barMs
  return continuousSlotSchedule({ floorMs: FLOOR, evaluatedMs: FLOOR + (slots + 1) * BAR_MS, barMs: BAR_MS });
}

function ratioOfSlots(slots: number, overrides: { maxSlots?: number; observedCount?: number } = {}) {
  const schedule = scheduleOf(slots);
  const observed = Array.from({ length: overrides.observedCount ?? 0 }, (_, index) => ({
    ms: FLOOR + (index + 1) * BAR_MS,
    volumeState: 'POSITIVE' as const,
  }));
  return tradableBarRatioFromSchedule({ schedule, observed, maxSlots: overrides.maxSlots });
}

describe('wide-window slot counting (P3-SIGNAL-EVAL-WIDE-WINDOW-SLOT-COUNTING)', () => {
  it('evaluates 1,999 slots normally without enumerating the window', () => {
    const ratio = ratioOfSlots(1999, { observedCount: 1 });
    assert.equal(ratio.denominatorSlots, 1999);
    assert.equal(ratio.slotCounting, 'ARITHMETIC');
    assert.equal(ratio.ratio, 0.0005);
    assert.equal(ratio.missingSlots, 1998);
    assert.equal(ratio.unavailableReason, null);
  });

  it('treats exactly 2,000 slots as a normal evaluation (upper bound inclusive)', () => {
    const ratio = ratioOfSlots(2000, { observedCount: 2 });
    assert.equal(ratio.denominatorSlots, 2000);
    assert.equal(ratio.ratio, 0.001);
    assert.equal(ratio.missingSlots, 1998);
    assert.equal(ratio.unavailableReason, null);
  });

  it('flags 2,001 slots as EVALUATION_WINDOW_TOO_WIDE but keeps the counted numbers', () => {
    const ratio = ratioOfSlots(2001, { observedCount: 3 });
    assert.equal(ratio.ratio, null);
    assert.equal(ratio.unavailableReason, 'EVALUATION_WINDOW_TOO_WIDE');
    assert.equal(ratio.denominatorSlots, 2001, 'the known denominator is not zeroed out');
    assert.equal(ratio.numeratorTradable, 3);
    assert.equal(ratio.missingSlots, 1998);
    assert.equal(ratio.slotCounting, 'ARITHMETIC');
  });

  it('reports NO_EXPECTED_SLOTS with a null ratio for a zero-slot window', () => {
    const schedule = continuousSlotSchedule({ floorMs: FLOOR, evaluatedMs: FLOOR, barMs: BAR_MS });
    const ratio = tradableBarRatioFromSchedule({ schedule, observed: [] });
    assert.equal(schedule.slotCount, 0);
    assert.equal(ratio.denominatorSlots, 0);
    assert.equal(ratio.ratio, null);
    assert.equal(ratio.unavailableReason, 'NO_EXPECTED_SLOTS');
  });

  it('counts a one-year window arithmetically instead of building 35k entries', () => {
    const slots = 35_040; // 365일 × 96
    const schedule = scheduleOf(slots);
    assert.equal(schedule.slotCount, slots);
    assert.equal(schedule.counting, 'ARITHMETIC');
    assert.equal(schedule.isExpectedSlot(FLOOR + BAR_MS), true);
    assert.equal(schedule.isExpectedSlot(FLOOR + BAR_MS + 1), false);
    const ratio = tradableBarRatioFromSchedule({ schedule, observed: [{ ms: FLOOR + BAR_MS, volumeState: 'POSITIVE' }] });
    assert.equal(ratio.denominatorSlots, slots);
    assert.equal(ratio.unavailableReason, 'EVALUATION_WINDOW_TOO_WIDE');
    assert.equal(ratio.ratio, null);
  });

  it('agrees with manual enumeration on a moderate window', () => {
    const slots = 96;
    const schedule = scheduleOf(slots);
    const manual: number[] = [];
    for (let ms = FLOOR + BAR_MS; ms + BAR_MS <= FLOOR + (slots + 1) * BAR_MS; ms += BAR_MS) manual.push(ms);
    assert.equal(schedule.slotCount, manual.length);
    assert.deepEqual(manual.filter((ms) => schedule.isExpectedSlot(ms)), manual);
    assert.equal(schedule.isExpectedSlot(FLOOR), false, 'the cutoff bar itself is not a post-signal slot');
  });

  it('keeps the exclusive classes summing to the denominator at every boundary', () => {
    for (const slots of [1999, 2000, 2001]) {
      const schedule = scheduleOf(slots);
      const ratio = tradableBarRatioFromSchedule({
        schedule,
        observed: [
          { ms: FLOOR + BAR_MS, volumeState: 'POSITIVE' },
          { ms: FLOOR + 2 * BAR_MS, volumeState: 'ZERO' },
          { ms: FLOOR + 3 * BAR_MS, volumeState: 'NULL' },
          { ms: FLOOR + 4 * BAR_MS, volumeState: 'MISSING' },
        ],
        invalidSlots: [FLOOR + 5 * BAR_MS],
      });
      assert.equal(
        ratio.positive + ratio.zero + ratio.nullValue + ratio.missingVolumeField + ratio.invalidOhlcSlots + (ratio.missingSlots ?? 0),
        ratio.denominatorSlots,
        `exclusive classes must match the denominator at ${slots}`,
      );
    }
  });

  it('aligns an offset observation phase instead of declaring the whole window missing', () => {
    const schedule = continuousSlotSchedule({ floorMs: FLOOR, evaluatedMs: FLOOR + 5 * BAR_MS, barMs: BAR_MS, phaseMs: FLOOR + 7 * 60_000 });
    // 5봉 폭(75분)에서 7분 위상이면 온전한 슬롯은 4개다(67분 슬롯은 82분에 끝나 구간 밖).
    assert.equal(schedule.slotCount, 4);
    assert.equal(schedule.isExpectedSlot(FLOOR + 7 * 60_000), true);
    const ratio = tradableBarRatioFromSchedule({
      schedule,
      observed: [FLOOR + 7 * 60_000, FLOOR + BAR_MS + 7 * 60_000, FLOOR + 2 * BAR_MS + 7 * 60_000, FLOOR + 3 * BAR_MS + 7 * 60_000]
        .map((ms) => ({ ms, volumeState: 'POSITIVE' as const })),
    });
    assert.equal(ratio.denominatorSlots, 4);
    assert.equal(ratio.numeratorTradable, 4);
    assert.equal(ratio.ratio, 1);
  });

  it('uses exchange sessions for stock markets so overnight hours are not missing slots', () => {
    const schedule = calendarSlotSchedule({
      calendarId: 'NASDAQ',
      floorMs: Date.parse('2026-12-02T17:00:00.000Z'),
      evaluatedMs: Date.parse('2026-12-03T17:00:00.000Z'),
      barMs: BAR_MS,
    });
    assert.equal(schedule.counting, 'ENUMERATED');
    // 12:00 ET 이후 첫 세션 15슬롯 + 다음 세션 10슬롯 = 25 (24시간 격자라면 96)
    assert.equal(schedule.slotCount, 25);
    assert.ok(schedule.slotCount < 96, 'overnight hours must not become missing slots');
    assert.equal(schedule.isExpectedSlot(Date.parse('2026-12-03T03:00:00.000Z')), false, 'overnight is outside the session');
  });

  it('refuses to silently truncate a calendar window beyond its day guard', () => {
    const schedule = calendarSlotSchedule({
      calendarId: 'NYSE',
      floorMs: Date.parse('2020-01-01T00:00:00.000Z'),
      evaluatedMs: Date.parse('2026-12-31T00:00:00.000Z'),
      barMs: BAR_MS,
    });
    assert.equal(schedule.slotCount, null);
    assert.equal(schedule.counting, 'NOT_COMPUTED');
    const ratio = tradableBarRatioFromSchedule({ schedule, observed: [{ ms: Date.parse('2020-01-02T14:30:00.000Z'), volumeState: 'POSITIVE' }] });
    assert.equal(ratio.ratio, null);
    assert.equal(ratio.unavailableReason, 'CALENDAR_WINDOW_TOO_WIDE');
    assert.equal(ratio.denominatorSlots, null, 'unknown denominator is null, not 0');
    assert.equal(ratio.missingSlots, null, 'missing cannot be computed when the denominator is unknown');
  });

  it('reports a wide real window through normalization without inventing bars', () => {
    const provenance = normalizePostSignalBars({
      signalId: 'wide-28', symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', source: 'test',
      floorIso: '2026-11-02T00:00:00.000Z',
      evaluatedAtIso: '2026-12-02T00:00:00.000Z',
      bars: [{ timestamp: '2026-12-01T23:45:00.000Z', open: 100, high: 101, low: 99, close: 100, volume: 10 }],
    });
    const ratio = provenance.tradableBarRatio!;
    assert.equal(provenance.accepted, 1, 'only the real bar is accepted');
    assert.equal(ratio.slotCounting, 'ARITHMETIC');
    assert.equal(ratio.denominatorSlots, 2879);
    assert.equal(ratio.unavailableReason, 'EVALUATION_WINDOW_TOO_WIDE');
    assert.equal(ratio.ratio, null);
    assert.equal(ratio.positive, 1);
    assert.equal(ratio.missingSlots, 2878);
  });

  it('keeps look-ahead and unclosed bars out of the denominator', () => {
    const provenance = normalizePostSignalBars({
      signalId: 'wide-28b', symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', source: 'test',
      floorIso: '2026-12-02T00:00:00.000Z',
      evaluatedAtIso: '2026-12-02T02:00:00.000Z',
      bars: [
        { timestamp: '2026-12-02T00:15:00.000Z', open: 100, high: 101, low: 99, close: 100, volume: 10 },
        { timestamp: '2026-12-02T02:15:00.000Z', open: 100, high: 130, low: 99, close: 129, volume: 10 },
      ],
    });
    const ratio = provenance.tradableBarRatio!;
    assert.equal(provenance.droppedUnclosed, 1);
    assert.equal(ratio.futureOrUnclosedBars, 1);
    assert.equal(ratio.denominatorSlots, 7);
    assert.equal(ratio.numeratorTradable, 1);
  });
});
