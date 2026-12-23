# 라운드 42 — 비보호 1건 자동 수정 완주 + Telegram 401 원인 조사

**한 줄 결론:** DeepSeek 이 **unified diff 계약**으로 비보호 1건(`P3-AI-DEV-LOOP-FLUSH-SENDER-GAP`)을 실제로 패치·적용했고, 테스트 통과 → **Gemini+Groq 교차검토 AGREED** → 체크포인트/원장 기록 → **텔레그램 LIVE 보고(STAGE_COMPLETE SENT)** → 큐 DONE 전이까지 완주했다. 다음 작업은 **선택만 하고 실행하지 않았다**. `RESEARCH_OPS_TELEGRAM_*` 401 은 **자격증명 무효(Bot API 인증 실패)** 로 특정했고, 토큰 교체 금지 범위라 **미해결(운영자 판단 필요)** 로 남긴다.

## 1. 실행 전후 보호 무결성 (수정 0건)
| 항목 | 기준 | 결과 |
|---|---|---|
| 브랜치 / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 |
| crontab | 42줄, sha1 `d4fb7615…f18` | 동일 |
| disabled research 타이머 | 9종 관측(지정 5종 포함) | 동일, systemctl 쓰기 0회 |
| PM2 | 26 online | 26, 재시작 0 |
| healthz | 200 | 200 (127.0.0.1:8080) |
| BTC Grid | PID 4022323 | 생존 |
| 검색기 | sha256 `e2194b3f…6b873` | 일치 |
| 보호 스냅샷 | 42(manifest 40 + 동결 라이터 + 큐) | 42, missing 0, 사이클 중 변경 0 |
| 안전 잠금 | executionAuthority=NONE / liveTrading=false / paidFallback=false | 유지 |

## 2. 패치 계약 변경 (전체 파일 JSON → unified diff)
- 신규 `tools/app-audit/lib/ai-dev-loop/unified-diff.mjs` (`ai-dev-loop-unified-diff/v1`): diff 파싱 + 적용 + **적용 전 검증**.
- 적용 전 차단: 헤더/ hunk 개수 불일치, 컨텍스트 불일치(`PATCH_CONTEXT_MISMATCH`), **기준 sha256 불일치**(`PATCH_BASE_HASH_MISMATCH`), 허용목록 밖 경로(`PATCH_PATH_NOT_ALLOWED`), 경로 이탈, 변경 0줄(`PATCH_NO_OP`).
- `patch-executor` 는 쓰기 직전 `baseHashes` 재검증(TOCTOU 방지). 단위테스트 `unified-diff.test.mjs` **8/8 PASS**.
- 실패 원인 규명: `deepseek-flash` 는 **추론 토큰을 먼저 소비**한다(실측 reasoning 27,973자). max_tokens 4000/12000 에서는 `content` 가 비어 파싱 실패 → **max_tokens 20000, 타임아웃 300s** 로 조정 후 성공.

## 3. 대상 작업 / 변경 내용 (실제 적용 증거)
- 작업: `P3-AI-DEV-LOOP-FLUSH-SENDER-GAP` (approvalRequired=false, P3). 파일: `tools/app-audit/lib/ai-dev-loop/telegram-notify.mjs` (1파일).
- 변경: `flushDeferredV1({..., sender = null })` — 주입 sender 가 있으면 ops 설정 없이 그 sender 로 발송하고, 성공 시 원장 `sent` 에 `sender:'LIVE'` 기록·`pending` 제거. sender 미주입 시 기존 동작 유지.
- 적용 확인: diff 가 실제 파일에 반영됨(`git` 추적 전 파일이라 `diff -u` 로 대조), 체크포인트 phase 진행 `PATCH→TEST→REVIEW→RECORD→DONE`.

## 4. 테스트 결과
- `node --test tools/app-audit/lib/ai-dev-loop/*.test.mjs` → **79/79 PASS** (unified-diff 8, queue-merge 13, telegram 11, runner 13, safety 8, checkpoint 7, peak 13, risk 7 …).
- 모델이 **테스트 코드는 생성하지 않았다**(모듈 diff 만). 따라서 새 경로는 실행 프로브로 별도 검증:
  - 야간 보류 → 08:00 flush: `reason=FLUSHED`, `injectedSenderCalls=1`, `ledgerSender=['LIVE']`, `pendingAfter=0`
  - sender 미주입: `TELEGRAM_CONFIG_MISSING_OR_INVALID` (기존 동작 보존)

