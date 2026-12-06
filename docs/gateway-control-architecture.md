# Goose Gateway Control Plane (Telegram /stop · /status · /resume · 대화)

작성: ROUND 92-GW · 대상: 기존 Goose Telegram Gateway + 기존 앱 봇(@jisik_signal_bot) · **새 봇 생성 없음**

## 1. 문제

- Goose 1.60.1 의 gateway 는 `status/start/stop/pair` 만 제공하고, 슬래시 명령 목록에 `/stop`·`/resume` 이 없다.
- Gateway 프로세스가 getUpdates 를 소비하므로 같은 봇 토큰으로 두 번째 폴러를 붙이면 `409 Conflict` 로 Gateway 가 죽는다.
- 장시간 DeepSeek 작업 중에는 사용자 메시지가 처리되지 않아 "말을 걸어도 답이 없는" 상태가 된다.
- "중단했습니다"라고 답하면서 실제로는 아무 것도 죽이지 않는 응답은 금지된다.

## 2. 구조

```
Telegram ──(기존 앱 봇 getUpdates)──────────> controller poll  ─┐
         ──(기존 Goose 봇: sessions.db 읽기 + sendMessage)──> controller bridge ─┤
                                                                                ▼
                                                                     commands.mjs (권한·라우팅)
                                                                              │
                     ┌──────────────────────┬──────────────────────┬──────────┴─────────┐
                     ▼                      ▼                      ▼                    ▼
               stopTasks()            buildStatus()            resume()           switchGoal()
             /proc+starttime 검증   /proc+체크포인트 교차       체크포인트 재개      중단→검증→보존→시작
                     │
                     ▼
        작업 프로세스(detached, 자체 pgid) ── registry {pid, pgid, starttime, dockerIds}
                     │
                     ▼
        instruction-queue(영속 FIFO) ──> controller dispatch (앞 작업 종료 후 순서대로)
```

## 3. 명령 의미

| 입력 | 동작 |
|---|---|
| `/stop` | STOPPED 를 **먼저** 디스크에 기록 → 프로세스 그룹 SIGTERM → 유예(6s) → 살아남은 것만 SIGKILL → `/proc` 재검증 → Docker 컨테이너 중단. 코드/git/체크포인트/큐는 보존 |
| `/status` | 실제 `/proc` + registry + checkpoint + queue + instruction queue 를 교차 확인. 살아있는 pid 가 없으면 "실행 PID 없음" |
| `/resume` | STOPPED 확인 → 자식 종료 확인 → RUNNING 기록 → 워커 기동(`--no-replenish`, 완료 작업 재실행 없음) |
| `/new <목표>` | 즉시 전환: 기존 작업 중단·검증·체크포인트 보존 후 새 작업 |
| 일반 문장 | **작업 중이면** 접수 응답 + 대기열 저장(현재 작업 유지). **작업이 없으면** 즉시 답변(무료 Gemini, 실패 시 결정론적 요약) |
| `/stop`·`/status`·`/resume` | 작업 중에도 대기열을 우회해 즉시 실행 |

## 4. 상태 파일 (`<stateRoot>/ai-dev-loop/control/`)

| 파일 | 내용 |
|---|---|
| `stop-state.json` | STOPPED/RUNNING + stopSeq + 마지막 중단 시각·사유·검증 결과. 재시작 후 자동 재개 차단의 근거 |
| `registry.json` | 추적 작업 {taskId, role, pid, pgid, starttime, state, dockerIds, supervisor} |
| `instructions.json` | 지시 대기열 {seq FIFO, status PENDING/PROCESSING/DONE/BLOCKED/SUPERSEDED, dedupeKey} |
| `directives.jsonl` + `directives-ack.json` | 대화 흐름 → 작업 흐름 지시 전달(append-only + ack) |
| `commands.jsonl` | 명령/발송/중단 감사 로그 |
| `app-bot-offset.json` | 앱 봇 getUpdates offset(재시작 시 같은 update 재처리 방지) |
| `goose-bridge-cursor.json` (+`.bak`) | **세션별** bridge 읽기 커서. `{lastHandledId, sessions:{sid:cursor}}` |
| `goose-bridge-offset.json` | 레거시(읽기 전용). 최초 1회 `lastHandledId` 로 승계하고 이후 쓰지 않음 |
| `*-poller.lock`, `control.lock` | 중복 폴러·중복 명령 실행 방지 |

## 5. 안전 장치

- **PID 재사용 방지**: `/proc/<pid>/stat` 의 starttime 을 등록 시점 값과 대조. 불일치면 대상에서 제외.
- **보호 프로세스**: PID 1, 자기 자신, Goose Gateway, PM2 daemon, BTC Grid(`paper-forward/daemon.js`), tmux 세션 셸, supervisor 로 등록된 watchdog 은 `/stop` 대상에서 제외.
- **Docker**: 프로세스가 아니므로 `containerd-shim ... -id <hex>` cmdline 에서 컨테이너 ID 를 수집해 `docker stop` → 살아있으면 `docker kill` → `inspect` 로 재확인.
- **원자성**: 모든 상태 파일은 tmp → fsync → rename. 손상 파일은 "없음"으로 취급(fail-safe).
- **재개 순서**: STOPPED 기록 → (검증) → RUNNING 기록 → 워커 기동. 역순이면 워커가 스스로 멈춘다.
- **작업 중 대화**: 대화 경로는 작업 프로세스를 건드리지 않는다. 지시는 큐에만 쌓이고, 처리기(dispatch)가 앞 작업 종료 후 FIFO 로 실행한다.
- **실거래 금지**: 이 모듈에는 주문/취소/출금/자금이동 코드가 없다. 운영 env `REAL_ORDER_ENABLED=false`, `PRIVATE_TRADING_API_ALLOWED=false`, `LIVE_TRADING=false`, `FUTURES_LIVE_EXECUTION_AUTHORITY=NONE` 유지.

## 6. 운영

