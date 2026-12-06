# 21차 자율 실행 보고서 — P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY

- 실행 시각: 2026-12-03 07:30 KST 내외
- 브랜치/HEAD: `agent/research-ui-markets-20261202` / `1c9124231` (불변)
- 직전 라운드: 20차 P3-SIGNAL-EVAL-SESSION-CALENDAR (달력 3분류)
- 금번 완료: **P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY**
- 다음 자동 선택: **P3-SIGNAL-EVAL-RECOVERY-LEDGER**

---

## 1. 재조회·복구 구조

`api-server/src/services/scanner-missing-bar-recovery.service.ts` (신규, 사후 캔들 경로에만 연결)

| 함수 | 역할 |
| --- | --- |
| `missingSlotsOf` | 달력이 **MISSING**으로 판정한 갭에서 "있어야 했던" **완전 봉 슬롯**만 열거. SESSION_BREAK·UNVERIFIED·24h 시장은 제외 |
| `recoverMissingBars` | 슬롯에 한해 공개 원천 재조회. 유효 OHLC·확정봉 이후·평가 시각 이전 봉만 채택 |
| `mergeRecoveredBars` | 복구 봉 병합(중복 시각은 기존 봉 유지, 정렬 보장) |
| `runScannerOutcomeBatchWithRecovery` | 조회 → 재조회 → 16차 배치를 한 번에 수행하고 복구/잔여/조회실패를 분리 집계 |

- **합성·보간 없음**: 무효 OHLC, `high<low`, 형성 중 봉, 확정봉 이전 봉은 채택하지 않고 사유만 남긴다.
- **바운드**: 재조회 창은 첫 슬롯−1봉 ~ 마지막 슬롯+2봉, `limit ≤ 200`, 신호 수 상한(기본 10), 원천 fetcher의 직렬화·최소 간격·8s 타임아웃 재사용.
- **look-ahead 차단**: `ms <= featureCutoff` 및 `ms + barMs > evaluatedAt` 봉은 복구 대상에서 배제.

## 2. 필수 4대 확인 사항

### ① 원본·정규화 timestamp 동시 보존
`RawSourceBar.sourceTimestamp`를 추가해 Bitget(ms 문자열)·Upbit(UTC 문자열)·Yahoo(초) **원천 값을 그대로** 보존하고, 정규화된 UTC ISO와 함께 보고한다.
실측: 복구 봉 `sourceTimestamp: 1796097600`(Yahoo 초) → `normalizedIso: 2026-12-01T04:00:00.000Z`.

### ② 부분 복구 분리 집계
`recoveredCount` / `residualCount` / `unresolvedCount`를 분리. 불변식 `missingSlotsBefore = recovered + residual + unresolved`를 테스트로 고정 (예: 10개 중 7개 복구 → 7 / 3 / 0).

### ③ 재조회 실패 ≠ 실제 결측
| 상황 | recovered | residual | unresolved |
| --- | --- | --- | --- |
| 재조회 성공·전부 존재 | 1 | 0 | 0 |
| 재조회 성공·일부만 존재 | 7 | 3 | 0 |
| 재조회 실패(`YAHOO_HTTP_429`) | 0 | **0** | **1** |

조회 실패는 `unresolvedByFetchFailure`로만 기록하고 **잔여 결측으로 세지 않는다**.

### ④ 반복 복구 멱등성
`idempotencyKey = recover-<sha256(signalId|calendarId|slots)>` — 같은 슬롯 집합은 같은 키. 배치를 같은 평가 시각으로 두 번 실행하면 2회차는 `ALREADY_RESOLVED`이며 저장 Outcome은 바이트 동일(중복 삽입 0).

## 3. 실측 결과

### 3-1. 실 공개 원천 복구 (KR 005930, 1h, Yahoo)

| 단계 | 결과 |
| --- | --- |
| 1차 응답에서 1봉 전달 유실 재현 | accepted 10, `MISSING` 1(04:00Z 슬롯), `SESSION_BREAK` 1(야간) |
| 재조회(실제 Yahoo 재호출) | **recovered 1**, residual 0, unresolved 0, attempts 1(returned 4/accepted 4) |

### 3-2. 재조회 실패 분리
동일 갭에 `YAHOO_HTTP_429`를 주입 → recovered 0 / residual **0** / unresolved **1**, `fetchError` 기록.

### 3-3. 18차 확정 보존 · 배치 항등식

