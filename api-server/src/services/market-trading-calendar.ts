/**
 * P3-SIGNAL-EVAL-SESSION-CALENDAR — 거래소 달력(휴장일·조기폐장) 판정 모듈.
 *
 * 원칙
 *  1. 달력은 **거래소별로 분리**한다(KRX / NYSE / NASDAQ). NYSE와 Nasdaq을 하나로 합치지 않는다.
 *  2. 미국 달력은 규칙(rule)으로 계산하므로 연도별 하드코딩이 필요 없다. 한국(KRX) 달력은
 *     음력 설/추석과 임시공휴일 때문에 규칙으로 계산할 수 없어 **연도별 큐레이션**이며,
 *     큐레이션임을 provenance에 그대로 노출한다(검증된 척 하지 않는다).
 *  3. 커버리지 밖 연도는 추측하지 않고 `UNKNOWN_CALENDAR`로 돌려준다. 호출자는 이 구간을
 *     `UNVERIFIED_MISSING`으로 남겨야 한다.
 *  4. 조기폐장은 세션 종료 시각만 앞당긴다(개장 시각은 그대로).
 *
 * 달력 출처/버전
 *  - KRX: `krx-calendar-v1` (2025–2026, 큐레이션: KRX 휴장일 공고 기준 수기 목록)
 *  - NYSE: `nyse-calendar-v1` (2024–2030, 규칙 기반)
 *  - NASDAQ: `nasdaq-calendar-v1` (2024–2030, 규칙 기반 + 거래소별 override 자리)
 */

export type ExchangeCalendarId = 'KRX' | 'NYSE' | 'NASDAQ';

export type CalendarConfidence = 'RULE' | 'CURATED' | 'NONE';

export type DayStatus = 'TRADING_DAY' | 'EARLY_CLOSE' | 'HOLIDAY' | 'UNKNOWN_CALENDAR';

export type CalendarSpec = Readonly<{
  id: ExchangeCalendarId;
  version: string;
  timeZone: string;
  openMinute: number;
  closeMinute: number;
  coverageYears: readonly number[];
  source: string;
  confidence: CalendarConfidence;
}>;

export type CalendarDay = Readonly<{
  dateIso: string;
  status: DayStatus;
  sessionOpenMinute: number | null;
  sessionCloseMinute: number | null;
  reason: string | null;
  confidence: CalendarConfidence;
}>;

export type CalendarResolution = Readonly<{
  calendarId: ExchangeCalendarId | null;
  resolution: 'EXPLICIT_EXCHANGE' | 'MARKET_DEFAULT' | 'EXCHANGE_UNKNOWN_DEFAULT_NYSE' | 'ALWAYS_OPEN';
  note: string;
}>;

const KR_HOLIDAY_SOURCE = 'KRX 휴장일 공고 기반 수기 큐레이션(설/추석·대체공휴일·임시공휴일 포함)';
const US_RULE_SOURCE = '규칙 기반: 고정일(관측일 보정)·n번째 월요일·부활절(성금요일)·추수감사절';

/** KRX 휴장일 — 큐레이션. 커버리지(2025–2026) 밖은 UNKNOWN_CALENDAR다. */
const KRX_HOLIDAYS: Readonly<Record<number, readonly string[]>> = Object.freeze({
  2025: [
    '2025-01-01', '2025-01-27', '2025-01-28', '2025-01-29', '2025-01-30',
    '2025-03-03', '2025-05-05', '2025-05-06', '2025-06-03', '2025-06-06',
    '2025-08-15', '2025-10-03', '2025-10-06', '2025-10-07', '2025-10-08', '2025-10-09', '2025-12-25',
  ],
  2026: [
    '2026-01-01', '2026-02-16', '2026-02-17', '2026-02-18',
    '2026-03-02', '2026-05-05', '2026-05-25', '2026-06-03', '2026-06-06',
    '2026-08-15', '2026-09-24', '2026-09-25',
    '2026-10-05', '2026-10-09', '2026-12-25',
  ],
});