```bash
# 상태
node tools/app-audit/gateway-control/controller.mjs --state-root /var/lib/investment-research-production status
# 지시 대기열
... queue
# 수동 중단/재개
... stop | resume
# 상주 4개 흐름(systemd 로 운영)
... poll          # 기존 앱 봇 수신
... bridge        # 기존 Goose 봇 세션 읽기 + 응답(세션별 커서)
... dispatch --send  # 순차 처리 + 실제 발송
```

systemd 유닛: `ops/systemd/goose-gateway.service` (텔레그램 getUpdates 수신) +
`ops/systemd/goose-gateway-control-{poll,bridge,dispatch}.service`.
설치/갱신은 `ops/systemd/register-gateway-control.sh --apply` (기본 dry-run).

```bash
systemctl status goose-gateway goose-gateway-control-{poll,bridge,dispatch} --no-pager
journalctl -u goose-gateway -f
```

주의: 게이트웨이는 `--bot-token` 이 **필수**(goose 1.60.1). 유닛은 `EnvironmentFile` 로 토큰을 넣지만
systemd 가 ExecStart 인자를 확장하므로 `/proc/<pid>/cmdline` 에 토큰이 보인다(같은 호스트 root 만 열람 가능).
호스트를 공유하는 사용자가 있으면 토큰을 회전하고 전용 계정/컨테이너로 분리해야 한다.

## 7. 테스트

```bash
node --test tools/app-audit/gateway-control/*.test.mjs      # 250 tests
node tools/app-audit/gateway-control/isolated-control-e2e.mjs   # 14/14 격리 시나리오
node --test tools/app-audit/lib/ai-dev-loop/*.test.mjs      # 101 tests (회귀)
```
실측 시나리오: 장기 작업 중 `/stop`(손자 포함 종료 확인) · `/status` STOPPED · watchdog 재시작 후 미재개 · `/resume` 체크포인트 · 작업 중 새 목표 전환 · 중복 `/stop`/`/resume` · 작업 중 연속 메시지 3~6건 접수→FIFO 처리 · PROCESSING 크래시 복구.

## 8. 2026-12-06 보강 — 세션 회전 · 턴 인터럽트 · 순서 변경 · 재개 위임

실측 증상: ① "멈춰"라고 해도 이전 작업이 계속됨 ② 작업 중 말을 걸어도 응답이 없음
③ 다른 작업을 먼저 / 순서 변경이 불가능 ④ 중단 후 `/new` 를 해도 기존 작업이 이어짐.

원인(실측):
- bridge 가 `--session-id 20261126_1` **고정**으로 messages 를 읽었다. 대화는 `20261206_1` 로 회전한 뒤였고,
  그 순간부터 사용자의 `/stop`·질문을 하나도 보지 못했다.
- `/stop` 의 대상 해석이 registry·패턴에만 의존해 `roots = []`, `tree pids = []` 였다.
  Gateway 세션(`goose session`) 안에서 도는 작업은 어디에도 걸리지 않아 "죽일 대상 0건"인데
  "중단했습니다" 라고 응답했다(거짓 성공).
- 자연어 `지금 하던거 멈춰` 가 `detectStopIntent` 에서 `isStop:false` 로 분류됐다.

구조 변경:

| 파일 | 역할 |
|---|---|
| `session-resolver.mjs` | 매 회차 활성 세션 재계산. **텔레그램 발화(metadata `agentVisible:false`)** 가 있는 세션을 우선 선택하고, 사용자가 직접 연 터미널 세션이 더 최근이어도 그 세션을 고른다(reason `GATEWAY_SESSION`). cursor 는 세션과 무관한 DB 전역 `max(id)` |
| `agent-turn.mjs` | `goose session`/`goose run` 턴을 찾아 **그 턴의 작업 자식만** 종료(세션 프로세스·MCP 서버는 보존, 자기 자신/조상 턴은 제외). TERM → 유예 → KILL → 생존 재검증 |
| `task-control.mjs` | `hasRealWork` 가 세션 턴의 작업 자식을 "진짜 작업"으로 판정. STOPPED 동안 재수거(`turnKilled`) |
| `runtime.mjs` | `stop` 이 턴 자식을 **동시에** 인터럽트하고 `sessionId` 를 stop-state 에 기록. `resumeSession`/`resumePrevious` 는 기록된 세션으로 이어받고, 살아있는 대화 세션이 있으면 **별도 `goose run` 을 띄우지 않고 그 세션에 위임**(`RESUME_DELEGATED_TO_SESSION`)해 같은 작업이 두 번 실행되는 것을 막는다 |
| `instruction-queue.mjs` | `priority` 추가. 대기열은 priority desc → seq asc. `promote`/`demote`/`cancel` |
| `commands.mjs` | 중단 표현 13종·재개 4종·순서 변경(ordinal/ORDER/DEMOTE) 인식. `/stop` 응답에서 거짓 성공 제거(작업 0건 + 유휴 → "이미 멈춰 있습니다", 잔존 PID → "중단 미완료") |
| `controller.mjs` | bridge 세션 하드코딩 제거(매 회차 resolver), `--from-start` 는 저장 커서를 무시하고 0부터 |
| `status-report.mjs` | 상태 보고에 세션 턴/작업 자식/대화 세션 표시(`/stop` 대상 판정 근거 노출) |

명령 의미 추가:

| 입력 | 동작 |
|---|---|
| `멈춰` / `지금 하던거 멈춰` / `작업 중단해` / `그만` / `스톱` | 세션 프로세스는 유지한 채 **그 턴의 작업 자식만** 즉시 종료. 남은 프로세스를 재검증해 응답에 표시 |
| `이어서 해` | stop-state 의 세션으로 재개. 살아있는 대화 세션이 있으면 위임(중복 스폰 금지), 없으면 `goose run -r --session-id` |
| `2번 먼저 해` | 대기 지시를 1순위로 올림(promote). 작업을 죽이지 않고 대기열만 재정렬 |
| `이건 나중에 해` | demote |
| `순서 바꿔` | 현재 대기 목록을 순번과 함께 제시(추측 금지) |
| `3번 취소해` | 대기 지시 취소(SUPERSEDED) |

