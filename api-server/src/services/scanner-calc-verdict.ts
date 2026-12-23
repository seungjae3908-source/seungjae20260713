/**
 * 신호검색기 계산식 판정(서버) — 프론트 `signal-verdict.ts`와 같은 규칙.
 *
 * AI(13인 위원회·ML 필터) 의견은 판정에 반영하지 않고, 품질 점수(계산)와
 * 신호점수 보정, 사유별 감점만으로 합격/관찰/불합격을 정한다.
 * 장 마감·저유동성 시간대·위원회 의견·ML 미학습은 감점하지 않는다.
 */
import type { ScannerSignalCard } from './scanner-signal.types';

export type CalcVerdict = 'PASS' | 'FAIL' | 'UNVERIFIED';

export const CALC_VERDICT_THRESHOLDS = Object.freeze({ pass: 65, watch: 45 });

export const CALC_REASON_DEDUCTIONS: Readonly<Record<string, number>> = Object.freeze({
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
  // 실측 결산 표본에서 검증된 우위 조건(레인·시간봉·상위추세·ATR) 미충족 — 합격 불가(관찰 이하).
  EDGE_UNCONFIRMED: 30,
  // SESSION_CLOSED · LOW_LIQUIDITY_SESSION · COMMITTEE 는 감점하지 않는다.
});

function reasonCode(reason: string): string {
  return reason.split(':')[0].trim().toUpperCase();
}

export interface CardCalcVerdict {
  verdict: CalcVerdict;
  score: number;
  codes: string[];
}

export function evaluateCardCalcVerdict(
  card: Pick<ScannerSignalCard, 'signalQuality' | 'score'>,
): CardCalcVerdict {
  const quality = card.signalQuality;
  const reasons = quality?.reasons ?? [];
  const codes = reasons.map(reasonCode);
  if (codes.includes('NO_DIRECTION')) return { verdict: 'FAIL', score: 0, codes };

  const base = typeof quality?.qualityScore === 'number' && Number.isFinite(quality.qualityScore)
    ? quality.qualityScore
    : quality?.pass === true ? 65 : 30;
  let score = base;
  if (typeof card.score === 'number' && Number.isFinite(card.score)) {
    const s = card.score;
    score += s >= 75 ? 10 : s >= 60 ? 6 : s >= 45 ? 2 : -6;
  }
  const seen = new Set<string>();
  for (const code of codes) {
    if (seen.has(code)) continue;
    seen.add(code);
    score -= CALC_REASON_DEDUCTIONS[code] ?? 0;
  }
  score = Math.max(0, Math.min(100, Math.round(score)));
  const verdict: CalcVerdict = score >= CALC_VERDICT_THRESHOLDS.pass
    ? 'PASS'
    : score >= CALC_VERDICT_THRESHOLDS.watch ? 'UNVERIFIED' : 'FAIL';
  return { verdict, score, codes };
}

/** 텔레그램 등 실시간 알림용: 장 마감/저유동성 시간대 신호는 보내지 않는다. */
export function calcVerdictAlertsAllowed(codes: readonly string[]): boolean {
  return !codes.includes('SESSION_CLOSED') && !codes.includes('LOW_LIQUIDITY_SESSION');
}
