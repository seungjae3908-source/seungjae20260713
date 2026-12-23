/**
 * 공시 진입 차단 게이트 — "공시 직후에는 신규 진입 금지"를 한 곳에서 판정한다.
 *
 * 근거(실측, 2026-12-14, 중첩제거):
 *  - 국내 30종목: 실적공시 h1 -1.036%(t=-8.20), 기타 h1 -0.579%(t=-7.43),
 *    유상증자 h1 -0.705%(t=-2.85), 지분 h1 -0.330%(t=-3.03)
 *  - 미국 30종목: 유상증자 h1 -0.281%(t=-3.17), 실적 h1 -0.301%(t=-2.30)
 *
 * 방향(중요):
 *  - 이 게이트는 **막기만 한다**. 통과시켜 주문을 만들지 않는다. 실패 시 기본값은 '차단'이다.
 *  - 공시가 없는 시장(코인)은 이 게이트의 대상이 아니다(always allowed, reason null).
 *  - 차단된 후보도 후보 파일에 남긴다. 기록을 지우면 회피 규칙이 실제로 도움이 되는지
 *    영원히 검증할 수 없다.
 */
import type { Candle } from '../research/ml-split';
import {
  evaluateDisclosureAvoidance,
  readDisclosureEvents,
  type DisclosureEvent,
  type DisclosureFlag,
} from './disclosure-avoidance';

export interface EntryGuardInput {
  market: string;
  symbol: string;
  candles: readonly Candle[];
  signalBarTs: string;
  events: readonly DisclosureEvent[];
  avoidBarDistance?: number;
}

export interface EntryGuardResult {
  allowed: boolean;
  reason: string | null;
  flag: DisclosureFlag | null;
}

/** 공시 회피 대상 시장인지. 코인은 공시 개념이 없어 대상이 아니다. */
export function isDisclosureMarket(market: string): boolean {
  return market === 'KR' || market === 'US';
}

export function checkEntryAllowed(input: EntryGuardInput): EntryGuardResult {
  if (!isDisclosureMarket(input.market)) return { allowed: true, reason: null, flag: null };
  if (!input.candles.length) {
    // 봉이 없으면 공시 반영 여부를 판정할 수 없다. 주문 경로에서는 '판정 불가 = 차단'이 안전하다.
    return { allowed: false, reason: 'CANDLES_UNAVAILABLE', flag: null };
  }
  const flag = evaluateDisclosureAvoidance(input.events, input.candles, input.signalBarTs, {
    avoidBarDistance: input.avoidBarDistance,
  });
  if (!flag) return { allowed: true, reason: null, flag: null };
  return { allowed: false, reason: `DISCLOSURE_AVOID:${flag.type}`, flag };
}

/** 파일에서 공시를 읽어 판정하는 편의 함수(도구·워커용). */
export async function loadAndCheckEntry(input: {
  eventsDir: string;
  market: string;
  symbol: string;
  candles: readonly Candle[];
  signalBarTs: string;
  avoidBarDistance?: number;
}): Promise<EntryGuardResult> {
  if (!isDisclosureMarket(input.market)) return { allowed: true, reason: null, flag: null };
  const events = await readDisclosureEvents(input.eventsDir, input.market, input.symbol);
  return checkEntryAllowed({
    market: input.market,
    symbol: input.symbol,
    candles: input.candles,
    signalBarTs: input.signalBarTs,
    events,
    avoidBarDistance: input.avoidBarDistance,
  });
}