테스트(전부 통과): `agent-turn` 5, `session-resolver` 6, `intent-expansion` 26, `priority-reorder` 7,
`commands` 18, `suspend-resume` 11, `stop-enforcement` 6, `control-path` 8, `switch-intent` 8,
`p0-command-guard` 28, `dispatch-hold` 3, `receive-loop` 6, `status-report` 6(+1 환경 skip),
`task-control` 6, `chat-responder` 6, `work-report-routing` 5, `directive-inbox` 5, `proc-table` 5,
`state-store` 7, `instruction-queue` 7 — 합계 179.

## 9. 2026-12-06 2차 보강 — 메시지 유실 · 명령 오탐 · 권한 · 블로킹

실측 원인 사슬(전부 재현 후 수정):

1. **메시지 유실(P0)** — bridge 커서가 전역 `max(id)` 하나였다. 다른 세션/도구응답 행이 커서를
   밀어올려 사용자의 `/new`·`/stop`·질문이 "지나간 id"가 되어 영원히 처리되지 않았다.
   → `bridge-cursor.mjs` (계약 `goose-gateway-bridge-cursor/v2`): 세션별 커서 + `lastHandledId`(새 세션 시작점)
   + `.bak` 사본 + 부트스트랩은 파일이 전혀 없을 때만. `BRIDGE_CURSOR_READY` 로 출처(main/bak/legacy-offset/bootstrap) 기록.
2. **엉뚱한 세션 감시(P0)** — 활성 세션 판정이 metadata(`agentVisible`)에 의존했는데, 값이 경로마다 달랐다.
   → 세션 표식으로 판정: `session_type='gateway'` 또는 `working_dir` 이 `~/.config/goose/gateway/…`.
   게이트웨이 세션이 있으면 항상 그것을 감시(터미널 세션이 더 최근이어도 텔레그램 답변을 터미널 대화로 보내지 않는다).
3. **파괴적 오탐(P0)** — `/stop 이라고 보내면 멈춰?` 가 `kind:'stop'` 으로 실행되어 질문만으로 작업이 중단됐다.
   → 인자를 받지 않는 제어명령은 **정확히 그 명령**일 때만 실행. 강조어 1개(`now`, `지금`)만 허용.
4. **권한 우회(P0)** — `allowedChats` 를 `api-server/.env` 의 `TELEGRAM_CHAT_ID`(= 자동매매방)에서 가져와
   그 방의 누구나 `/stop` 을 실행할 수 있었다. → 상태 변경 발화는 **userId 허용목록만** 인정(`/status` 등 읽기는 채팅 허용 유지).
5. **수신 루프 블로킹(P0)** — 자연어 "멈춰" 가 지시 경로로 들어가 `await handle()`(최대 ~10초)로 ingest 를 막았다.
   → 중단/재개/순서변경 발화를 명령 경로로 보내 900ms 중간응답 + 비동기 실행.
6. **모델 턴이 계속됨** — 작업 자식만 죽이고 모델 턴은 살아 있어 다음 도구 호출로 작업이 재개됐다.
   → 작업 자식이 있던 턴에만 SIGINT 로 턴 취소(`stop()` 의 `signalRoot`). 무관한 유휴 세션은 건드리지 않는다.
7. **중복 스폰 위험** — 게이트웨이가 살아 있으면 사용자의 메시지는 그 세션 에이전트도 처리한다.
   → 재개/새작업은 (a) 중단 시점 세션이 **게이트웨이 세션**이고 (b) cwd 로 소유 턴이 확인될 때만 위임,
   그 외에는 결정적으로 spawn. 브리지에서 온 요청이 게이트웨이 생존 시 위임되면 `GATEWAY_ALIVE_DELEGATED` 로 응답.
8. **기타** — "3번 취소해" 인식(cancelInstruction) · 지시/다이렉티브 텍스트 1000→4000자(절단 사실 기록) ·
   dispatcher 의 busy 판정에 `hasRealWork()` 사용 · 셀프테스트가 운영 stateRoot 에 쓰지 못하게 가드
   (`SELFTEST_STATE_WRITE_BLOCKED`).

**알려진 한계(정직하게 기록)**: 게이트웨이는 에이전트 턴을 **자기 프로세스 안에서** 실행한다.
그래서 `/stop` 이 그 턴에 SIGINT 를 보낼 수 없다(게이트웨이 자신은 보호 대상). 대신
STOPPED 상태에서 디스패처가 `enforceStop()` 을 반복 실행해 게이트웨이의 **도구 자식 프로세스**를
계속 수거한다(모델이 도구를 다시 호출해도 즉시 종료). 이 방식은 "새 작업이 실제로 진행되지 않는" 것을
보장하지만, 모델 턴 자체는 다음 턴 예산까지 남아 있을 수 있다. 게이트웨이 세션이 아닌
`goose session` 턴은 작업 자식이 있던 경우 SIGINT 로 턴까지 취소한다.

회귀 테스트: `bridge-cursor.test.mjs`(실 DB 형태의 임시 sessions.db 로 메시지 유실 재현/방지),
`production-fixes.test.mjs`(오탐·권한·블로킹·턴 선택·취소), `session-resolver.test.mjs`(세션 표식 판정).

## 10. 2026-12-06 3차 — 피크타임 자동 일시정지/자동 재개

요구: "피크타임 전에 하던 일 잠깐 멈췄다가, 피크타임 끝나면 자동으로 알림 주고 다시 작업."

구현: `gateway-control/peak-control.mjs` (계약 `goose-gateway-peak-control/v1`) — 순수 판정과 실행을 분리.

