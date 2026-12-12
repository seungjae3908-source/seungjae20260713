/**
 * AI(시장 인텔리전스) 의견 ↔ 매매 규칙의 단일 계약.
 *
 * 왜 필요한가: 지금까지 AI 분석은 "참고 정보"로만 화면에 뜨고, 자동매매는 규칙
 * (EMA 돌파·ATR)만 보고 주문했다. 두 판단이 서로 반대여도 그대로 주문이 나갔다.
 * 투자자가 믿고 맡기려면 **두 판단이 같은지/반대인지**가 주문 전에 결정되고,
 * 그 사실이 계획(plan)에 기록되어야 한다.
 *
 * 규칙:
 *  - 방향 판정은 인텔리전스가 준 점수(bullish/bearish)만 쓴다. 점수가 없으면
 *    '중립'이 아니라 '판단 불가(UNKNOWN)'다(없는 값을 0으로 지어내지 않는다).
 *  - 자동 진입에서 규칙 방향과 AI 방향이 **반대(CONFLICT)** 면 주문하지 않는다.
 *  - 중립/판단 불가는 막지 않되 기록한다(정보 부재로 자동매매가 조용히 멈추는 것을 방지).
 *  - 청산(reduceOnly)은 이 계약과 무관하다. 손절을 AI 의견으로 막으면 안 된다.
 */

export type AlignmentSide = 'buy' | 'sell' | 'long' | 'short';

export type IntelligenceScores = {
  bullishScore?: number | null;
  bearishScore?: number | null;
};

export type AlignmentState = 'ALIGNED' | 'NEUTRAL' | 'CONFLICT' | 'UNKNOWN';

export type AlignmentVerdict = {
  state: AlignmentState;
  /** 규칙 방향과 같은 쪽 점수(0~100). 판단 불가면 null. */
  score: number | null;
  /** 반대 쪽 점수. 판단 불가면 null. */
  oppositeScore: number | null;
  /** 점수 차이(양수면 규칙 방향 우세). */
  edge: number | null;
  reason: string | null;
};

/** 이 정도 차이도 없으면 '의견 있음'으로 보지 않는다(잡음으로 주문을 막지 않는다). */
export const ALIGNMENT_MINIMUM_EDGE = 5;

function score(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 0 || value > 100) return null;
  return value;
}

export function alignmentSideIsBuy(side: AlignmentSide): boolean {
  return side === 'buy' || side === 'long';
}

/**
 * 규칙 방향과 인텔리전스 점수를 비교해 정렬 상태를 돌려준다.
 * 순수 함수다(네트워크·시간·랜덤 없음) — 같은 입력이면 항상 같은 판정.
 */
export function intelligenceAlignment(
  side: AlignmentSide,
  scores: IntelligenceScores,
  minimumEdge = ALIGNMENT_MINIMUM_EDGE,
): AlignmentVerdict {
  const bullish = score(scores.bullishScore);
  const bearish = score(scores.bearishScore);
  if (bullish === null || bearish === null) {
    return { state: 'UNKNOWN', score: null, oppositeScore: null, edge: null,
      reason: 'INTELLIGENCE_SCORE_UNAVAILABLE' };
  }
  const alignedScore = alignmentSideIsBuy(side) ? bullish : bearish;
  const oppositeScore = alignmentSideIsBuy(side) ? bearish : bullish;
  const edge = Number((alignedScore - oppositeScore).toFixed(2));
  if (Math.abs(edge) < minimumEdge) {
    return { state: 'NEUTRAL', score: alignedScore, oppositeScore, edge,
      reason: 'INTELLIGENCE_NEUTRAL_WITHIN_NOISE' };
  }
  return edge > 0
    ? { state: 'ALIGNED', score: alignedScore, oppositeScore, edge, reason: null }
    : { state: 'CONFLICT', score: alignedScore, oppositeScore, edge,
      reason: 'INTELLIGENCE_OPPOSES_RULE_DIRECTION' };
}

/** 계획 사유에 남길 한 줄. 주문 여부와 무관하게 '무엇을 보고 판단했는지' 증거가 된다. */
export function alignmentReasons(verdict: AlignmentVerdict, serviceSha?: string | null): string[] {
  const reasons = [`AI_ALIGNMENT:${verdict.state}`];
  if (verdict.edge !== null) reasons.push(`AI_EDGE:${verdict.edge}`);
  if (verdict.reason) reasons.push(`AI_ALIGNMENT_REASON:${verdict.reason}`);
  if (serviceSha) reasons.push(`AI_SOURCE:market-intelligence@${serviceSha.slice(0, 12)}`);
  return reasons;
}

/**
 * 점수 한두 개 차이로 실거래를 세우면 그게 더 큰 사고다. AI 의견이 **뚜렷하게**
 * 반대일 때만(점수 차 20 이상) 자동 진입을 막는다.
 */
export const ALIGNMENT_BLOCKING_EDGE = 20;

/**
 * 자동 진입을 막아야 하는가.
 *
 * - 실거래(live) 자동 진입만 막는다. 모의(paper)는 기록만 하고 통과시킨다.
 * - 청산(reduceOnly)은 절대 막지 않는다(손절을 AI 의견으로 지연시키지 않는다).
 * - 반대 의견이라도 차이가 작으면(< ALIGNMENT_BLOCKING_EDGE) 경고만 남긴다.
 */
export function alignmentBlocksAutomaticEntry(input: {
  verdict: AlignmentVerdict;
  reduceOnly?: boolean | null;
  automatic: boolean;
  live: boolean;
  minimumBlockingEdge?: number;
}): boolean {
  if (!input.automatic || !input.live) return false;
  if (input.reduceOnly === true) return false;
  if (input.verdict.state !== 'CONFLICT') return false;
  const edge = input.verdict.edge;
  if (edge === null) return false;
  return Math.abs(edge) >= (input.minimumBlockingEdge ?? ALIGNMENT_BLOCKING_EDGE);
}
