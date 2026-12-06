# 13차 자율 실행 사이클 — P3-WORK-POOL-TIMING-FLAKE

전체 스위트/동시 부하에서 간헐 실패하던 bounded-work-pool · bounded-scanner 타이밍 계약을 **재현 → 원인 규명 → 최소 수정 → 부하 반복 검증**했다.
결론: **제품 로직 결함이 아니라 테스트의 wall-clock 예산 의존**이 원인이었고, 그 과정에서 실제 결함 1건(주입 시계 무시)을 찾아 고쳤다.
단정·임계값(동시성/예산/cooldown/기대값)은 **하나도 낮추지 않았고**, assert 변경 0건이다.

## 1. 재현 (읽기 전용 하네스)

`tools/app-audit/out/repro-bounded-work-pool-flake.sh` — 2코어 호스트에 busy loop 3개를 띄워 CPU 경쟁을 만들고 두 테스트 파일을 반복 실행한다.

| 상태 | 반복 | 실패 | 관측 |
|---|---|---|---|
| 수정 전 | 12 | **11** | `15!==18`(완료 15/18), 컨텍스트 `calls 2!==6`·거짓 unavailable 4, `4!==6`, CIRCUIT_OPEN 기대 붕괴 |
| 수정 후 | 24 (+하네스 3) | **0** | 전 항목 통과 |

수정 전 실패 테스트(11종): normal work / fast provider parallelism / per-item timeout / process-wide admission cooldown / mixed cooperative / permanently hung provider / market listing collector / caller abort / healthy optional context / normal scan(deadline) / some item timeouts.

## 2. 근본 원인

1. **테스트가 wall-clock 예산에 의존**: provider 지연을 실제 `setTimeout(2~12ms)`로 흉내 내고, 그 작업이 25~200ms 예산 안에 끝난다고 단정. 호스트가 바쁘면 타이머 콜백이 수십~수백 ms 밀려 풀이 **정직하게** `timed_out`/`partial`을 보고 → "타임아웃 없음" 단정이 깨졌다.
2. **선택 컨텍스트 대기자 해제를 매크로태스크로 미룸**: 10ms×3웨이브를 150ms 데드라인 안에 끝낸다고 단정했고, `setImmediate` 해제가 늦으면 150ms 타이머가 먼저 발화해 4건이 거짓 `unavailable`이 됐다.
3. **서킷 cooldown을 wall-clock에 위임**: 부하로 100ms가 지나면 서킷이 먼저 닫혀 `CIRCUIT_OPEN` 기대가 깨졌다.
4. **실제 결함 1건**: 스캐너 선택 컨텍스트 데드라인만 주입 가능한 `dependencies.now`를 무시하고 `Date.now()`를 직접 사용 → 풀 본체(`startedAt`/`remainingMs`)와 **다른 시계**로 예산을 계산했다.

풀의 부기(bookkeeping)는 일관됐다: 논리/물리 잔여 작업, `timedOutOutstanding`, 용량 거부 카운터, 서킷 상태가 서로 어긋난 사례가 없었다 → **관측 실패는 전부 "예산 소진을 정상 보고한 결과"**였다.

## 3. 수정 내역 (최소)

| 파일 | 성격 | 내용 |
|---|---|---|
| `api-server/src/services/bounded-scanner.service.ts` | 제품 | `acquireOptionalContextSlot`/`loadOptionalContext`가 `dependencies.now`를 받아 데드라인 계산·만료 판정에 사용(`Date.now` 2곳 제거). 기본값이 `Date.now`라 런타임 동작 불변 |
| `api-server/src/lib/bounded-work-pool.test.ts` | 테스트 결정성 | 성공 기대 구간의 모의 작업을 `delay(2/5/8/12ms)` → 마이크로태스크 양보로 교체, 취소 테스트는 5ms 타이머 대신 시작 직후 결정론적 abort, admission/서킷 테스트에 가상 시계 주입 |
| `api-server/src/services/bounded-scanner.service.test.ts` | 테스트 결정성 | 예산 판정 테스트 6건에 고정 시계 주입, 선택 컨텍스트 상한 테스트는 `wait(10)` 3웨이브 → 2슬롯 결정론적 게이트(같은 마이크로태스크 구간 해제) |

**불변식 유지**: fulfilled/rejected/timedOut 카운트, `maxConcurrency`/관측 상한, `rejectedCapacityTotal=0`, `physicalOutstanding`/`lateSettledTotal`, `circuitState` open/closed, `contextUnavailableCount`·`partial`, `completedCount`·`cards` — 전부 그대로 검증한다.
실제 타이머가 필요한 timeout 항목(120ms 작업, 미해결 promise)은 **계속 실제 타이머**로 검증한다.

## 4. 검증 결과

- 부하 하네스: **0/24 실패**(수정 전 11/12 실패), 하네스 자체 재실행 0/3
- 전체 백엔드 unit: **2827/2827 PASS ×2회**
- backend typecheck **PASS** / frontend typecheck **PASS** / frontend unit **397/397 PASS** / frontend build **PASS**
- `P1-AUTHENTICATED-READONLY-PROBE` 등 인증/계좌 의존 항목은 이번에도 실호출 불가 → BLOCKED 유지(가짜 PASS 없음)

## 5. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` · crontab 42줄 `d4fb761517bd…` · BTC Grid 데몬 PID 4022323 생존 · funding-v2 `923103039780502db694…` · derivatives `c63bc2256862474e7eb6…` · protected-manifest `de7a7335cbdc9f373cab…` · Stage2 SHA256SUMS **42/42 OK** · PM2 **26 online** · healthz **200**(:8080).
배포 0 · PM2 재시작 0 · main 병합 0 · push 0 · 실주문 0 · executionAuthority NONE 유지.

## 6. 인벤토리 · 큐 갱신 및 14차 선택

- 인벤토리: `auditRound='round13'`, `audit13`(하네스·재현 전/후·테스트) 추가
- 큐: `P3-WORK-POOL-TIMING-FLAKE` → **DONE**(completedRound 13, evidence 5건, 결과 요약 기록)
- counts: total **24** / OPEN **2** / DONE **16** / BLOCKED **6**
- BLOCKED 유지 6건: P0-DEPLOY-SHA-LINEAGE, P1-AUTHENTICATED-READONLY-PROBE, P2-2-MOBILE-PC-UI-VERIFY, E2E-AUTHENTICATED-USER-FLOW, P3-RESEARCH-LOOP-HASH, P3-STAGE6-H1
- OPEN 유지 2건: P1-1-LOOP-SCHEDULER(승인 필요), P3-SIGNAL-EVAL-SAMPLE-PRODUCER
- `next-task.mjs` → **`P3-SIGNAL-EVAL-SAMPLE-PRODUCER`** (14차 자동 선택)