| 항목 | 내용 |
|---|---|
| 정책 | 평일 `10:00–13:00`, `15:00–19:00` KST + 경계 버퍼 10분 → **09:50 정지 / 13:10·19:10 재개**, 주말 없음 (`lib/ai-dev-loop/peak-window.mjs` 재사용) |
| 정지 사유 | `PEAK_PREP` (runtime.suspend → SUSPENDED, 체크포인트·작업 스냅샷 보존) |
| 재개 사유 | `PEAK_RESUME` (세션이 기록돼 있으면 `resumeSession` — '이어서 해'와 같은 경로, 아니면 `resume`) |
| 안전 규칙 1 | **사용자가 멈춘 상태(STOPPED / USER_SUSPEND)는 절대 자동 재개하지 않는다** — `isPeakHold()` 로 `PEAK_*` 만 재개 |
| 안전 규칙 2 | **실제 작업이 없으면 멈추지 않는다**(`NO_LIVE_WORK`) — 빈 SUSPENDED 가 피크 종료 때 무단 스폰하는 사고 방지 |
| 안전 규칙 3 | 같은 동작이 반복 실패하면 60초 간격 재시도 + 알림은 첫 실패만(성공 시 다시 알림) |
| 알림 | 피크 진입/종료 모두 `sendPeakNotice()` → 작업 보고 경로(Goose 봇 → 6174128992). 실패 시 알림 문구에 `⚠️ 실행 실패: <사유>` 를 붙인다(거짓 성공 금지) |
| 실행 위치 | `dispatch` 루프의 **가장 먼저**(정지/재개는 대기 지시보다 우선). 상태가 바뀌면 다음 사이클부터 자연히 멱등 |
| 1회 점검 | `controller.mjs peak [--dry-run|--plan-only] [--at <ISO>] [--assume-live] [--json]` |
| 끄기 | `GATEWAY_PEAK_CONTROL=0` (판정만 하고 아무 것도 하지 않음) |
| 리허설 | `GATEWAY_PEAK_NOTIFY_DRY=1` (알림을 실제 발송하지 않고 `PEAK_NOTICE_DRY` 로그만) |

운영 로그 이벤트: `PEAK_PLAN`, `PEAK_PAUSE`, `PEAK_RESUME`, `PEAK_CYCLE`, `PEAK_NOTICE_SENT`,
`PEAK_NOTICE_SUPPRESSED`, `PEAK_CYCLE_ERROR`.

검증(2026-12-06, 격리 stateRoot `/tmp/peakdemo`):
```bash
# ① 평일 10:30 KST 강제 → 실제 suspend 발생(state=SUSPENDED, reason=PEAK_PREP)
GATEWAY_PEAK_NOTIFY_DRY=1 node tools/app-audit/gateway-control/controller.mjs peak \
  --state-root /tmp/peakdemo --at 2026-12-07T01:30:00Z --assume-live
# ② 13:20 KST → 판정 RESUME
node tools/app-audit/gateway-control/controller.mjs peak --state-root /tmp/peakdemo --at 2026-12-07T04:20:00Z --plan-only
# ③ 같은 상태에서 reason=USER_STOP 으로 바꾸면 → NONE / HOLD_NOT_BY_PEAK (자동 재개 금지 확인)
```

회귀 테스트: `peak-control.test.mjs` (14) — 창 안/밖·경계 09:50/19:10·주말·STOPPED·USER_SUSPEND·
`NO_LIVE_WORK`·`AUTO_*_DISABLED`·실행 실패 정직 보고·`peak --dry-run` 무부작용.

## 11. 2026-12-06 4차 — "멈춰 해도 계속함"의 진짜 원인: 게이트웨이 턴 직렬화

실측(14:11~14:12 KST): 사용자가 보낸 **"멈춰"는 sessions.db 에 존재하지 않았다**.
이유는 구조적이다:

```
사용자 "멈춰" ──▶ Telegram 서버 큐 ──▶ (게이트웨이는 턴 실행 중이라 getUpdates 를 읽지 않음)
                                        ✗ 여기서 멈춤 (수 분~수십 분)
sessions.db  ◀── gateway 턴 종료 후에야 행이 생김 ──▶ bridge 가 읽음(너무 늦음)
```

즉 `/stop` 로직을 아무리 고쳐도 **명령 자체가 도착하지 않으므로** 효과가 없다.
(부수 원인: `다음작업뭐야?` 같은 **질문이 `newgoal` 로 분류**되어 워커를 스폰했다 → "멈춰도 새 작업이 생김".)

### 11.1 긴급 제어 레인 (`telegram-peek.mjs`, 계약 `goose-gateway-peek-control/v1`)

| 항목 | 내용 |
|---|---|
| 트리거 | **실제 작업이 돌고 있을 때만**(`workAliveProbe().busy`). 유휴 시에는 게이트웨이가 정상 폴링하므로 건드리지 않는다 |
| 방법 | `getUpdates?timeout=0` **offset 없이** 호출 = 비파괴 엿보기(업데이트를 삭제하지 않는다) |
| 대상 | `classifyControlKind()` 로 판정한 **중단/재개/순서변경만**. 작업 지시·질문은 **절대 가로채지 않는다**(가로채면 게이트웨이가 영영 못 받는다) |
| 실행 | 기존 수신 파이프라인(`pipeline.ingest`) 재사용 → 900ms 중간응답 + 비동기 실행 + 동일한 권한 규칙 |
| 소비 | 하지 않는다. 게이트웨이가 나중에 같은 메시지를 정상 수신한다(중단은 멱등) |
| 중복 방지 | 처리한 `update_id` 를 `goose-bot-peek.json` 에 남긴다(최대 200개) |
| 안전 | 다른 폴러가 롱폴 중이면 409 → 즉시 **30초 backoff** + 로그 1회(폭주 금지). HTTP 타임아웃 5초 |
| 권한 | 발신자는 **userId 허용목록만** 인정(채팅방은 신원이 아니다) |
| 끄기 | `GATEWAY_PEEK_CONTROL=0` |

### 11.2 질문이 새 작업이 되던 문제

`CHANGE_DIRECTIVE`(`^다음\s*작업`) 가 **"다음작업뭐야?"** 에도 걸려 `newgoal` 이 됐다.
→ `isQuestionLine()` / `restIsQuestion()` 추가: 물음표·의문 종결어미(뭐야/있어/되나/알려줘…)와
지시 키워드 뒤의 의문절이면 **대화(chat)** 로 보낸다. 진짜 지시("다음 작업은 차트 화면 수정해")는 그대로 전환.

