# 16차 자율 실행 보고 — P3-SIGNAL-EVAL-OUTCOME-BATCH

- 일시: 2026-12-03 (KST)
- 과제: 15차 `next-task.mjs` 자동 선택 → P3-SIGNAL-EVAL-OUTCOME-BATCH
- 범위: PersistentSignalEvent 사후 Outcome **배치** 평가·기록의 정합성·멱등성·복구 보존·집계 항등성

## 1. 결론 요약

| 항목 | 결과 |
|---|---|
| 배치 구현 | `runScannerOutcomeBatch` (신규, 오프라인·메모리 저장소) |
| 15차 고정 계약 | **유지** (재작성 없이 재사용, 회귀 13건으로 고정) |
| 재실행 멱등 | 2회차 `ALREADY_RESOLVED`, 저장 Outcome 1건·값 불변 |
| 부분 실패 복구 | PENDING→재실행 RESOLVED, 기존 확정 Outcome deepEqual 보존 |
| 집계 항등식 | `input = unique + duplicates`, `accounted = unique + duplicateConflicts`, `items.length = accounted` |
| 실제 결함 수정 | 2건(드리프트 중복 조용한 접힘, owner 검사 순서) |
| 신규 회귀 테스트 | 13/13 PASS (test.mjs unit 등록) |
| 백엔드 | tsc 0 / unit **2858/2858** PASS |
| 프론트 | tsc 0 / unit **397/397** PASS / build PASS |
| 승률·수익성 | **주장하지 않음** (`profitabilityClaimed=false`, `executionAuthority='NONE'`) |

## 2. 실제 데이터 재집계 (읽기 전용 probe)

`tools/app-audit/out/probe-signal-eval-outcome-batch.ts` → `.json` (writesPerformed 0, 메모리 저장소만)

| 항목 | 값 |
|---|---|
| 이력 사이클 | 1,292 |
| 계획된 이벤트 인스턴스 | 541 |
| 고유 signalId | 357 |
| 중복 인스턴스(드리프트) | 184 **(전부 DUPLICATE_EVENT_DIFFERS로 노출)** |
| 결측 skip 사유 | TARGET1_MISSING 2,046 · DATA_TIMESTAMP_INVALID 2,046 |
| 계획 오류 | 0 |
| 사후 OHLC 가용 | **0** |
| 배치 결과 | 확정 0 · 미결 357 · 충돌 184 · 오류 0 · 결측 0 |
| 집계 항등식 | 541 = 357 + 184, accounted 541 → **성립** |

> 실제 이력에는 사후 OHLC 봉이 없다. **봉을 합성해 확정하지 않았고**, 전부 `PENDING(NO_POST_SIGNAL_BARS)`으로 남겼다. 이것이 정직한 결과다.

계약 시연은 합성 봉 + 메모리 저장소로만 수행(`SYNTHETIC_BARS_MEMORY_ONLY`): 1회차 3/3 확정 → 2회차 3/3 `ALREADY_RESOLVED`, createdAt만 다른 중복은 `CONFLICT(DUPLICATE_EVENT_DIFFERS)` 1건, 저장 Outcome은 `LOSS`·`targetBeforeStop=null`·`netPnl=null`·`netReturnPercent=null`.

## 3. 실제 수정 내역 (최소 수정)

| # | 파일 | 내용 |
|---|---|---|
| F1 | `scanner-signal-outcome-batch.service.ts` | 같은 signalId·다른 내용 중복을 `Set`으로 **조용히 접던** 결함 → 첫 인스턴스만 평가하되 `CONFLICT(DUPLICATE_EVENT_DIFFERS)` 항목으로 노출, `duplicateConflicts` 필드 추가, 항등식 확장 |
| F2 | 동일 | owner 불일치 검사를 evidence 검사보다 **앞으로** 이동(다른 사용자의 결측 이벤트가 MISSING으로 분류되던 문제) |

변경하지 않은 것: `buildScannerSignalOutcome`, `evaluateSignalOutcome`, `persistSignalOutcome`, 15차/14차/13차/12차 로직. 15차 계약은 그대로 재사용했다(무변경 검증).

## 4. 회귀 테스트 (13건, `scanner-signal-outcome-batch.service.test.ts`)

1. 동일 배치 재실행 → RESOLVED→ALREADY_RESOLVED, 저장 1건·값 불변
2. 부분 실패(사후 봉 없음) → PENDING(`NO_POST_SIGNAL_BARS`) → 재실행 시 나머지 확정, 기존 Outcome deepEqual 보존
3. 확정봉+15m 이전 평가 → PENDING(`NOT_YET_CLOSED`), 원장 0건(조기 확정 차단)
4. 중복 입력 5 = 고유 2 + 중복 3, accounted = items = 2, 표본 증가 0
5. 드리프트 중복 → `CONFLICT(DUPLICATE_EVENT_DIFFERS)`, 첫 인스턴스만 평가
6. 증거 결측 → `MISSING(EVIDENCE_INCOMPLETE + TARGET1_MISSING)` (0/승/패로 대체 금지)
7. 타 사용자 이벤트 → `ERROR(OWNER_MISMATCH)`, 상대 원장 0건
8. 기존 Outcome과 다른 재평가 → `CONFLICT(EXISTING_OUTCOME_DIFFERS)`, 원본 보존
9. 저장소가 기존 조회를 놓친 경우 → `CONFLICT(SIGNAL_OUTCOME_IDENTITY_CONFLICT)` (덮어쓰기·크래시 없음)
10. 동시 도달 봉 → `LOSS` + `targetBeforeStop=null`, 미결 → `EXPIRED`, 금액/순수익률 null
11. `profitabilityClaimed=false`, `executionAuthority='NONE'`, hitRate/winRate 등 필드 부재
12. 이벤트 생산자와 동일한 evaluability 규칙(STOP_LOSS_INVALID vs MISSING)
13. 배치 입력 오류 fail-closed(owner 공백·평가 시각 불량)

