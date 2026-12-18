/**
 * 캔들 시간 정규화(ISO UTC). 공급자마다 시간 형식이 달라 예외로 학습 전체가 죽지 않게 한다.
 *
 * - 숫자: 초(1e12 미만) 또는 밀리초 에폭
 * - 문자열 'YYYYMMDDHHmmss' / 'YYYYMMDDHHmm' : 키움 60분봉 등 KST 벽시계 → UTC(ISO)로 변환
 * - 그 외 ISO/날짜 문자열: Date 파싱(실패하면 null)
 */
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function parseCandleTimestamp(stamp: unknown): string | null {
  if (typeof stamp === 'number' && Number.isFinite(stamp)) {
    const ms = stamp < 1e12 ? stamp * 1000 : stamp;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof stamp !== 'string') return null;
  const text = stamp.trim();
  if (!text) return null;
  if (/^\d{12,14}$/u.test(text)) {
    const digits = text.padEnd(14, '0');
    const wallMs = Date.UTC(
      Number(digits.slice(0, 4)),
      Number(digits.slice(4, 6)) - 1,
      Number(digits.slice(6, 8)),
      Number(digits.slice(8, 10)),
      Number(digits.slice(10, 12)),
      Number(digits.slice(12, 14)),
    );
    if (!Number.isFinite(wallMs)) return null;
    const date = new Date(wallMs - KST_OFFSET_MS);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}
