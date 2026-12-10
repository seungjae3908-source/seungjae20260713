# ROUND 91 — 자율 연속 실행(Continuous Execution) 수정 및 실증

기준 시각: 2026-12-05 22:2x KST · 브랜치 `agent/research-ui-markets-20261202` · HEAD `7036491a9`

## 0. 한 줄 결론

기존 ai-dev-loop 은 **"실행 진입점을 아무도 호출하지 않았고"(cron/systemd/PM2 등록 0건),
게다가 진입점이 사이클 1회로 스스로 종료**했다. 이 두 가지 중단 원인을 직접 고쳐
`task select → 조사 → 구현 → 테스트 → Gemini/Groq 교차검토 → 실패 시 롤백 → 기록 → 다음 작업 자동 선택`
을 **한 프로세스에서 반복**하게 만들고, 격리된 안전 작업 3건을 **실제로 연속 실행**해 증명했다.
새 개발 시스템을 만들지 않았고(기존 loop-runner/queue/checkpoint/교차검토 그대로 사용), 보호 상태는 불변이다.

## 1. 실제로 조사한 중단 원인 (기존 시스템 그대로)

| # | 원인 | 증거 |
|---|---|---|
| C-1 | **실행 주체 없음** — `run-ai-dev-cycle.mjs` 를 호출하는 cron/systemd/PM2 항목이 0건 | `crontab -l \| grep -E 'loop\|dev-cycle'` → auto-dev 4건은 `#PAUSED-20261130#` 주석 처리, 나머지는 video/research 전용 |
| C-2 | **사이클 1회 종료** — `maxTasksPerRun: Number(argValue('--max-tasks','1'))` 하드코딩, COMPLETED 후 큐 DONE 기록만 하고 `process` 종료 | 수정 전 `run-ai-dev-cycle.mjs:131,206-225` |
| C-3 | **DONE 후 재호출 없음** — 다음 작업을 호출하는 코드가 어디에도 없음 | 동일 |
| C-4 | **유령 lease** — worker 가 `kill -9` 로 죽으면 `leaseUntilMs`(30분) 때문에 재시작이 전부 `LEASE_HELD` 로 막힘 | `checkpoint-store.acquireLeaseV1` 은 시간만 검사, pid 생존 미검사 |
| C-5 | **규제/쿼터 정지가 곧 종료** — `PAUSED_PEAK`/`PAUSED_QUOTA` 를 재개하는 주체가 없음 | loop-runner 는 상태만 기록하고 반환 |
| C-6 | **큐 상태 전이 경로 불일치** — 임의 `queue:merge` 로는 DONE 전이가 되지 않고 `planCompletionV1` 경로만 유효 | 실행기 내부에서만 `planCompletionV1` 사용 |

## 2. 고친 내용(기존 파일 최소 수정)

### 2-1 `tools/app-audit/run-ai-dev-cycle.mjs` — 연속 실행 엔진으로 확장(재작성 아님)
- `--continuous` 신설: **작업 1건 완료 시 같은 프로세스가 다음 OPEN 작업을 스스로 선택해 계속 실행**.
- `--queue <path>` 신설: 격리 큐로 실증 가능(운영 큐 오염 없이).
- 사이클 예산: `--max-tasks`, `--max-attempts`, `--max-ai-calls`, `--max-ai-calls-total`, `--max-cycles`, `--sleep-ms`.
- 사이클 판정 함수 `decideNext()`: `executed>0 → AUTO_NEXT_TASK`, `NO_CANDIDATE_TASK → CHECK_QUEUE`,
  `PAUSED_PEAK|PAUSED_QUOTA → STOP(재개 주체=watchdog)`, `LEASE_HELD → DUPLICATE_WORKER`,
  `DEEPSEEK_NOT_ENABLED → PROVIDER_UNAVAILABLE`, 예외 → `BACKOFF`.
- **조용한 정지 금지**: 항상 `exitReason` 을 남기고 `continuous.jsonl` 에 사이클 이벤트를 append.
- 완료 작업은 오직 `planCompletionV1` 로 DONE 처리(C-6 해결).
- 실행 불가 작업(시도소진/쿨다운/승인필요)을 제외한 `countRunnableTasks()` 로 **무한 재시도 차단**.
- 후보 0건이면 `replenishQueue()` 로 앱 미완성 목록(checkpoint.remainingTasks)에서 새 작업을 **자동 등록**
  (자동 등록분은 `approvalRequired=true` → 사람 검토 없이 실행되지 않음).

