# 17차 자율 실행 보고 — P3-WORK-POOL-TIMING-FLAKE-RESIDUAL

- 일시: 2026-12-03 (KST)
- 과제: 16차 `next-task.mjs` 자동 선택 → P3-WORK-POOL-TIMING-FLAKE-RESIDUAL
- 범위: 3-burner / 6-burner 부하에서 잔여 관측된 테스트 타이밍 플레이크 3개 시나리오 + 재현 중 추가 확인된 4개 시나리오

## 1. 결론

| 항목 | 결과 |
|---|---|
| 근본 원인 | **테스트의 wall-clock 예산 의존** (제품 로직 결함 아님) |
| 제품 소스 변경 | **0건** |
| assert / 임계값 변경 | **0건** (git diff에서 assert·test() 라인 변경 0) |
| 수정 | 테스트 9개 시나리오의 시간 의존 제거 + 하네스 burner 인자 추가 |
| 3 burner 수정 전 → 후 | 3/24, 1/12 → **0/24** |
| 6 burner 수정 전 → 후 | 2/12, 1/8 → **0/12** |
| 전체 스위트(3 burner 동시) | **2858/2858 PASS** |
| 판정 | **DONE** (원인 규명 + 실제 수정 + 부하 회귀 검증 확보) |

## 2. 근본 원인

CPU 기아(2코어 + busy loop 3~6개)에서 **실제 타이머로 만든 예산**이 작업 시작·완료 순서를 뒤집는다.

1. `takeNext()`가 `now() >= deadlineAt`이면 시작하지 않음 → **레인 시작 전 예산 만료** → `startedCount 0`, `timedOutCount 0`
2. `timeoutMs = min(itemTimeoutMs, remainingMs)` → 데드라인 잔여가 항목 예산보다 작아지면 **deadline-유발 타임아웃**이 발생하고, 완료 0건이면 스캐너가 `ScanProviderUnavailableError`를 던짐
3. `optionalContextDeadlineMs = min(3000, itemTimeout×3/4)` → 예산 80ms면 **격리 창이 20ms**뿐이라 필수 레인이 항목 타임아웃으로 죽음(completed 4≠6)
4. 취소(`setTimeout(abort, 20ms)`)와 항목 예산(150~300ms)이 같은 벽시계를 쓰면 **어느 쪽이 먼저인지 뒤집힘**(`aborted=false`)

## 3. 재현 → 수정 → 검증 (burner 별 분리 집계)

### 3-burner

| 시점 | 반복 | 실패 | 실패 시나리오 |
|---|---|---|---|
| 수정 전 | 24 | **3** | deadline prevents the full catalog from starting · matched cards reuse one candles… · external abort stops new work… |
| 수정 전 | 12 | **1** | market listing … deadline-limited (`timedOutCount>0` 실패) |
| 수정 후 | 24 | **0** | — |

### 6-burner

| 시점 | 반복 | 실패 | 실패 시나리오 |
|---|---|---|---|
| 수정 전(16차) | 12 | **2** | caller abort… (`false!==true`) · timed-out lanes… (`[]!==[0,1]`) |
| 수정 전(격리) | 8 | **1** | timed-out lanes… ([0]≠[0,1]) |
| 수정 전(격리) | 10/10 | 1/1 | deadline prevents… (SCAN_PROVIDER_ERROR: completed=0, timeouts=1) · non-cooperative optional context (4≠6) |
| 수정 후 | 12 | **0** | — |

## 4. 수정 내역 (테스트 결정론화, 불변식 보존)

| # | 시나리오 | 수정 | 보존한 불변식 |
|---|---|---|---|
| 1 | timed-out lanes are not reused | `now: () => 1_000` | started=[0,1]·timedOut 2·레인 재사용 금지 |
| 2 | caller abort is logically terminal | 예산 30s + 고정 시계 | aborted=true·rejected 1·물리 작업 lateSettled 관측 |
| 3 | external abort stops new work | 20ms 타이머 → 비협조 작업 + `yieldMicrotasks` 후 결정론적 abort | 취소 후 신규 시작 금지·시작 ≤3 |
| 4 | market listing deadline-limited | `now` 고정 | partial·deadlineReached·timedOut>0·unstarted>0 |
| 5 | market listing unusable outcomes | 즉시 작업 예산 30s + `now` 고정 | fulfilled 3·unusable 2·행 위조 없음 |
| 6 | circuit opens / half-open recovery | 풀 `now` 고정(서킷 시계는 control 소유) | open→CIRCUIT_OPEN→closed 복구 |
| 7 | deadline prevents full catalog | 주입 시계 30ms/종목 진행 + 마이크로태스크 작업 | partial·scanned<40·started===scanned·max≤3 |
| 8 | non-cooperative optional context | deadline 6s / item 4s (optional 3s, 격리 1s) | contextUnavailable 6·completed 6·max≤2·대체 작업 금지 |
| 9 | matched cards reuse | 즉시 작업 예산 30s | 심볼당 candles/context 1회 |

