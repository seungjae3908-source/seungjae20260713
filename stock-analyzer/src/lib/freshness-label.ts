/**
 * "실시간" 표기 정직성 헬퍼.
 *
 * 문제: 화면이 8초 폴링을 쓰더라도 조회가 실패했거나 마지막 갱신이 오래되면
 * 그 값은 실시간이 아니다. 그런데 라벨은 항상 "실시간 …" 이라 사용자가
 * 오래된 시세를 현재 값으로 오해한다.
 *
 * 규칙: ERROR → 연결 오류, 데이터 없음 → 확인 필요, 마지막 갱신이 3주기 초과 → 지연,
 *       그 외에만 LIVE.
 */
export type FreshnessState = 'LIVE' | 'DELAYED' | 'ERROR' | 'UNKNOWN';

export function freshnessState(input: {
  isError: boolean;
  hasData: boolean;
  dataUpdatedAt: number;
  now?: number;
  intervalMs: number;
}): FreshnessState {
  if (input.isError) return 'ERROR';
  if (!input.hasData || !Number.isFinite(input.dataUpdatedAt) || input.dataUpdatedAt <= 0) return 'UNKNOWN';
  const now = input.now ?? Date.now();
  const age = now - input.dataUpdatedAt;
  if (!Number.isFinite(age) || age < 0) return 'UNKNOWN';
  return age > Math.max(input.intervalMs, 1_000) * 3 ? 'DELAYED' : 'LIVE';
}

export function freshnessLabel(state: FreshnessState, subject: 'chart' | 'account'): string {
  const subjectKo = subject === 'chart' ? '차트' : '계좌';
  if (state === 'ERROR') return `${subjectKo} 연결 오류 · 마지막 값`;
  if (state === 'DELAYED') return `${subjectKo} 지연 · 마지막 값`;
  if (state === 'UNKNOWN') return `${subjectKo} 확인 필요`;
  return subject === 'chart' ? '실시간 차트 생중계' : '비트겟 계좌 실시간 반영';
}
