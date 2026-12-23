import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCANNER_PLAN_FEE_RATE_PER_LEG,
  SCANNER_PLAN_MIN_STOP_PCT,
  SCANNER_PLAN_NET_RISK_REWARD,
  SCANNER_PLAN_SLIPPAGE_RATE_PER_LEG,
  SCANNER_PLAN_STOP_ATR_MULTIPLE,
  SCANNER_PLAN_TARGET2_R,
  SCANNER_PLAN_TARGET1_R,
  computeScannerPlanLevels,
} from './scanner-price-plan-levels';

// 2026-12-24 비용 인지 목표가 회귀 테스트.
// 목표 거리 D는 Risk Engine(trading-risk-engine.service.ts)과 같은 산식으로
// 비용 후 순 RR = SCANNER_PLAN_NET_RISK_REWARD 를 만족해야 한다.
function netRiskReward(input: {
  price: number; risk: number; targetDistance: number; spreadPercent: number | null;
}): number {
  const spreadPerLeg = input.spreadPercent != null ? input.spreadPercent / 100 / 2 : 0;
  // Risk Engine의 slippageRate 슬롯 = 비수수료 편도 비용(슬리피지 + 스프레드 ½).
  // 수수료는 entryFeeRate/exitFeeRate 별도 슬롯으로 들어간다.
  const riskEngineC = SCANNER_PLAN_SLIPPAGE_RATE_PER_LEG + spreadPerLeg;
  const entryFee = input.price * SCANNER_PLAN_FEE_RATE_PER_LEG;
  const exitFeeTarget = (input.price + input.targetDistance) * SCANNER_PLAN_FEE_RATE_PER_LEG;
  const exitFeeStop = (input.price - input.risk) * SCANNER_PLAN_FEE_RATE_PER_LEG;
  const slippageProfit = (input.price + (input.price + input.targetDistance)) * riskEngineC;
  const slippageLoss = (input.price + (input.price - input.risk)) * riskEngineC;
  const profit = input.targetDistance - entryFee - exitFeeTarget - slippageProfit;
  const maximumLoss = input.risk + entryFee + exitFeeStop + slippageLoss;
  return profit / maximumLoss;
}

test('비용 인지 목표 거리는 스프레드가 있어도 순 RR 1.0 이상을 만족한다(LONG/SHORT)', () => {
  for (const spreadPercent of [null, 0.02, 0.1, 0.3]) {
    for (const atrPct of [0.004, 0.008, 0.012, 0.02]) {
      for (const direction of ['LONG', 'SHORT'] as const) {
        const price = 100;
        const atr = price * atrPct;
        const levels = computeScannerPlanLevels({ price, atr, direction, spreadPercent });
        assert.ok(levels, `${direction} ${atrPct} ${spreadPercent}`);
        const risk = levels.risk;
        assert.ok(Math.abs(risk - Math.max(atr * SCANNER_PLAN_STOP_ATR_MULTIPLE, price * SCANNER_PLAN_MIN_STOP_PCT)) < 1e-12);
        const targetDistance = direction === 'LONG' ? levels.target1 - price : price - levels.target1;
        assert.ok(targetDistance > 0);
        const rr = netRiskReward({ price, risk, targetDistance, spreadPercent });
        assert.ok(rr >= SCANNER_PLAN_NET_RISK_REWARD - 1e-9,
          `${direction} atr ${atrPct} spread ${spreadPercent} 순 RR ${rr}`);
        assert.ok(Math.abs(levels.rewardRisk - targetDistance / risk) < 1e-12);
        assert.ok(levels.rewardRisk >= SCANNER_PLAN_TARGET1_R - 1e-9, '강신호 문턱(gross 1.5R) 이상');
        const target2Distance = direction === 'LONG' ? levels.target2 - price : price - levels.target2;
        assert.ok(target2Distance >= targetDistance * (SCANNER_PLAN_TARGET2_R / SCANNER_PLAN_TARGET1_R) - 1e-9);
      }
    }
  }
});

test('비용이 0에 가까우면 기존 1.5R 목표로 수렴한다', () => {
  const price = 100;
  const atr = price * 0.012; // 1.25 ATR = 1.5%
  const levels = computeScannerPlanLevels({ price, atr, direction: 'LONG', spreadPercent: 0 });
  assert.ok(levels);
  // 목표 거리는 유효비용 때문에 1.5R보다 크거나 같다.
  const targetDistance = levels.target1 - price;
  assert.ok(targetDistance >= levels.risk * SCANNER_PLAN_TARGET1_R - 1e-12);
  assert.ok(targetDistance < levels.risk * 3.2, `비용 반영 후 목표가 과도하게 멀어짐: ${targetDistance}`);
});
