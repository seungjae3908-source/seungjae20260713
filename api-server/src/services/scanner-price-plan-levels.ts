/**
 * 스캐너 가격 계획의 손절·목표 레벨 계산(단일 출처).
 *
 * 2026-12-23 대표 지시("목표 도달률 10%대면 막사서 얻어걸리는 것") 이후 변경:
 *  - 기존: 손절 = 최근 20봉 지지/저항 −0.1ATR(최소 1.25 ATR), 목표1 = max(저항선, 1.5R)
 *    → 손절이 넓고 저항선이 멀면 목표1이 2~5R 밖으로 밀려 24시간/5거래일 안에 닿는 비율이 4~14%에 그쳤다.
 *  - 변경: 손절 = 1.25 ATR(최소 가격 0.8%), 목표1 = 1.5R 고정, 목표2 = 2.2R 고정.
 *    손절 배수는 1.0·1.25·1.5·2.0 ATR 과 지지/저항 기준을 전수 비교한 뒤, 전반부(H1)로 고르고
 *    후반부(H2)로 검증하는 워크포워드·LODO(하루 제외)·종목 분산으로 정했다.
 *    - 1.0 ATR 은 목표 도달률이 31~43%로 가장 높지만 US_1D_BULL_VOLUME 의 LODO 가 -0.00,
 *      F_BEAR_SHORT LODO 0.02·t 1.22 로 기대값이 무너졌다(도달률을 억지로 올린 선택).
 *    - 1.25 ATR 은 네 규칙 모두 t≥1.06, LODO>0, H1/H2 양쪽 순손익 양(+)을 유지하면서
 *      목표 도달률을 기존(8~33%)에서 22~34%로 올린다.
 *      FUTURES_4H_PULLBACK         n=696  t 1.06 LODO 0.38 도달 21.8% 순 +0.36%/건
 *      FUTURES_4H_BEAR_TREND_SHORT n=5,169 t 1.83 LODO 0.11 도달 25.4% 순 +0.09%/건
 *      US_1D_OVERSOLD_BOUNCE       n=526  t 6.69 LODO 0.88 도달 34.0% 순 +1.53%/건
 *      US_1D_BULL_VOLUME           n=2,873 t 3.31 LODO 0.16 도달 24.4% 순 +0.25%/건
 *    - 2.0 ATR 이상은 t 는 좋아도(1.95~6.98) 목표 도달률이 4~13%로 떨어져 제외.
 */
export interface ScannerPlanLevels {
  stopPrice: number;
  target1: number;
  target2: number;
  risk: number;
  rewardRisk: number;
}

export const SCANNER_PLAN_STOP_ATR_MULTIPLE = 1.25;
export const SCANNER_PLAN_MIN_STOP_PCT = 0.008;
export const SCANNER_PLAN_TARGET1_R = 1.5;
export const SCANNER_PLAN_TARGET2_R = 2.2;
/**
 * 비용 인지 목표가(2026-12-24 확정).
 *
 * 기존 목표1은 비용을 무시한 총(gross) 1.5R 고정이었다. 그런데 paper admission의
 * Risk Engine은 `profit = gross - entryFee - exitFee - (entry+target)*qty*c - funding`,
 * `maximumLoss = stop*qty + entryFee + exitFee + (entry+stop)*qty*c + funding`으로
 * 비용 후 손익비를 계산하고 1.0 미만이면 RISK_REWARD_TOO_LOW로 차단한다.
 * 실측(2026-12-24) 편도 c = 0.12~0.45%로 손절 1.0~1.7%의 40~85%를 비용이 잠식해
 * 총 1.5R 목표가 순 0.28~0.68R로 떨어졌다(문서 docs/research-loop/paper-admission-risk-reward-diagnosis-20261224.md).
 *
 * 그래서 목표 거리는 "순 RR = SCANNER_PLAN_NET_RISK_REWARD"를 만족하도록 역산한다.
 *  c_leg = fee(편도) + slippage(편도) + spread/2(편도)
 *  k = 1 - c_leg, Ec = 2 * price * c_leg  (진입·청산 왕복 비용 합, 펀딩은 보수적으로 제외)
 *  D = (RR* * (risk*k + Ec) + Ec) / k
 * 손절(1.25 ATR)은 검증된 값을 그대로 둔다.
 */
export const SCANNER_PLAN_FEE_RATE_PER_LEG = 0.0006;
export const SCANNER_PLAN_SLIPPAGE_RATE_PER_LEG = 0.0018;
export const SCANNER_PLAN_NET_RISK_REWARD = 1.0;

export function computeScannerPlanLevels(input: {
  price: number;
  atr: number;
  direction: 'LONG' | 'SHORT';
  /** 호가 전체 스프레드(%). 없으면 스프레드 비용 0으로 본다. */
  spreadPercent?: number | null;
}): ScannerPlanLevels | null {
  const { price, atr, direction } = input;
  if (!(price > 0) || !(atr > 0)) return null;
  const risk = Math.max(atr * SCANNER_PLAN_STOP_ATR_MULTIPLE, price * SCANNER_PLAN_MIN_STOP_PCT);
  if (!(risk > 0)) return null;
  const spread = Number.isFinite(input.spreadPercent) && Number(input.spreadPercent) > 0
    ? Number(input.spreadPercent) / 100 / 2
    : 0;
  const costPerLeg = SCANNER_PLAN_FEE_RATE_PER_LEG + SCANNER_PLAN_SLIPPAGE_RATE_PER_LEG + spread;
  const k = 1 - costPerLeg;
  const roundTripCost = 2 * price * costPerLeg;
  if (!(k > 0)) return null;
  const target1Distance = Math.max(
    risk * SCANNER_PLAN_TARGET1_R,
    (SCANNER_PLAN_NET_RISK_REWARD * (risk * k + roundTripCost) + roundTripCost) / k,
  );
  const target2Distance = target1Distance * (SCANNER_PLAN_TARGET2_R / SCANNER_PLAN_TARGET1_R);
  const rewardRisk = target1Distance / risk;
  if (direction === 'LONG') {
    const stopPrice = price - risk;
    return {
      stopPrice,
      target1: price + target1Distance,
      target2: price + target2Distance,
      risk,
      rewardRisk,
    };
  }
  const stopPrice = price + risk;
  const target1 = price - target1Distance;
  if (!(target1 > 0)) return null;
  return {
    stopPrice,
    target1,
    target2: Math.max(price * 0.01, price - target2Distance),
    risk,
    rewardRisk,
  };
}
