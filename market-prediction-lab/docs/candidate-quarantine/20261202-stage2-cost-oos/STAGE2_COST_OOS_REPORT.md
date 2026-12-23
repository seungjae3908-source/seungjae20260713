# Stage 2 — Crypto Futures 15m / 1H 거래비용 반영 OOS 검증 보고서

- 작성 시각: 2026-12-02 (KST)
- 범위: **연구·검증 전용**. 모델 승격·활성화·배포·main 병합 없음. `executionAuthority=NONE`, `liveTrading=false` 유지.
- 검증 기준 suite 시점: `suiteEndTime = 2026-12-01T11:48:51.930Z` (원본 `docs/derivatives-suite-result.json`)
- 산출물 위치(후보 격리): `market-prediction-lab/docs/candidate-quarantine/20261202-stage2-cost-oos/`
- 원본 아티팩트는 **읽기만** 했다(수정·덮어쓰기 없음).

---

## 0. 최종 판정 요약

| 대상 | 판정 | 근거 한 줄 |
|---|---|---|
| **crypto-futures-15m** (shadow_candidate_v2) | **NEGATIVE_NET_EV** | 기준선(v1) 대비 비용 반영 OOS에서 개선(-14.56 → -5.96 bps/거래)이나, 3개 비용 시나리오 모두 순기대수익 음수 |
| **crypto-futures-1h** (현재 기준선 v1) | **NEGATIVE_NET_EV** | 95% CI 전체가 음수(-363 ~ -34 bps/거래). 23거래·전량 SHORT |
| (참고) crypto-futures-1h 후보 v2 | NEGATIVE_NET_EV + NOT_IMPROVED | 기준선보다 더 악화(-198.61 → -245.10 bps/거래), ML 지표도 소폭 악화 |

---

## 1. 재현성·무결성 증명 (먼저 확인한 것)

원본 suite 가 쓴 것과 **동일한 코드 경로**로 데이터를 다시 수집·정규화·피처생성·분할했다(공개 캔들/펀딩 엔드포인트만 사용, 계정·주문 API 미사용).

| 데이터셋 | 캔들 수 | candleSha256 | fundingSha256 | split | 판정 |
|---|---|---|---|---|---|
| btcusdt-futures-15m-52d | 4,991 | **MATCH** | **MATCH** | **MATCH** | 재현 |
| ethusdt-futures-15m-52d | 4,991 | **MATCH** | **MATCH** | **MATCH** | 재현 |
| btcusdt-futures-1h-83d | 1,991 | **MATCH** | **MATCH** | **MATCH** | 재현 |
| ethusdt-futures-1h-83d | 1,991 | **MATCH** | **MATCH** | **MATCH** | 재현 |

추가로 원본 아티팩트의 `v1Test` / `v2Test` 를 같은 테스트 구간에서 **재계산해 전 항목 일치**(LogLoss·Brier·ECE·accuracy·macroF1, 오차 < 1e-9)를 확인했다.

| 그룹 | 테스트 표본 | v1 재계산 일치 | v2 재계산 일치 |
|---|---|---|---|
| crypto-futures-15m | 356 (=178×2) | 일치 | 일치 |
| crypto-futures-1h | 256 (=128×2) | 일치 | 일치 |

→ 따라서 아래 손익 수치는 **원본과 동일한 데이터·동일 구간·동일 모델 가중치**에서 나온 값이다(재구성 신뢰 가능).

---

## 2. 검증 대상 확정

| 항목 | crypto-futures-15m | crypto-futures-1h |
|---|---|---|
| 데이터 | BTCUSDT/ETHUSDT 15m, 2026-10-10T12:00Z ~ 2026-12-01T11:30Z (4,991봉, gap 0) | BTCUSDT/ETHUSDT 1h, 2026-09-09T12:00Z ~ 2026-12-01T10:00Z (1,991봉, gap 0) |
| 데이터셋 id | btcusdt/ethusdt-futures-15m-52d | btcusdt/ethusdt-futures-1h-83d |
| 레코드(앵커) | 1,196 | 890 |
| TRAIN / VAL / **TEST(OOS)** | 837 / 177 / **178** | 623 / 127 / **128** |
| purge (train→val / val→test) | 2 / 2 | 6 / 6 |
| OOS 구간 | 2026-11-23T23:45Z ~ 2026-12-01T09:45Z | 2026-11-20T07:00Z ~ 2026-12-01T10:00Z |
| horizon | 8봉(2시간) | 12봉(12시간) |
| **평가 모델(후보)** | `tiny-softmax-crypto-futures-15m-funding-v2-calibrated` temp 0.5, 25피처, SHA `53d61e8d8838…` | `tiny-softmax-crypto-futures-1h-funding-v2-calibrated` temp 1.5, 25피처, SHA `971884e0675c…` |
| **기준선** | `tiny-softmax-crypto-futures-15m-v1-calibrated` temp 0.65, 15피처, SHA `71fd449613ff…` | `tiny-softmax-crypto-futures-1h-v1-calibrated` temp 3, 15피처, SHA `f0bd368d7119…` |
| 피처 버전 | `AF_PLAN digest 16b648dfd829` (af* 10개 포함, 25개) | 동일 |
| 추론 계약 | `deployed-rule-model-65-35` (rule 65% + model 35%) | 동일 |