**assert 변경 0건 근거**: `git diff -U0`에서 `assert.` 및 `test('` 로 시작하는 추가·삭제 라인 0건 (101 insertions / 30 deletions = 주석·옵션·헬퍼).

## 5. 제품 정책에 대한 판단 (정직 기록)

- 스캐너는 **완료 0건 + 실패(타임아웃 포함)** 시 `ScanProviderUnavailableError`를 던진다. 이번 재현에서 이 경로가 deadline-유발 타임아웃으로도 열릴 수 있음을 확인했지만, **제품 결함으로 확정하지 않았고 정책도 바꾸지 않았다**. 테스트는 주입 시계로 "예산이 실제로 소진되는" 상황을 결정론적으로 만들어 계약을 검증한다.
- `runBoundedWorkPool`의 takeNext / retireLane / deadlineExhausted 로직은 **무변경**이다.

## 6. 전체 검증

| 검증 | 결과 |
|---|---|
| 대상 2파일 | **56/56 PASS** |
| `api-server` tsc | EXIT 0 |
| `api-server` unit | **2858/2858 PASS** |
| `api-server` unit (3 busy loop 동시) | **2858/2858 PASS** (465.9s) |
| `stock-analyzer` tsc | EXIT 0 |
| `stock-analyzer` unit | **397/397 PASS** |
| `stock-analyzer` build | PASS (PWA precache 141) |

## 7. 인벤토리·큐 / 18차 선택

- inventory: `auditRound='round17'`, `audit17` 블록(원인·재현·수정·테스트·잔여 없음).
- queue: total **29** / OPEN **2** / DONE **20** / BLOCKED **7**
  - `P3-WORK-POOL-TIMING-FLAKE-RESIDUAL` → **DONE** (round 17)
  - 신규 OPEN `P3-SIGNAL-EVAL-POST-BARS-SOURCE` (사후 확정 봉 원천 연결)
- 18차 자동 선택: **P3-SIGNAL-EVAL-POST-BARS-SOURCE**
- 남은 OPEN 중 `P1-1-LOOP-SCHEDULER`는 **approvalRequired=true**(실행 금지).

## 8. BLOCKED / 승인 대기 유지

P0-DEPLOY-SHA-LINEAGE · P1-AUTHENTICATED-READONLY-PROBE · P2-2-MOBILE-PC-UI-VERIFY · E2E-AUTHENTICATED-USER-FLOW · P3-RESEARCH-LOOP-HASH · P3-STAGE6-H1 · P3-SCANNER-FEED-EVAL-EVIDENCE (7건, PASS 위장 없음)

- bridge-sync는 **PM2 online 구 코드** 실행 중(재시작·배포 0건).
- 16차 Outcome 확정 **0건**(사후 OHLC 부재), 수익성 미검증 사실 유지.

## 9. 보호 대상 전후 무결성

| 대상 | 값 |
|---|---|
| HEAD | `1c9124231` (branch `agent/research-ui-markets-20261202`) |
| 크론 | 42줄 / `d4fb761517bd11c263a996fedaa4f64ab1d32f18` |
| BTC Grid 데몬 | PID 4022323 생존 |
| funding-v2 | `923103039780502db694…` |
| derivatives-suite | `c63bc2256862474e7eb6…` |
| protected-manifest | `de7a7335cbdc9f373cab…` |
| Stage2 SHA256SUMS | 42/42 OK |
| PM2 | 26 online |
| healthz | 200 (:8080) |

배포·PM2 재시작·main 병합/push·실계좌 주문·거래소 쓰기·Virgin Holdout 개봉 **0건**.

## 10. 한계 (PASS 과장 금지)

- 이번에 수정한 것은 **관측된 9개 시나리오**다. 두 파일의 다른 테스트(및 전체 스위트 2,858건)에 남은 잠재적 wall-clock 의존을 전수 제거했다고 주장하지 않는다. 3·6 burner 반복과 부하 전체 스위트에서 재현되지 않았다는 사실만 보고한다.
