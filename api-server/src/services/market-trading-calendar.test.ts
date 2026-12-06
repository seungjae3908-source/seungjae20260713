import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calendarDayOf,
  calendarSpecOf,
  classifyWithCalendar,
  civilDateOf,
  easterSunday,
  expectedMissingBars,
  isCoveredYear,
  listCalendars,
  resolveExchangeCalendar,
  tradingMinutesBetween,
  zonedMinutesToUtcMs,
} from './market-trading-calendar';

const at = (iso: string) => Date.parse(iso);

describe('trading calendars (P3-SIGNAL-EVAL-SESSION-CALENDAR)', () => {
  it('keeps KRX, NYSE and NASDAQ as separate calendars with version, coverage and source', () => {
    const ids = listCalendars().map((calendar) => calendar.id);
    assert.deepEqual(ids, ['KRX', 'NYSE', 'NASDAQ']);
    assert.notEqual(calendarSpecOf('NYSE').version, calendarSpecOf('NASDAQ').version, 'NYSE/Nasdaq must not be the same object');
    assert.equal(calendarSpecOf('KRX').version, 'krx-calendar-v1');
    assert.deepEqual(calendarSpecOf('KRX').coverageYears, [2025, 2026]);
    assert.equal(calendarSpecOf('KRX').confidence, 'CURATED', 'the KRX list is curated, and says so');
    assert.equal(calendarSpecOf('NYSE').confidence, 'RULE');
    assert.match(calendarSpecOf('KRX').source, /KRX/u);
    for (const calendar of listCalendars()) {
      assert.ok(calendar.version.length > 0 && calendar.source.length > 0);
    }
  });

  it('resolves an unknown US exchange to NYSE but records that it was an assumption', () => {
    const unknown = resolveExchangeCalendar({ market: 'US_STOCK' });
    assert.equal(unknown.calendarId, 'NYSE');
    assert.equal(unknown.resolution, 'EXCHANGE_UNKNOWN_DEFAULT_NYSE');
    assert.match(unknown.note, /추정/u);
    assert.equal(resolveExchangeCalendar({ market: 'US_STOCK', exchange: 'NASDAQ' }).calendarId, 'NASDAQ');
    assert.equal(resolveExchangeCalendar({ market: 'US_STOCK', exchange: 'nasdaq' }).resolution, 'EXPLICIT_EXCHANGE');
    assert.equal(resolveExchangeCalendar({ market: 'KR_STOCK' }).calendarId, 'KRX');
    assert.equal(resolveExchangeCalendar({ market: 'CRYPTO_SPOT' }).calendarId, null);
    assert.equal(resolveExchangeCalendar({ market: 'CRYPTO_SPOT' }).resolution, 'ALWAYS_OPEN');
  });

  it('computes US rule holidays instead of hardcoding a year list', () => {
    assert.deepEqual(easterSunday(2026), { month: 4, day: 5 });
    const holidays: Array<[string, string]> = [
      ['2026-01-01', "New Year's Day"],
      ['2026-01-19', 'Martin Luther King Jr. Day'],
      ['2026-02-16', "Washington's Birthday"],
      ['2026-04-03', 'Good Friday'],
      ['2026-05-25', 'Memorial Day'],
      ['2026-06-19', 'Juneteenth'],
      ['2026-07-03', 'Independence Day'],
      ['2026-09-07', 'Labor Day'],
      ['2026-11-26', 'Thanksgiving Day'],
      ['2026-12-25', 'Christmas Day'],
    ];
    for (const [date, reason] of holidays) {
      const day = calendarDayOf('NYSE', at(`${date}T15:00:00Z`));
      assert.equal(day.status, 'HOLIDAY', `${date} should be a holiday`);
      assert.equal(day.reason, reason);
      assert.equal(calendarDayOf('NASDAQ', at(`${date}T15:00:00Z`)).status, 'HOLIDAY');
    }
    // 토요일 독립기념일 → 금요일(7/3) 관측 휴장, 7/2는 조기폐장.
    assert.equal(calendarDayOf('NYSE', at('2026-07-02T15:00:00Z')).status, 'EARLY_CLOSE');
  });

  it('applies early closes (13:00 local) only to the intended days', () => {
    const thanksgivingFriday = calendarDayOf('NYSE', at('2026-11-27T15:00:00Z'));
    assert.equal(thanksgivingFriday.status, 'EARLY_CLOSE');
    assert.equal(thanksgivingFriday.sessionCloseMinute, 13 * 60);
    assert.equal(calendarDayOf('NYSE', at('2026-12-24T15:00:00Z')).status, 'EARLY_CLOSE');
    assert.equal(calendarDayOf('NYSE', at('2026-12-23T15:00:00Z')).status, 'TRADING_DAY');
    // 조기폐장일 마지막 봉 이후는 거래 시간이 없다 → 정상 장외.
    assert.equal(expectedMissingBars('NYSE', at('2026-11-27T18:00:00Z'), at('2026-11-27T21:00:00Z'), 3_600_000).expectedBars, 0);
    assert.equal(tradingMinutesBetween('NYSE', at('2026-11-27T14:30:00Z'), at('2026-11-27T21:00:00Z')).minutes, 210);
  });

  it('reflects DST when converting the session window to UTC', () => {
    // 2026-03-08에 서머타임 시작 → 3/6(금)은 EST(14:30Z 개장), 3/9(월)은 EDT(13:30Z 개장).
    assert.equal(zonedMinutesToUtcMs('America/New_York', 2026, 3, 6, 9 * 60 + 30), at('2026-03-06T14:30:00Z'));
    assert.equal(zonedMinutesToUtcMs('America/New_York', 2026, 3, 9, 9 * 60 + 30), at('2026-03-09T13:30:00Z'));
    assert.equal(classifyWithCalendar('NYSE', at('2026-03-06T14:31:00Z')), 'SESSION');
    assert.equal(classifyWithCalendar('NYSE', at('2026-03-09T13:31:00Z')), 'SESSION');
    // 11/1 일요일에 서머타임 종료 → 11/2(월)은 EST.
    assert.equal(zonedMinutesToUtcMs('America/New_York', 2026, 11, 2, 9 * 60 + 30), at('2026-11-02T14:30:00Z'));
    // 한국은 서머타임이 없다 → 연중 동일 오프셋.
    assert.equal(zonedMinutesToUtcMs('Asia/Seoul', 2026, 3, 6, 9 * 60), at('2026-03-06T00:00:00Z'));
    assert.equal(zonedMinutesToUtcMs('Asia/Seoul', 2026, 7, 6, 9 * 60), at('2026-07-06T00:00:00Z'));
  });

  it('classifies KRX holidays and session bounds from the curated calendar', () => {
    assert.equal(calendarDayOf('KRX', at('2026-12-01T02:00:00Z')).status, 'TRADING_DAY');
    for (const holiday of ['2026-03-02', '2026-05-05', '2026-06-03', '2026-10-05', '2026-12-25']) {
      assert.equal(calendarDayOf('KRX', at(`${holiday}T02:00:00Z`)).status, 'HOLIDAY', `${holiday} is a KRX holiday`);
    }
    assert.equal(classifyWithCalendar('KRX', at('2026-12-01T06:29:00Z')), 'SESSION'); // 15:29 KST
    assert.equal(classifyWithCalendar('KRX', at('2026-12-01T06:31:00Z')), 'OUTSIDE_SESSION'); // 15:31 KST
    assert.equal(classifyWithCalendar('KRX', at('2026-12-25T02:00:00Z')), 'OUTSIDE_SESSION'); // 성탄절
  });

  it('never guesses an uncovered year: it returns UNKNOWN_CALENDAR and counts the unknown day', () => {
    assert.equal(isCoveredYear('KRX', 2026), true);
    assert.equal(isCoveredYear('KRX', 2027), false);
    assert.equal(calendarDayOf('KRX', at('2027-01-05T02:00:00Z')).status, 'UNKNOWN_CALENDAR');
    assert.equal(classifyWithCalendar('KRX', at('2027-01-05T02:00:00Z')), 'UNKNOWN_CALENDAR');
    assert.equal(calendarDayOf('NYSE', at('2031-01-06T15:00:00Z')).status, 'UNKNOWN_CALENDAR');
    const window = expectedMissingBars('KRX', at('2027-01-05T00:30:00Z'), at('2027-01-05T01:00:00Z'), 900_000);
    assert.equal(window.unknownDays, 1);
    assert.equal(window.expectedBars, 0, 'uncovered years never produce a "missing" verdict');
    assert.equal(civilDateOf(at('2027-01-05T02:00:00Z'), 'Asia/Seoul').year, 2027);
  });

  it('counts expected missing bars only when a full bar slot falls inside an in-session gap', () => {
    const hole = expectedMissingBars('KRX', at('2026-12-01T00:30:00Z'), at('2026-12-01T01:00:00Z'), 900_000);
    assert.equal(hole.expectedBars, 2, '09:30 and 09:45 KST bars are missing');
    assert.equal(hole.unknownDays, 0);
    const overnight = expectedMissingBars('KRX', at('2026-12-01T06:30:00Z'), at('2026-12-02T00:00:00Z'), 900_000);
    assert.equal(overnight.expectedBars, 0, 'close → next open has no trading minutes');
    const holiday = expectedMissingBars('KRX', at('2026-12-24T06:30:00Z'), at('2026-12-28T00:00:00Z'), 900_000);
    assert.equal(holiday.expectedBars, 0, 'Christmas + weekend produce no trading minutes');
    const earlyAfternoon = expectedMissingBars('NYSE', at('2026-11-27T18:00:00Z'), at('2026-11-27T20:30:00Z'), 3_600_000);
    assert.equal(earlyAfternoon.expectedBars, 0, 'after a 13:00 early close the rest of the day is a session break');
  });

  it('counts real trading minutes per calendar day for an audit trail', () => {
    const full = tradingMinutesBetween('KRX', at('2026-12-01T00:00:00Z'), at('2026-12-01T06:30:00Z'));
    assert.equal(full.minutes, 390, 'KRX regular session is 6h30m');
    assert.equal(full.holidayDays, 0);
    const withHoliday = tradingMinutesBetween('KRX', at('2026-12-24T00:00:00Z'), at('2026-12-26T00:00:00Z'));
    assert.equal(withHoliday.minutes, 390, 'only Dec 24 trades; Dec 25 is a holiday');
    assert.ok(withHoliday.holidayDays >= 1);
    const us = tradingMinutesBetween('NYSE', at('2026-11-26T00:00:00Z'), at('2026-11-28T00:00:00Z'));
    assert.equal(us.minutes, 210, 'Thanksgiving holiday + 13:00 early close');
    assert.equal(us.earlyCloseDays, 1);
  });
});
