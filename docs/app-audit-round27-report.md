# 27차 자율 실행 사이클 보고 — P3-SIGNAL-EVAL-RATIO-AWARE-SAMPLE-STATUS

- 완료 시각: 2026-12-03
- 선행: 26차 tradableBarRatio → 27차 비율 인지 표본 상태
- 별도 Stage 신설 없음 · 15~26차 계약 유지 · 최소 수정

---

## 1. 표본 상태 분류 (3축 분리)

| 축 | 값 | 판정 근거 |
|---|---|---|
| **데이터 근거** (`dataEvidence`) | `COMPLETE` / `INSUFFICIENT_DATA_EVIDENCE` / `UNVERIFIED` | 비율 값의 **크기가 아니라** 증거의 유무·완전성. 증거 자체가 없으면 UNVERIFIED |
| **독립 Outcome 수** (`independentOutcomes`) | 정수 | `signalId` 기준 고유 확정 건수. **중복 레코드는 독립 표본이 아니다** |
| **통계적 충분성** (`statisticalSufficiency`) | `REACHED` / `INSUFFICIENT_SAMPLE` | 선언된 `minimumSampleSize`(설정 계약) 대비 — 과학적 보증 아님 |
| **종합** (`verdict`) | `UNVERIFIED` > `INSUFFICIENT_DATA_EVIDENCE` > `INSUFFICIENT_SAMPLE` > `READY_FOR_REVIEW` | 우선순위대로. `READY_FOR_TRADING` 같은 표현은 없다 |

- **임의 임계값 금지**: 비율 0.05도 1.0도 정상/불량 판정에 쓰지 않는다(테스트로 고정). `notJudged = [RATIO_THRESHOLD, TRADABILITY, FILL_PROBABILITY, LIQUIDITY, SLIPPAGE, PROFITABILITY]`.
- **ratio=null**: 정상 표본이 아니며 `nullReasons`에 `NO_EXPECTED_SLOTS`, `EVALUATION_WINDOW_TOO_WIDE`, `NO_RATIO_PROVENANCE` 등 사유를 센다.
- **분포는 서술 통계만**: min/median/max/mean — 판정에 미사용.
- `meaning='DESCRIPTIVE_ONLY_NO_THRESHOLD'`.

## 2. 수정 내역

| 파일 | 변경 |
|---|---|
| `api-server/src/services/signal-ratio-aware-sample.service.ts` (신규) | `classifyRatioAwareSample`, 타입·`RATIO_AWARE_NOT_JUDGED` |
| `api-server/src/services/signal-performance-persistence.service.ts` | `PerformanceQuery.ratioEvidence`(선택), `SignalPerformanceReadModel.ratioAwareSample` 추가 — **기존 카운터·지표·Outcome 20키 불변** |
| `api-server/src/services/scanner-post-bars.service.ts` | `ratioDiagnosticsOf(provenance)` + `PostBarsBatchResult.ratioDiagnostics`(고유 신호 기준) |
| `api-server/src/services/scanner-missing-bar-recovery.service.ts` | 복구 배치 반환에 `ratioDiagnostics` 전달 |
| `api-server/test.mjs` | 신규 테스트 groups.unit 등록 |

## 3. 실측 probe (18차 replay 12건)

| 확인 | 결과 |
|---|---|
| 실제 표본 | records 12 / **independent 12**, ratio 분포 min·median·max·mean = **1.0** |
| 종합 판정 | `dataEvidence=COMPLETE`, `statisticalSufficiency=INSUFFICIENT_SAMPLE`, **verdict=`INSUFFICIENT_SAMPLE`** — 비율이 완벽해도 30 미만이면 READY 아님 |
| 중복 주입 | 48 레코드로 4배 중복 → independent **12 유지**, duplicates 36 |
| 증거 미제공 | verdict `UNVERIFIED`, 분포 null |
| ratio=null | `EVALUATION_WINDOW_TOO_WIDE` 사유로 `INSUFFICIENT_DATA_EVIDENCE` |
| 낮은 비율 | 0.05/0.01 + 최소표본 충족 → `READY_FOR_REVIEW` (비율 크기로 거부하지 않음) |
| read model | `ratioAwareSample` 노출, 기존 `evidenceState`/`sampleSize` 불변 |
| 18차 보존 | **matched 11 / mismatched 0 / notReplayed 0**, 재실행 저장 Outcome 바이트 동일 |
| checks | **9/9 true** |

## 4. 재집계·원장

- 6분류 합 = 분모(26차), 상호 배타 유지
- 배치 `input = 확정+기존확정+미결+결측+충돌+오류`, 복구 `missingSlotsBefore = recovered+residual+unresolved`, `detected = missingConfirmed+noTrade+unverified+sourceUnavailable` 유지
- 18차 11건 보존, 재평가 차이는 `CONFLICT`+`EXISTING_OUTCOME_DIFFERS`로 원본 보존
- 원장 원자성·손상 fail-closed·재시작 재사용·barHash/volumeHash 회귀 통과

## 5. 테스트·타입체크·빌드

| 항목 | 결과 |
|---|---|
| 신규 `signal-ratio-aware-sample.service.test.ts` | **14/14 PASS** |
| 백엔드 `tsc --noEmit` / unit | **0 errors** / **2973/2973 PASS (fail 0)** |
| 프론트 `tsc --noEmit` / unit / build | **0 errors** / **397/397 PASS** / **vite build PASS** |

## 6. 보호 대상 전후 무결성 (동일)

HEAD `1c9124231` · branch `agent/research-ui-markets-20261202` · crontab 42줄 `d4fb7615…` · PID 4022323 생존 · 스캐너 `e2194b3f8239…` 무변경 · Stage2 **42/42 OK** · PM2 **26 online** · healthz **200** · bridge-sync 구 코드 유지 · 재시작/배포/병합/push **미수행** · FROZEN.sha256 **확인 불가** · BLOCKED 7건·승인 대기 유지.

## 7. 인벤토리·큐·28차

- `auditRound='round27'` + `audit27`, `verification-round27.json`
- 큐: RATIO-AWARE-SAMPLE-STATUS **DONE(completedRound 27)**, 신규 OPEN **P3-SIGNAL-EVAL-WIDE-WINDOW-SLOT-COUNTING**
- counts: **total 39 / open 2 / done 30 / blocked 7**
- `next-task.mjs` → **P3-SIGNAL-EVAL-WIDE-WINDOW-SLOT-COUNTING** (OPEN, approvalRequired=false)

## 8. 정직 고지

- `minimumSampleSize=30`은 선언된 계약이며 통계적 검정이 아니다. `READY_FOR_REVIEW`는 검토 가능 상태일 뿐이다.
- 실 표본은 18차 replay 12건뿐이고, 비율이 모두 1.0이어도 표본 부족으로 READY가 아니다.
- `ratioAwareSample`은 read model 선택 필드로, **라우트/UI·스케줄러·DB에 아직 연결되지 않았다**.
- 2000 슬롯을 넘는 넓은 구간은 여전히 `ratio=null` — 28차 과제.
- 비율 분포는 서술 통계이며 어떤 임계값도 확정되지 않았다. 승률·수익성·체결 가능성·유동성·통계적 유의성을 주장하지 않는다.
- KRX 달력 CURATED, 실 관측 구간 2026-12-01~03, Virgin Holdout 미개봉·1H research_hold 유지, 전체 앱은 여전히 미완성이다.
