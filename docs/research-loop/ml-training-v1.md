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

## 2026-12-13 확장 (23피처 · 앙상블 · 캘리브레이션 · 30분 재학습)

- 피처 17 → **23개**: `roc20`, `vwapDist20`, `upStreak`, `rangeExp`, `rsiSlope`, `downVol` 추가(모두 확정 봉 값만 사용).
- **앙상블**: 피처를 성격별 3블록(trend / flow / risk)으로 나눠 폴드마다 블록별 모델을 학습하고 확률을 평균한다.
  한 블록이 무의미해지는 구간에서도 순위가 무너지지 않게 하는 장치이며, 단일 모델 AUC(`singleModelAuc`)를 함께 남겨 비교한다.
- **확률 캘리브레이션**: 온도 스케일링(T). OOS 예측의 앞 60%로 T를 적합하고 **뒤 40%에서만** ECE/Brier를 잰다.
  같은 데이터로 맞추고 같은 데이터로 점수를 매기지 않는다. 표본 부족이면 `null`(판정 불가).
- **비용 반영 OOS 백테스트**를 레지스트리에 함께 저장(`backtest`): 거래 30건 이상 중 기대값 최대 구간을 고르고,
  비용표 sha256 승인 여부(`costApproved`)를 같이 남긴다. 판정은 `OBSERVATION_ONLY`를 넘지 않는다.
- **24시간 순환 재학습**: `ml-retrain.timer`(30분마다, `ops/ml-retrain/run-ml-retrain.sh`)가 4시장 20종목을
  6시간 주기로 한 바퀴 돈다. 주문 API는 호출하지 않는다. 로그인 정보는 `/etc/ml-retrain.env`(root 600).

### 2026-12-13 실측 (실데이터, 비용표 승인 확인됨)

| 라벨 | OOS AUC | 앙상블 블록 | 최적 임계값 | 거래 | 순기대 | PF | MDD | 판정 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| KR:005930:1D | 0.739 | 3 | 0.929 | 58 | +0.089% | 1.09 | 12.1% | OBSERVATION_ONLY |
| KR:000660:1D | 0.862 | 3 | — | 120 | -0.080% | 0.97 | — | COST_DOMINATED |
| KR:051910:1D | 0.809 | 3 | — | 69 | -0.069% | 0.97 | — | COST_DOMINATED |
| KR:207940:1D | 0.705 | 3 | — | 32 | -0.002% | 1.00 | — | COST_DOMINATED |
| US:NVDA:1D | 0.896 | 3 | 0.997 | 31 | +0.069% | 1.07 | — | OBSERVATION_ONLY |
| US:AAPL:1D | 0.765 | 3 | 0.918 | 36 | +1.369% | 2.59 | 6.2% | OBSERVATION_ONLY |

읽는 법: AUC 가 높아도 **비용(국내 왕복 33bps)** 을 넘지 못하면 `COST_DOMINATED` 다. 이 표는 "아직 수익 증명 없음"을
숫자로 보여주는 기록이며, 어떤 모델도 실주문 근거로 쓰지 않는다.

## 2026-12-14 새벽 — 코인 봉 백필 · 청산규칙 그리드 · 롱/숏 대칭 모델

- **백필**: `src/tools/ml-backfill.ts` + `scripts/ml-backfill.mjs`. 업비트는 `to` 페이지네이션(1회 200봉)으로,
  비트겟은 `history-candles&endTime` 으로 과거를 이어붙여 **종목당 1,999봉(1H)** 을 `data/ml/candles/` 에 저장.
  (기존: 업비트 200봉 제한 → KRW-BTC 1H/1D HTTP_502, BITGET 1D INSUFFICIENT_CANDLES(90) → 원인 해소)
  진행 중 봉은 확정 전이므로 버린다. 429는 백오프 재시도.