| 항목 | 결과 |
| --- | --- |
| 18차 기록 | 확정 11 (WIN 3 / LOSS 4 / EXPIRED 4) |
| 같은 평가 시각 재실행 | **matched 11 / mismatched 0 / notReplayed 0** |
| 회계 | input 12 = accounted 12, 항등식 성립 |
| 더 늦은 시각 재실행 | 12건 `CONFLICT`로 분리, **저장 Outcome 12/12 바이트 동일** |

### 3-4. 원천 가용성 변동 (정직 기록)
같은 12건 재현을 두 번 실행했을 때, 한 번은 특정 신호(BARDUSDT `scan-37ad…`)의 사후 봉이 비어 **PENDING 1건**이었고 재실행에서는 **12/12 확정**됐다. 이는 "조회 실패/가용성 ≠ 실제 결측"의 실제 사례이므로 숨기지 않고 기록한다.

## 4. 실제 수정 내역

| # | 내용 |
| --- | --- |
| F1 | 복구 모듈 신설 + MISSING 한정 재조회 파이프라인, 원본 timestamp 보존 |
| F2 | 조회 실패/잔여 결측 분리 집계, 멱등 키 산출 |
| — | `parseBitgetCandles`/`parseUpbitCandles`/`parseYahooChart`가 원본 timestamp를 함께 반환(값 변형 없음) |

15차(이벤트)·16차(배치)·달력 모듈은 **무변경**. 보호 대상(sig-*, watch_*.mjs, 크론, BTC Grid 데몬) **미접촉**.

## 5. 회귀 테스트 · 전체 검증

| 항목 | 결과 |
| --- | --- |
| 신규 `scanner-missing-bar-recovery.service.test.ts` | **11/11 PASS** (슬롯 열거·원본/정규화 timestamp·부분 복구·조회실패 분리·2차 시도·look-ahead/무효 OHLC·멱등·병합 정렬·배치 연동(WIN/ALREADY_RESOLVED)·세션브레이크 무재조회·Bitget 원본 timestamp) |
| `market-trading-calendar.test.ts` | 9/9 PASS |
| `scanner-post-bars-4market.test.ts` | 11/11 PASS |
| `scanner-post-bars.service.test.ts` | 12/12 PASS |
| 백엔드 타입체크 | 0 errors |
| 백엔드 unit | **2901/2901 PASS** (fail 0) |
| 프론트 타입체크 | `tsc --noEmit` → **0 errors** |
| 프론트 unit | **397/397 PASS** |
| 프론트 build | `vite build` → **PASS** |

## 6. 정직 고지

- 복구는 **읽기 전용 메모리 리포트**다. 원장에 영속화하지 않아 프로세스 재시작 후 같은 슬롯을 다시 조회할 수 있다(`idempotencyKey`는 산출하지만 저장 안 됨) → **22차 과제(`P3-SIGNAL-EVAL-RECOVERY-LEDGER`)** 로 등록.
- MISSING 재현은 1차 응답 1봉 유실로 만들었다(원천 자체는 정상). 실 운영에서 이런 유실 빈도는 이 probe로 알 수 없다.
- KR/US 자연 스캐너 표본 없음(신호 레벨은 원천 검증용 합성값), KRX 달력은 CURATED(2025–2026), 실 관측 구간은 2026-12-01~03.
- **확정·복구 건수 ≠ 수익성.** 승률·수익성·예측력·복구율 일반화를 주장하지 않는다. 15m Virgin Holdout 미개봉.

## 7. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` / crontab 42줄 `d4fb7615…` / PID 4022323 생존 / funding-v2 `923103039780502db694…` / derivatives `c63bc2256862474e7eb6…` / manifest `de7a7335cbdc9f373cab…` / Stage2 42/42 / PM2 26 online / healthz 200. 재시작·배포·push 없음, `executionAuthority=NONE` 유지. `FROZEN.sha256`은 트리에서 발견되지 않아 **확인 불가**. bridge-sync는 여전히 구 코드 실행 중.

## 8. 인벤토리 / 큐 / 22차

- inventory `auditRound='round21'` + `audit21`, queue `P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY` **DONE(round 21)**, 신규 OPEN `P3-SIGNAL-EVAL-RECOVERY-LEDGER`.
- counts: total **33** / OPEN 2 / DONE 24 / BLOCKED 7.
- 22차 자동 선택: **`P3-SIGNAL-EVAL-RECOVERY-LEDGER`** (approvalRequired=false).
- BLOCKED 7건·P1-1 승인 대기 유지, PASS 위장 없음.