### 11.3 검증

```bash
node --test tools/app-audit/gateway-control/*.test.mjs   # 236 pass (telegram-peek 14 포함)
GATEWAY_PEEK_CONTROL=0 node ... bridge                   # 엿보기 없이 기존 동작
```

운영 로그: `PEEK_CONTROL_HANDLED`, `PEEK_CYCLE`, `PEEK_CONFLICT_BACKOFF`, `PEEK_IGNORED_SENDER`,
`PEEK_ERROR`, `PEEK_LOOP_ERROR`.

**남은 한계(정직하게)**: 엿보기 레인이 없으면 질문/지시는 여전히 현재 턴이 끝난 뒤에야 처리된다.
게이트웨이가 턴을 직렬화하는 구조 자체를 바꾸려면 자체 수신기(우리가 getUpdates 를 소유하고
`goose run --session-id` 로 턴을 실행)로 옮겨야 한다 — 그때 스트리밍/즉시 답변/턴 중 개입이 모두 가능해진다.

## 12. 2026-12-06 5차 — 자체 수신기(telegram single channel) 로 전환

승인 후 구현: `gateway-control/own-gateway.mjs` (계약 `goose-own-gateway/v1`).

### 12.1 왜 바꿨나

goose 기본 게이트웨이는 **폴링 → 턴 실행 → 폴링** 을 직렬화한다. 그래서 턴이 도는 동안
새 메시지("멈춰")를 읽지 못한다. 우리가 수신기를 소유하면 폴링 루프가 에이전트 턴(자식 프로세스)에
**절대 막히지 않으므로** 중단이 즉시 실행되고, 진행 상황을 편집으로 스트리밍할 수 있다.

### 12.2 동작

| 항목 | 내용 |
|---|---|
| 수신 | `getUpdates` long-poll(기본 20초), offset 을 `own-gateway-offset.json` 에 영속 |
| 제어 | `stop`/`resume`/`reorder` 는 **즉시**(폴링 루프에서 서브프로세스 `controller.mjs ask` 재사용, 규칙 단일화) + 진행 중 에이전트 자식도 그룹 종료 |
| 상태 | `/status`·`/tasks`·`/help`·`/queue` 즉시 응답 |
| 작업/질문 | ACK(`📥 접수`) 후 `goose run -r --session-id <S> -q --max-turns N -t "<text>"` 를 **자식 프로세스**로 실행(턴 직렬화, 큐 최대 20) |
| 답변 | `sessions.db` 의 assistant 텍스트(결정적) → 4000자 분할 전송 |
| 스트리밍 | 접수 메시지를 3초마다 편집(경과 초 + 최근 텍스트 600자), 완료 시 `✅ 완료 (N초)` 로 마감 |
| 권한 | 발신자 userId 허용목록만. 그룹/자동매매방 발신 무시 + `OWN_IGNORED_SENDER` 로그 |
| 안전 | 같은 봇 토큰 소비자는 하나(유닛 `Conflicts=goose-gateway.service`), 409 는 backoff, HTTP 타임아웃 |

### 12.3 전환/되돌리기 (`ops/systemd/switch-channel.sh`)

```bash
# 계획 확인(dry-run)
bash ops/systemd/switch-channel.sh own --session-id 20261126_1
# 실제 전환(건강검사 4회 + 실패 시 자동 롤백)
bash ops/systemd/switch-channel.sh own --session-id 20261126_1 --apply
# 되돌리기
bash ops/systemd/switch-channel.sh legacy --apply
```

전환 절차: legacy 중지 → own 기동 → 12초 건강검사(프로세스/세션/폴링오류) → 실패면 자동으로 legacy 복구.

### 12.4 전환 결과(2026-12-06 14:33 KST)

- `goose-gateway.service` inactive / `goose-own-gateway.service` active
- 메모리: 사용 2746MB → **1648MB** (게이트웨이 상주 753MB 회수)
- `OWN_GATEWAY_START {sessionId:20261126_1, pid:504205}`, `pending_update_count: 0`
- 에이전트 사전 점검: `goose run -r --session-id 20261126_1 -q --max-turns 5` → `OWN_GATEWAY_PREFLIGHT_OK` 확인

### 12.5 남은 일(다음 단계)
1. 인라인 버튼 승인(callback_query 처리 골격은 이미 있음) + 위험 명령 승인 게이트
2. 포럼 토픽=작업 스레드, 로그/patch `sendDocument`
3. 음성(ogg→STT)·이미지(비전) 입력
4. 중복 응답 정리: 게이트웨이 세션 외에 **SSH 터미널 세션(pts/1)** 으로도 같은 메시지가 들어오는 경로가
   있으면 답이 두 곳에서 나온다 → 한 경로만 남긴다(운영 확인 필요).

## 13. 2026-12-06 6차 — 작업 중 질문 병렬 응답 · allowed_updates · peek 자동 비활성

### 13.1 왜 필요했나

자체 수신기로 바꾼 뒤에도 남은 체감 결함이 있었다. "작업 중에 말을 걸면 답이 없다" — 수신기는
메시지를 즉시 받지만, **턴을 직렬화**하기 때문에 질문은 진행 중인 작업이 끝날 때까지 큐에서 기다린다.
Codex/Claude 는 작업을 계속 돌리면서 대화에 답한다. 그 차이를 없애는 것이 이번 단계의 목표다.

### 13.2 구조 — 작업 턴은 그대로, 답변은 다른 프로세스

```
사용자: "지금 어디까지 했어?"  (작업 턴 진행 중)
   │
   ├─ 폴링 루프(막히지 않음) → classify: chat → isConsultable?
   │
   ├─ 작업 턴   : goose run --session-id 20261126_1 …  ← 계속 실행(건드리지 않음)
   └─ 보조 턴   : goose run -q --max-turns 6 (임시 세션) ← 진행 기록을 문맥으로 주입
                  답변 = stdout → 진행 메시지 편집 → 4000자 분할 전송
```