- 15m/1H 결과는 **합산·대체하지 않았다**. 표와 판정을 시간봉별로 분리했다.
- 미확인 항목은 값을 만들지 않고 `MISSING`/`UNAVAILABLE`로 남겼다(§6).

---

## 3. 비용 근거 (요약)

상세: `COST_BASIS.md`

| 항목 | 값 | 등급 | 출처 |
|---|---|---|---|
| Maker 수수료 | 2.0 bps/체결 | **MEASURED** | BTC Grid Paper Forward 실체결 198건 전부 2.000bps (`btc-grid-3regime/paper-forward/data/fills.jsonl` sha256 `c23e9692…`) |
| Taker 수수료 | 6.0 bps/체결 | **MEASURED** | 동일 원장 19건 전부 6.000bps |
| 슬리피지 | 2.0 bps/체결(가정) | **ASSUMED** | 동일 원장 `slippageSource=ESTIMATED` |
| 선언 비용 테이블 | 왕복 12 bps (fee 4.5 + slip 1.5 per side + funding 1) | **ASSUMED** | `docs/research-loop/costs.json` cost-model-v1, `"OBSERVATION ONLY … NOT a promotion gate"` |
| 펀딩 | 8시간 정산 실측 158건(15m)/251건(1H), 정산시각 00/08/16 UTC | **MEASURED(ACTUAL)** | 데이터셋 `funding-history.json`, 보유구간 내 정산만 합산 |
| 부분체결·미체결·호가깊이 | — | **UNAVAILABLE** | 원본에 주문장/체결 로그 없음 |
| 청산·강제종료 비용 | — | **UNAVAILABLE** | 원본 근거 없음 |
| embargo | — | **MISSING** | suite split 에 embargo 필드 없음(purge만 존재) |

비용은 **진입·청산 각 1회씩만** 부과했다(중복 차감 없음). 펀딩은 보유구간 `(entry, exit]` 내 실제 정산만 합산했다.

---

## 4. 검증 방법 (계산식)

1. **신호 규칙(문서화된 분석 가정)**: 추론 계약 `deployed-rule-model-65-35` 확률의 argmax 사용.
   `bullish → LONG`, `bearish → SHORT`, `neutral → 무거래`. (`cost-model.js` 의 confusion-matrix 열 해석과 동일)
   ※ 원본 아티팩트에는 "거래 규칙"이 정의되어 있지 않으므로 이 규칙은 **분석 가정**이며, 3개 비용 시나리오 모두에서 결론이 동일해 결론 민감도는 낮다.
2. **Gross PnL(bps)** = `label.return × 1e4 × (+1 LONG / −1 SHORT)` (anchor 종가 → horizon 종가, 미래참조 없음)
3. **수수료** = `feeBpsPerSide × 2` / **슬리피지** = `slipBpsPerSide × 2`
4. **펀딩(bps)** = Σ(보유구간 정산 rate × 1e4) × (+1 LONG 지불 / −1 SHORT 수취)
5. **Net PnL(bps)** = Gross − 수수료 − 슬리피지 − 펀딩
6. **Net EV/거래** = Σ Net / 거래수, **승률** = Net>0 비율, **PF** = Σ이익 / |Σ손실|, **MDD** = 누적 Net 곡선 최대낙폭
7. 금액 환산은 명목 1,000 USDT 당 USDT(= bps/10)로 병기. 레버리지는 손익·비용·펀딩을 **선형 배수**로 확대하므로 bps 결론은 동일(레버리지 적용값은 별도 표기하지 않음).
8. OOS fold: test 구간을 4개 연속 fold 로 분해, **모델 고정(재학습 없음)**, fold 경계를 넘는 라벨은 purge.

