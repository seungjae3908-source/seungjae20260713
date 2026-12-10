---
name: tax-and-fees-kr
description: Keep Korean and crypto trading costs explicit in this repository — approved cost table sha256, separate commission, tax, spread, slippage, funding, FX and withdrawal fees, and after-tax PnL. Use before reporting net PnL or EV, when a backtest has zero costs, when comparing markets, or when someone edits cost assumptions.
---

# 세금 · 수수료 (한국 주식 · 코인 · 선물)

비용을 빼지 않은 수익률은 판단을 망친다. 비용은 **항목별로 분리**해 계산하고, 승인된 표만 쓴다.

## 1. 정본

| 역할 | 파일 |
|---|---|
| 리서치 비용표 | `market-prediction-lab/docs/research-loop/costs.json` (+ 승인 로그) |
| 비용 키 정의 | `market-prediction-lab/src/adaptive-multi-evidence-cost-liquidity-v2.js` — `commissionBps, taxBps, spreadBps, slippageBps, fundingBps, latencyBps` |
| 백테스트 비용 반영 | `api-server/src/services/backtest-engine.service.ts` (`sellTaxRate`, `INVALID_COST_RATE`) |
| 승인 절차 | 스킬 `cost-model-approval` (sha256 대조) |

## 2. 항목 분리 원칙

1. **수수료(commission)** — 브로커/거래소 수수료. 매수·매도 각각.
2. **세금(tax)** — 국내 주식 매도 거래세(농특세 포함). 코인은 현행 과세 규칙을 별도 표기하고, 가정이면 "가정"이라고 쓴다.
3. **스프레드(spread)** — 호가 차이. 체결가에 반영.
4. **슬리피지(slippage)** — 시장가/부분체결 영향. 수수료에 뭉개지 않는다.
5. **펀딩(funding)** — 선물 보유시간 비례.
6. **환전/FX** — 미국주식 원화 환산 스프레드·수수료.
7. **출금 수수료** — 코인 거래소 출금(이체) 비용.

## 3. 규칙

- 비용표는 **승인된 sha256** 만 사용한다. 값이 없으면 `null`/`MISSING` 이며 0으로 채우지 않는다.
- 보고는 항상 **세전 / 세후**를 구분한다. 세후만 쓰거나 세전만 쓰면 비교가 왜곡된다.
- 시장 간 비교 시 통화·단위(KRW/USD/USDT)를 명시한다.
- 비용 가정을 바꾸면 그 사실과 근거를 결과 문서에 남긴다(조용한 변경 금지).

## 4. 검증

```bash
sha256sum market-prediction-lab/docs/research-loop/costs.json   # 승인 로그와 대조
cd market-prediction-lab && node --test tests/adaptive-multi-evidence-cost-liquidity-v2.test.js
```

## 5. 금지

- `costBps: 0` 기본값으로 성과 보고
- 세금을 수수료 항목에 합쳐 출처를 가림
- 승인되지 않은 비용표로 산출한 수치를 승인된 것처럼 표기
