---
name: quant-regime-awareness
description: Treat market regimes as conditioning diagnostics and risk scaling, not market-timing switches. Use when a 4-market signal loses in certain environments, when adding regime features/gates, or when comparing KR/US/SPOT/FUTURES performance across market conditions.
version: 1.0.0
---

# 시장 국면(Regime) 인식 — 조건 진단·리스크 스케일링

> 원문: [ml4t/skills](https://github.com/ml4t/skills) `concepts/regime-awareness`, `features/regime-features` (Apache-2.0, LICENSE 동봉)를 이 저장소 4시장 규칙에 맞게 번역·축약·각색함.

## 이 환경의 절대 규칙

- **레인은 4개로 분리**: `CRYPTO_FUTURES`, `CRYPTO_SPOT`, `KR_STOCK`, `US_STOCK`. 국면도 레인별 기준자산으로 따로 측정한다.
  - 크립토: BTCUSDT (선물 1D/4H, 업비트 KRW-BTC)
  - 미국주식: SPY (1D/60m)
  - 국장: ^KS11 (1D/60m)
- **닫힌 봉만 사용(No-Look-Ahead)**: 국면 봉은 `bar.t + barDuration <= signalTime` 인 것만 사용한다. 당일 일봉 종가는 그날 장 마감 후에야 확정된다.
- **국면은 타이밍 스위치가 아니다(핵심 경고)**: "약세 국면이면 현금" 같은 규칙은 국면 전환이 2~4주 늦게 확인되어 휩쏘 손실로 이어진다. 국면은 **① 진단(어느 국면에서 신호가 죽는지 측정) ② 리스크 스케일링(신뢰도 낮은 국면에서 포지션·신뢰 축소) ③ 모델의 조건부 특성(feature)** 으로 먼저 쓰고, 하드 차단은 **레인별 이력에서 전·후반부 일관된 유의미한 차이가 확인될 때만** env 롤백 가능 형태로 넣는다.
- 값이 없으면 `null`, 0으로 채우지 않는다. 표본 30건 미만의 국면 결론은 `INSUFFICIENT`로 표기한다.
- 임계값 인하 금지, 실주문 없음, "확인 불가/지연/타임아웃/데이터 초과/중장기" 금지 문구 유지.

## 국면 지표(정상성 확보)

| 지표 | 계산 | 용도 |
|---|---|---|
| 추세 | 1D 종가 vs EMA50, EMA20>EMA50, 4H 종가 vs EMA50 | risk-on/off 조건 |
| 추세강도 | 20일 수익률 절대값 / (일간 변동성×√20) | 추세/횡보 구분 |
| 변동성 | ATR14% 의 최근 100봉 중앙값 대비 고저 | 고변동/저변동 스케일 |
| 유동성 | 거래량 비율(volRatio3), 거래대금 | 포지션 축소 조건 |

- 원지표를 그대로 쓰지 말고 **퍼센타일/중앙값 대비 위치**로 정규화한다(VIX 20은 2017년과 2020년에 다른 의미).
- 모든 rolling 통계는 `.shift(1)` 또는 닫힌 봉 필터로 신호 시점 이전 값만 사용한다.

## 국면 분해 절차(이 저장소용)

1. 레인별 신호 이력(예: `/tmp/quant-mfe-stock.json`, `quant-mfe-crypto.json`, `/root/seungjae20260713/data/*-accuracy-eval.json`)에서 A등급/게이트 통과 신호만 뽑는다.
2. 각 신호 시점의 닫힌 봉으로 국면 라벨을 붙인다(추세 UP/DOWN × 변동 HIGH/LOW).
3. 국면별 승률·평균 R(비용 후)을 계산하고 **전반/후반 분할 일관성**과 표본 수를 같이 본다.
4. 차이가 일관되고 비용 후 기대값이 개선될 때만 규칙으로 제안한다. 없으면 "국면 의존 근거 없음"으로 정직하게 보고한다.

## 국면별 리스크 스케일링 예시(하드 차단보다 먼저 검토)

```text
risk_scale = 1.0  (추세 UP·저변동)
           = 0.5  (추세 DOWN 또는 고변동, 표본상 승률 열위 확인 시)
           = 0.0  (차단은 전·후반 모두 뚜렷한 손실이 재현될 때만)
```

- 스케일 값은 레인별 비용 모델(`market-prediction-lab/docs/research-loop/costs.json` 승인 sha 확인) 차감 후로 계산한다.
- 규칙은 항상 env 로 조정/롤백 가능해야 한다(예: `*_VETO_*`, `*_REGIME_*`).

## 체크리스트

- [ ] 국면 기준자산이 레인별로 분리되어 있는가
- [ ] 닫힌 봉만 사용했는가(미래 봉/당일 일봉 종가 미사용)
- [ ] 표본 수와 기간을 함께 보고했는가(30건 미만 INSUFFICIENT)
- [ ] 전반/후반 분할에서 일관되는가
- [ ] 비용 후 기대값으로 판단했는가
- [ ] 하드 차단 전에 진단·스케일링을 검토했는가