---

## 5. 결과

### 5.1 crypto-futures-15m (테스트 앵커 356)

라벨 분포: bullish 132 / neutral 90 / bearish 134.
신호: v1 LONG 23·SHORT 34·무거래 299(84.0%) / v2 LONG 33·SHORT 46·무거래 277(77.8%).

**필수 15개 지표 (pooled, 2심볼 합)**

| # | 지표 | v1 기준선 (가정비용) | **v2 후보 (가정비용)** | v2 (실측 maker) | v2 (실측 taker) |
|---|---|---|---|---|---|
| 1 | Gross PnL | -148.99 bps | **+476.32 bps** | +476.32 | +476.32 |
| 2 | 수수료 총액 | 513.00 bps | **711.00 bps** | 316.00 | 948.00 |
| 3 | 슬리피지 총액 | 171.00 bps | **237.00 bps** | 316.00 | 316.00 |
| 4 | 펀딩비 총액 | -3.13 bps (수취) | **-0.65 bps (수취)** | -0.65 | -0.65 |
| 5 | 기타 비용 | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE |
| 6 | Net PnL | -829.86 bps | **-471.03 bps** | -155.03 | -787.03 |
| 7 | **Net EV/거래** | **-14.56 bps** | **-5.96 bps** | -1.96 | -9.96 |
| 8 | 승률 | 0.4737 | **0.4683** | 0.4937 | 0.4557 |
| 9 | Profit Factor | 0.6322 | **0.8213** | — | — |
| 10 | MDD (최악 dataset) | -961.99 bps | **-658.61 bps** | -545.25 | -782.61 |
| 11 | 거래 수 / 미체결 비율 | 57 / UNAVAILABLE | **79 / UNAVAILABLE** (무거래 77.8%) | 79 | 79 |
| 12 | LONG / SHORT 성과 | L23 / S34 | **L33 / S46** | 동일 | 동일 |
| 13 | Fold별 OOS | 0/4,0/4 양(+) | **BTC 3/4, ETH 2/4** | — | — |
| 14 | LogLoss / Brier / ECE | 1.1357 / 0.6919 / 0.1274 | **1.1287 / 0.6874 / 0.1143** | 동일 | 동일 |
| 15 | 누락률·검증범위 | funding 100%, OI/LS 0% | **동일** | 동일 | 동일 |

**핵심 해석**
- 후보(v2)는 ML 지표와 Gross PnL 모두 기준선보다 **개선**(Gross -149 → +476 bps).
- 그러나 79거래에 비용 948 bps(=12 bps/거래)가 붙어 **Net 이 음수**로 뒤집힌다. 손익분기 Gross 는 12 bps/거래인데 실제 Gross 는 6.03 bps/거래.
- 실측 maker(8 bps RT)에서도 -1.96 bps/거래로 여전히 음수, 낙관적 가정에서만 손익분기 근처(0 근처)다.
- 95% CI(가정비용): v2 **[-23.79, +11.86] bps/거래** → 0을 포함. **점추정은 음수이나 통계적 유의성은 미확보**.
- Fold 재현성: BTC [+29.69, +9.47, +4.13, -29.14], ETH [+13.81, -21.74, +10.11, -25.42]. **양(+) fold 재현 실패**(2~3/4).
- 편중: 후보 순손익은 전반 +425 bps / 후반 **-896 bps**. 상위 20% 거래가 +1,625 bps → **소수 거래 의존**.
- 결론: **NEGATIVE_NET_EV**. (기준선 대비 개선은 사실이나 순기대수익이 음수 → 승격 요건 미충족)

### 5.2 crypto-futures-1h (테스트 앵커 256)

라벨 분포: bullish 107 / neutral 39 / bearish 110.
신호: v1 LONG **0**·SHORT 23·무거래 233(91.0%) / v2 LONG 3·SHORT 22·무거래 231(90.2%).

