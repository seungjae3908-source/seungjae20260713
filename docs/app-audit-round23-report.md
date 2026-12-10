# 23차 자율 실행 사이클 — P3-SIGNAL-EVAL-CONTINUITY-GAP

- 완료 시각: 2026-12-02T23:25Z (KST 2026-12-03 08:25)
- 계보: 22차 P3-SIGNAL-EVAL-RECOVERY-LEDGER → **23차 P3-SIGNAL-EVAL-CONTINUITY-GAP**
- 22차에서 남긴 F5("24h 시장은 달력으로 MISSING을 증명할 수 없어 복구·원장이 자연 표본 시장에서 한 번도 작동하지 않았다")를 해소하는 라운드다. 별도 Stage 신설 없음.

---

## 1. 3단계 연속성 판정

| 단계 | 정의 | 기록 위치 |
|---|---|---|
| `GAP_DETECTED` | 관측된 인접 봉 간격 > barMs → **시각 슬롯 후보**만 열거. 결측 확정 아님 | `provenance.gapSamples[].stage` |
| `SOURCE_VERIFIED` | 원천 재조회가 성공해 판정 근거가 확보된 슬롯(성공 조회 창 포함) | `report.stages.sourceVerified` |
| `MISSING` | 원천이 봉을 확인해 준 슬롯 = **과거 결측이 확인되어 복구된 건** | `report.stages.missingConfirmed` |
| `UNVERIFIED_MISSING` | 원천 응답에도 해당 슬롯 봉이 없어 무거래/유실 구분 불가 → **결측으로 세지 않음** | `report.stages.unverified` |

추가로 조회 실패는 `sourceUnavailable`로 분리하고 항등식 **detected = missingConfirmed + unverified + sourceUnavailable** 를 유지한다.
근거 종류(`evidenceKind: CALENDAR | CONTINUITY`)를 provenance·report·원장 모두에 남긴다.

**규칙**
- 슬롯 그리드: 관측 간격이 barMs의 **정수배일 때만** 열거. 아니면 `phaseMismatch`로 슬롯 추측 금지.
- 상장/데이터 시작 경계: 첫 관측 봉 이전 구간은 `preListingBoundary`로 억제(누락 오판 금지).
- 정렬·중복: normalize가 정렬·중복 접기·충돌 보존(reordered/duplicatesCollapsed/duplicateConflicts) 후 연속성 계산.
- 합성 봉·보간·look-ahead 없음. 조회 예산(maxRecoverySignals·attempt window·limit) 유지.

---

## 2. 5대 추가 확인 — 전부 실측 PASS

probe: `tools/app-audit/out/probe-signal-eval-continuity-gap.ts` → `.json` (애플리케이션·거래 경로 쓰기 0, 원장은 temp만)

### ① granularity
| 항목 | 결과 |
|---|---|
| 실 Bitget 봉 | 15m **80개**, 1h **20개** |
| 15m 후보 | **2** |
| 1h 스캔 | gaps 0 / candidates 0 |
| 위상 불일치(15m 실봉을 10m로 해석) | candidates **0**, phaseMismatch **1** |

부수 발견·수정: Bitget history-candles는 `1H/4H/1D`(대문자)만 받는다. 소문자 `1h`는 **HTTP 400(400171)** → CRYPTO_FUTURES 1h/4h/1d 사후 봉 조회가 18~22차 내내 "조회 실패"로 남아 있었다(PENDING으로 정직 표시되어 결측 오판은 없었음). 전송 직전 매핑 추가 + 회귀 테스트.

### ② 상장 시점
요청 구간을 첫 봉보다 **6시간 앞서** 잡아도 `preListingBoundary true`, 후보 **0**, 재조회 호출 **0**.

### ③ 거래소 점검·장애
| 주입 오류 | 분류 | recovered | residual | unresolved |
|---|---|---|---|---|
| `BITGET_HTTP_429_TOO_MANY_REQUESTS` | RATE_LIMITED | 0 | **0** | 2 |
| `BITGET_503_..._MAINTENANCE` | SOURCE_MAINTENANCE | 0 | **0** | 2 |
| `request timeout ETIMEDOUT` | TIMEOUT | 0 | **0** | 2 |

### ④ 중복·역순 봉
fetched 8 → accepted 6, reordered **5**, duplicatesCollapsed **1**, duplicateConflicts **1**, 정렬 오름차순 true, 정리 후 후보 0.

### ⑤ 복구 원장 연계
| 항목 | 결과 |
|---|---|
| evidenceKind / stages | `CONTINUITY`, detected 2 = missingConfirmed 2 (+0+0) |
| barHash ↔ 실제 원천 봉 | **일치** |
| 원본/정규화 timestamp | `1796217300000` / `2026-12-02T13:15:00.000Z` (2건 동일 형식) |
| child 프로세스 재시작 | reused **true**, 원천 호출 **0**, 레코드 **1**, duplicateKeys **[]** |

---

## 3. 3단계 판정 실측 흐름 (실 봉 80개)

