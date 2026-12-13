# ML 학습 v1 — 후보 순위 모델 (실주문과 분리)

이 문서는 2026-12-13 에 추가된 ML 코어의 **운영 규칙**이다.
목표는 "AI가 산다"가 아니라 **무엇을 후보로 올릴지 재현 가능하게 고르는 것**이다.

## 1. 파일 지도

| 파일 | 역할 |
| --- | --- |
| `api-server/src/research/ml-features.ts` | 확정 봉 → 13개 피처(수익률·변동성·RSI·MACD hist·ATR%·거래량 z·범위 위치·SMA 거리·기울기·몸통) + 전방 pre-surge 레이블 |
| `api-server/src/research/ml-model.ts` | 표준화 + 로지스틱 회귀(전량 배치, 무작위 없음 = 재현 가능), 모델 해시, 가중치 순위 |
| `api-server/src/research/ml-evaluate.ts` | AUC(동점 처리), precision@10, lift, logLoss, Brier, ECE |
| `api-server/src/research/ml-walkforward.ts` | 확장 윈도우 워크포워드 + embargo(레이블 지평만큼 비움) |
| `api-server/src/research/ml-registry.ts` | append-only JSONL + 승격 게이트(SHADOW_READY / REJECTED / INSUFFICIENT) |
| `api-server/src/research/ml-pipeline.ts` | 봉 → 피처 → 워크포워드 → 레코드 |
| `api-server/src/tools/ml-train.ts` + `api-server/scripts/ml-train.mjs` | 실제 시세 API에서 봉을 받아 학습 실행 |
| `api-server/src/routes/research-overview.ts` | `GET /api/research/ml/models` — 마지막 상태 읽기 전용 |

## 2. 게이트 (통과 기준)

```
표본 >= 500, 폴드 >= 3, pooled OOS AUC >= 0.55,
최악 폴드 AUC >= 0.50, 상위10 lift >= 1.2
```

- 표본·폴드가 모자라면 **INSUFFICIENT**(판정 불가)이며 REJECTED 가 아니다. 검증하지 못한 것을 탈락시켰다고 쓰지 않는다.
- 게이트를 통과해도 최대 등급은 `SHADOW_READY`(관찰용)다. **실주문은 별도 전략 승격**(모의 100건·14일·OOS·MDD)만 한다.
- AUC·lift 는 "무엇을 골랐는지"의 지표이지 수익률이 아니다. 수익·기대값은 비용표(`docs/research-loop/costs.json` sha256)와 실제 체결 증거가 있어야 한다.

## 3. 실행

```bash
cd /root/seungjae20260713/api-server
node scripts/ml-train.mjs --symbols KR:005930,KR:000660,US:AAPL --timeframes 1D,1H \
  --login-id <아이디> --login-pw <비밀번호>
# 결과: data/ml/ml-models.jsonl (append-only)
curl -s localhost:8080/api/research/ml/models -H "Authorization: Bearer <token>"
```

봉 데이터가 부족하거나 공급자가 실패하면 **학습하지 않고 사유를 요약에 남긴다**(합성·추정 금지).

## 4. 2026-12-13 실측 (실데이터)

| 대상 | 봉 | 표본 | 폴드 | pooled AUC | lift@10 | 판정 |
| --- | --- | --- | --- | --- | --- | --- |
| KR:005930 1D | 2447 | 1413 | 4 | 0.720 | 1.75 | SHADOW_READY |
| KR:000660 1D | 2447 | 1413 | 4 | 0.849 | 1.15 | REJECTED (LIFT_LOW) |
| KR:035420 1D | 2447 | 1413 | 4 | 0.737 | 1.88 | SHADOW_READY |
| US:AAPL 1D | 2514 | 1454 | 4 | 0.767 | 1.72 | SHADOW_READY |
| US:NVDA 1D | 2514 | 1454 | 4 | 0.879 | 1.96 | SHADOW_READY |
| BITGET:BTCUSDT 1H | 300 | 125 | 4 | 0.382 | 0.32 | INSUFFICIENT |
| UPBIT:KRW-BTC 1H/1D | — | — | — | — | — | 조회 실패(502) |

- 000660 은 AUC 가 높아도 lift 가 1.2 미만이라 떨어졌다. **AUC 하나로 통과시키지 않는 것**이 게이트의 목적이다.
- 코인은 봉 이력이 짧아(1D 90개, 1H 300개) 아직 판정 불가다. 이력이 쌓이기 전에는 승격 없음.

## 5. 다음 단계 (미구현)

1. 워크포워드 결과를 `formula-paper-strategy-registry` 의 **모의 후보 등록**에 연결(실주문 아님).
2. 부서 표준 스키마(종목|방향|점수|근거|신뢰도|데이터 시각)에 ML 점수를 한 열로 넣고, 공시 유상증자·전환사채는 veto 로 우선 차단.
3. 코인 봉 이력 백필(4-market minute archive) 후 재학습.
4. 피처 확장: 공시 이벤트 플래그, 거래대금 급증, 상대강도(시장 대비), 펀딩/오픈인터레스트.

## 4-1. 2026-12-13 2차 실측 (시간봉·분봉 확장)

| 대상 | 봉 | 표본 | 폴드 | pooled AUC | lift@10 | 판정 |
| --- | --- | --- | --- | --- | --- | --- |
| KR:005930 1H | 2906 | 1689 | 4 | 0.766 | 1.82 | SHADOW_READY |
| KR:035420 1H | 2906 | 1689 | 4 | 0.666 | 2.02 | SHADOW_READY |
| US:AAPL 1H | 3492 | 2040 | 4 | 0.506 | 1.99 | REJECTED |
| KR:005930 15m | 525 | 260 | 4 | 0.439 | 1.24 | INSUFFICIENT |
| KR:035420 15m | 525 | 260 | 4 | 0.593 | null | INSUFFICIENT |
| US:AAPL 15m | 536 | 267 | 4 | 0.621 | null | INSUFFICIENT |

- 같은 종목이라도 **시간봉은 통과, 분봉은 표본 부족**이다. 봉 이력이 3~5일치뿐인 15m 로 승격을 논하지 않는다.
- AAPL 1H 는 lift 가 높아도 AUC 0.506(무작위 수준)이라 탈락했다. 두 지표를 함께 보는 이유다.