| # | 지표 | v1 기준선 (가정비용) | v2 후보 (가정비용) | v1 (실측 maker) | v2 (실측 taker) |
|---|---|---|---|---|---|
| 1 | Gross PnL | -4,284.87 bps | -5,816.99 bps | -4,284.87 | -5,816.99 |
| 2 | 수수료 총액 | 207.00 bps | 225.00 bps | 92.00 | 300.00 |
| 3 | 슬리피지 총액 | 69.00 bps | 75.00 bps | 92.00 | 100.00 |
| 4 | 펀딩비 총액 | +7.23 bps (수취) | +10.47 bps (수취) | +7.23 | +10.47 |
| 5 | 기타 비용 | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE |
| 6 | Net PnL | -4,568.10 bps | -6,127.46 bps | -4,476.10 | -6,227.46 |
| 7 | **Net EV/거래** | **-198.61 bps** | **-245.10 bps** | -194.61 | -249.10 |
| 8 | 승률 | 0.3044 | 0.2400 | 0.3044 | 0.2400 |
| 9 | Profit Factor | 0.3265 | 0.2589 | — | — |
| 10 | MDD (최악 dataset) | -3,907.05 bps | -5,392.81 bps | -3,867.05 | -5,444.81 |
| 11 | 거래 수 / 미체결 비율 | 23 / UNAVAILABLE | 25 / UNAVAILABLE (무거래 90.2%) | 23 | 25 |
| 12 | LONG / SHORT 성과 | L0 / S23 | L3 / S22 | 동일 | 동일 |
| 13 | Fold별 OOS | 1/4 fold에 전 거래 집중(3 fold 거래 0) → **INSUFFICIENT_SAMPLE** | 2/4 fold 사용, 전부 음수 | — | — |
| 14 | LogLoss / Brier / ECE | 1.2303 / 0.7494 / 0.2473 | 1.2285 / 0.7490 / 0.2505 | 동일 | 동일 |
| 15 | 누락률·검증범위 | funding 100%, OI/LS 0% | 동일 | 동일 | 동일 |

**핵심 해석**
- 기준선(v1)은 256 앵커 중 23건만 거래(91% 무거래)하며 **전량 SHORT**. Gross -4,285 bps → Net -4,568 bps.
- 95% CI(가정비용): v1 **[-362.97, -34.26]**, v2 **[-399.01, -91.19] bps/거래** → **둘 다 0을 배제하고 음수**.
- 비용(12 bps/RT)은 손실의 5% 미만. **비용이 아니라 방향성 자체가 음(−)** 이다.
- 후보(v2)는 ECE 0.2473 → 0.2505 로 **악화**, accuracy 0.1797 → 0.1758, macroF1 0.1307 → 0.1266 로 **악화**. Net 도 더 나빠짐 → **NOT_IMPROVED**.
- Fold: v1 은 4개 fold 중 3개에서 거래 0 → fold 재현성 판단 불가(**INSUFFICIENT_SAMPLE**). 판정은 Net EV 부호로만 내린다.
- 결론: **기준선 NEGATIVE_NET_EV**, 후보 **NEGATIVE_NET_EV / NOT_IMPROVED**.

---

## 6. 데이터 품질·누락 (상세: `DATA_QUALITY_AND_GAPS.md`)

| 항목 | 15m | 1H |
|---|---|---|
| 캔들 gap | 0 | 0 |
| 중복 봉 | 0 | 0 |
| 정규화 quality | clean | clean |
| funding coverage | 1.0 (158건 ACTUAL) | 1.0 (251건 ACTUAL) |
| openInterest coverage | **0 (MISSING)** | **0 (MISSING)** |
| longShort coverage | **0 (MISSING)** | **0 (MISSING)** |
| 부분체결/미체결/호가깊이 | **UNAVAILABLE** | **UNAVAILABLE** |
| embargo | **MISSING** | **MISSING** |

- `openInterestChange`, `longShortBias` 피처는 학습 시에도 0/1 대체였고 **가중치가 0**임을 아티팩트에서 확인했다(정보 손실 없음).
- 미완성 봉 미사용: horizon 은 `anchorIndex+1 … anchorIndex+horizon` 만 사용, 마지막 봉은 라벨 완결분만 채택.
- 거래가 없었던 구간은 삭제하지 않고 무거래로 집계했다(15m 277건, 1H 231건).

---

## 7. 미해결 문제

