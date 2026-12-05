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
| `app-bot-offset.json`, `goose-bridge-offset.json` | 재시작 시 같은 메시지 재처리 방지 |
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
# 상주 3개 흐름(현재 setsid 로 운영 중)
... poll          # 기존 앱 봇 수신
... bridge        # 기존 Goose 봇 세션 읽기 + 응답
... dispatch --send  # 순차 처리 + 실제 발송
```

systemd 유닛(등록은 별도 승인): `ops/systemd/goose-gateway-control-{poll,bridge,dispatch}.service`,
설치 스크립트 `ops/systemd/register-gateway-control.sh` (기본 dry-run, `--apply` 로만 설치).

## 7. 테스트

```bash
node --test tools/app-audit/gateway-control/*.test.mjs      # 59 tests
node --test tools/app-audit/lib/ai-dev-loop/*.test.mjs      # 101 tests (회귀)
```
실측 시나리오: 장기 작업 중 `/stop`(손자 포함 종료 확인) · `/status` STOPPED · watchdog 재시작 후 미재개 · `/resume` 체크포인트 · 작업 중 새 목표 전환 · 중복 `/stop`/`/resume` · 작업 중 연속 메시지 3~6건 접수→FIFO 처리 · PROCESSING 크래시 복구.
