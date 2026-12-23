/**
 * 캔들 시각 파싱 — API 응답마다 시각 형식이 다르다.
 *  - Yahoo/업비트/Bitget: ISO 문자열 또는 epoch(초/밀리초)
 *  - 키움(국내주식 1D·60m): "20240708" (YYYYMMDD) 또는 "202407081030"
 * 기존 도구들은 Date.parse(string)만 써서 키움 날짜를 전부 NaN으로 버렸고,
 * 국내주식 이벤트 스터디가 항상 INSUFFICIENT_CANDLES(0)로 실패했다(2026-12-22).
 */
export function candleTimeMs(stamp: unknown): number {
  if (typeof stamp === 'number') {
    if (!Number.isFinite(stamp)) return Number.NaN;
    return stamp < 1e12 ? stamp * 1000 : stamp;
  }
  if (typeof stamp !== 'string') return Number.NaN;
  const text = stamp.trim();
  if (/^\d{8}$/u.test(text)) {
    return Date.UTC(Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8)));
  }
  if (/^\d{12}$/u.test(text)) {
    return Date.UTC(
      Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8)),
      Number(text.slice(8, 10)), Number(text.slice(10, 12)),
    );
  }
  if (/^\d{14}$/u.test(text)) {
    return Date.UTC(
      Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8)),
      Number(text.slice(8, 10)), Number(text.slice(10, 12)), Number(text.slice(12, 14)),
    );
  }
  return Date.parse(text);
}