- **세션을 절대 공유하지 않는다.** 같은 세션을 두 프로세스가 동시에 만지면 기록이 깨진다.
  그래서 보조 턴은 `-r/--session-id` 없이(임시 세션) 실행하고, 대신 진행 중 세션의 최근
  assistant 기록 4건(최대 3000자)을 프롬프트에 넣어 문맥을 준다.
- 보조 턴 상한: `--max-turns 6`, 시간 초과 `GATEWAY_CONSULT_TIMEOUT_MS`(기본 180초).
- 자원 가드: `MemAvailable < GATEWAY_CONSULT_MIN_FREE_MB`(기본 700MB)면 병렬 응답을 띄우지 않고
  `OWN_CONSULT_SKIPPED{RESOURCE_GUARD}` 를 남긴 뒤 큐로 되돌린다(작업 종료 후 답변).
- 짧은 잡담(`consultMinChars=5` 미만이면서 `?` 없음)은 보조 턴을 띄우지 않는다.
- `멈춰` 는 작업 자식과 보조 턴 자식을 **둘 다** 종료한다. `stop()` 도 두 자식을 정리한다(고아 금지).
- 보조 턴은 도구 실행을 금지한다(진행 중 작업과 충돌 방지). 기록에 없는 사실은 추측하지 않고
  `/status` 확인을 안내한다.

### 13.3 allowed_updates — 조용한 배달 차단 버그

`getUpdates` 에 `allowed_updates` 를 생략하면 텔레그램에 **남아 있던 설정**이 그대로 적용된다.
실측: `getWebhookInfo → allowed_updates: ["message"]` 였다. 즉 편집 메시지(`edited_message`)와
버튼 콜백(`callback_query`)은 영영 배달되지 않았다. 지금은 `OWN_ALLOWED_UPDATES =
["message","edited_message","callback_query"]` 를 명시한다(재시작 후 위 값 확인).

### 13.4 peek(긴급 제어 레인) 자동 비활성

자체 수신기가 켜진 상태에서 브리지가 getUpdates 를 엿보면 같은 봇 토큰을 두 소비자가 쓰게 되어
409 Conflict 를 만든다. 그래서 브리지는 `ownReceiverAlive()`(controller.mjs own 프로세스 탐지)가
참이면 peek 를 자동으로 끈다. 실측: 브리지 재시작 후 `PEEK_*` 로그 0건, 게이트웨이 재시작 0회.

### 13.5 검증

```bash
node --test tools/app-audit/gateway-control/*.test.mjs        # 250 tests / 249 pass / 1 skip(환경)
node tools/app-audit/gateway-control/isolated-control-e2e.mjs # 14/14 PASS
```
신규 회귀 4건: ①작업 중 질문 → 큐 0, 보조 턴 1, 작업 턴 생존 ②자원 부족 → 보조 턴 없음 +
`OWN_CONSULT_SKIPPED` ③`멈춰` → 작업·보조 자식 모두 종료 ④짧은 잡담 → 보조 턴 없음.

## 14. 2026-12-06 7차 — 채널 왕복(터미널 ↔ 텔레그램) · 입력 중 표시 · 진행 배너 · 실행자 단일화

### 14.1 요구

"PC에 앉아 있을 땐 PC에서 명령하고, 외출하면 폰으로 한다. 돌아왔을 때 외출 중에 무슨 일이 있었는지
전부 남아 있어야 하고, 한쪽에서 작업 중인 걸 깜빡하고 또 보내는 일이 없어야 한다."
→ **채널 2개, 실행자 1명, 이력 1개.** 미러는 표시이지 실행이 아니다.

### 14.2 구성

| 파일 | 역할 |
|---|---|
| `mirror-log.mjs` | `mirror.jsonl`(정본) + `mirror.log`(tail 용 평문) + `activity.json`(지금 무엇이 실행 중인가) |
| `work-lease.mjs` | 실행자 단일화(lease). pid 생존 + heartbeat TTL 로 좀비 락 방지 |
| `banner.json` | 핀 고정 배너 메시지 id(재시작해도 같은 메시지를 편집) |

CLI:
```bash
controller.mjs where                      # 지금 상태·실행자·최근 이력·이어서 하기 명령
controller.mjs mirror --tail 50 --since 90m
controller.mjs say --telegram --text "..."   # 서버 → 텔레그램 한 줄(표시 전용, 실행 아님)
controller.mjs lease acquire|release|status --owner cli
```

### 14.3 동작

- **입력 중 표시**: 턴이 도는 동안 3초마다 `sendChatAction(typing)`. 텔레그램이 1회 5초만 유지하므로 재호출.
  (자체 수신기로 바꾸면서 이 호출이 빠져 "입력 중…"이 사라졌던 회귀를 복구)
- **진행 배너**: 방에 핀 고정 메시지 하나를 15초 간격으로 편집 → `🟢 진행 중 | 요청 | 채널 | 경과`.
  작업이 없으면 `⚪ 대기 중 | 마지막: …`. PC(쉘) 작업도 `프로세스 N건` 으로 함께 보인다.
- **미러**: 텔레그램 발화·제어·작업 시작/완료가 `mirror.log` 에 `[TG/task] 14:59 …` 형태로 쌓이고,
  서버에서 `say --telegram` 한 줄은 방에 `🖥 서버: …` 로 간다. → 복귀 시 `mirror --since 2h` 한 번이면 복기 끝.
- **실행자 단일화**: 텔레그램이 작업을 시작하기 전 `lease acquire(owner=telegram)`.
  PC 셸이 잡고 있으면 시작하지 않고 큐에 남긴 뒤 `OWN_TURN_LEASE_BLOCKED` + `blocked` 미러를 남긴다.
  턴이 끝나면 리스를 풀어 다른 채널이 즉시 이어받는다.
- **자기 루프 방지**: 봇이 보낸 메시지(`from.is_bot` 또는 봇 자신의 id)는 작업 지시로 쓰지 않는다
  (`OWN_IGNORED_BOT`). 실측: 봇의 장문 보고가 수신기에 사용자 메시지처럼 들어온 흔적이 있었다.

