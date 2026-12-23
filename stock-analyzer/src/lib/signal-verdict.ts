import type { ScannerSignalCard } from './signal-scanner';

/**
 * 신호검색기 판정 — AI(13인 위원회·ML 필터) 의존 대신 '계산식'으로 판정한다.
 *
 * 계산 점수(0~100):
 *  - 기본: 서버가 계산한 품질 점수(추세 정렬 30 + 거래량 20 + 변동성 15 + 유동성 15 + 스프레드 10 + 비용배수 10)
 *  - 신호점수 보정: 75점 이상 +10, 60점 이상 +6, 45점 이상 +2, 그 미만 -6
 *  - 사유 감점: 거래량 약함 -10, 유동성 부족 -10, 변동성 과대·스프레드 과다 -8,
 *    고시간봉 역배열 -12, 비용 대비 목표폭 부족 -10, 목표가 미검증 -4, ML 필터 거절 -8 등
 *  - 감점하지 않는 사유: 장 마감(SESSION_CLOSED), 저유동성 시간대, 위원회 의견, ML 필터 미학습
 *    → 시장 일정·AI 의견은 계산식 밖 정보이므로 판정을 불합격으로 만들지 않는다.
 *
 * 판정:
 *  - 합격(PASS): 계산 점수 65점 이상
 *  - 관찰(UNVERIFIED): 45점 이상 65점 미만
 *  - 불합격(FAIL): 45점 미만 또는 방향 신호 없음(NO_DIRECTION)
 *
 * 합격은 매수 지시가 아니라 규칙 기반 계산 결과이며, 주문은 별도 승인 절차를 거친다.
 */
export type SignalVerdict = 'PASS' | 'FAIL' | 'UNVERIFIED';

export const SIGNAL_VERDICT_LABEL: Record<SignalVerdict, string> = {
  PASS: '합격',
  FAIL: '불합격',
  UNVERIFIED: '관찰',
};

/** 계산식 문턱값 — 화면 문구와 테스트가 같은 값을 쓴다. */
export const SIGNAL_FORMULA_THRESHOLDS = Object.freeze({
  pass: 65,
  watch: 45,
});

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
  EDGE_UNCONFIRMED: '검증된 우위 없음',
  BAR_NOT_CLOSED: '완료봉 대기',
  NOISE_TIMEFRAME: '시간봉 제외',
  SESSION_CLOSED: '장 마감',
  LOW_LIQUIDITY_SESSION: '저유동성 시간대',
};

/** 사유별 계산 점수 감점(0~100에서 뺀다). 목록에 없으면 0(감점 없음). */
export const SIGNAL_REASON_DEDUCTIONS: Readonly<Record<string, number>> = Object.freeze({
  NO_DIRECTION: 100,
  NOISE_TIMEFRAME: 30,
  BAR_NOT_CLOSED: 12,
  HTF_NOT_ALIGNED: 12,
  HTF_UNVERIFIED: 6,
  VOLUME_WEAK: 10,
  VOLUME_UNVERIFIED: 4,
  ATR_TOO_LOW: 6,
  ATR_TOO_HIGH: 8,
  ATR_UNVERIFIED: 4,
  LIQUIDITY_LOW: 10,
  LIQUIDITY_UNVERIFIED: 3,
  SPREAD_TOO_WIDE: 8,
  COST_FLOOR: 10,
  TARGET_UNVERIFIED: 4,
  ML_FILTER_REJECT: 8,
  EDGE_UNCONFIRMED: 30,
  // SESSION_CLOSED · LOW_LIQUIDITY_SESSION · COMMITTEE 는 감점하지 않는다.
});

function reasonCode(reason: string): string {
  return reason.split(':')[0].trim().toUpperCase();
}

