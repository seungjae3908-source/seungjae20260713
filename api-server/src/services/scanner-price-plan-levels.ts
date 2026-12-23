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

export function computeScannerPlanLevels(input: {
  price: number;
  atr: number;
  direction: 'LONG' | 'SHORT';
}): ScannerPlanLevels | null {
  const { price, atr, direction } = input;
  if (!(price > 0) || !(atr > 0)) return null;
  const risk = Math.max(atr * SCANNER_PLAN_STOP_ATR_MULTIPLE, price * SCANNER_PLAN_MIN_STOP_PCT);
  if (!(risk > 0)) return null;
  if (direction === 'LONG') {
    const stopPrice = price - risk;
    return {
      stopPrice,
      target1: price + risk * SCANNER_PLAN_TARGET1_R,
      target2: price + risk * SCANNER_PLAN_TARGET2_R,
      risk,
      rewardRisk: SCANNER_PLAN_TARGET1_R,
    };
  }
  const stopPrice = price + risk;
  const target1 = price - risk * SCANNER_PLAN_TARGET1_R;
  if (!(target1 > 0)) return null;
  return {
    stopPrice,
    target1,
    target2: Math.max(price * 0.01, price - risk * SCANNER_PLAN_TARGET2_R),
    risk,
    rewardRisk: SCANNER_PLAN_TARGET1_R,
  };
}