## 5. Gemini / Groq 교차검토
- 두 leg 모두 ok, 판정 존재 → 요약 라벨 **"교차검토 통과 — AGREED"** (한쪽이라도 미확인이면 이 라벨은 나오지 않는 계약).
- 권한: 읽기 전용 판정만(코드 작성·파일 쓰기 없음). DeepSeek 만 패치 생성.

## 6. 체크포인트 · 원장 · 큐
- 체크포인트: `/var/lib/investment-research-production/ai-dev-loop/app-dev.checkpoint.json` — `phase=DONE, phaseIndex=4, attempt=3, aiCalls=2, completedTasks=[P3-AI-DEV-LOOP-FLUSH-SENDER-GAP]`, 소유 `investment-research:investment-research 0600`.
- 원장(`ledger.jsonl`): RESUME_DECISION → PEAK_OVERRIDE → TASK_ISOLATED_FAILURE(1·3차) → TASK_DONE(crossReview=AGREED).
- 큐: 67건 `OPEN 9 / DONE 50 / BLOCKED 8`, round 42, sha256 `f7d9dfb84e34…`, 해당 항목 `DONE`(planCompletionV1 경유).
- 참고: `run-ai-dev-cycle.mjs` 의 completionRound 상수가 41 로 남아 **41 로 기록**됨(스크립트는 `--round` 인자로 받도록 수정, 큐 재기록은 하지 않음).

## 7. 다음 작업 선택 / 미실행 확인
- 실행 후 큐 OPEN: `P1-1-LOOP-SCHEDULER`, `P3-AI-RETRY-AFTER-ADHERENCE`, `P2-VIDEO-AI-REVIEW-RESILIENCE`, `P2-AI-REVIEW-TO-TASK-PIPELINE`, `P2-DUAL-AI-VERIFY-DEDUPE`, `P2-AUTO-DEV-LOOP-RESUME`, `P2-RESEARCH-QUOTA-GATE-SCHEDULER`, `P2-DEEPSEEK-INTEGRATION`, `P3-VIDEO-AI-REVIEW-STALE-ENV-MODEL` — **모두 승인 대기(approvalRequired=true), 자동 실행 0건**.
- 미실행: PM2 재시작, 운영 배포, main 병합/push, 실주문·취소·자금이동, 크론 수정, systemd timer 조작, 키 발급·교체, 유료 모델 전환.

## 8. 텔레그램 LIVE 보고
- 주입 채널(api-server 봇 + 연구 채팅, 스레드 1635): `LOOP_START` DUPLICATE_SUPPRESSED(당일 1회 기발송), **`STAGE_COMPLETE` SENT**(교차검토 통과 요약 포함).
- `RESEARCH_OPS_TELEGRAM_*` 로는 여전히 발송 불가(401) → 아래 참조.

## 9. `RESEARCH_OPS_TELEGRAM_*` 401 조사 (비밀정보 미출력)
| 점검 | 결과 |
|---|---|
| 발송 코드가 읽는 변수 | `RESEARCH_OPS_TELEGRAM_BOT_TOKEN`, `RESEARCH_OPS_TELEGRAM_CHAT_ID` (`opsTelegramConfigV1`) |
| 설정 로딩 | env 값이 정규식 `^\d{5,}:[A-Za-z0-9_-]{20,}$` / `^-?\d{5,}$` 통과 → **로딩·파싱 정상**(null 아님) |
| 프로세스 전달 | `/etc/investment-research/research-production.env` → 래퍼 env 주입 경로 확인(직접 실행 시 동일 값 사용) |
| 인증 형식 | 형식 유효, 따옴표/공백/`bot` 접두사 오염 없음 |
| Telegram 응답 | `getMe` → **HTTP 401, error_code 401, description "Unauthorized"** |
| Bot API 인증 실패 vs endpoint vs 주입 누락 | **인증 실패**. 동일 스크립트·동일 endpoint 로 api-server 토큰은 **200(jisik_signal_bot)** → endpoint/전송/주입 문제 아님 |
| 과거 값 비교 | 현재 값 ≠ api-server 토큰, 백업 3종과도 모두 다름(최소 3회 교체 이력, 현재 값은 2026-10-22 이후 유지) |
| 재현 조건 | 위 env 값으로 `https://api.telegram.org/bot<token>/getMe` 호출 시 항상 401(오늘 2회 관측) |
| 미해결 | **봇 삭제 vs 토큰 폐기 구분은 UNKNOWN** — 토큰 재발급/교체는 금지 범위. 자동 개발 사이클 성공 판정과 분리 |

**운영 영향(읽기 전용 관찰):** 이 토큰을 쓰는 ops 워치독 알림도 같은 401 로 실패한다. 조치는 운영자 승인 필요.