| 단계 | 결과 |
|---|---|
| 기준선(실 원천 연속) | 80/80, continuityGaps **0** → **오탐 0** |
| 1차 응답 2봉 유실 | continuityGaps 1, 후보 `13:15Z`·`13:30Z`, stage **GAP_DETECTED**, classification UNVERIFIED_MISSING |
| 원천 재조회 2/2 확인 | stages `detected 2 → missingConfirmed 2`, `2 = 2+0+0` (**MISSING 확정**) |
| 부분 확인(3봉 유실, 1봉만 확인) | `detected 3 = missingConfirmed 1 + unverified 2 + sourceUnavailable 0` |

---

## 4. 18차 확정 보존 / 배치 항등식

| 항목 | 값 |
|---|---|
| recordedResolved / replayResolved | 11 / 12 |
| matched / mismatched / notReplayed | **11 / 0 / 0** |
| 항등식 | input 12 = accounted 12, `resolved 12 / pending 0 / missing 0 / conflicts 0 / errors 0` |
| 재실행(더 늦은 시각) | conflicts 11, pending 1, **저장 Outcome 12/12 바이트 동일** |
| recoveryTotals / ledgerTotals | 0 / 0 — 실 원천 18차 구간이 **연속**이라 후보를 억지로 만들지 않았다(정상) |

---

## 5. 수정 내역 (최소 수정)

| ID | 내용 |
|---|---|
| F1 | 3단계 연속성 판정 구현: `continuityCandidatesOf`, `countBarGaps`의 CONTINUITY 근거/stage, `missingSlotsOf`의 evidenceKind 분기, `report.stages`, 원장 `evidenceKind/stages`, 배치 재조회 게이트 확장. |
| F2 | **Bitget granularity 대소문자 결함 수정**(`1h→1H`, `4h→4H`, `1d→1D`) + 회귀 테스트. |
| F3 | 관측: 원천 가용성 변동(같은 18차 재현이 한 실행 matched 9/PENDING 2 → 재실행 matched 11/확정 12, 저장 Outcome은 두 경우 모두 동일). 21차 F3과 같은 현상으로 숨기지 않고 기록. |
| F4 | 정직 한계: 무거래 vs 유실을 구분할 volume 근거를 아직 버린다 → **24차 과제**(`P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE`). |
| F5 | 원장·복구·연속성 파이프라인은 계속 스케줄러·API·DB 미연결(오프라인 계약만). |

15~22차 계약(확정봉 이후 확정, EXPIRED, `targetBeforeStop=null`, 금액/순수익률 null, LONG_ONLY, `scan-outcome:<signalId>` 멱등, IDENTITY_CONFLICT, 원장 원자성·손상 fail-closed·재사용 barHash, `missingSlotsBefore = recovered + residual + unresolved`) 유지.

---

## 6. 테스트

| 구분 | 결과 |
|---|---|
| 신규 연속성 계약 | **9/9 PASS** (`scanner-continuity-gap.test.ts`, unit 등록) |
| 21차 복구(계약 문구 23차 기준 갱신) | 11/11 PASS |
| 22차 원장 / 달력 / 4시장 / 사후봉 | 11/11 · 9/9 · 11/11 · 12/12 PASS |
| 백엔드 타입체크 | 0 errors |
| 백엔드 unit 전체 | **2921/2921 PASS** (fail 0) |
| 프론트 타입체크 / unit / build | 0 errors / **397/397** / **vite build PASS** |

---

## 7. 보호 대상 무결성 (전후 동일)

| 대상 | 값 |
|---|---|
| HEAD / 브랜치 | `1c9124231` / `agent/research-ui-markets-20261202` |
| crontab | 42줄 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` |
| BTC Grid 데몬 | PID 4022323 생존 |
| funding-v2 / derivatives / manifest | `923103039780502db694` / `c63bc2256862474e7eb6` / `de7a7335cbdc9f373cab` |
| Stage2 SHA256SUMS | 42/42 OK |
| PM2 / healthz | 26 online / 200 :8080 |
| 스캐너 원본 | `e2194b3f…` 무변경 |
| FROZEN.sha256 | 발견되지 않아 **확인 불가**로 정직 기록 |
| PM2 재시작·배포·병합·push | 미수행 |

---

## 8. 인벤토리 / 큐 / 24차

- 인벤토리: `auditRound='round23'` + `audit23`(3단계 구조·probe 결과·테스트·정직 고지).
- 큐: `P3-SIGNAL-EVAL-CONTINUITY-GAP` → **DONE(round 23)** + evidenceRefs 5건. 신규 OPEN `P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE`. counts **total 35 / OPEN 2 / DONE 26 / BLOCKED 7**.
- **24차 자동 선택**: `P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE` — 원천 봉 volume/turnover 보존으로 `NO_TRADE / UNVERIFIED_MISSING / MISSING`을 정밀 분리.
- BLOCKED 7건 유지, `P1-1-LOOP-SCHEDULER` 승인 대기 유지, bridge-sync 구 코드 실행 유지(재시작·배포 없음).

## 9. 정직 고지
연속성 후보 ≠ 결측 확정(원천 대조로만 MISSING). 무거래 구간과 유실 구분 근거(volume)는 아직 없다. 1차 응답 유실은 실제 봉을 빼서 재현했고 운영 빈도는 알 수 없다. 실측은 Bitget 최근 약 20시간·BTCUSDT 1심볼. 원장/복구는 오프라인 계약만. KRX CURATED, 실 관측 구간 2026-12-01~03. 복구/확정 건수로 승률·수익성을 주장하지 않는다. 15m Virgin Holdout 미개봉.
