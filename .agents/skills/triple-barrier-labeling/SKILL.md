---
name: triple-barrier-labeling
description: Build volatility-adaptive labels/exits with profit-target, stop-loss and time barriers, calibrate them with MFE/MAE, and filter signals with meta-labels. Use when evaluating signal accuracy, choosing TP/SL/time-exit, or training the signal-shadow meta filter.
version: 1.0.0
---

# 트리플 배리어 라벨링 · MFE/MAE · 메타라벨

> 원문: [ml4t/skills](https://github.com/ml4t/skills) `features/triple-barrier`, `features/meta-labels` (Apache-2.0, LICENSE 동봉)를 이 저장소 규칙에 맞게 각색함.

## 이 환경의 절대 규칙

- **진입은 다음 봉 시가**, 라벨/평가는 비용(수수료+세금+스프레드+슬리피지, `costs.json` 승인 값)을 뺀 순손익 기준.
- 봉 내에서 목표와 손절이 **같은 봉에 동시 도달하면 보수적으로 손절 우선**(비관적).
- 마지막 H봉은 전방 창이 없으므로 라벨을 `null`로 둔다(0/중립으로 채우지 않는다).
- 라벨 겹침(holding period 중복)은 IID가 아니다 → purging/embargo, 표본 유일성 가중치.
- ML 지표(accuracy/logLoss/ECC)는 성과가 아니다. 비용 후 EV/승률/손익비로 따로 보고한다.

## 1. 배리어 설계(ATR 기반, 미래 정보 금지)

- `ATR[i]`는 i봉까지의 정보만 사용(중심화된 rolling 금지).
- 상단 = 진입 + k_tp × ATR/risk, 하단 = 진입 - k_sl × ATR/risk, 시간배리어 = H봉.
- 이 저장소의 신호는 진입가·손절가가 이미 있어 **R 단위**로 표현한다:
  - `risk = |entry - stop|`, 손절 = -1R, 목표 = mR (m ∈ {0.5, 0.75, 1.0, 1.25, 1.5, 2.0})
  - 시간배리어 도달 시 해당 봉 종가로 청산한 수익률을 기록(단순 'OPEN'으로 버리지 않는다).

## 2. MFE/MAE 진단(목표·손절 캘리브레이션)

- **MFE(Maximum Favorable Excursion)**: 보유 기간 중 최대 유리 이동(가격 기준, R 단위).
- **MAE(Maximum Adverse Excursion)**: 보유 기간 중 최대 불리 이동(R 단위).
- 측정: 전체 24h, 초반 2h/4h로 나누어 시간대별 분포를 본다.
- 해석:
  - MFE 분포의 중위수가 1.5R 미만이면 1.5R 고정 목표는 승률을 깎는다 → 더 가까운 목표/트레일링/시간손절 검토.
  - MAE가 손절 직전에서 자주 반등하면 손절이 너무 좁다(단, 손절 확대는 손익비를 재계산).
  - 시간손절(예: 4h 종가 청산) 기대값도 함께 비교한다.

## 3. 스윕 평가 표(레인별 분리)

각 레인(`CRYPTO_FUTURES`, `CRYPTO_SPOT`, `KR_STOCK`, `US_STOCK`)에 대해 목표 배수별로:
- 승률, 평균 수익률(gross %), 비용 차감 순기대값(%), 평균 R
- 전반/후반 분할 결과
- 표본 수(부족 시 INSUFFICIENT)

## 4. 메타라벨(현재 signal-shadow 파이프라인과 연결)

- 1차 룰(스캐너)이 후보를 만들고, 2차 모델(로지스틱/walk-forward)이 "이 후보가 비용 후 수익 날 확률"을 예측해 필터링한다.
- 라벨은 트리플 배리어(다음 봉 시가, ATR 장벽, 전 비용, `netPct>0`).
- 학습은 시간 분할만(purge + embargo), 전처리는 fold 내부 fit, 200 라벨 미만은 `INSUFFICIENT`.
- 활성 필터는 PASS 조건(OOS AUC, 비용 후 EV, PF, 낙폭, PBO, DSR)을 모두 만족할 때만 생성, 아니면 자동 롤백.

## 체크리스트

- [ ] 진입가가 다음 봉 시가인가(신호 봉 종가 진입 금지)
- [ ] 비용이 차감되었는가
- [ ] 같은 봉 동시 도달 시 손절 우선인가
- [ ] 미래 봉/중심화 rolling을 쓰지 않았는가
- [ ] MFE/MAE로 목표·손절을 캘리브레이션했는가
- [ ] 전반/후반 및 표본 수를 함께 봤는가