### 2-2 `lib/ai-dev-loop/checkpoint-store.mjs` — 유령 lease 회수 추가(C-4)
- `reclaimStaleLeaseV1()` 신설: owner 문자열에서 pid 파싱 → `process.kill(pid,0)` 로 생존 확인.
  **죽은 pid 일 때만** lease 제거(`STALE_LEASE_RECLAIMED`), 살아 있으면 `OWNER_ALIVE` 로 거부(중복 실행 방지 유지),
  pid 불명이면 `UNKNOWN_OWNER` 로 손대지 않음(fail-closed).
- 테스트 4건 추가(회수/보존/불명/무lease). `checkpoint-store.test.mjs` **12/12 PASS**.

### 2-3 `tools/app-audit/ai-dev-watchdog.mjs` — 신설(누락된 스케줄러/감시자)
- 보호 cron 해시와 PM2 프로세스 수를 건드리지 않기 위해 **독립 데몬**으로 구현.
- lock(O_EXCL + pid 생존)으로 **중복 감시자 차단**(실측: 두 번째 기동 `WATCHDOG_ALREADY_RUNNING`).
- 자식이 비정상 종료하면 백오프 재시작, 1시간 재시작 상한 6회(무한 재시작 방지),
  `PAUSED_PEAK/QUOTA` 는 15분 대기 후 재시도(쿼터/피크로 영구 정지하지 않음), 후보 없음은 10분 유휴 후 재확인(신규 작업 반영).
- `--status` 로 상태/heartbeat 조회, SIGTERM 즉시 반응(대기 중에도 종료).

### 2-4 회귀 테스트 정리(거짓 실패 제거)
- `queue-merge-writer.test.mjs` 2건이 **큐 총계를 82로 상수 고정**해 라운드90 승인 병합(→90건) 이후 항상 실패했다.
  총계 상수 대신 **불변식**(상태합=총계, done≥63, total≥82, 기존 항목 id 기준 무변형/무삭제, 레거시 writer 동결)으로 교체.
- `npm run test:ai-dev-loop` → **97/97 PASS** (기존 93 + lease 회수 4).

## 3. 격리 실증 — 실제 실행 로그

격리 대상: `tools/app-audit/sandbox/r91/task-{a,b,c}.mjs` (앱 런타임에서 import 되지 않는 샌드박스)
격리 큐: `docs/app-audit-next-queue.round91-rehearsal.json` · 격리 상태: `/root/qa-staging/data/ai-dev-rehearsal`

### 증명 1 — 작업 완료 후 다음 작업 자동 실행 (사용자 명령 0)
```
{"cycle":1,"status":"TASK_BUDGET_EXHAUSTED","executed":[{"taskId":"R91-REHEARSAL-A","crossReview":"AGREED"}],"aiCalls":3}
{"cycle":2,"status":"TASK_BUDGET_EXHAUSTED","executed":[{"taskId":"R91-REHEARSAL-B","crossReview":"AGREED"}],"aiCalls":3}
{"cycle":3,"status":"COMPLETED","executed":[{"taskId":"R91-REHEARSAL-C","crossReview":"AGREED"}],"aiCalls":3}
{"cycle":4,"status":"NO_CANDIDATE_TASK","executed":[]}
final: {"exitReason":"NO_RUNNABLE_TASK","executedTasks":["R91-REHEARSAL-A","R91-REHEARSAL-B","R91-REHEARSAL-C"]}
```

### 증명 2 — 연속 3건이 "실제 코드 변경 + 테스트 + 교차검토"로 실행됨
| 작업 | AI 가 쓴 실제 구현 | 테스트 | 교차검토 |
|---|---|---|---|
| A `average()` | `if(!values.length) return null; return values.reduce(...)/values.length` | 4/4 PASS (사전 1/4) | Gemini+Groq AGREED |
| B `formatBps()` | `if(!Number.isFinite(value)) return '—'; return \`${value.toFixed(2)}bp\`` | 2/2 PASS (사전 0/2) | AGREED |
| C `chunkRows()` | 정수 검증 후 `RangeError`, size 단위 분할 | 3/3 PASS (사전 0/3) | AGREED |

큐 상태: `{total:3, open:0, done:3}` — 세 건 모두 `planCompletionV1` 경로로 DONE 전이(증거: `crossReview:AGREED`).

### 증명 3 — 프로세스 강제 종료 후 체크포인트 자동 복구 (중복 실행 0)
- A 완료 직후, B 가 `phase=PLAN` 일 때 실제 worker pid 를 `SIGKILL` → 사망 후에도 lease 파일이 남음(`owner continuous:392896`).
- 재시작 로그:
```
{"event":"LEASE_RECLAIMED","reason":"STALE_LEASE_RECLAIMED","holder":"continuous:392896","pid":392896}
{"event":"RESUME_DECISION","reason":"RESUME_FROM_PHASE","phase":"PLAN"}
{"event":"TASK_DONE","taskId":"R91-REHEARSAL-B","crossReview":"AGREED"}
{"event":"RESUME_DECISION","reason":"START_NEW_TASK"}
{"event":"TASK_DONE","taskId":"R91-REHEARSAL-C","crossReview":"AGREED"}
```
- 중복 실행 검사: `TASK_DONE = [A,B,C]`, 중복 **없음**, `taskAttempts = {A:1,B:1,C:1}`.

