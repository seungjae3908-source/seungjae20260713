# 비용 산출 근거 및 버전 (Cost Basis)

검증 기준 시점: `suiteEndTime = 2026-12-01T11:48:51.930Z`
등급 정의: **MEASURED(실측)** = 실제 체결/정산 기록, **ASSUMED(가정)** = 선언된 테이블·모델 파라미터, **UNAVAILABLE/MISSING** = 확인 불가(값 생성 금지)

## 1. 수수료 — MEASURED

BTC Grid Paper Forward 실체결 원장(동일 거래소 Bitget, 동일 상품 BTCUSDT 무기한 선물):

- 파일: `/root/btc-grid-3regime/paper-forward/data/fills.jsonl`
- SHA256: `c23e96921e5385a3fc9f256dbae6b022dba9a13c99a98546937944abcbf2a810`
- 표본: 217 체결 (maker 198, taker 19)

| feeModel | 표본 | bps | min | median | max |
|---|---|---|---|---|---|
| maker | 198 | **2.000** | 2.000 | 2.000 | 2.000 |
| taker | 19 | **6.000** | 6.000 | 6.000 | 6.000 |

주의: 이 값은 엔진의 `feeModel`(maker 2.0 / taker 6.0) 대비 실측 일치를 확인한 결과이며, `feeSource` 자체는 `ESTIMATED`(실제 거래소 청구서 대조 아님)다. 즉 **"동일 거래소·동일 상품의 실체결 원장에서 일관되게 관측된 값"**이지 거래소 명세서 대조값은 아니다.

## 2. 슬리피지 — ASSUMED

- 엔진 원장의 `slippageSource = ESTIMATED`, 체결 유형별 2.0 bps 가정.
- Stage 2 시나리오에서는 maker/taker 모두 **2.0 bps/체결**로 적용했다.
- 실측 호가·체결 깊이 자료가 없어 **UNAVAILABLE** 이며, 임의 보정하지 않았다.

## 3. 선언 비용 테이블 — ASSUMED

`docs/research-loop/costs.json` (cost-model-v1):

```json
"crypto-futures-1h": {
  "roundTripBps": 12,
  "components": { "feeBpsPerSide": 4.5, "slippageBpsPerSide": 1.5, "fundingBpsPerRoundTrip": 1 },
  "assumedHorizonMoveBps": 120,
  "longOnly": false,
  "leverage": { "typical": 3, "max": 10 }
}
```

- 이 파일은 스스로 `"OBSERVATION ONLY … NOT a promotion gate"` 라고 명시한다 → **가정값**으로만 취급.
- 15m 시장 항목은 테이블에 없다(1h 항목만 존재) → 15m 평가에는 **1h 선언값을 그대로 적용**했고, 이는 가정의 확장임을 명시한다.

적용 시나리오 3종:

| 시나리오 | fee/side | slip/side | 왕복 | 근거 등급 |
|---|---|---|---|---|
| `assumed_costsjson` (주 판정) | 4.5 | 1.5 | 12 bps | ASSUMED |
| `measured_maker` | 2.0 | 2.0 | 8 bps | MEASURED fee + ASSUMED slip |
| `measured_taker` | 6.0 | 2.0 | 16 bps | MEASURED fee + ASSUMED slip |

## 4. 펀딩 — MEASURED (ACTUAL)

- 15m 데이터셋: `funding-history.json` 158건, 2026-10-10T00:00Z ~ 2026-12-01T08:00Z
- 1H 데이터셋: 251건, 2026-09-09T12:00Z ~ 2026-12-01T08:00Z
- 정산 시각: 00/08/16 UTC (8시간 주기)
- 적용식: 보유구간 `(entry, exit]` 내 정산만 합산, `LONG = +rate`, `SHORT = -rate`
- 실측 결과(가정비용 시나리오, pooled):
  - 15m: v1 **-3.13 bps**(수취), v2 **-0.65 bps**(수취)
  - 1H: v1 **+7.23 bps**(수취), v2 **+10.47 bps**(수취)
- 펀딩은 수수료 대비 1% 미만 → 결론에 영향 없음. 정산이 없는 보유구간은 `NO_SETTLEMENT_IN_WINDOW` 로 표시했다(15m v2 59/79건, 1H 0건).

## 5. 확인 불가 항목 (값 생성 금지)

| 항목 | 상태 | 이유 |
|---|---|---|
| 부분 체결 / 미체결 | UNAVAILABLE | 주문·체결 원장 없음(모델 연구는 close-to-close 가정) |
| 호가 깊이 / 시장충격 | UNAVAILABLE | L2 데이터 없음 |
| 강제청산·유지증거금 비용 | UNAVAILABLE | 레버리지·증거금 시뮬레이션 없음 |
| 거래소 실제 청구 수수료 명세 | UNAVAILABLE | 명세서 대조 불가(BTC Grid 원장은 엔진 모델값) |
| embargo | MISSING | suite split 에 embargo 필드 없음(purge 2/2, 6/6 만 존재) |
| openInterest / longShort | MISSING (coverage 0) | 원본 수집 범위 밖, 학습 시 0/1 대체·가중치 0 |

## 6. 중복 차감 방지

- 진입 1회 + 청산 1회 = `feeBpsPerSide × 2`, `slipBpsPerSide × 2` 로만 부과.
- 펀딩은 보유구간 내 정산 시각에만 부과(진입·청산 시점 중복 없음).
- 1H 기준 `costs.json` 의 `fundingBpsPerRoundTrip: 1` 은 **사용하지 않았다**(실측 펀딩으로 대체). 즉 선언 왕복 12 bps 중 펀딩 1 bps 는 실측으로 교체되었고, 표에는 그 사실을 명시했다.
