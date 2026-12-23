import { scannerTimestampMs } from './scanner-data-quality.service';

/**
 * 정규장 연속 매매 시간(분 단위, 현지 시각 기준).
 * 키움 60분봉은 16:00~19:00 시간외 단가 경매 봉을 함께 주는데, 거래량이 정규장의
 * 1% 수준이라 스캐너가 이를 '마지막 완료봉'으로 쓰면 상대 거래량이 0.05배로 떨어져
 * 거의 모든 국내 종목이 VOLUME_WEAK 로 오거절됐다(실측 12/22 16:00~19:00).
 * 표시 차트는 그대로 두고 스캔 계산에만 정규장 봉을 쓴다.
 */
const REGULAR_SESSION_MINUTES: Record<string, { open: number; close: number }> = {
  'Asia/Seoul': { open: 9 * 60, close: 15 * 60 + 30 },
  'America/New_York': { open: 9 * 60 + 30, close: 16 * 60 },
};

function zonedMinuteOfDay(at: number, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(at));
    const hour = Number(parts.find((part) => part.type === 'hour')?.value);
    const minute = Number(parts.find((part) => part.type === 'minute')?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
    return hour * 60 + minute;
  } catch {
    return null;
  }
}

/**
 * 봉 시각이 정규장 안에 있는지. 시각을 해석할 수 없는 봉은 품질 게이트가
 * 직접 거르도록 그대로 통과시킨다(여기서 임의로 숨기지 않는다).
 */
export function isRegularSessionCandle(time: string | number, timeZone: string): boolean {
  const session = REGULAR_SESSION_MINUTES[timeZone];
  if (!session) return true;
  const at = scannerTimestampMs(time);
  if (at == null) return true;
  const minute = zonedMinuteOfDay(at, timeZone);
  if (minute == null) return true;
  return minute >= session.open && minute < session.close;
}

export function filterRegularSessionCandles<T extends { time: string | number }>(
  candles: readonly T[],
  timeZone: string,
): T[] {
  if (!REGULAR_SESSION_MINUTES[timeZone]) return [...candles];
  return candles.filter((candle) => isRegularSessionCandle(candle.time, timeZone));
}
