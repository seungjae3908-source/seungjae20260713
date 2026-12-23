// 스캐너는 완료된 봉만 사용한다(데이터 신선도 원칙). 따라서 시간봉의 캔들 집합은
// 다음 봉이 마감될 때만 바뀐다. 캐시가 마지막 봉 마감 이후에 저장됐다면 그 봉까지
// 포함하고 있으므로, 다음 봉 마감 전까지는 공급자를 다시 부르지 않고 로컬을 읽는다.
// (정각 마감 직후 공급자 반영 지연을 피하려 1초 유예를 둔다.)
export const CLOSED_BAR_BUCKET_MS: Record<string, number> = {
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '60m': 3_600_000,
  '1H': 3_600_000,
  '4H': 14_400_000,
  '1D': 86_400_000,
};

export function closedBarCacheFresh(
  savedAtMs: number,
  timeframe: string,
  nowMs: number = Date.now(),
): boolean {
  const bucket = CLOSED_BAR_BUCKET_MS[String(timeframe)];
  if (!bucket || !Number.isFinite(savedAtMs) || savedAtMs <= 0) return false;
  const lastClose = Math.floor(nowMs / bucket) * bucket;
  return savedAtMs >= lastClose + 1_000;
}

export type ClosedBarMarket = 'KR' | 'US';

const MARKET_SESSIONS: Record<ClosedBarMarket, {
  timeZone: string; openHour: number; openMinute: number; closeHour: number; closeMinute: number;
}> = {
  KR: { timeZone: 'Asia/Seoul', openHour: 9, openMinute: 0, closeHour: 15, closeMinute: 30 },
  US: { timeZone: 'America/New_York', openHour: 9, openMinute: 30, closeHour: 16, closeMinute: 0 },
};

const WEEKDAY_INDEX: Record<string, number> = {
  Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7,
};

function zonedClock(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    year: Number(pick('year')), month: Number(pick('month')), day: Number(pick('day')),
    hour: Number(pick('hour')), minute: Number(pick('minute')), weekday: pick('weekday'),
  };
}

function zonedOffsetMs(ms: number, timeZone: string): number {
  const clock = zonedClock(ms, timeZone);
  const baseMs = Math.floor(ms / 60_000) * 60_000;
  return Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute) - baseMs;
}

function zonedTimeToEpoch(
  year: number, month: number, day: number, hour: number, minute: number, timeZone: string,
): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let epoch = guess - zonedOffsetMs(guess, timeZone);
  const secondOffset = zonedOffsetMs(epoch, timeZone);
  const corrected = guess - secondOffset;
  if (corrected !== epoch) epoch = corrected;
  return epoch;
}

function previousWeekday(dateUtcMs: number): Date {
  const date = new Date(dateUtcMs);
  do {
    date.setUTCDate(date.getUTCDate() - 1);
  } while (date.getUTCDay() === 0 || date.getUTCDay() === 6);
  return date;
}

// 장 마감 뒤에는 벽시계 봉 경계가 지나가도 새 완료봉이 생기지 않는다. 휴장 시간에
// 벽시계 기준으로 캐시를 만료시키면(실측: 미국 휴장 중 5분마다 5m 캐시 무효화)
// 매 스캔이 Yahoo 를 다시 호출해 아이템 타임아웃이 터졌다. 장외에는 마지막 정규장
// 마감 시각을 기준으로 신선도를 판정한다. 휴장일(공휴일)은 보수적으로 현재 시각을
// 쓰므로(장중과 동일) 데이터를 지어내지 않고 필요하면 다시 조회한다.
function effectiveMarketNow(market: ClosedBarMarket, nowMs: number): number {
  const session = MARKET_SESSIONS[market];
  const clock = zonedClock(nowMs, session.timeZone);
  const weekday = WEEKDAY_INDEX[clock.weekday] ?? 0;
  const minutes = clock.hour * 60 + clock.minute;
  const openMinutes = session.openHour * 60 + session.openMinute;
  const closeMinutes = session.closeHour * 60 + session.closeMinute;
  if (weekday >= 1 && weekday <= 5) {
    if (minutes >= openMinutes && minutes < closeMinutes) return nowMs;
    if (minutes >= closeMinutes) {
      return zonedTimeToEpoch(clock.year, clock.month, clock.day,
        session.closeHour, session.closeMinute, session.timeZone);
    }
  }
  const baseDateUtc = Date.UTC(clock.year, clock.month - 1, clock.day);
  // previousWeekday 는 최소 하루 전으로 이동한다(평일 장 시작 전 → 전일, 월요일 → 금요일, 주말 → 금요일).
  const previous = previousWeekday(baseDateUtc);
  return zonedTimeToEpoch(previous.getUTCFullYear(), previous.getUTCMonth() + 1, previous.getUTCDate(),
    session.closeHour, session.closeMinute, session.timeZone);
}

export function closedBarCacheFreshForMarket(
  savedAtMs: number,
  timeframe: string,
  market: ClosedBarMarket,
  nowMs: number = Date.now(),
): boolean {
  return closedBarCacheFresh(savedAtMs, timeframe, effectiveMarketNow(market, nowMs));
}