/** 거래소별 override 자리 — NYSE/Nasdaq의 실제 차이가 확인되면 여기에만 추가한다(임의 통합 금지). */
const US_HOLIDAY_OVERRIDES: Readonly<Record<'NYSE' | 'NASDAQ', Readonly<Record<number, readonly string[]>>>> = Object.freeze({
  NYSE: {},
  NASDAQ: {},
});

const SPECS: Readonly<Record<ExchangeCalendarId, CalendarSpec>> = Object.freeze({
  KRX: {
    id: 'KRX', version: 'krx-calendar-v1', timeZone: 'Asia/Seoul',
    openMinute: 9 * 60, closeMinute: 15 * 60 + 30, coverageYears: [2025, 2026],
    source: KR_HOLIDAY_SOURCE, confidence: 'CURATED',
  },
  NYSE: {
    id: 'NYSE', version: 'nyse-calendar-v1', timeZone: 'America/New_York',
    openMinute: 9 * 60 + 30, closeMinute: 16 * 60, coverageYears: [2024, 2025, 2026, 2027, 2028, 2029, 2030],
    source: US_RULE_SOURCE, confidence: 'RULE',
  },
  NASDAQ: {
    id: 'NASDAQ', version: 'nasdaq-calendar-v1', timeZone: 'America/New_York',
    openMinute: 9 * 60 + 30, closeMinute: 16 * 60, coverageYears: [2024, 2025, 2026, 2027, 2028, 2029, 2030],
    source: US_RULE_SOURCE, confidence: 'RULE',
  },
});

export function calendarSpecOf(id: ExchangeCalendarId): CalendarSpec {
  return SPECS[id];
}

export function listCalendars(): readonly CalendarSpec[] {
  return Object.freeze([SPECS.KRX, SPECS.NYSE, SPECS.NASDAQ]);
}

/** 시장(과 선택적 거래소) → 달력 식별자. US 거래소 미상이면 NYSE를 쓰되 '추정'임을 기록한다. */
export function resolveExchangeCalendar(input: { market: string; exchange?: string | null }): CalendarResolution {
  const market = String(input.market ?? '');
  const exchange = String(input.exchange ?? '').trim().toUpperCase();
  if (market === 'CRYPTO_SPOT' || market === 'CRYPTO_FUTURES') {
    return { calendarId: null, resolution: 'ALWAYS_OPEN', note: '24시간 시장 — 거래 달력이 없다.' };
  }
  if (market === 'KR_STOCK') {
    if (exchange && exchange !== 'KRX' && exchange !== 'KOSPI' && exchange !== 'KOSDAQ') {
      return { calendarId: 'KRX', resolution: 'MARKET_DEFAULT', note: `알 수 없는 한국 거래소(${exchange}) — KRX 달력으로 판정.` };
    }
    return { calendarId: 'KRX', resolution: exchange ? 'EXPLICIT_EXCHANGE' : 'MARKET_DEFAULT', note: 'KRX 정규장 달력.' };
  }
  if (market === 'US_STOCK') {
    if (exchange === 'NASDAQ') return { calendarId: 'NASDAQ', resolution: 'EXPLICIT_EXCHANGE', note: 'NASDAQ 달력.' };
    if (exchange === 'NYSE') return { calendarId: 'NYSE', resolution: 'EXPLICIT_EXCHANGE', note: 'NYSE 달력.' };
    return { calendarId: 'NYSE', resolution: 'EXCHANGE_UNKNOWN_DEFAULT_NYSE', note: '거래소 미상 — NYSE 달력으로 판정(추정).' };
  }
  return { calendarId: null, resolution: 'ALWAYS_OPEN', note: `알 수 없는 시장(${market}).` };
}

// ---------- 시간 도구(타임존/DST) ----------

type CivilDate = Readonly<{ year: number; month: number; day: number; weekday: number }>;

function zonedParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: get('weekday'),
  };
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });

export function civilDateOf(ms: number, timeZone: string): CivilDate {
  const parts = zonedParts(ms, timeZone);
  return { year: parts.year, month: parts.month, day: parts.day, weekday: WEEKDAY_INDEX[parts.weekday] ?? 0 };
}

function zoneOffsetMinutes(ms: number, timeZone: string): number {
  const parts = zonedParts(ms, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return Math.round((asUtc - ms) / 60_000);
}

/** 지역 시각(연/월/일 + 분) → UTC epoch ms. DST 경계에서도 두 번 보정해 안정적이다. */
export function zonedMinutesToUtcMs(timeZone: string, year: number, month: number, day: number, minuteOfDay: number): number {
  const guess = Date.UTC(year, month - 1, day, Math.floor(minuteOfDay / 60), minuteOfDay % 60);
  const first = guess - zoneOffsetMinutes(guess, timeZone) * 60_000;
  const second = guess - zoneOffsetMinutes(first, timeZone) * 60_000;
  return second;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function isoDateOf(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(day)}`;
}

// ---------- 미국 규칙 달력 ----------

/** 그레고리력 부활절(서기) — Anonymous Gregorian algorithm. */
export function easterSunday(year: number): Readonly<{ month: number; day: number }> {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

/** n번째 요일(weekday: 0=일). */
export function nthWeekdayOfMonth(year: number, month: number, weekday: number, nth: number): number {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const offset = (weekday - first + 7) % 7;
  return 1 + offset + (nth - 1) * 7;
}

export function lastWeekdayOfMonth(year: number, month: number, weekday: number): number {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastDow = new Date(Date.UTC(year, month - 1, lastDay)).getUTCDay();
  return lastDay - ((lastDow - weekday + 7) % 7);
}

/** 미국 관측일 규칙: 토요일 → 직전 금요일, 일요일 → 다음 월요일. */
function observed(year: number, month: number, day: number): string {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (dow === 6) return isoDateOf(year, month, day - 1);
  if (dow === 0) return isoDateOf(year, month, day + 1);
  return isoDateOf(year, month, day);
}

function usRuleHolidays(year: number): Map<string, string> {
  const map = new Map<string, string>();
  const add = (date: string, name: string) => map.set(date, name);
  add(observed(year, 1, 1), 'New Year\'s Day');
  add(isoDateOf(year, 1, nthWeekdayOfMonth(year, 1, 1, 3)), 'Martin Luther King Jr. Day');
  add(isoDateOf(year, 2, nthWeekdayOfMonth(year, 2, 1, 3)), 'Washington\'s Birthday');
  const easter = easterSunday(year);
  const goodFriday = new Date(Date.UTC(year, easter.month - 1, easter.day - 2));
  add(isoDateOf(goodFriday.getUTCFullYear(), goodFriday.getUTCMonth() + 1, goodFriday.getUTCDate()), 'Good Friday');
  add(isoDateOf(year, 5, lastWeekdayOfMonth(year, 5, 1)), 'Memorial Day');
  if (year >= 2022) add(observed(year, 6, 19), 'Juneteenth');
  add(observed(year, 7, 4), 'Independence Day');
  add(isoDateOf(year, 9, nthWeekdayOfMonth(year, 9, 1, 1)), 'Labor Day');
  add(isoDateOf(year, 11, nthWeekdayOfMonth(year, 11, 4, 4)), 'Thanksgiving Day');
  add(observed(year, 12, 25), 'Christmas Day');
  return map;
}

/** 조기폐장(13:00 ET) — 추수감사절 다음날, 7/3(영업일), 12/24(월–목). */
function usEarlyCloses(year: number, holidays: Map<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  const thanks = nthWeekdayOfMonth(year, 11, 4, 4);
  const afterThanks = new Date(Date.UTC(year, 10, thanks + 1));
  const afterIso = isoDateOf(afterThanks.getUTCFullYear(), afterThanks.getUTCMonth() + 1, afterThanks.getUTCDate());
  if (!holidays.has(afterIso)) map.set(afterIso, 'Day after Thanksgiving');

  // 7/3이 관측일 휴장(7/4 토요일 → 7/3 금요일 휴장)이면 7/2가 조기폐장이다.
  const july3 = isoDateOf(year, 7, 3);
  const july3Dow = new Date(Date.UTC(year, 6, 3)).getUTCDay();
  if (july3Dow >= 1 && july3Dow <= 5 && !holidays.has(july3)) {
    map.set(july3, 'Independence Day eve');
  } else if (holidays.has(july3)) {
    const july2 = isoDateOf(year, 7, 2);
    const july2Dow = new Date(Date.UTC(year, 6, 2)).getUTCDay();
    if (july2Dow >= 1 && july2Dow <= 5 && !holidays.has(july2)) map.set(july2, 'Independence Day eve (observed)');
  }

  const dec24 = isoDateOf(year, 12, 24);
  const dec24Dow = new Date(Date.UTC(year, 11, 24)).getUTCDay();
  if (dec24Dow >= 1 && dec24Dow <= 4 && !holidays.has(dec24)) map.set(dec24, 'Christmas Eve');
  return map;
}

function usCalendarMaps(id: 'NYSE' | 'NASDAQ', year: number) {
  const holidays = usRuleHolidays(year);
  for (const date of US_HOLIDAY_OVERRIDES[id][year] ?? []) holidays.set(date, 'Exchange override');
  return { holidays, earlyCloses: usEarlyCloses(year, holidays) };
}

function krxCalendarMaps(year: number) {
  const holidays = new Map<string, string>();
  for (const date of KRX_HOLIDAYS[year] ?? []) holidays.set(date, 'KRX holiday (curated)');
  // KRX는 정규장 조기폐장을 두지 않는다(연말 포함). 필요해지면 여기에만 추가한다.
  return { holidays, earlyCloses: new Map<string, string>() };
}

// ---------- 공개 판정 ----------

export function isCoveredYear(id: ExchangeCalendarId, year: number): boolean {
  return SPECS[id].coverageYears.includes(year);
}

export function calendarDayOf(id: ExchangeCalendarId, ms: number): CalendarDay {
  const spec = SPECS[id];
  const civil = civilDateOf(ms, spec.timeZone);
  const dateIso = isoDateOf(civil.year, civil.month, civil.day);
  if (!isCoveredYear(id, civil.year)) {
    return Object.freeze({
      dateIso, status: 'UNKNOWN_CALENDAR' as const, sessionOpenMinute: null, sessionCloseMinute: null,
      reason: `calendar coverage ${spec.coverageYears[0]}–${spec.coverageYears.at(-1)} (year ${civil.year})`,
      confidence: 'NONE' as const,
    });
  }
  if (civil.weekday === 0 || civil.weekday === 6) {
    return Object.freeze({
      dateIso, status: 'HOLIDAY' as const, sessionOpenMinute: null, sessionCloseMinute: null,
      reason: 'weekend', confidence: spec.confidence,
    });
  }
  const maps = id === 'KRX' ? krxCalendarMaps(civil.year) : usCalendarMaps(id, civil.year);
  const holiday = maps.holidays.get(dateIso);
  if (holiday) {
    return Object.freeze({
      dateIso, status: 'HOLIDAY' as const, sessionOpenMinute: null, sessionCloseMinute: null,
      reason: holiday, confidence: spec.confidence,
    });
  }
  const early = maps.earlyCloses.get(dateIso);
  if (early) {
    return Object.freeze({
      dateIso, status: 'EARLY_CLOSE' as const, sessionOpenMinute: spec.openMinute,
      sessionCloseMinute: 13 * 60, reason: early, confidence: spec.confidence,
    });
  }
  return Object.freeze({
    dateIso, status: 'TRADING_DAY' as const, sessionOpenMinute: spec.openMinute,
    sessionCloseMinute: spec.closeMinute, reason: null, confidence: spec.confidence,
  });
}

export type CalendarWindow = Readonly<{
  minutes: number;
  unknownDays: number;
  holidayDays: number;
  earlyCloseDays: number;
  calendarHits: readonly Readonly<{ dateIso: string; status: DayStatus; reason: string | null }>[];
}>;

/** [fromMs, toMs) 구간에 실제로 존재하는 '거래 시간(분)'을 달력 기준으로 센다. */
export function tradingMinutesBetween(id: ExchangeCalendarId, fromMs: number, toMs: number): CalendarWindow {
  const spec = SPECS[id];
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    return Object.freeze({ minutes: 0, unknownDays: 0, holidayDays: 0, earlyCloseDays: 0, calendarHits: Object.freeze([]) });
  }
  const start = civilDateOf(fromMs, spec.timeZone);
  const end = civilDateOf(toMs, spec.timeZone);
  let cursor = Date.UTC(start.year, start.month - 1, start.day);
  const limit = Date.UTC(end.year, end.month - 1, end.day);
  let minutes = 0;
  let unknownDays = 0;
  let holidayDays = 0;
  let earlyCloseDays = 0;
  const hits: Array<{ dateIso: string; status: DayStatus; reason: string | null }> = [];
  let guard = 0;
  while (cursor <= limit && guard < 400) {
    guard += 1;
    const day = new Date(cursor);
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    const midday = zonedMinutesToUtcMs(spec.timeZone, year, month, date, 12 * 60);
    const info = calendarDayOf(id, midday);
    if (info.status === 'UNKNOWN_CALENDAR') {
      unknownDays += 1;
      hits.push({ dateIso: info.dateIso, status: info.status, reason: info.reason });
    } else if (info.status === 'HOLIDAY') {
      holidayDays += 1;
      hits.push({ dateIso: info.dateIso, status: info.status, reason: info.reason });
    } else {
      if (info.status === 'EARLY_CLOSE') earlyCloseDays += 1;
      const openMs = zonedMinutesToUtcMs(spec.timeZone, year, month, date, info.sessionOpenMinute ?? spec.openMinute);
      const closeMs = zonedMinutesToUtcMs(spec.timeZone, year, month, date, info.sessionCloseMinute ?? spec.closeMinute);
      const overlap = Math.min(closeMs, toMs) - Math.max(openMs, fromMs);
      if (overlap > 0) minutes += overlap / 60_000;
    }
    cursor = Date.UTC(year, month - 1, date + 1);
  }
  return Object.freeze({ minutes, unknownDays, holidayDays, earlyCloseDays, calendarHits: Object.freeze(hits) });
}

/**
 * 공백 구간에 '있어야 했는데 없는' 봉 개수(barMs 그리드 기준).
 * 세션 개장 시각에 정렬된 슬롯을 세고, 슬롯이 공백 안에 온전히 들어갈 때만 누락으로 센다.
 */
export function expectedMissingBars(id: ExchangeCalendarId, fromMs: number, toMs: number, barMs: number): { expectedBars: number; unknownDays: number } {
  const spec = SPECS[id];
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || barMs <= 0) return { expectedBars: 0, unknownDays: 0 };
  const start = civilDateOf(fromMs, spec.timeZone);
  const end = civilDateOf(toMs, spec.timeZone);
  let expectedBars = 0;
  let unknownDays = 0;
  let guard = 0;
  let cursor = Date.UTC(start.year, start.month - 1, start.day);
  const limit = Date.UTC(end.year, end.month - 1, end.day);
  while (cursor <= limit && guard < 400) {
    guard += 1;
    const day = new Date(cursor);
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    const info = calendarDayOf(id, zonedMinutesToUtcMs(spec.timeZone, year, month, date, 12 * 60));
    if (info.status === 'UNKNOWN_CALENDAR') unknownDays += 1;
    if (info.status === 'TRADING_DAY' || info.status === 'EARLY_CLOSE') {
      const open = info.sessionOpenMinute ?? spec.openMinute;
      const close = info.sessionCloseMinute ?? spec.closeMinute;
      const sessionBars = Math.ceil(((close - open) * 60_000) / barMs);
      for (let slot = 0; slot < sessionBars; slot += 1) {
        const slotStart = zonedMinutesToUtcMs(spec.timeZone, year, month, date, open) + slot * barMs;
        const slotEnd = zonedMinutesToUtcMs(spec.timeZone, year, month, date, close);
        const windowEnd = Math.min(slotStart + barMs, slotEnd);
        // 세션 꼬리의 '부분 봉'(예: KRX 15:00–15:30)은 완전한 봉이 아니므로 누락으로 세지 않는다.
        if (windowEnd - slotStart < barMs) continue;
        if (slotStart >= fromMs && windowEnd <= toMs) expectedBars += 1;
      }
    }
    cursor = Date.UTC(year, month - 1, date + 1);
  }
  return { expectedBars, unknownDays };
}

/** 공백 구간에서 '있어야 했는데 없는' 봉 슬롯의 시작 시각 목록(완전한 봉만). */
export function expectedSlotStarts(id: ExchangeCalendarId, fromMs: number, toMs: number, barMs: number): readonly number[] {
  const spec = SPECS[id];
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || barMs <= 0) return Object.freeze([]);
  const slots: number[] = [];
  const start = civilDateOf(fromMs, spec.timeZone);
  const end = civilDateOf(toMs, spec.timeZone);
  let guard = 0;
  let cursor = Date.UTC(start.year, start.month - 1, start.day);
  const limit = Date.UTC(end.year, end.month - 1, end.day);
  while (cursor <= limit && guard < 400) {
    guard += 1;
    const day = new Date(cursor);
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    const info = calendarDayOf(id, zonedMinutesToUtcMs(spec.timeZone, year, month, date, 12 * 60));
    if (info.status === 'TRADING_DAY' || info.status === 'EARLY_CLOSE') {
      const open = info.sessionOpenMinute ?? spec.openMinute;
      const close = info.sessionCloseMinute ?? spec.closeMinute;
      const sessionBars = Math.ceil(((close - open) * 60_000) / barMs);
      for (let slot = 0; slot < sessionBars; slot += 1) {
        const slotStart = zonedMinutesToUtcMs(spec.timeZone, year, month, date, open) + slot * barMs;
        const slotEnd = zonedMinutesToUtcMs(spec.timeZone, year, month, date, close);
        const windowEnd = Math.min(slotStart + barMs, slotEnd);
        if (windowEnd - slotStart < barMs) continue;
        if (slotStart >= fromMs && windowEnd <= toMs) slots.push(slotStart);
      }
    }
    cursor = Date.UTC(year, month - 1, date + 1);
  }
  return Object.freeze(slots);
}

/** 달력 기반 '장중/장외' 판정. 커버리지 밖 연도는 UNKNOWN_CALENDAR로 정직하게 돌려준다. */
export function classifyWithCalendar(id: ExchangeCalendarId, ms: number): 'SESSION' | 'OUTSIDE_SESSION' | 'UNKNOWN_CALENDAR' {
  const spec = SPECS[id];
  const info = calendarDayOf(id, ms);
  if (info.status === 'UNKNOWN_CALENDAR') return 'UNKNOWN_CALENDAR';
  if (info.status === 'HOLIDAY') return 'OUTSIDE_SESSION';
  const civil = civilDateOf(ms, spec.timeZone);
  const minute = zonedParts(ms, spec.timeZone).hour * 60 + zonedParts(ms, spec.timeZone).minute;
  if (civil.weekday === 0 || civil.weekday === 6) return 'OUTSIDE_SESSION';
  return minute >= (info.sessionOpenMinute ?? spec.openMinute) && minute < (info.sessionCloseMinute ?? spec.closeMinute)
    ? 'SESSION'
    : 'OUTSIDE_SESSION';
}