1. **거래 규칙 미정의**: 원본 아티팩트에 실행 임계값이 없어 argmax 규칙을 가정했다. 임계값을 바꾸면 거래 수·Net EV 가 달라진다(다만 3개 비용 시나리오 모두 음수라 결론 방향은 유지).
2. **15m 통계적 유의성 미확보**: 79거래, CI 가 0을 포함. 표본을 늘리지 않고 "개선"을 확정할 수 없다.
3. **1H fold 표본 부족**: 3/4 fold 거래 0 → OOS 재현성 검증 불가.
4. **비용 실측 범위 한계**: maker/taker 수수료는 BTC Grid 실체결(동일 거래소·상품)에서 가져왔으나, 슬리피지 2 bps 는 여전히 가정값이고 부분체결·호가깊이는 원본에 없다.
5. **레버리지·포지션 규모 미적용**: bps(명목 기준)로만 평가. costs.json 의 typical 3 / max 10 배를 적용하면 비용·손익이 선형 확대되어 음수 결론이 강화된다.
6. **15m 후보의 기간 편중**: 후반부 -896 bps, 상위 20% 거래 의존 → 단일 레짐(11월 하락장) 의존 가능성.
7. `research-center-status.json` 에 15m 시장 키가 없어(원본 한계) 대시보드에는 여전히 15m 행이 MISSING 으로 표시된다 — 원본 재생성은 별도 승인 필요.

---

## 8. 보호 대상 무결성 (작업 전/후 동일)

| 보호 대상 | 작업 전 | 작업 후 |
|---|---|---|
| `research-center-artifacts.sha256.json` 8개 아티팩트 | 8/8 OK | **8/8 OK** |
| 후보 아티팩트 15m SHA256 | `923103039780502d…` | `923103039780502d…` |
| 후보 아티팩트 1H SHA256 | `d6191788f185b81c…` | `d6191788f185b81c…` |
| `docs/derivatives-suite-result.json` | `c63bc2256862474e…` | `c63bc2256862474e…` |
| `out/_frozen/FROZEN.sha256` | `e9417a2f…` | `e9417a2f…` |
| crontab (42줄) | `d4fb7615…` | `d4fb7615…` |
| BTC Grid Paper Forward 데몬 | PID 4022323 실행 | **PID 4022323 계속 실행** |
| `liveTrading` / 주문 전송 | false / 0 | **false / 0** |
| `executionAuthority` | NONE | **NONE** |

새로 만든 파일은 전부 `docs/candidate-quarantine/20261202-stage2-cost-oos/` 안에만 있다(§9). 실시간 검색기·워커·크론·주문 어댑터·BTC Grid 데이터는 **미접촉**.

> 참고: `git status` 에 `docs/candidate-models-v2/*.json`, `docs/derivatives-suite-result.json`, `docs/research-loop/history.jsonl` 이 `M` 으로 보이나, 이는 **Stage 2 이전부터 존재하던 미커밋 상태**다. 파일 mtime 은 2026-11-30 ~ 2026-12-01 이고 SHA256 은 manifest 기준선과 완전히 동일하다(오늘 쓰기 없음).

---

## 9. 산출물 목록

| 파일 | 내용 |
|---|---|
| `rebuild-verification.json` | 4개 데이터셋 SHA/split 재현 검증 |
| `metrics-recompute.json` | v1Test/v2Test 재계산·일치 검증 |
| `test-predictions.jsonl` | 테스트 앵커별 확률·argmax·라벨 (감사용) |
| `trades-ledger.jsonl` | **거래별 비용·순손익 원장**(가정비용 시나리오) |
| `cost-ledger-summary.json` | 3개 비용 시나리오 × 모델 × 데이터셋 집계 |
| `fold-results.json` | fold별 OOS 성과 |
| `statistical-significance.json` | 거래당 Net EV 표본통계·95% CI |
| `signal-agreement.json` | v1/v2 신호 일치도 |
| `verification-summary.json` | 15개 지표 pooled 집계 |
| `data-quality.json` | 데이터 품질·누락 |
| `COST_BASIS.md` / `COMPARISON_TABLE.md` / `DATA_QUALITY_AND_GAPS.md` / `RUN.md` | 비용 근거 / 비교표 / 품질·누락 / 재현 명령 |
| `SHA256SUMS` | 위 산출물 전체 SHA256 manifest |
| `repro/*.mjs` | 실행 스크립트 |

---

## 10. 결론

15m 후보는 **비용을 넣는 순간 양(+)에서 음(−)으로 뒤집힌다**(Gross +476 bps → Net -471 bps). 1H 는 애초에 방향성이 음(−)이며 비용은 부차적이다. 두 시간봉 모두 **research_hold 유지**가 맞고, 승격 근거는 없다. 다음 단계로 갈 수 있는 유일한 조건은 (a) 15m 의 경우 비용을 넘는 Gross edge 확보(거래당 12 bps 초과)와 fold 재현, (b) 1H 의 경우 거래 규칙·방향성 재설계 후 별도 OOS 다.
