/**
 * AI_DEV_LOOP_PEAK_WINDOW_V1 — DeepSeek 피크 구간 선제 일시정지.
 *
 * 지시: 평일 10:00–13:00 KST, 15:00–19:00 KST 는 피크로 보고 "선제" 일시정지한다.
 * 경계 버퍼(기본 10분)를 포함해, 09:50 에 이미 멈추고 19:10 에 재개한다.
 * 주말은 피크가 아니다. KST 는 DST 가 없으므로 UTC+9 고정 오프셋으로 계산한다
 * (Intl 은 호스트 tzdata 에 의존하므로 결정적 테스트를 위해 고정 오프셋을 쓴다).
 *
 * 이 모듈은 순수 함수만 노출한다(부작용 없음). 실제 호출 차단은 deepseek-gate.mjs 가 한다.
 */
export const PEAK_WINDOW_CONTRACT_V1 = 'ai-dev-loop-peak-window/v1';
export const KST_OFFSET_MINUTES = 9 * 60;
export const MINUTE_MS = 60_000;

/** 평일(월~금) 피크 창. 분 단위, 종료 시각은 배타적. */
export const DEFAULT_PEAK_WINDOWS_KST_V1 = Object.freeze([
  Object.freeze({ id: 'MORNING_PEAK', startMinute: 10 * 60, endMinute: 13 * 60, label: '10:00–13:00 KST' }),
  Object.freeze({ id: 'EVENING_PEAK', startMinute: 15 * 60, endMinute: 19 * 60, label: '15:00–19:00 KST' }),
]);

export const DEFAULT_BOUNDARY_BUFFER_MINUTES_V1 = 10;

/** KST 벽시계 구성요소를 고정 오프셋으로 계산한다. */
export function kstPartsV1(nowMs) {
  const shifted = new Date(Number(nowMs) + (KST_OFFSET_MINUTES * MINUTE_MS));
  const dayOfWeek = shifted.getUTCDay(); // 0=일
  return Object.freeze({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    dayOfWeek,
    minuteOfDay: (shifted.getUTCHours() * 60) + shifted.getUTCMinutes(),
    weekday: dayOfWeek >= 1 && dayOfWeek <= 5,
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
  });
}

export function kstIsoV1(nowMs) {
  const shifted = new Date(Number(nowMs) + (KST_OFFSET_MINUTES * MINUTE_MS));
  return `${shifted.toISOString().slice(0, 19)}+09:00`;
}

/** 버퍼를 포함한 창의 [시작, 종료) 을 분 단위로 돌려준다. */
export function bufferedWindowV1(window, bufferMinutes = DEFAULT_BOUNDARY_BUFFER_MINUTES_V1) {
  const buffer = Math.max(0, Number(bufferMinutes) || 0);
  return Object.freeze({
    ...window,
    bufferedStartMinute: Math.max(0, window.startMinute - buffer),
    bufferedEndMinute: Math.min(24 * 60, window.endMinute + buffer),
  });
}

/** 자정을 넘는 재개 시각도 계산해야 하므로 분 오프셋을 ms 로 환산해 더한다. */
function minuteOfDayToMsV1(nowMs, minuteOfDay) {
  const parts = kstPartsV1(nowMs);
  return Number(nowMs) + ((minuteOfDay - parts.minuteOfDay) * MINUTE_MS) - (new Date(Number(nowMs) + (KST_OFFSET_MINUTES * MINUTE_MS)).getUTCSeconds() * 1000);
}

/**
 * 피크 판정. 반환값:
 *   { peak, windowId, reason, resumeAtMs, currentKstMinute, bufferMinutes, weekday }
 * reason: 'PEAK_WINDOW_ACTIVE' | 'OUTSIDE_PEAK_WINDOW' | 'WEEKEND_NO_PEAK'
 */
export function evaluatePeakWindowV1({ nowMs = Date.now(), windows = DEFAULT_PEAK_WINDOWS_KST_V1, bufferMinutes = DEFAULT_BOUNDARY_BUFFER_MINUTES_V1 } = {}) {
  const parts = kstPartsV1(nowMs);
  const buffered = windows.map((window) => bufferedWindowV1(window, bufferMinutes));
  if (parts.isWeekend) {
    return Object.freeze({
      contract: PEAK_WINDOW_CONTRACT_V1, peak: false, windowId: null, reason: 'WEEKEND_NO_PEAK',
      resumeAtMs: null, currentKstMinute: parts.minuteOfDay, bufferMinutes, weekday: false, kstParts: parts,
    });
  }
  for (const window of buffered) {
    if (parts.minuteOfDay >= window.bufferedStartMinute && parts.minuteOfDay < window.bufferedEndMinute) {
      return Object.freeze({
        contract: PEAK_WINDOW_CONTRACT_V1, peak: true, windowId: window.id, label: window.label,
        reason: 'PEAK_WINDOW_ACTIVE', resumeAtMs: minuteOfDayToMsV1(nowMs, window.bufferedEndMinute),
        currentKstMinute: parts.minuteOfDay, bufferMinutes, weekday: true, kstParts: parts,
      });
    }
  }
  // 다음 피크 시작(오늘 남은 창 또는 다음 평일). 알림/체크포인트 표시용.
  const nextToday = buffered.filter((window) => parts.minuteOfDay < window.bufferedStartMinute)
    .sort((a, b) => a.bufferedStartMinute - b.bufferedStartMinute)[0];
  let nextStartMs = null;
  if (nextToday) nextStartMs = minuteOfDayToMsV1(nowMs, nextToday.bufferedStartMinute);
  return Object.freeze({
    contract: PEAK_WINDOW_CONTRACT_V1, peak: false, windowId: null, reason: 'OUTSIDE_PEAK_WINDOW',
    resumeAtMs: null, nextPeakAtMs: nextStartMs, currentKstMinute: parts.minuteOfDay,
    bufferMinutes, weekday: true, kstParts: parts,
  });
}

/** 창 경계 회귀용: 특정 KST 벽시계를 ms 로 만든다(테스트/문서 계산용). */
export function kstWallClockMsV1({ year, month, day, hour = 0, minute = 0, second = 0 }) {
  return Date.UTC(year, month - 1, day, hour, minute, second) - (KST_OFFSET_MINUTES * MINUTE_MS);
}

export function resolvePeakPolicyV1(env = process.env) {
  const buffer = Number(env?.AI_DEV_LOOP_PEAK_BUFFER_MINUTES ?? DEFAULT_BOUNDARY_BUFFER_MINUTES_V1);
  return Object.freeze({
    contract: PEAK_WINDOW_CONTRACT_V1,
    windows: DEFAULT_PEAK_WINDOWS_KST_V1,
    bufferMinutes: Number.isSafeInteger(buffer) && buffer >= 0 && buffer <= 60 ? buffer : DEFAULT_BOUNDARY_BUFFER_MINUTES_V1,
    timeZone: 'Asia/Seoul',
    weekdayOnly: true,
  });
}