## 5. 전체 검증

| 검증 | 결과 |
|---|---|
| `api-server` `tsc --noEmit` | EXIT 0 |
| `api-server` `node ./test.mjs unit` | **2858/2858 PASS** (15차 2845 + 13) |
| `stock-analyzer` `tsc --noEmit` | EXIT 0 |
| `stock-analyzer` `tsx --test src/lib/*.test.ts src/hooks/*.test.ts` | **397/397 PASS** |
| `stock-analyzer` `vite build` | PASS (✓ 54.99s, PWA precache 141) |

## 6. 정직 고지 — 잔여 타이밍 플레이크 관측 (F5)

16차 검증 중 부하 하네스를 다시 돌리면서 **13차 수정의 잔여분**을 관측했다.

| 조건 | 결과 |
|---|---|
| 3 busy loop, `repro-bounded-work-pool-flake.sh 6` | **1/6 실패** — `deadline prevents the full catalog from starting` |
| 6 busy loop, 동일 2파일 12회 | **2/12 실패** — `caller abort is logically terminal...`(false≠true), `timed-out lanes are not reused...`([]≠[0,1]) |
| 동일 조건 재실행 18회·단독 8회 | 재현 안 됨(간헐) |

- 성격: **제품 불변식 위반이 아니라 테스트의 wall-clock 의존 잔여분**이다(풀이 예산 소진을 정직하게 부분 결과로 보고한 것이 단언과 어긋남).
- 13차 DONE 근거(3 burner 24/24)는 당시 사실이지만, 더 강한 부하에서 잔여 플레이크가 남아 있음을 이번에 확인했다.
- **PASS로 덮지 않고** 신규 OPEN `P3-WORK-POOL-TIMING-FLAKE-RESIDUAL`로 등록했다(승인 불필요, 17차 자동 선택 대상).

## 7. 인벤토리·큐 상태

- `docs/app-audit-inventory.json`: `auditRound='round16'`, `audit16` 블록 추가(probe·계약·테스트·잔여 플레이크).
- `docs/app-audit-next-queue.json`: total **28** / OPEN **2** / DONE **19** / BLOCKED **7**
  - `P3-SIGNAL-EVAL-OUTCOME-BATCH` → **DONE** (round 16)
  - `P3-WORK-POOL-TIMING-FLAKE-RESIDUAL` → **OPEN** (신규)
  - `P1-1-LOOP-SCHEDULER` → OPEN, **approvalRequired=true**(실행 금지)
- 17차 자동 선택: `node tools/app-audit/next-task.mjs --json` → **P3-WORK-POOL-TIMING-FLAKE-RESIDUAL**

## 8. BLOCKED / 승인 대기 유지 (7건, PASS 위장 없음)

P0-DEPLOY-SHA-LINEAGE · P1-AUTHENTICATED-READONLY-PROBE(111건 미검증 API) · P2-2-MOBILE-PC-UI-VERIFY · E2E-AUTHENTICATED-USER-FLOW · P3-RESEARCH-LOOP-HASH · P3-STAGE6-H1 · P3-SCANNER-FEED-EVAL-EVIDENCE

- `P1-1-LOOP-SCHEDULER`는 승인 대기(approvalRequired=true).
- bridge-sync는 **PM2 online 구 코드** 실행 중이며 14차 수정은 자연 재시작 시 적용된다. 재시작·배포하지 않았다.
- 배치 서비스는 아직 스케줄러·라우트에 연결하지 않았다(오프라인 계약만).
- **평가가능 표본 ≠ 수익성**: 이 배치는 승률·수익성을 산출하지 않는다.

## 9. 보호 대상 전후 무결성

| 대상 | 값 |
|---|---|
| HEAD | `1c9124231` (branch `agent/research-ui-markets-20261202`) |
| 크론 | 42줄, sha1 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` |
| BTC Grid 데몬 | PID 4022323 생존 (etime 18:13:39) |
| funding-v2 | `923103039780502db694…` (저장소 사본) |
| derivatives-suite | `c63bc2256862474e7eb6…` |
| protected-manifest | `de7a7335cbdc9f373cab…` |
| Stage2 SHA256SUMS | 42/42 OK |
| PM2 | 26 online |
| healthz | 200 (:8080) |

운영 서비스 중단·PM2 재시작·배포·main 병합/push·실계좌 주문·거래소 쓰기·Virgin Holdout 개봉 **0건**. `/opt/stock-app`의 funding-v2 사본은 배포 시점 사본(`c1de62…`)이며 기준선은 저장소 사본 기준이다.

## 10. 다음 (17차)

`P3-WORK-POOL-TIMING-FLAKE-RESIDUAL` — 6 busy loop(2코어) 조건에서도 실패 0이 되도록 세 테스트의 wall-clock 의존을 제거한다. 단언·임계값 하향 금지, 제품 코드는 실제 결함 확인 시에만 최소 수정.
