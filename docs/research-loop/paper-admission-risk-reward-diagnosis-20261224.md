# CRYPTO_FUTURES paper admission `RISK_REWARD_TOO_LOW` 원인 확정 (2026-12-24, 09:00 KST 이전)

## 관측
- 05:00 KST 자연 사이클 `paper-forward-public-evidence-4h-v1:124865`: universe 922 / evaluated 922 / candidates 458 / evidenceComplete 2 / entry 0
- A등급 후보에서 신선도 blocker 8종은 PR #2059 이후 소멸.
- 잔존 blocker: `RISK_REWARD_TOO_LOW` (P0_C5_RISK_ENGINE_NOT_APPROVED) 및 공개 L2 얇음에 의한 `AUTHORITATIVE_EXECUTION_OBSERVATION_DATA_UNAVAILABLE`(PR #2060/#2061 재시도로 일부 해소)

## 코드 대조 (추측 아님)
1. 스캐너 가격계획 `api-server/src/services/scanner-price-plan-levels.ts`
   - `SCANNER_PLAN_STOP_ATR_MULTIPLE = 1.25`, `SCANNER_PLAN_MIN_STOP_PCT = 0.008`, `SCANNER_PLAN_TARGET1_R = 1.5`
   - 즉 목표1은 **비용을 전혀 고려하지 않은 총(gross) 1.5R 고정**. 손절폭은 1.0~1.7%로 좁다.
2. 컴포저 `scanner-crypto-futures-paper-admission-composer.service.ts` 331행
   - `executionCostRate = (spread + slippage + latency + liquidityImpact + partialFillImpact) / 100` → Risk Engine `slippageRate`
   - `spread = (ask-bid)/mid*100` = **호가 전체 스프레드**
3. Risk Engine `trading-risk-engine.service.ts`
   - `profit = gross - entryFee - exitFee - (entry + target) * qty * slippageRate - funding`
   - `maximumLoss = stopDistance*qty + entryFee + exitFee_atStop + (entry + stop) * qty * slippageRate + funding`
   - `minimumRiskReward = 1`, `warningRiskReward = 1.5`

## 정량 관계
표기: E=진입가, R=손절 거리, D=목표 거리, f=수수료율(편도), c=slippageRate(편도), F=펀딩.
- 순이익 = D(1−f−c) − E(2f+2c) − F
- 최대손실 = R(1−f−c) + E(2f+2c) + F
- 순 RR = 위 비율. RR_net ≥ 1 조건은 0.5R ≥ (2f+2c)E + F.

실측 예 (ENSOUSDT, 카드): price 0.338, stop 0.3329 (R=1.51%), target1 0.3456 (D=2.25%, gross RR 1.49)
- f=0.0006, F≈0일 때 RR_net=1.0이 되는 c 상한 = **0.125%**
- c = 0.30% → RR 0.68 / c = 0.45% → RR 0.48 (관측 0.28~0.68 범위와 일치)
- 구성: 호가 스프레드(0.11~0.32%) + book-walk 슬리피지(0.06~0.19%, 실측 0.166%) + latency + liquidityImpact(0.0072%) + partialFill(0)
BSVUSDT 예 (stop 1.06%): c=0.166%만으로도 RR 0.63.

## 결론(원인)
- 손절이 1.0~1.8%로 짧은데 왕복 비용이 약 0.45~0.9% (편도 c×2 + 수수료 0.12%)여서 **비용이 손절거리의 40~85%를 잠식**, 총 1.5R 목표가 비용 후 0.28~0.68R로 떨어진다.
- 부수 모델 이슈: `spread`는 호가 전체 스프레드인데 Risk Engine은 진입·청산 두 레그에 각각 적용 → 왕복 스프레드 비용을 약 2배 과대 계산(실제 왕복 교차비용 ≈ 전체 스프레드 1배). 다만 이 항만 바로잡아도 RR 개선은 +0.05~0.15 수준으로, 주 원인은 위 손절/비용 비율이다.

## 수정안 (검증 필요)
- A. 비용 인지 목표가: `D = [RR*·(R(1−f−c) + E(2f+2c) + F) + E(2f+2c) + F] / (1−f−c)` 로 목표를 역산(또는 손절 하한을 왕복비용 4배 이상으로 제한). 목표 거리가 커지므로 1.25 ATR 손절 연구(2026-12-23)와 동일한 워크포워드/LODO 도달률 재검증이 선행되어야 한다.
- B. 레그별 비용 정합: 스프레드는 편도 `spread/2`로 적용(진입 mid→ask, 청산 bid→mid). composer `executionCostRate`와 P0-C9 parity 재계산 코드를 함께 수정.
- C. `minimumRiskReward` 하향은 금지(비용 현실을 숨기는 변경).
