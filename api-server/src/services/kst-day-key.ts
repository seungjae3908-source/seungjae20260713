/**
 * 사용자 기준 하루(KST) 판정.
 *
 * 일일 주문 한도·일일 손실 한도는 "한국 사용자의 하루"로 세야 한다.
 * UTC 날짜로 세면 KST 09:00 에 날짜가 바뀌어 한도가 하루에 두 번 초기화되고,
 * 반대로 KST 00:00~09:00 사이에는 전날(KST) 주문이 오늘로 집계된다.
 * (2026-12-10 실측: UTC 12-09 에 33건이 잡혀 KST 12-10 신규 진입이 막혔다)
 */
const KST_OFFSET_MS = 9 * 60 * 60 * 1_000;

export function kstDayKey(value: string | number | Date): string | null {
  const time = value instanceof Date
    ? value.getTime()
    : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(time)) return null;
  return new Date(time + KST_OFFSET_MS).toISOString().slice(0, 10);
}

export function sameKstDay(left: string | number | Date, right: string | number | Date): boolean {
  const leftKey = kstDayKey(left);
  return leftKey != null && leftKey === kstDayKey(right);
}