### 중복 worker 차단 실측
```
$ node ai-dev-watchdog.mjs --status            → {"running": true, ...}
$ node ai-dev-watchdog.mjs                     → watchdog not started: WATCHDOG_ALREADY_RUNNING (holder pid 393497)
```

## 4. 실제 큐 가동 결과(운영, 실시간)

`/var/lib/investment-research-production/ai-dev-loop` 감시자 기동(pid 393592), 첫 사이클에서 **실제 결함을 발견**:
```
{"event":"CYCLE_RESULT","cycle":1,"status":"TASK_BUDGET_EXHAUSTED",
 "isolated":[{"taskId":"P1-MOBILE-CHART-DEFAULT-TAB","code":"TEST_COMMAND_NOT_CONFIGURED"}],"aiCalls":1}
{"event":"TASK_PATCH_ROLLED_BACK","taskId":"P1-MOBILE-CHART-DEFAULT-TAB","errorCode":"TEST_COMMAND_NOT_CONFIGURED",
 "restored":["docs/app-audit-round90-report.md"],"failed":[]}
{"event":"TASK_RETRY_TOO_SOON","taskId":"P1-MOBILE-CHART-DEFAULT-TAB","gapMs":41389}
```
- 의미 ①: 실패한 패치가 **자동 롤백**됐다(미검증 코드가 작업 트리에 남지 않음).
- 의미 ②: 실패는 그 작업만 격리하고 다음 작업으로 넘어간다(중단 없음).
- **신규 결함 D-91-1 발견**: 큐 항목에 `runCommand` 가 없으면 검증 자체가 불가능해 `TEST_COMMAND_NOT_CONFIGURED` 로 시도만 소모된다.
  → 다음 작업으로 등록 필요(런커맨드 없는 항목은 실행 전 BLOCKED 처리 또는 runCommand 필수 스키마 검증).

## 5. 보호 상태 (라운드 종료 시 재측정)

| 항목 | 값 | 판정 |
|---|---|---|
| cron sha1 (42줄) | `d4fb761517bd` | 불변 |
| PM2 | 26/26 online (`stock-app` restarts 66) | 불변(감시자는 PM2 미등록) |
| BTC Grid daemon | pid `4022323` alive | 불변 |
| `/healthz` · `/api/health` | 200 · 200 | 정상 |
| REAL_ORDER_ENABLED / PRIVATE_TRADING_API_ALLOWED | false / false | 불변 |
| LIVE_TRADING / FUTURES_LIVE_EXECUTION_AUTHORITY | false / NONE | 불변 |
| 실주문·취소·출금·자금이동 | 0건 (safety invariants 전부 false, `orderAllowed:false`) | 위반 없음 |
| 운영 DB 쓰기 | 0건 | — |

## 6. 남은 일 / 다음 자동 작업

1. **D-91-1**: `runCommand` 없는 큐 항목의 실행 전 차단 또는 runCommand 필수화(이번 라운드에서 발견).
2. `P1-MULTI-CHART-LAYOUT` 등 대형 항목은 변경량 예산(80줄)에서 `PATCH_BUDGET_EXCEEDED` 로 격리될 가능성이 높다
   → 작업을 1파일 단위로 쪼개는 규칙 필요.
3. 감시자는 계속 동작 중이며, OPEN 실행가능 항목이 소진되면 10분 유휴 후 재확인 + 미완성 목록에서 새 작업 자동 등록.

## 7. 롤백 방법

```bash
# 코드(이번 라운드 산출물은 모두 비보호 신규/수정 파일)
git checkout -- tools/app-audit/lib/ai-dev-loop/queue-merge-writer.test.mjs
git checkout -- tools/app-audit/run-ai-dev-cycle.mjs tools/app-audit/lib/ai-dev-loop/checkpoint-store.mjs
rm -f tools/app-audit/ai-dev-watchdog.mjs docs/app-audit-next-queue.round91-rehearsal.json
rm -rf tools/app-audit/sandbox/r91
# 감시자 중단(연속 실행 정지)
kill -TERM $(python3 -c "import json;print(json.load(open('/var/lib/investment-research-production/ai-dev-loop/watchdog.lock'))['pid'])")
```
운영 배포·PM2·cron·DB 변경은 이번 라운드에 **없음**(롤백 대상 아님).

