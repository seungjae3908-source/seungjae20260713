# 라운드 41 — P2-DEEPSEEK-INTEGRATION / P2-AUTO-DEV-LOOP-RESUME (기존 DeepSeek 키 재사용 + 비보호 1회 제한 사이클)

한 줄 결론: **기존 DeepSeek 키로 실제 호출까지 도달했고(모델/등급/동의 게이트 통과), 1회 제한 사이클은 실행·기록·LIVE 보고까지 완주했으나 DeepSeek 이 만든 패치가 파서 계약(전체 파일 JSON)에서 잘려 실패로 격리됐다. 같은 결함은 오퍼레이터가 수동으로 고쳐 테스트 71/71 을 회복했고, 큐는 DONE 으로 전이했다. 보호 대상은 전후 무변경.**

## 1. 실행 전/후 보호 무결성 (수정 0건)
| 항목 | 기준 | 실행 후 | 결과 |
|---|---|---|---|
| 브랜치 / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 | 유지 |
| crontab | 42줄, sha1 d4fb7615…f18 | 42줄, d4fb761517bd11c263a996fedaa4f64ab1d32f18 | 유지(수정 0) |
| disabled research 타이머 | 9종 관측(5종 지정 포함) | 동일, systemctl 쓰기 0회 | 유지 |
| PM2 | 26 online | 26 online, 재시작 0 | 유지 |
| healthz | 200 | 200 (127.0.0.1:8080) | 유지 |
| BTC Grid daemon | PID 4022323 | 살아 있음 | 유지 |
| 검색기 | sha256 e2194b3f…6b873 | 완전 일치 | 유지 |
| 보호 스냅샷 | manifest 40 + 동결 라이터 + 큐 = 42 | 42 전부 존재, changed=[] | 유지 |
| 안전 잠금 | executionAuthority=NONE, liveTrading=false, paidFallback=false | 동일 | 유지 |

## 2. DeepSeek 키(기존 키 재사용, 새 발급 0)
- 위치: `/root/.config/goose/secrets.yaml` (값·마스킹·길이·지문 **미출력**).
- `GET https://api.deepseek.com/models` 200 → `deepseek-flash`, `deepseek-v4-pro` 확인. `pro` 는 유료 마커로 거부, `deepseek-flash` 만 `USER_FUNDED` 승인.
- `DEEPSEEK_BILLING_ACK=USER_FUNDED` + `AI_DEV_LOOP_DEEPSEEK_ENABLED=true` 일 때만 통과(자동 폴백 아님). 어댑터 보고: `available=true, reason=ENABLED, tier=USER_FUNDED, paidFallbackAllowed=false`.
- 이번 사이클 네트워크 호출: 모델 목록 1회 + `chat/completions` 1회. 결과: **`DEEPSEEK_PATCH_UNPARSEABLE`**(280줄 모듈 전체 내용을 JSON 문자열로 반환하는 계약에서 응답이 잘림).

## 3. 상태 디렉터리 / 텔레그램
- `/var/lib/investment-research-production/ai-dev-loop`: 디렉터리 `investment-research:investment-research 0700`, `app-dev.checkpoint.json`·`ledger.jsonl`·`notify-ledger.json` `997:997 0600` 으로 정합(삭제·초기화 0).
- `RESEARCH_OPS_TELEGRAM_*`: `getMe` → **401**. 토큰 교체는 OPS_CONFIG 승인 대상이므로 손대지 않음.
- 대신 주입 sender(api-server 봇 + 연구 채팅 + 스레드 1635)로 **LIVE 실발송 검증**:
  - `LOOP_START` SENT(16:57 KST), 재실행 시 `DUPLICATE_SUPPRESSED`(중복 차단 실동작 확인)
  - `FAILURE` SENT(17:00 KST, 사유 `DEEPSEEK_PATCH_UNPARSEABLE`)
  - 야간 보류(22:00–08:00 KST)·피크 예외 정책은 변경 없음.

## 4. 1회 제한 사이클 결과
- 대상: `P3-AI-DEV-LOOP-DRYRUN-DEDUPE` (approvalRequired=false, OPEN 1건). **추가 작업 자동 확장 0건**.
- 시도 1: `BLOCKED_SAFETY` — peakOverride 를 기록만 하고 게이트 차단 분기로 낙하하는 구현 결함. → `loop-runner.mjs` 수정(사유 있는 override 는 통과, 원장에 `PEAK_OVERRIDE` 기록), `loop-runner.test 13/13`.
- 시도 2: `COMPLETED(실패 격리)` — `tasksExecuted=[]`, `tasksIsolated=[DEEPSEEK_PATCH_UNPARSEABLE]`, Gemini/Groq 재검토 미도달(교차검토 "통과" 표기 없음), 체크포인트·원장 기록 후 안전 종료.
- 오퍼레이터 수동 수정: `telegram-notify.mjs` — `decideNotificationV1` 에 `mode` 인자 추가, 원장 `sender`(DRY_RUN/LIVE) 같은 종류끼리만 중복 차단 → `telegram-notify.test 11/11`, 전체 **71/71 PASS**.
- 다음 작업 선택: 첫 사이클 종료 후 **자동 확장 없음**(다음 항목 미착수).

## 5. 큐/산출물
- 큐: 66건 `OPEN 9 / DONE 49 / BLOCKED 8`, round 40 유지, sha256 `613fadbd5ae7…`(planCompletionV1 전이만, 병합 라이터 경유).
- 산출물: `tools/app-audit/out/ai-dev-loop-round41.json`, 본 보고서.

## 6. 미실행 / 남은 승인 대기
- 미실행: PM2 재시작, 운영 배포, main 병합·push, 실주문·취소·자금이동, 크론 수정, systemd timer 조작, 새 키 발급, 유료 모델 전환.
- 승인 대기: `P2-AUTO-DEV-LOOP-RESUME`(스케줄 연결 = 크론 42줄 변경 승인 필요), `P2-DEEPSEEK-INTEGRATION`, `P2-RESEARCH-QUOTA-GATE-SCHEDULER` 등 OPEN 9건.
- 신규 결함(기록): ①DeepSeek 패치 계약이 대형 파일에서 잘림 → 청크/patch-diff 계약 필요 ②RESEARCH_OPS_TELEGRAM_BOT_TOKEN 무효(401) ③`flushDeferredV1` 은 주입 sender 미지원(야간 보류분은 ops 설정 필요).