/** 사유 코드를 한국어 짧은 표현으로 바꾼다. 알 수 없는 코드는 원문 첫 토큰을 유지한다. */
export function summarizeSignalReasons(reasons: readonly string[] | undefined, limit = 3): string[] {
  if (!reasons?.length) return [];
  const labels: string[] = [];
  for (const raw of reasons) {
    const code = reasonCode(raw);
    if (code === 'COMMITTEE') continue;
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
> & Pick<Partial<ScannerSignalCard>, 'score'>;

export interface SignalVerdictResult {
  verdict: SignalVerdict;
  /** 상세 문장(툴팁·상세 패널용) */
  reason: string;
  /** 짧은 사유 라벨(카드 배지 옆에 바로 표시) */
  headline: string;
  /** 계산 점수(0~100). 계산 근거가 없으면 null. */
  score: number | null;
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function signalVerdict(card: SignalVerdictCard): SignalVerdictResult {
  const quality = card.signalQuality;
  const reasons = quality?.reasons ?? [];
  const codes = reasons.map(reasonCode);
  const hardNoDirection = codes.includes('NO_DIRECTION');

  const base = typeof quality?.qualityScore === 'number' && Number.isFinite(quality.qualityScore)
    ? quality.qualityScore
    : quality?.pass === true ? 65 : 30;
  let score = base;

  // 신호점수(서버 계산) 보정.
  if (typeof card.score === 'number' && Number.isFinite(card.score)) {
    const s = card.score;
    score += s >= 75 ? 10 : s >= 60 ? 6 : s >= 45 ? 2 : -6;
  }

  // 사유별 감점(같은 코드는 한 번만).
  const seen = new Set<string>();
  const penalties: string[] = [];
  for (const code of codes) {
    if (seen.has(code)) continue;
    seen.add(code);
    const deduction = SIGNAL_REASON_DEDUCTIONS[code] ?? 0;
    if (deduction > 0) {
      score -= deduction;
      const label = SIGNAL_REASON_LABELS[code];
      if (label) penalties.push(label);
    }
  }
  score = clampScore(score);

  const summarized = summarizeSignalReasons(reasons);

  if (hardNoDirection) {
    return {
      verdict: 'FAIL',
      reason: `계산 점수 ${score}/100 · 방향 신호가 없어 판정하지 않습니다.`,
      headline: '계산 · 방향 신호 없음',
      score,
    };
  }

  const sessionClosed = codes.includes('SESSION_CLOSED') || codes.includes('LOW_LIQUIDITY_SESSION');
  const sessionNote = sessionClosed ? '장 마감 시간이라 실시간 체결 기준이 아닙니다.' : '';

  if (score >= SIGNAL_FORMULA_THRESHOLDS.pass) {
    const reason = [
      `계산 점수 ${score}/100 (합격 기준 ${SIGNAL_FORMULA_THRESHOLDS.pass}점 이상).`,
      '추세 정렬·거래량·변동성·유동성·비용을 계산식으로 확인했습니다.',
      sessionNote,
      '관측용 참고이며 주문 지시가 아닙니다.',
    ].filter(Boolean).join(' ');
    return {
      verdict: 'PASS',
      reason,
      headline: sessionClosed ? `계산 ${score}점 · 장 마감` : `계산 ${score}점`,
      score,
    };
  }

  if (score >= SIGNAL_FORMULA_THRESHOLDS.watch) {
    return {
      verdict: 'UNVERIFIED',
      reason: [
        `계산 점수 ${score}/100 (관찰 ${SIGNAL_FORMULA_THRESHOLDS.watch}~${SIGNAL_FORMULA_THRESHOLDS.pass - 1}점).`,
        summarized.length ? `감점 사유: ${summarized.join(', ')}.` : '',
        sessionNote,
        '주의 항목이 해소되면 합격 기준을 넘습니다.',
      ].filter(Boolean).join(' '),
      headline: summarized.length ? `계산 ${score}점 · ${summarized.join(', ')}` : `계산 ${score}점`,
      score,
    };
  }

  return {
    verdict: 'FAIL',
    reason: [
      `계산 점수 ${score}/100 (불합격 기준 ${SIGNAL_FORMULA_THRESHOLDS.watch}점 미만).`,
      summarized.length ? `감점 사유: ${summarized.join(', ')}.` : '',
    ].filter(Boolean).join(' '),
    headline: summarized.length ? `계산 ${score}점 · ${summarized.join(', ')}` : `계산 ${score}점`,
    score,
  };
}

export const SIGNAL_VERDICT_CLASS: Record<SignalVerdict, string> = {
  PASS: 'border-positive/40 bg-positive/10 text-positive',
  FAIL: 'border-destructive/40 bg-destructive/10 text-destructive',
  UNVERIFIED: 'border-primary/40 bg-primary/10 text-primary',
};