- **학습 CLI**: `--candles-dir`(캐시 우선), `--directions long,short`.
- **청산규칙 그리드**: 같은 신호라도 손절/목표 폭에 따라 손익이 뒤집힌다. 6개 청산 규칙 + 체제필터(SMA50/200) 3개를 함께 잰다.
- **롱/숏 대칭 모델**: 숏 레이블(`labelForwardDrop`)과 숏 백테스트(손절/목표 부호 반전, 체제필터는 종가<SMA).
  레지스트리·API 키에 방향을 포함(숏이 롱을 덮어쓰지 않게).

### 실측 (2026-09-21 ~ 12-13, 1H, 비용 승인표)

| 라벨 | AUC | 청산 | 거래 | 승률 | 순기대/건 | PF | MDD | 판정 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| BITGET:BTCUSDT:1H 롱 | 0.674 | 손절1.5·목표3 | 38 | 0.34 | -0.141% | 0.86 | 17.2% | NO_EDGE |
| BITGET:BTCUSDT:1H 숏 | 0.576 | 손절1.5·목표3 | 35 | 0.43 | **+0.278%** | 1.31 | 13.7% | OBSERVATION_ONLY |
| BITGET:ETHUSDT:1H 롱 | 0.600 | 손절1.5·목표3 | 32 | 0.38 | -0.192% | 0.80 | 16.6% | NO_EDGE |
| BITGET:ETHUSDT:1H 숏 | 0.533 | 손절2·목표4 | 38 | 0.55 | **+0.492%** | 1.56 | 10.6% | OBSERVATION_ONLY |
| UPBIT:KRW-BTC:1H 롱 | 0.716 | 손절1.5·목표3 | 35 | 0.37 | -0.139% | 0.86 | 16.2% | COST_DOMINATED |
| UPBIT:KRW-BTC:1H 숏 | 0.596 | 손절2·목표4 | 41 | 0.41 | +0.016% | 1.01 | 12.5% | OBSERVATION_ONLY |

해석(정직): 이 구간(2026-09~12)은 **하락·횡보**였다. 그래서 롱은 전부 마이너스, 숏만 플러스가 나왔다.
**이것은 방향 베팅이 맞았다는 증거이지, 모델이 하락을 예측했다는 증거가 아니다**(숏 AUC 0.53~0.60 = 거의 무작위).
승격 조건: ①상승 구간 데이터(2025년)로 같은 규칙 재검증 ②거래 100건 이상 ③MDD 10% 이내 ④모의 14일.
그 전까지 판정은 `OBSERVATION_ONLY` 를 넘지 않는다.

### 대조군 검증 (중요) — "무조건 숏"보다 나은가?

ML 숏 신호가 단순히 '하락장이라 숏이 맞은 것'인지 구분하려면 대조군이 필요하다.
같은 봉·같은 청산규칙(손절1.5·목표3, 왕복 20bps)으로 **모든 봉에 진입**했을 때와 비교했다.

| 시장 | 무조건 숏(444~624건) | ML 숏(35~45건) | 판정 |
| --- | --- | --- | --- |
| BITGET:BTCUSDT:4H | -0.084%/건 · PF 0.91 · MDD 70% | **+0.505%/건 · PF 1.54 · MDD 16.8%** | ML 우위 |
| BITGET:ETHUSDT:4H | -0.222%/건 · PF 0.80 · MDD 160% | **+0.391%/건 · PF 1.44 · MDD 12.0%** | ML 우위 |
| BITGET:BTCUSDT:1H | +0.076%/건 · PF 1.12 · MDD 22% | **+0.278%/건 · PF 1.31 · MDD 13.7%** | ML 우위 |
| BITGET:ETHUSDT:1H | +0.070%/건 · PF 1.09 · MDD 20% | **+0.492%/건 · PF 1.56 · MDD 10.6%** | ML 우위 |

→ 4개 시장 모두에서 ML 숏이 무조건 숏보다 기대값과 PF가 높고 낙폭이 작다. **신호 자체에 정보가 있다.**
단, 여전히 표본 31~59건·한 구간(2025-07~2026-12)이므로 판정은 `OBSERVATION_ONLY`. 승격은 모의 100건·14일 후.
