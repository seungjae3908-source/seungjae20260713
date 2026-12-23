---
name: risk-position-sizing
description: Size positions from capital and stop distance in this repository instead of intuition — per-trade risk percent, market capital allocation, exposure and correlation limits, and the ledger drift rule. Use when setting order size, when a strategy shows a large drawdown, when adding a market lane, or when someone proposes "all-in" or fixed-quantity sizing.
---

# 리스크 · 포지션 사이징

자동매매 사고의 대부분은 신호가 아니라 **크기**에서 난다. 수량은 감이 아니라 자본·손절폭에서 계산한다.

## 1. 정본 모듈

| 역할 | 파일 |
|---|---|
| 자본 배분·정책 | `api-server/src/services/trade-automation-risk.service.ts` — `buildMarketCapitalAllocation`, `MARKET_LEDGER_CLASSES`, `MARKET_LEDGER_DEFAULT_DRIFT_TOLERANCE_KRW` |
| 허용 진입 금액 | 같은 파일 — `finalAllowedEntryKrw`, `projectMarketLedger`, `requestedEntryExceedsAllowed` |
| 포지션 상태 | `api-server/src/services/paper-trading-position.service.ts` |
| 백테스트 리스크 지표 | `api-server/src/services/backtest-engine.service.ts` |

## 2. 계산 규칙

1. **1회 리스크**: `리스크금액 = 총자본 × riskPct` (기본 0.5~1%). 종목당 손실 한도이지 진입 금액이 아니다.
2. **수량**: `수량 = 리스크금액 ÷ |진입가 − 손절가|`. 손절가가 없으면 **진입하지 않는다**.
3. **명목 vs 증거금**: 선물은 명목가와 증거금을 분리해 보고한다. 레버리지로 명목이 커져도 리스크금액 기준은 동일하다.
4. **시장 배분**: `buildMarketCapitalAllocation` 결과의 시장별 배분 합이 100%를 넘지 않아야 한다.
5. **동시 노출**: 상관이 높은 포지션(같은 섹터·BTC 베타)은 합산해 하나의 리스크로 계산한다.
6. **원장 드리프트**: 장부와 실제 잔고 차이가 `MARKET_LEDGER_DEFAULT_DRIFT_TOLERANCE_KRW`(1,000 KRW)를 넘으면 신규 진입 중단 후 원인 확인.
7. **연속 손실**: N연패 시 riskPct를 절반으로 줄인다(복구 매매 금지).

## 3. 금지

- 손절 없는 진입, "물타기"로 평단 낮추기
- 고정 수량(예: 항상 1주·0.01 BTC)으로 자본 변화 무시
- 손실 복구를 위한 사이즈 확대
- 백테스트 성과로 사이즈를 정당화(생존편향·과최적화는 `trading-strategy-review` 로 먼저 검증)

## 4. 검증

```bash
cd api-server && npm test
```

- 정책 정규화/허용 금액 계산을 바꿨다면 최소 3케이스(정상·경계·초과)를 테스트로 고정한다.
- 사이징 결과는 항상 **금액과 수량을 함께** 보고한다(수량만 보고하면 단가 변동을 놓친다).
