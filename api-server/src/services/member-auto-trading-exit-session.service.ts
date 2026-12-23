import { classifyWithCalendar, type ExchangeCalendarId } from './market-trading-calendar';
import type { MemberAutoTradingMarket } from './member-auto-trading-market-mark.service';

/**
 * 자동 청산(손절/익절)의 장 세션 게이트.
 *
 * 진입 경로는 핸드오프 스냅샷의 session.status 로 OPEN 여부를 확인하지만,
 * 청산 경로에는 세션 검사가 없어 장 마감 직후·휴장일·개장 전에도 마지막
 * 체결가를 기준으로 시장가 주문을 시도할 수 있었다. 그 결과는 거래소 거부
 * 또는 의도하지 않은 시간외 체결이다.
 *
 * 원칙:
 *  - 확실히 장외/휴장일 때만 막는다(청산은 보호 동작이므로 추측으로 막지 않는다).
 *  - 달력 커버리지 밖(UNKNOWN_CALENDAR)은 '닫혔다'고 단정하지 않고 통과시킨다.
 *  - 운영자가 명시적으로 허용하면(MEMBER_AUTO_EXIT_OUTSIDE_SESSION_ALLOWED=true)
 *    시간외 청산을 되살릴 수 있다. 기본값은 차단이다.
 */
export type ExitSessionStatus = 'ALWAYS_OPEN' | 'SESSION' | 'OUTSIDE_SESSION' | 'UNKNOWN_CALENDAR';

export type ExitSessionDecision = Readonly<{
  allowed: boolean;
  calendarId: ExchangeCalendarId | null;
  status: ExitSessionStatus;
  code: 'BACKGROUND_EXIT_SESSION_OPEN' | 'BACKGROUND_EXIT_MARKET_CLOSED'
    | 'BACKGROUND_EXIT_CALENDAR_UNKNOWN';
}>;

export function usEquityCalendarId(stockExchange?: string | null): ExchangeCalendarId {
  return String(stockExchange ?? '').trim().toUpperCase() === 'NASDAQ' ? 'NASDAQ' : 'NYSE';
}

export function exitSessionDecision(input: {
  market: MemberAutoTradingMarket;
  stockExchange?: string | null;
  nowMs: number;
  allowOutsideSession?: boolean;
}): ExitSessionDecision {
  const { nowMs } = input;
  if (!Number.isFinite(nowMs) || nowMs <= 0) throw new Error('BACKGROUND_EXIT_CLOCK_INVALID');
  if (input.market === 'CRYPTO_SPOT' || input.market === 'CRYPTO_FUTURES') {
    return Object.freeze({
      allowed: true, calendarId: null, status: 'ALWAYS_OPEN' as const,
      code: 'BACKGROUND_EXIT_SESSION_OPEN' as const,
    });
  }
  const calendarId: ExchangeCalendarId = input.market === 'KR_STOCK'
    ? 'KRX' : usEquityCalendarId(input.stockExchange);
  const classification = classifyWithCalendar(calendarId, nowMs);
  if (classification === 'SESSION') {
    return Object.freeze({
      allowed: true, calendarId, status: 'SESSION' as const,
      code: 'BACKGROUND_EXIT_SESSION_OPEN' as const,
    });
  }
  if (classification === 'UNKNOWN_CALENDAR') {
    return Object.freeze({
      allowed: true, calendarId, status: 'UNKNOWN_CALENDAR' as const,
      code: 'BACKGROUND_EXIT_CALENDAR_UNKNOWN' as const,
    });
  }
  const override = input.allowOutsideSession
    ?? process.env.MEMBER_AUTO_EXIT_OUTSIDE_SESSION_ALLOWED === 'true';
  return Object.freeze({
    allowed: override,
    calendarId,
    status: 'OUTSIDE_SESSION' as const,
    code: override ? 'BACKGROUND_EXIT_SESSION_OPEN' as const : 'BACKGROUND_EXIT_MARKET_CLOSED' as const,
  });
}

/**
 * 시장별 마크(현재가) 신선도 한계. 기본값: KR 60초, US 60초, 크립토 30초.
 * 키움 US 호가는 지연될 수 있으므로 운영자가 env 로 늘릴 수 있게 열어 둔다.
 * (값을 늘리면 그만큼 낡은 가격으로 손절을 판단한다는 뜻이다.)
 */
const DEFAULT_MARK_MAX_AGE_MS: Readonly<Record<MemberAutoTradingMarket, number>> = Object.freeze({
  KR_STOCK: 60_000,
  US_STOCK: 60_000,
  CRYPTO_SPOT: 30_000,
  CRYPTO_FUTURES: 30_000,
});

export function exitMarkMaxAgeMs(market: MemberAutoTradingMarket): number {
  const raw = Number(process.env[`MEMBER_AUTO_${market}_MARK_MAX_AGE_MS`]);
  if (Number.isFinite(raw) && raw >= 1_000 && raw <= 24 * 60 * 60_000) return raw;
  return DEFAULT_MARK_MAX_AGE_MS[market];
}
