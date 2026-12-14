/**
 * 공시 회피 규칙 — "공시 직후에는 사지 않는다"만 결정론으로 판정한다.
 *
 * 근거(실측, 2026-12-14):
 *  - 국내(DART 60종목, 중첩 제거): OTHER h1 -0.535%(t=-9.40), EARNINGS -0.839%(t=-8.77),
 *    OWNERSHIP -0.334%(t=-4.06), BUYBACK -0.456%(t=-2.26), CAPITAL_RAISE -0.324%(t=-1.88).
 *  - 미국(SEC 30종목, 중첩 제거): CAPITAL_RAISE h1 -0.281%(t=-3.17), EARNINGS h1 -0.301%(t=-2.30).
 *  → 공시 다음 봉 진입은 평균적으로 손실이다. 이건 '매수 신호'가 아니라 '신규 매수 금지' 근거다.
 *
 * 경계:
 *  - 이 모듈은 주문을 내지 않는다. 관측 원장에 '회피 태그'를 붙이는 데만 쓴다.
 *  - 태그를 붙여도 기록은 그대로 남긴다. 걸러서 지우면 검증 자체가 불가능해진다.
 *  - 봉 거리로 판정한다(달력일 아님). 금요일 공시 → 월요일 신호는 1봉 거리다.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Candle } from '../research/ml-split';

/**
 * 회피 대상 유형 — 60종목 재측정(2026-12-14)에서 **모든 유형이 h1 음(-)** 이었다.
 *   OTHER -0.535%(t=-9.40) · EARNINGS -0.839%(t=-8.77) · OWNERSHIP -0.334%(t=-4.06)
 *   BUYBACK -0.456%(t=-2.26) · CAPITAL_RAISE -0.324%(t=-1.88) · LEGAL -0.741%(t=-1.74)
 * 30종목에서는 BUYBACK 이 유의하지 않았는데(t=-1.57), 표본을 두 배로 늘리자 유의해졌다.
 * → 규칙은 "공시가 있으면 다음 봉 신규 진입 금지"로 단순하게 둔다. 유형별 예외를 두지 않는다.
 *  (유형은 기록·표시용으로 남긴다. 나중에 특정 유형만 빼는 근거가 생기면 여기서 좁힌다.)
 */
export const AVOID_TYPES = [
  'CAPITAL_RAISE', 'EARNINGS', 'BUYBACK', 'OWNERSHIP', 'LEGAL', 'OTHER',
] as const;

/** 공시 봉 이후 이 봉 수 안쪽이면 '회피'(신규 진입 금지)로 본다. 실측 h1 기준. */
export const DEFAULT_AVOID_BAR_DISTANCE = 1;

export interface DisclosureEvent {
  date: string;
  type?: string;
  report?: string;
  rceptNo?: string;
  form?: string;
}

export interface DisclosureFlag {
  type: string;
  report: string | null;
  eventDate: string;
  barDistance: number;
}

export interface AvoidanceOptions {
  avoidBarDistance?: number;
  types?: readonly string[];
}

/** 'YYYY-MM-DD' 또는 ISO 문자열을 UTC 자정 ms 로. 파싱 실패는 null. */
function eventTimeMs(date: string): number | null {
  const trimmed = String(date ?? '').trim();
  if (!trimmed) return null;
  const normalized = /^\d{8}$/u.test(trimmed)
    ? `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`
    : trimmed;
  const ms = Date.parse(normalized.length === 10 ? `${normalized}T00:00:00Z` : normalized);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 신호 봉에서 가장 최근 공시까지의 '봉 거리'.
 * 공시일과 같은 봉 또는 그 이전 봉의 공시만 센다(공시 이후 봉은 미래 정보).
 */
export function eventBarDistance(
  candles: readonly Candle[],
  eventDate: string,
  signalBarTs: string,
): number | null {
  const eventMs = eventTimeMs(eventDate);
  if (eventMs == null) return null;
  const signalIndex = candles.findIndex((candle) => candle.ts === signalBarTs);
  if (signalIndex < 0) return null;
  // 신호 봉 시각보다 늦지 않은 마지막 봉 = 공시가 반영된 봉
  let eventIndex = -1;
  for (let index = 0; index <= signalIndex; index += 1) {
    if (Date.parse(candles[index].ts) <= eventMs) eventIndex = index;
  }
  if (eventIndex < 0) return null;
  return signalIndex - eventIndex;
}

/**
 * 회피 여부 판정 — 조건에 맞는 가장 최근 공시 1건을 돌려준다. 없으면 null.
 */
export function evaluateDisclosureAvoidance(
  events: readonly DisclosureEvent[],
  candles: readonly Candle[],
  signalBarTs: string,
  options: AvoidanceOptions = {},
): DisclosureFlag | null {
  const limit = options.avoidBarDistance ?? DEFAULT_AVOID_BAR_DISTANCE;
  const types = new Set<string>(options.types ?? AVOID_TYPES);
  let best: DisclosureFlag | null = null;
  for (const event of events) {
    const type = String(event.type ?? 'OTHER');
    if (!types.has(type)) continue;
    const distance = eventBarDistance(candles, event.date, signalBarTs);
    if (distance == null || distance < 0 || distance > limit) continue;
    if (best && best.barDistance <= distance) continue;
    best = {
      type,
      report: event.report ?? event.form ?? null,
      eventDate: event.date,
      barDistance: distance,
    };
  }
  return best;
}

/** 시장별 이벤트 파일 접두 — 국내는 DART, 그 외는 SEC EDGAR. */
export function eventFileFor(eventsDir: string, market: string, symbol: string): string | null {
  const prefix = market === 'KR' ? 'dart' : 'sec';
  return path.join(eventsDir, `${prefix}-${symbol}.jsonl`);
}

/** 이벤트 파일을 읽는다. 파일이 없으면 빈 배열(조회 실패와 '공시 없음'을 구분하지 않고 태그 없음으로 둔다). */
export async function readDisclosureEvents(
  eventsDir: string,
  market: string,
  symbol: string,
): Promise<DisclosureEvent[]> {
  const file = eventFileFor(eventsDir, market, symbol);
  if (!file) return [];
  try {
    const text = await readFile(file, 'utf8');
    const rows: DisclosureEvent[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const date = String(parsed.date ?? parsed.filedAt ?? parsed.filingDate ?? '').trim();
        if (!date) continue;
        rows.push({
          date,
          type: parsed.type == null ? undefined : String(parsed.type),
          report: parsed.report == null ? undefined : String(parsed.report),
          form: parsed.form == null ? undefined : String(parsed.form),
          rceptNo: parsed.rceptNo == null ? undefined : String(parsed.rceptNo),
        });
      } catch {
        continue;
      }
    }
    return rows;
  } catch {
    return [];
  }
}
