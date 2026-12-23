---
name: cpcv-deflated-sharpe
description: Quantify overfitting risk with Combinatorial Purged Cross-Validation (CPCV/PBO) and Deflated Sharpe Ratio, and record trial counts. Use when promoting a learned filter or strategy, comparing many configurations, or auditing whether results are luck.
version: 1.0.0
---

# CPCV · PBO · Deflated Sharpe — 과최적화 확률 정량화

> 원문: [ml4t/skills](https://github.com/ml4t/skills) `validation/cpcv`, `concepts/backtest-overfitting` (Apache-2.0, LICENSE 동봉)를 이 저장소 규칙에 맞게 각색함.

## 이 환경의 절대 규칙

- 모든 판정은 **레인별**로 한다(4시장 합산 금지). 표본 부족은 `INSUFFICIENT`.
- 시도한 설정 수(trials)를 반드시 기록한다. 기록 없이 "최고 설정"만 보고하지 않는다.
- 비용 후 순수익으로 계산한다. `costs.json` 승인 sha 확인 없이 비용 변경 금지.
- 실주문 없음. ML 지표는 성과가 아니다.

## 1. Combinatorial Purged Cross-Validation

- 데이터를 N개 그룹으로(고정 폭이 아닌 `array_split`) 나누고, k개를 테스트로 선택하는 C(N,k) 조합마다 학습/평가.
- **Purge**: 테스트 경계와 라벨 보유기간(horizon H)이 겹치는 학습 샘플 제거.
- **Embargo**: 테스트 이후 E봉은 학습에서 제외.
- 결과는 단일 점수가 아니라 **분포**(평균·표준편차·경로 분포)로 보고한다.
- 이 저장소 기본값 참고: N=8, k=2, horizon=라벨 보유 봉 수, embargo=2 (레인 데이터 길이에 맞게 조정).

## 2. PBO (Probability of Backtest Overfitting)

- CSCV: C(N,k) 분할에서 in-sample 최고 설정이 out-of-sample에서 중위 이하로 떨어지는 비율.
- **PBO > 0.5 이면 선택 과정 자체가 과적합**으로 판정하고 승격하지 않는다.
- `signal-shadow` train 게이트의 `maxPbo`(0.5)와 연결한다.

## 3. Deflated Sharpe Ratio (DSR)

- 관측 Sharpe를 시도 횟수 N, 시도 간 Sharpe 분산, 수익률의 왜도·첨도로 벌점 조정한 뒤 "진짜 Sharpe > 0" 확률.
- 공식(참고): SR_deflated = Φ( (SR_hat - SR_0) * sqrt(T-1) / sqrt(1 - skew*SR/2 + (kurt-1)/4 * SR^2) ), SR_0 = 시도 횟수 보정 기준선.
- `signal-shadow` 게이트의 `minDsr`(0.95)와 연결한다. 시도 횟수를 모르면 DSR을 계산하지 말고 `Info: trials 미기록`으로 남긴다.

## 4. 이 저장소 적용 위치

- `market-prediction-lab/src/walk-forward.js`, `final-holdout-evaluator.js`
- `/opt/stock-app/data/ml/signal-shadow/model-report.json`의 `gates`(minOosAuc, minAvgNetPct, minProfitFactor, maxDrawdownPct, maxPbo, minDsr)
- 새 규칙/필터 제안 시: 이력 전·후반 분할 + 표본 수 + 비용 후 EV를 최소 증거로 제시

## 체크리스트

- [ ] 시도 횟수를 기록했는가
- [ ] purging/embargo를 적용했는가
- [ ] 단일 점수가 아닌 분포로 보고했는가
- [ ] PBO ≤ 0.5, DSR ≥ 0.95를 확인했는가(표본 부족 시 INSUFFICIENT)
- [ ] 레인별로 분리 보고했는가
