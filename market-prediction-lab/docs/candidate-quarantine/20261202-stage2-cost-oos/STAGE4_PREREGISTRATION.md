# Stage 4 — 사전 등록 (Pre-Registration)

- 등록 시각: 2026-12-02 08:54 KST (holdout 결과 확인 **이전**)
- 대상: **crypto-futures-15m 단독**. 1H는 미접촉(`research_hold` 유지).
- 성격: 연구 전용. 승격·운영 반영·실계좌 없음. `executionAuthority=NONE`, `liveTrading=false`.
- 이 문서의 SHA256은 `stage4-frozen-spec.json` 생성 시 함께 기록되며, **holdout 평가 코드는 이 문서 해시가 존재하는 경우에만 실행**된다.

---

## 0. 중대한 고지 — holdout 재사용(오염) 사실

Stage 2·3에서 **기존 test 구간(마지막 15%, 178 앵커)을 이미 진단에 사용**했다(비용 반영 Net EV, MFE/MAE, 레짐 분해). 따라서:

- 이 구간은 **진정한 virgin holdout이 아니다**. Stage 4의 holdout 결과는 **확증(confirmatory)이 아니라 준확증(semi-confirmatory)** 이다.
- 가설 자체(C: RANGE 제외)가 Stage 3의 holdout 진단에서 착안되었다는 점을 명시한다.
- 파라미터(임계값)는 **전부 train+validation에서만** 선택한다(holdout 미사용).
- 새 데이터(2026-12-01 11:48Z 이후)는 15m 기준 약 48봉(앵커 12개)에 불과해 15% holdout(178 앵커)을 대체할 수 없다 → 임의 분할하지 않고 사유를 보고한다.
- 따라서 최종 판정은 "사전 등록 규칙에 따른 기계적 판정"이며, 확증적 결론은 **신규 기간 데이터 확보 후 재검증**이 필요하다.

---

## 1. 데이터 범위와 해시

| 항목 | 값 |
|---|---|
| 소스 | Bitget 공개 캔들/펀딩 (계정·주문 API 미사용) |
| suite 기준시각 | `suiteEndTime = 2026-12-01T11:48:51.930Z` |
| BTCUSDT 15m | 4,991봉, 2026-10-10T12:00Z ~ 2026-12-01T11:30Z, gap 0 |
| ETHUSDT 15m | 4,991봉, 동일 구간, gap 0 |
| 레코드(앵커) | 각 1,196 (15m, lookback 200, horizon 8, stride 4) |
| candleSha256 (BTC) | `e61c339ff130…` (Stage 2 `rebuild-verification.json` 에 전문) |
| candleSha256 (ETH) | `134baf78e153…` (동일) |
| fundingSha256 | `c006872ba5cf…` / `6abb9c60d66d…` |
| 검증 | Stage 2·3에서 **4/4 MATCH** 확인. Stage 4 실행 시 재확인 |

## 2. 피처 정의 및 계산 시점

- 기존 모델 아티팩트의 피처를 **그대로** 사용한다(재학습 없음). 25피처(af* 10개 포함), `AF_PLAN digest 16b648dfd829`.
- 신규 컨텍스트 피처는 **앵커 봉 종가 시점까지의 데이터만** 사용한다(룩어헤드 없음).
  - `ema20/50/100` : EMA, 종가 기준
  - `atrPct` : Wilder ATR(14) / 종가 × 100
  - `atrPercentile` : 직전 200봉의 atrPct 분포 내 백분위
  - `volumeRatio` : 당봉 거래량 / 직전 20봉 평균
  - `emaDistanceAtr` : (종가 − EMA20) / ATR
  - `slope20` : (EMA20[t] − EMA20[t−20]) / EMA20[t−20]
- 계산 시점: 모두 **앵커 봉 마감 후**. 미완성 봉 사용 금지.

## 3. 진입 시점과 체결 가격