### 14.4 실사용 확인(2026-12-06 14:49~14:50, 사용자 폰)

| 시각 | 입력 | 결과 |
|---|---|---|
| 14:49:58 | 「멈춰」 | `OWN_CONTROL stop ok` · **2.3초** |
| 14:50:07 | 「어디까지했어?」 | 에이전트 턴 13.7초 → 답변 |
| 14:50:23 | 「멈춰」 | `OWN_CONTROL stop ok` · **4.4초** (상태는 `STOPPED / USER_STOP_NL` 로 유지) |

### 14.5 남은 일

1. PC 셸에서 **사용자가 직접 친 명령**의 미러(A③)는 셸 후킹이 필요 → 비밀값 마스킹 포함해 옵션으로.
2. 텔레그램 메시지를 PC 창에 **글자로만** 띄우기(Enter 없음) — tmux 환경 확인 후.
3. `mirror.jsonl` 로테이션(현재 무제한 append).

## 15. 2026-12-06 8차 — 채널 왕복 미러(양방향) · 표시 전용

### 15.1 요구

"PC에 앉아서 서버로 작업하면 그게 텔레그램에도 보이고, 외출해서 폰으로 하면 그게 서버 셸 창에도
보이게. 단 한쪽에서 작업 중인 걸 깜빡하고 또 보내지 않도록."
→ **표시는 양방향, 실행은 단일**(제14장 lease). Enter 자동 주입은 하지 않는다.

### 15.2 방향별 구현

| 방향 | 구현 | 안전 장치 |
|---|---|---|
| 터미널 → 텔레그램 | `mirror-tap` 이 `sessions.db` 의 새 user/assistant **텍스트** 행을 `🖥 PC(나)` / `🖥 PC(AI)` 로 전송 | 게이트웨이(텔레그램) 세션은 **제외**(루프 방지), 비밀값 마스킹, 커서로 중복 차단 |
| 텔레그램 → 셸 창 | `mirror.jsonl` 의 새 telegram 기록을 접속 중인 **TTY(`/dev/pts/N`)에 출력만** | 쓰기만 하고 입력하지 않음(실행 불가), 5분 단위 커서로 중복 방지 |

- 터미널 TTY 목록은 `who -s` 로 얻는다(현재 pts/0, pts/1). tmux 는 이 호스트에서 미사용.
- 도구 응답(`toolResponse`)·사고(`thinking`)·턴 컨텍스트 주입은 미러하지 않는다 → 소음/유출 방지.
- 터미널 세션의 assistant 텍스트는 **턴이 끝날 때** DB에 기록되므로, 서버 작업은 턴 단위로 방에 도착한다.

### 15.3 운영

```bash
systemctl status goose-mirror-tap          # 상시 데몬(3초 주기)
controller.mjs mirror-tap --once [--no-tty] # 1회 실행(점검)
controller.mjs mirror --tail 50 --since 90m # 이력 보기
controller.mjs say --telegram --text "..."  # 서버에서 한 줄 보고(즉시)
tail -f /var/lib/.../control/mirror.log     # 셸에서 실시간(대안)
```

검증(실측 2026-12-06 15:42 KST)
- `MIRROR_TAP_CYCLE {forwarded:1}` → 터미널 발화 1건이 방에 전달
- `MIRROR_TAP_CYCLE {pushed:1, ttys:2}` → 텔레그램 발화 1건이 셸 창 2곳에 표시(실행 없음)

### 15.4 남은 일

1. 미러 소음 조절 옵션(짧은 내레이션 제외, 길이 임계값, 특정 세션만).
2. `mirror.jsonl` / `mirror-tap` 커서 로테이션.
3. tmux 사용 시 `send-keys`(Enter 없이) 옵션.

## 16. 2026-12-06 9차 — "턴이 끝난 최종답변만" · 서버 작업 중 입력 중 · 텔레그램 작업로그

사용자 요구(원문):
> "턴이끝난 최종답변만 원해, 대신 서버에서 입력해서 작업중이면 텔레그램에서도 입력중..이게 동일하게떠야돼
>  그래야 중복작업이 안돼지, 그리고 내가 텔레그램으로 명령어 보내면 서버에서는 실시간 작업로그 보여야돼"

### 16.1 서버 → 텔레그램: 최종 답변만

goose 는 한 턴에 여러 행을 남긴다(`thinking` / `toolRequest` / `text`). 8차 구현은 **모든** `text` 행을
방으로 보내서 "지금 고치는 중" 같은 중간 내레이션까지 도배됐다(실측: 15:48 "Now add the chat-action helper:",
"Your context was compacted…" 까지 전송).

이제 판정은 하나다.

| 행의 구성 | 의미 | 미러 |
|---|---|---|
| `toolRequest`/`toolResponse` 포함 | 그 턴은 **아직 진행 중** | ❌ |
| `text` 만 있음 | **턴이 끝난 최종 답변** 후보 | ✅ (`pending` 에 보관 → settle 후 전송) |
| `thinking` 만 있음 | 사고 과정 | ❌ |

- `pending[sessionId] = { lastId, text, atMs, lastSeenAtMs }` 로 후보를 보관한다.
- 전송 시점은 두 가지: ①그 세션이 `settleMs`(기본 5초) 동안 **조용해졌을 때**(=턴 종료)
  ②다음 사용자 발화가 들어왔을 때(순서 보존: 이전 답변 → 새 발화).
- 진행 중 행이 계속 들어오면 `lastSeenAtMs` 가 갱신돼 flush 가 미뤄진다(중간 발화 누출 방지).
- 시스템 주입문(`# Conversation Summary`, `Your context was compacted`, `<turn-context>`)은 제외.
- 사용자 발화(터미널에서 사람이 친 글)는 종전대로 즉시 중계한다(`🖥 PC(나)`).

### 16.2 텔레그램 → 셸: 실시간 작업 로그

