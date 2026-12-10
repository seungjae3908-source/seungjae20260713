# 10차 자율 실행 사이클 보고서 — E2E-RESEARCH-RESULT-LEDGER

- 선택 경로: 9차 `tools/app-audit/next-task.mjs` 자동 선택 → `E2E-RESEARCH-RESULT-LEDGER` (P3, OPEN, approvalRequired=false)
- 체인: 9차 E2E-BACKTEST-COST-PARITY → **10차 E2E-RESEARCH-RESULT-LEDGER**
- 원칙: 실제 산출물→원장→보고서를 먼저 재계산 대조(read-only)하고, 입증된 결함만 최소 수정. 운영 서비스·배포·PM2·실주문 0건, `executionAuthority=NONE`, `liveTrading=false` 유지.

## 1. 3단 체인 실측 대조 (읽기 전용)

`tools/app-audit/out/probe-research-ledger.mjs` — 실제 캔들 캐시(2016봉)에서 실험을 재계산해 `history.jsonl` 4행과 대조.

| 대조 | 결과 |
|---|---|
| 산출물(재계산) ↔ 원장 | **4/4 완전 일치** (outcome·reason·metrics·dedupeKey·promoted·executionAuthority·학습구간/홀드아웃) |
| 원장 순서/중복 | 역전 0 · 중복 cycle 0 · 손상 라인 0 |
| 원장 ↔ 보고서 집계 | rows 4 / accepted 0 / rejected 4 / skipped 0 / errors 0, state cycle 4·failures 4 == 원장 실패 4 |
| 상태↔원장 id | 누락 0 · 불일치 0 |

→ **기존 계산·기록·집계 로직은 정상**(F6·F7 무변경 확인). 실패(REJECT)를 PASS로 표시하는 경로 없음.

## 2. 확인된 실제 결함과 최소 수정

| # | 결함(재현) | 판정 | 수정 |
|---|---|---|---|
| F1 | 원장에 손상 라인이 1개라도 있으면 `readLedger`가 **전체를 `[]`로 반환** → 보고서 "실험 0건", dedupe 이력 소실(중복 실행·중복 append 위험). probe 실측: `{threw:false, rows:0}` | **FIXED** | `inspectLedger()`로 손상 라인·정상 행 분리, `readLedger`는 `LedgerIntegrityError`로 fail-closed. `runLoop`는 `STOPPED_LEDGER_CORRUPT`로 **원장 무변경 중단** |
| F2 | `loop-state.json` 손상 시 기본값(cycle 0)으로 대체 후 **즉시 덮어써** 예산·attemptedIds 소실 | **FIXED** | `STOPPED_STATE_CORRUPT`로 중단, 상태/원장 파일 보존 |
| F3 | cycle/타임스탬프 역전·중복 cycle **탐지 코드 없음** | **FIXED** | `inspectLedger`가 역전(cycle·timestamp)·중복 cycle을 분리 보고, `ledgerIntegrity`로 상태·보고서에 노출 |
| F4 | 상태 파일 없음/손상 + 원장에 실험 존재 → 보고서가 `NO_STATE`("아직 실행 이력이 없습니다")로 **0건 위장** | **FIXED** | `STATE_UNAVAILABLE` + 원장 행 수 보고, "정상(0건)으로 간주하지 않습니다" 명시 |
| F5 | state.attemptedIds/failures ↔ 원장 재집계 불일치가 **보고서에 안 드러남** | **FIXED** | `integrity.failuresMatchLedger`, `ledgerHypothesesMissingFromAttemptedIds`, `attemptedIdsNotInLedger` 노출 |

### 변경 파일 (4개)

- `market-prediction-lab/autonomous-loop/loop.mjs` — `inspectLedger`/`summarizeLedgerIntegrity`/`LedgerIntegrityError` 추가, `readLedger` fail-closed, `runLoop` 상태·원장 손상 시 중단, 결과에 `ledgerIntegrity` 포함
- `market-prediction-lab/autonomous-loop/status-server.mjs` — `buildPublicState(dir)` 추출·export, 손상 상태/원장 정직 보고, `/history`에 무결성 포함, 서버 시작 가드(테스트 import 가능)
- `market-prediction-lab/autonomous-loop/loop.test.mjs` — 회귀 8건 추가
- `tools/app-audit/out/probe-research-ledger.mjs` — 3단 체인 대조 probe

## 3. 회귀 테스트 (18/18 PASS, 신규 8)

1. 손상 라인 분리(정상 행 유지) + `readLedger` 예외 2. cycle·timestamp 역전/중복 cycle 탐지 3. 손상 원장에서 **실험 0회·원장 바이트 불변** 4. 손상 상태에서 **파일 덮어쓰기 금지** 5. 보고서가 손상 원장을 0건이 아닌 `ledgerIntegrity.ok=false`로 표시 6. 상태 없음+원장 3건 → `STATE_UNAVAILABLE`(3건 명시) 7. 정상 실행 시 `ledgerIntegrity` 반환/저장 8. 기존 10건 회귀 유지

## 4. 전체 테스트 결과

| 항목 | 결과 |
|---|---|
| autonomous-loop | **18/18 PASS** |
| 백엔드 타입체크 | PASS |
| 백엔드 unit | 2804/2805, 2803/2805 — 실패 2건은 `bounded-work-pool.test.ts` **부하 의존 타이밍 플레이크**, 단독 34/34 ×3 PASS |
| 프론트 타입체크 / unit / build | PASS / **383/383** / PASS |
| market-prediction-lab | 2412/2415 — 무관 스위트 3건(root 권한 진단 1, scanner-closed-candle 2), autonomous-loop 무관·미수정 |

플레이크는 PASS로 위장하지 않고 `P3-WORK-POOL-TIMING-FLAKE`(OPEN)로 큐에 신규 등록했다.

## 5. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` · 크론 42줄 `d4fb761517bd…` · BTC Grid PID 4022323 생존 · funding-v2 `923103039780502db694…` · derivatives `c63bc2256862474e7eb6…` · protected-manifest `de7a7335cbdc9f373cab…` · FROZEN `e9417a2f5a33c0764a7d…` · PM2 26 online · healthz 200(:8080) · Holdout/1H research_hold 봉인 · `run-research-loop.js` 미수정 · 배포/재시작/병합/push/실주문 0건.

실제 `autonomous-loop/state/history.jsonl`은 읽기만 했고 4행 그대로다(probe 손상 시나리오는 temp 복사본).

## 6. 큐 갱신 · 11차 자동 선택

- `E2E-RESEARCH-RESULT-LEDGER` → **DONE** (completedRound 10)
- 신규 `P3-WORK-POOL-TIMING-FLAKE` → OPEN (11차 이후 후보)
- counts: total 23 / OPEN 4 / DONE 13 / BLOCKED 6
- `next-task.mjs` → **`E2E-EXCHANGE-CONNECTION-ERRORS`** (거래소 연결 오류·데이터 지연 표시, P3, approvalRequired=false)

## 7. BLOCKED 유지 (PASS 위장 없음)

`P0-DEPLOY-SHA-LINEAGE`, `P1-AUTHENTICATED-READONLY-PROBE`(111건 미검증 API), `P2-2-MOBILE-PC-UI-VERIFY`, `E2E-AUTHENTICATED-USER-FLOW`, `P3-RESEARCH-LOOP-HASH`, `P3-STAGE6-H1` — 승인·세션·Holdout 개봉 필요로 BLOCKED 유지.