- 신호: 앵커 봉 종가에서 확률 계산 → **다음 봉 시가(anchor+1 open)** 에 진입.
  (Stage 2의 "앵커 종가 진입"은 실행 불가능하므로 폐기. **모든 실험군 동일 적용**.)
- 시가가 손절/목표를 이미 관통한 경우(갭) → 해당 봉 시가에서 체결(불리한 쪽).
- 부분 체결·미체결: 원본에 호가/체결 데이터가 없어 **UNAVAILABLE**. 전량 체결 가정이며 보고서에 명시한다.
- 동시 보유: **1포지션**. 포지션 보유 중 새 신호는 **건너뛴다**(스킵 건수 기록).
- 재진입: 청산 후 다음 앵커 신호에서만 재진입(추격 재진입 없음).

## 4. LONG / SHORT 진입 조건

| 실험군 | 조건 |
|---|---|
| A 기준선 | 확률 argmax = bullish → LONG, bearish → SHORT, neutral → 무거래 |
| C 계열 | 위 조건 **AND** C 모드(아래 §6) 통과 |

## 5. 레짐 분류 기준 (앵커 시점 고정)

```
alignedUp   = ema20 > ema50 > ema100 AND slope20 > 0   → UP
alignedDown = ema20 < ema50 < ema100 AND slope20 < 0   → DOWN
그 외                                                  → RANGE
```
- Stage 3에서 사용한 정의를 **변경 없이** 사용한다(사후 재정의 금지).

## 6. 청산 규칙 / 목표·손절 / C·E 조건

### 6.1 F (청산)
- `tpPct = clamp(atrPct × tpAtrMult, 0.25, 3.0)` [%]
- `slPct = clamp(atrPct × slAtrMult, 1.0, 8.0)` [%]
- **봉 내부에서 목표와 손절이 모두 닿으면 손절 우선(보수적)**.
- 시간 손절: 앵커 + 8봉 종가(= horizon)에서 잔여 청산.
- 목표·손절 미도달 시 시간 손절가로 청산.
- 재진입: §3 규칙.

### 6.2 C (레짐·방향) — 후보 모드 3종
| 모드 | 정의 |
|---|---|
| `off` | 필터 없음 |
| `noRange` | `regime != RANGE` 일 때만 진입 |
| `sideMatch` | LONG은 `regime == UP`, SHORT는 `regime == DOWN` 일 때만 |

### 6.3 E (비용 인식 필터)
- `expectedMoveBps = atrPct × 100 × moveMult`
- `costFloorBps = 16` (실측 taker 왕복 12 + 슬리피지 4 = 보수 기준, **모든 시나리오 공통 고정**)
- 진입 조건: `expectedMoveBps ≥ costFactor × costFloorBps`
- `moveMult ∈ {0.5, 1.0}`, `costFactor ∈ {1.0, 1.5, 2.0}`

## 7. 거래비용 산정

| 시나리오 | 수수료(편도) | 슬리피지(편도) | 왕복 합 | 근거 등급 |
|---|---|---|---|---|
| `maker` | 2.0 bps | 2.0 bps | **8 bps** | MEASURED fee(198건) + ASSUMED slip |
| `taker` | 6.0 bps | 2.0 bps | **16 bps** | MEASURED fee(19건) + ASSUMED slip |
| `conservative` | 6.0 bps | 3.0 bps | **18 bps** | MEASURED fee + **스트레스 슬리피지(가정)** |

- 펀딩: 보유구간 `(entryTs, exitTs]` 내 **실측 정산**만 합산(LONG 지불 / SHORT 수취).
- 청산·강제종료 비용, 부분체결 비용: **UNAVAILABLE**(0으로 채우지 않음).
- **주 판정 시나리오 = `conservative`(18 bps)**. 나머지는 민감도.

## 8. 임계값·파라미터와 선택 절차 (validation 전용)

