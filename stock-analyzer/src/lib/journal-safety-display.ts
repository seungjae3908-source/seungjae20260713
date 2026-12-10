/**
 * 매매일지 "비용·주문 안전" 줄 표시 계약.
 *
 * 문제: 이 줄은 `data?.safety.privateBrokerRequests ?? 0` 처럼 폴백을 쓰면
 * 응답이 아직 없거나(로딩) 실패했을 때도 "실계좌 조회 0회 · 주문 0건"이라고
 * 단정한다. 이는 '실제 0' 과 '아직 모름' 을 혼동시키는 표시 결함이다.
 *
 * 규칙: safety 객체가 없으면 수치를 단정하지 않고 UNKNOWN 상태로 표시한다.
 *       객체가 있으면 서버가 준 값만 그대로 보여준다(하드코딩 금지).
 */
export type JournalSafetyFacts = {
  finalCostDelta: string;
  actualOrderRequests: number;
  cancelRequests: number;
  amendRequests: number;
  privateBrokerRequests: number;
};

export type JournalSafetyLine = { certainty: 'CONFIRMED' | 'UNKNOWN'; text: string };

const UNKNOWN_TEXT = '외부 AI 비활성 · 비용/주문/실계좌 조회 수치는 아직 확인되지 않았습니다(0으로 단정하지 않음)';

export function journalSafetyLine(safety: JournalSafetyFacts | null | undefined): JournalSafetyLine {
  if (!safety) return { certainty: 'UNKNOWN', text: UNKNOWN_TEXT };
  const numbers = [safety.actualOrderRequests, safety.cancelRequests, safety.amendRequests, safety.privateBrokerRequests];
  if (numbers.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
    return { certainty: 'UNKNOWN', text: UNKNOWN_TEXT };
  }
  return {
    certainty: 'CONFIRMED',
    text: `외부 AI 비활성 · 신규 비용 ${safety.finalCostDelta} · 주문 ${safety.actualOrderRequests}건 · 취소 ${safety.cancelRequests}건 · 정정 ${safety.amendRequests}건 · 실계좌 조회 ${safety.privateBrokerRequests}회`,
  };
}

/** Toss 실조회 줄: 값이 없으면 '확인 중', 있으면 서버 값 그대로. */
export function tossLiveReadLine(value: string | null | undefined): string {
  return `Toss 실조회: ${value && value.trim() ? value : '확인 중'} · 비용 상태 미확인으로 실 API 호출 0건`;
}
