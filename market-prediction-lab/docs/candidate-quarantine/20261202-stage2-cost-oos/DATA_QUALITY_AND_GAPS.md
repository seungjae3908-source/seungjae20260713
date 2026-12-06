# 데이터 품질 및 누락 보고서

원본 suite: `docs/derivatives-suite-result.json` (verifiedAt 2026-12-01T11:49:33.342Z, suiteEndTime 2026-12-01T11:48:51.930Z)
재구성 검증: `rebuild-verification.json` (candle/funding SHA256 + split 전부 일치)

## 1. 데이터셋별 품질

| 항목 | BTC 15m | ETH 15m | BTC 1H | ETH 1H |
|---|---|---|---|---|
| 캔들 수 | 4,991 | 4,991 | 1,991 | 1,991 |
| 기간 | 2026-10-10T12:00Z ~ 2026-12-01T11:30Z | 동일 | 2026-09-09T12:00Z ~ 2026-12-01T10:00Z | 동일 |
| gap | 0 | 0 | 0 | 0 |
| 중복 봉 | 0 | 0 | 0 | 0 |
| 정규화 quality | clean | clean | clean | clean |
| 레코드(앵커) | 1,196 | 1,196 | 890 | 890 |
| TRAIN / VAL / TEST | 837 / 177 / 178 | 동일 | 623 / 127 / 128 | 동일 |
| purge (train→val / val→test) | 2 / 2 | 2 / 2 | 6 / 6 | 6 / 6 |
| funding records | 158 | 158 | 251 | 251 |
| funding coverage | 1.0 | 1.0 | 1.0 | 1.0 |
| openInterest coverage | **0** | **0** | **0** | **0** |
| longShort coverage | **0** | **0** | **0** | **0** |

## 2. 시계열 안전성 확인

| 확인 항목 | 결과 |
|---|---|
| 시간순 분할 유지 | O (train < validation < test, 앵커 타임스탬프 단조) |
| Purged split | O (경계에서 라벨 겹침 제거: 15m 2/2, 1H 6/6) |
| Purged K-Fold | **미적용** — 원본은 단일 70/15/15 split. Stage 2 는 test 구간을 4개 연속 fold 로 분해하되 **모델 고정** |
| embargo | **MISSING** — 원본 split 에 필드 없음 |
| 미래 데이터 참조 | 없음(OOS 재계산값이 원본 아티팩트와 1e-9 이내 일치 → 누출 없이 재현됨을 입증) |
| 미완성 봉 사용 | 없음 (anchor+1 … anchor+horizon 만 사용) |
| 거래 없는 구간 누락 | 없음 (무거래로 집계: 15m 277, 1H 231) |

## 3. 누락(MISSING) / 확인불가(UNAVAILABLE)

| 항목 | 상태 | 영향 |
|---|---|---|
| openInterestChange | MISSING (coverage 0) | 학습·추론 모두 0 대체, **가중치 0** 확인 → 손익 영향 없음 |
| longShortBias / longShortRatio | MISSING (coverage 0) | 0 / 1 대체, **가중치 0** 확인 → 손익 영향 없음 |
| 부분 체결·미체결 | UNAVAILABLE | "미체결 비율" 지표 산출 불가 → `UNAVAILABLE` 로 표기(0 으로 채우지 않음) |
| 호가 깊이·시장충격 | UNAVAILABLE | 슬리피지 2 bps 가정으로 대체(가정임을 명시) |
| 강제청산·펀딩 외 비용 | UNAVAILABLE | "기타 비용" 지표 `UNAVAILABLE` |
| 거래소 실제 청구 명세 | UNAVAILABLE | 수수료는 엔진 모델값(2.0/6.0)과 실체결 원장의 일치만 확인 |
| 15m 전용 비용 테이블 | MISSING | costs.json 에 crypto-futures-1h 항목만 존재 → 15m 에 1h 가정값 적용(가정 확장 명시) |

## 4. 편중·이상 징후

| 관찰 | 15m v2 | 1H v1 |
|---|---|---|
| 전반 / 후반 Net | +425.18 / −896.21 bps | +1,171.90 / −5,740.00 bps |
| 상위 20% 거래 Net | +1,625.13 bps | +2,057.14 bps |
| 거래 집중 fold | 4개 fold 모두 거래 발생 | fold 1 에 전 거래 집중(3 fold 거래 0) |
| LONG 거래 | 33 | **0** |
| 해석 | 후반 하락 레짐 의존 | 숏 단방향·단일 구간 의존 |

## 5. 검증 가능 범위

- **검증 가능**: 분류 지표(LogLoss/Brier/ECE/accuracy/F1), 방향성 손익(Gross), 수수료·슬리피지·펀딩 반영 Net, fold 분해, LONG/SHORT 분해, 무거래 비율.
- **검증 불가**: 실제 주문 체결률, 부분 체결, 호가 기반 슬리피지, 레버리지·증거금 청산, 거래소 청구서 대조.
- 따라서 "미체결 비율"과 "기타 확인된 비용"은 `UNAVAILABLE` 이며, 이 두 항목을 0으로 간주한 낙관적 해석은 하지 않았다.