---

## 8. 추가 수정 — 실 운영 큐에서 발견한 "성과 없는 연속 실행" 원인 제거 (D-91-1)

### 8-1 발견
연속 실행기를 실제 큐에 붙인 첫 사이클에서, 실행 가능(approvalRequired=false) OPEN 7건 **전부** `runCommand` 가 없어
아래가 반복되고 있었다(유료 DeepSeek 호출 후 테스트 단계에서 실패 → 시도 소모 → 격리):
```
{"event":"CYCLE_RESULT","cycle":1,"isolated":[{"taskId":"P1-MOBILE-CHART-DEFAULT-TAB","code":"TEST_COMMAND_NOT_CONFIGURED"}],"aiCalls":1}
{"event":"TASK_PATCH_ROLLED_BACK","restored":["docs/app-audit-round90-report.md"],"failed":[]}
```

### 8-2 수정
- 신설 `lib/ai-dev-loop/task-verifiability.mjs` — `verifiableCommandOf()` / `splitVerifiableV1()` (순수 함수).
  검증 명령이 없거나 허용목록(v2) 밖이면 **AI 호출 전에 후보에서 제외**한다(작업을 BLOCKED 로 바꾸지 않아 백로그는 보존).
- `run-ai-dev-cycle.mjs` 가 이 판정을 사용하고, 제외 사유를 `TASKS_NOT_VERIFIABLE` 로 원장에 남긴다.
- 종료 사유 구분: 실행가능 항목이 있는데 전부 검증 불가면 `NO_VERIFIABLE_TASK`(감시자는 유휴 후 재확인).
- 단위 테스트 4건 신설 → 전체 `101/101 PASS`.

### 8-3 수정 후 실측(운영 큐, 실제 실행)
```
{"cycle":1,"status":"NO_CANDIDATE_TASK","executed":[],"isolated":[],"aiCalls":0}
TASKS_NOT_VERIFIABLE {"tasks":[{"id":"P1-MULTI-CHART-LAYOUT","reason":"RUN_COMMAND_MISSING"}, ...7건]}
final: {"exitReason":"NO_VERIFIABLE_TASK","aiCallsUsed":0}
```
→ **AI 호출 0회, 시도 소모 0회**로 정지 사유가 정확히 기록된다(이전: 유료 호출 후 실패·격리).

### 8-4 큐 정리 및 자동 등록(승인된 병합 경로만 사용)
- 백업 `a00a5b0dbb39` (total 93) → 완료 전이 1건 + 신규 1건 → **total 94 / open 21 / done 64 / blocked 9 / round 91**, `docIntegrity true`.
- `P1-MOBILE-CHART-DEFAULT-TAB` → **DONE**(근거: round90 에서 실제 구현·배포·모바일 390x844 브라우저 검증 canvas=7 ovf=0). 이전 라운드에서 임의 merge 로는 전이가 안 되던 문제는 `planCompletionV1` 경로로 해결됨을 실측.
- `P1-VERIFIABLE-TASK-HARNESS` 신규 등록(approvalRequired=true): 남은 6개 항목에 실행 가능한 단위 테스트/런커맨드를 먼저 부여해야 연속 실행이 실제 기능 작업을 완료할 수 있다.
- 감시자의 `replenishQueue()` 가 앱 미완성 목록에서 **자동으로 3건 추가 등록**(`CONTINUOUS_REPLENISH added:3`) — "OPEN 이 없어지면 새 작업 생성" 요구가 실제로 동작함을 확인.

### 8-5 운영 감시자 상태
```
$ ai-dev-watchdog.mjs --status
{"running": true, "pid": 395133, "heartbeat": {"event":"WATCHDOG_RUN","exitReason":"NO_VERIFIABLE_TASK"}}
watchdog.jsonl: {"event":"WATCHDOG_IDLE","reason":"NO_VERIFIABLE_TASK","idleMs":900000}
```
감시자는 15분 유휴 후 재확인하며, 검증 가능한 작업이 큐에 추가되면 **사용자 명령 없이** 자동으로 실행을 재개한다.

### 8-6 남은 구조적 결론(정직한 한계)
ai-dev-loop 의 테스트 계약은 `node --test <파일>` / `tsc --noEmit` 만 허용한다.
남은 6개 항목은 UI/브라우저 기능이라 이 계약만으로는 통과 판정이 불가능하다 →
`P1-VERIFIABLE-TASK-HARNESS`(순수 로직 분리 + 단위 테스트)가 선행되어야 하며, 그것이 다음 자동 작업이다.
