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

/** 규칙·비용 필터 사유 코드 → 화면용 짧은 한국어 표현. */
export const SIGNAL_REASON_LABELS: Record<string, string> = {
  VOLUME_WEAK: '거래량 약함',
  VOLUME_UNVERIFIED: '거래량 미검증',
  LIQUIDITY_LOW: '유동성 부족',
  LIQUIDITY_UNVERIFIED: '유동성 미검증',
  TARGET_UNVERIFIED: '목표가 미검증',
  NO_DIRECTION: '방향성 없음',
  ATR_TOO_LOW: '변동성 부족',
  ATR_TOO_HIGH: '변동성 과대',
  ATR_UNVERIFIED: '변동성 미검증',
  SPREAD_TOO_WIDE: '스프레드 과다',
  COST_FLOOR: '비용 대비 목표폭 부족',
  ML_FILTER_REJECT: 'ML 필터 거절',
  BAR_NOT_CLOSED: '완료봉 대기',
  NOISE_TIMEFRAME: '시간봉 제외',
  SESSION_CLOSED: '장 마감',
};

function reasonCode(reason: string): string {
  return reason.split(':')[0].trim().toUpperCase();
}

/** 사유 코드를 한국어 짧은 표현으로 바꾼다. 알 수 없는 코드는 원문 첫 토큰을 유지한다. */
export function summarizeSignalReasons(reasons: readonly string[] | undefined, limit = 3): string[] {
  if (!reasons?.length) return [];
  const labels: string[] = [];
  for (const raw of reasons) {
    const code = reasonCode(raw);
    const label = SIGNAL_REASON_LABELS[code]
      ?? (code.startsWith('HTF_') ? '고시간봉 추세 불일치'
        : code.startsWith('SESSION') ? '장 세션 조건 미충족'
          : code ? code : raw);
    if (!labels.includes(label)) labels.push(label);
    if (labels.length >= limit) break;
  }
  return labels;
}

export type SignalVerdictCard = Pick<
  ScannerSignalCard,
  'signalGrade' | 'signalQuality' | 'agentCommittee' | 'strongSignalEligible'
>;

export interface SignalVerdictResult {
  verdict: SignalVerdict;
  /** 상세 문장(툴팁·상세 패널용) */
  reason: string;
  /** 짧은 사유 라벨(카드 배지 옆에 바로 표시) */
  headline: string;
}

export function signalVerdict(card: SignalVerdictCard): SignalVerdictResult {
  const quality = card.signalQuality;
  const committee = card.agentCommittee;
  if (quality && quality.pass === false) {
    const summarized = summarizeSignalReasons(quality.reasons);
    return {
      verdict: 'FAIL',
      reason: summarized.length
        ? `규칙·비용 필터 미통과: ${summarized.join(', ')}`
        : '규칙·비용 필터를 통과하지 못했습니다.',
      headline: summarized.length ? `규칙 미통과 · ${summarized.join(', ')}` : '규칙 미통과',
    };
  }
  if (committee && (committee.decision === 'BLOCK' || committee.decision === 'DISSENT')) {
    const label = committee.decision === 'BLOCK' ? '차단' : '반대';
    return {
      verdict: 'FAIL',
      reason: `13인 연구위원회가 ${label}했습니다.`,
      headline: `위원회 ${label}`,
    };
  }
  // 등급(S/A)은 판정에 쓰지 않는다. 규칙·비용, 13인 위원회, 활성 ML 필터 3중 검증만 본다.
  if (
    quality?.pass === true
    && committee?.decision === 'CONSENSUS_SUPPORT'
    && quality.mlFilterActive === true
  ) {
    return { verdict: 'PASS', reason: '규칙·머신러닝·위원회 검증을 모두 통과했습니다.', headline: '3중 검증 통과' };
  }
  if (quality?.pass === true) {
    return quality.mlFilterActive
      ? {
        verdict: 'UNVERIFIED',
        reason: '위원회 합의가 아직 없어 검증이 완료되지 않았습니다.',
        headline: '위원회 합의 대기',
      }
      : {
        verdict: 'UNVERIFIED',
        reason: '머신러닝 필터가 아직 학습되지 않아 3중 검증이 완료되지 않았습니다.',
        headline: 'ML 필터 학습 전',
      };
  }
  return { verdict: 'UNVERIFIED', reason: '검증에 필요한 데이터가 아직 충분하지 않습니다.', headline: '검증 데이터 부족' };
}

export const SIGNAL_VERDICT_CLASS: Record<SignalVerdict, string> = {
  PASS: 'border-positive/40 bg-positive/10 text-positive',
  FAIL: 'border-destructive/40 bg-destructive/10 text-destructive',
  UNVERIFIED: 'border-card-border bg-background text-muted-foreground',
};
