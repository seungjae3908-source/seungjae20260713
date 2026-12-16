import type { ScannerSignalCard } from './signal-scanner';

/**
 * S/A/B 등급 이름을 사용자 화면에서 없애고 3칸 판정으로 바꾼다.
 * - 합격: 규칙·비용 필터, 머신러닝 필터, 13인 위원회가 모두 통과한 신호(3중 검증).
 *   머신러닝 필터가 아직 학습되지 않은 시장에서는 합격이 나올 수 없다(정직 표기).
 * - 불합격: 규칙·비용 필터 또는 위원회가 명확히 거절한 신호.
 * - 미평가: 판단에 필요한 검증이 아직 끝나지 않은 신호(합의 미달, 표본·데이터 부족).
 * 합격은 매수 지시가 아니라 규칙 기반 판정이며, 주문은 별도 승인 절차를 거친다.
 */
export type SignalVerdict = 'PASS' | 'FAIL' | 'UNVERIFIED';

export const SIGNAL_VERDICT_LABEL: Record<SignalVerdict, string> = {
  PASS: '합격',
  FAIL: '불합격',
  UNVERIFIED: '미평가',
};

export type SignalVerdictCard = Pick<
  ScannerSignalCard,
  'signalGrade' | 'signalQuality' | 'agentCommittee' | 'strongSignalEligible'
>;

export function signalVerdict(card: SignalVerdictCard): { verdict: SignalVerdict; reason: string } {
  const quality = card.signalQuality;
  const committee = card.agentCommittee;
  if (card.signalGrade === 'C' || card.signalGrade === 'D') {
    return { verdict: 'FAIL', reason: '신호 등급 기준에 미달해 제외된 후보입니다.' };
  }
  if (quality && quality.pass === false) {
    return { verdict: 'FAIL', reason: '규칙·비용 필터를 통과하지 못했습니다.' };
  }
  if (committee && (committee.decision === 'BLOCK' || committee.decision === 'DISSENT')) {
    return { verdict: 'FAIL', reason: '13인 연구위원회가 반대·차단했습니다.' };
  }
  if (
    quality?.pass === true
    && committee?.decision === 'CONSENSUS_SUPPORT'
    && quality.mlFilterActive === true
    && (card.signalGrade === 'S' || card.signalGrade === 'A')
  ) {
    return { verdict: 'PASS', reason: '규칙·머신러닝·위원회 검증을 모두 통과했습니다.' };
  }
  if (quality?.pass === true) {
    return {
      verdict: 'UNVERIFIED',
      reason: quality.mlFilterActive
        ? '위원회 합의가 아직 없어 검증이 완료되지 않았습니다.'
        : '머신러닝 필터가 아직 학습되지 않아 3중 검증이 완료되지 않았습니다.',
    };
  }
  return { verdict: 'UNVERIFIED', reason: '검증에 필요한 데이터가 아직 충분하지 않습니다.' };
}

export const SIGNAL_VERDICT_CLASS: Record<SignalVerdict, string> = {
  PASS: 'border-positive/40 bg-positive/10 text-positive',
  FAIL: 'border-destructive/40 bg-destructive/10 text-destructive',
  UNVERIFIED: 'border-card-border bg-background text-muted-foreground',
};