`lastLiveLogId` 커서로 **게이트웨이(텔레그램) 세션**의 새 `assistant` 행을 TTY 에 흘린다(표시 전용, Enter 없음).

```
[TG작업 15:42] 🔧 shell: systemctl restart app
[TG작업 15:42] 💬 재시작했습니다.
```

- `describeAssistantRow`: `toolRequest` → `🔧 <도구>: <command|path|query…>`, `text` → `💬 <발화>`.
- `thinking` / `toolResponse` 는 흘리지 않는다(소음). 한 주기 최대 12줄(`maxLiveLines`).
- 시크릿은 `maskSecrets` 로 가린다.

### 16.3 서버(쉘) 작업 중 → 방에 "입력 중…"

`detectServerActivity` 가 최근 `activeTtlMs`(기본 30초) 안의 기록 중 **게이트웨이 세션이 아닌** 세션을 찾으면
`sendWorkChatAction('typing')` 을 3초 주기로 보낸다. 이제 어느 채널에서 시작하든 방 이름 아래 상태가 같다
(중복 작업 방지의 1차 신호). 서버 작업이 멈추면 30초 안에 표시가 사라진다.

- 게이트웨이 세션(`session_type='gateway'` 또는 `working_dir=~/.config/goose/gateway/…`)은 제외
  (그 작업은 수신기 자신이 typing 을 보낸다 — 두 곳이 서로 다른 상태를 보이면 안 된다).
- `activity.json` 도 함께 갱신: 서버 작업 중 `🟢 진행 중 | 서버(쉘) 작업 중 · <세션> | PC`, 끝나면 대기.
- `--no-typing` 으로 끌 수 있다(점검용).

### 16.4 검증(실측 2026-12-06 15:52 KST)

- `detectServerActivity` → `{busy:true, sessionId:'20261206_3'}` (서버 세션 작업 중 감지)
- `sendWorkChatAction('typing')` → `{"ok":true,"status":200}` (방에 입력 중 표시)
- 미러 커서/실시간 커서 분리 확인: `lastLiveLogId:24227` 전진, `pending:{}` 유지
- 회귀: `mirror-tap.test.mjs` 10건 통과 / 전체 `278 tests · 277 pass · 1 skip · 0 fail`

## 17. 텔레그램 답변 계약 — 완료 시 "결과만 한국어 요약"

사용자 요구(2026-12-07): **"작업이 완료되면 결과만 한글로 요약해서 보내줘."**

게이트웨이는 goose 의 최종 답변을 그대로 방에 옮기므로, 답변의 언어·길이는 서버 코드로 결정할 수 없다
(번역·요약은 모델 몫). 그래서 **턴을 띄울 때 사용자 메시지 뒤에 답변 계약을 붙인다**.

```
[텔레그램 답변 형식 v1]
- 최종 답변은 한국어로 쓴다.
- 실제 결과만 3~6줄로 요약한다. 과정·도구 호출·중간 로그·추측은 쓰지 않는다.
- 끝난 것 / 안 된 것(있으면 이유) / 다음에 할 것만 남긴다.
- 단순 질문이면 질문에 대한 답만 쓴다. 인사말·서론·마무리 인사는 쓰지 않는다.
- 코드·명령·파일 경로·에러 원문은 그대로 둔다(번역 금지).
```

- 적용 지점: `pump()` 의 에이전트 턴, `handleConsult()` 의 병렬 답변 턴 (`buildTelegramTurnPrompt`).
- **제어 명령 경로는 원문 그대로** 해석한다(`parseCommand` 는 큐 적재 전 원문 사용). 계약은 실행 텍스트에만 붙는다.
- `turn.text` · 미러 · 감사 로그에는 사용자 원문을 보존한다(계약문은 저장하지 않는다).
- 이미 계약이 붙은 텍스트에는 다시 붙이지 않는다(재개·재실행 시 중복 방지).
- 회귀: `own-gateway.test.mjs` 25건 통과(계약 부착·중복 방지·제어 경로 비오염 포함).

## 18. 텔레그램 레이아웃 정리 — "줄바꿈·글씨정렬" 단일 규칙

사용자 요구(2026-12-07): **"줄바꿈. 글씨정렬해서 보내게 해줘."**

답변이 나가는 경로가 둘(①게이트웨이 답변 ②PC 세션 미러)이라, 한쪽만 정리하면 같은 방에서 보기가 달라진다.
그래서 정리 규칙을 `telegram-format.mjs` **한 곳**에 두고 양쪽이 함께 쓴다.

| 입력(모델/터미널 원문) | 출력(텔레그램) |
|---|---|
| `## 제목` | `■ 제목` (앞뒤 빈 줄 1개) |
| `- 항목` / `  - 하위` | `• 항목` / `  • 하위` (중첩 들여쓰기 유지) |
| `1) 항목` | `1. 항목` |
| `**굵게**`, `` `코드` ``, `~~취소~~` | 기호 제거(글자만) |
| `\| 항목 \| 내용 \|` + `\|---\|---\|` | `■ 항목 → 내용` + `• 값: 값` (비례폭 폰트에서 안 깨짐) |
| 120자 넘는 문장 뭉치 | 문장 단위로 줄바꿈(코드/경로/명령 줄은 제외) |
| 빈 줄 3개 이상 | 빈 줄 1개 |

- 비례폭 폰트라 공백 패딩 정렬은 모바일에서 어긋난다 → 표를 열 맞춤 대신 **항목: 값** 줄로 편다(정직한 한계).
- PC 세션 미러(`mirror-tap`): 최종 답변은 `🖥 PC(AI)` 라벨 다음 줄부터 정리된 본문. 사용자 발화는 한 줄(`🖥 PC(나): …`).
- 게이트웨이 답변(`own-gateway`)도 같은 함수를 쓴다(재수출로 기존 호출부 호환).
- 회귀: `telegram-format.test.mjs` 5건 + `mirror-tap.test.mjs` 11건 + `own-gateway.test.mjs` 25건 통과
  (전체 `293 tests · 292 pass · 1 skip · 0 fail`).