| 파라미터 | 탐색 범위 |
|---|---|
| `tpAtrMult` | 0.5, 0.75, 1.0, 1.5 |
| `slAtrMult` | 1.5, 2.5 |
| `C mode` | off, noRange, sideMatch |
| `moveMult` | 0.5, 1.0 |
| `costFactor` | 1.0, 1.5, 2.0 |

선택 규칙(순서 고정, validation 구간 `conservative` 비용 기준):
1. **F 단독**: `(tpAtrMult, slAtrMult)` 조합 중 validation Net EV 최대. 제약: validation 유효거래 ≥ 20.
2. **C 단독**: C 모드 중 validation Net EV 최대. 제약 ≥ 20.
3. **E 단독**: `(moveMult, costFactor)` 중 Net EV 최대. 제약 ≥ 15.
4. **F+C**: 1·2의 선택값 고정.
5. **F+C+E**: 1·2·3의 선택값 고정.
- 동률 시 ① 거래 수 많은 쪽 ② 파라미터 사전 순서(작은 값) 우선.
- **holdout 데이터는 어떤 선택에도 사용하지 않는다.**

## 9. Train / Validation / Holdout

| 구간 | 앵커 | 근거 |
|---|---|---|
| Train | 837 | 기존 suite split 그대로 |
| Validation | 177 | 기존 suite split 그대로 (임계값 선택 전용) |
| **Holdout** | **178 (14.9%)** | 기존 suite split 그대로, **1회만 개봉** |
| purge | 2 / 2 | 기존 split 유지 |
| **embargo** | **+8봉(=horizon) 추가** | validation 종료 후 8봉은 holdout 에서 제외 |

- 데이터 범위가 15% holdout 규격을 충족하므로 임의 재분할하지 않는다(§0 오염 고지 별도).
- embargo 적용 후 holdout 앵커 수를 보고서에 기록한다.

## 10. 제외 조건 및 결측 처리

| 조건 | 처리 |
|---|---|
| `atrPct` 결측 | 진입 불가 → 무거래(MISSING) |
| 레짐 계산에 필요한 EMA100 미확보 | 무거래 |
| 펀딩 정산이 구간 내 없음 | 펀딩 0 (관측된 사실, 결측 아님) |
| openInterest/longShort | 모델 가중치 0 → 영향 없음(MISSING 기록) |
| 부분체결/호가깊이/강제청산 | UNAVAILABLE |
| 1포지션 보유 중 신호 | 스킵(건수 기록) |

## 11. 최종 합격 조건 (모두 충족)

1. `conservative` 시나리오 Net EV > 0
2. Net EV 95% CI 하한 > 0
3. 4개 fold 중 ≥ 3개 fold Net EV > 0
4. 유효 거래 ≥ 60
5. 집중도: 상위 20% 거래의 이익 기여 ≤ 전체 이익의 60%, 그리고 단일 fold 이익 비중 ≤ 50%
6. 3개 비용 시나리오 모두에서 Net EV > 0
7. 기준선(A) 대비 Net EV 개선
8. 데이터·체결 검증 통과(SHA 일치, 룩어헤드 0, 미완성봉 0)

하나라도 미충족 → **승격 없음**. 표본 부족은 `INSUFFICIENT_SAMPLE`로 별도 표기하며 성공으로 전환하지 않는다.

## 12. 판정 enum

`IMPROVED` (조건 1~8 전부) / `NOT_IMPROVED` (Net EV > 0 이나 조건 미충족) / `NEGATIVE_NET_EV` (Net EV ≤ 0) / `INSUFFICIENT_SAMPLE` (거래 < 60 또는 fold 판단 불가) / `UNVERIFIABLE` (데이터·비용 근거 결여).

---

### 변경 금지 서약

이 문서는 holdout 개봉 전에 고정된다. 개봉 후 파라미터·규칙·판정 기준을 수정하지 않는다(수정 시 새로운 holdout 기간 필요).
