# 라운드 43 — 비보호 연속 자율 개발 루프 검증

**한 줄 결론:** 비보호 결함 **3건**을 병합형 큐에 **중복 없이 자동 등록**했고, 한 실행에서 **2건을 순차 선택**(승인 대기 9건 제외)해 **2건 모두 DeepSeek unified diff → 테스트 → Gemini/Groq AGREED → 체크포인트/원장 → 텔레그램 LIVE 보고 → 큐 DONE** 까지 완주했다. 중단/재개(피크·재시도 간격·야간 보류·재개 판정)도 실측으로 확인했다. 다만 **비보호 항목이 0건이면 실행기가 아무 것도 하지 않고 멈춘다**(사유 미기록 — 결함으로 등록).

## 1. 보호 무결성 (수정 0건)
브랜치/HEAD `agent/research-ui-markets-20261202`/`1c9124231` · crontab 42줄 `d4fb7615…f18` · disabled research 타이머 9종 무접촉 · PM2 26 online(재시작 0) · healthz 200(:8080) · BTC Grid PID 4022323 · 검색기 `e2194b3f…6b873` · 보호 스냅샷 42/42(missing 0, 사이클 중 변경 0) · executionAuthority=NONE / liveTrading=false / paidFallback=false.

## 2. 신규 비보호 큐 등록 (중복 차단 실동작)
| ID | 결함 | 근거 | 상태 |
|---|---|---|---|
| P3-TELEGRAM-PENDING-SENDER-KIND | pending 원장에 기록자 구분이 없어 dry-run 보류분이 LIVE 발송되고 LIVE 보류가 ALREADY_PENDING 으로 차단 | 프로브: dry 보류 후 LIVE 판정 ALREADY_PENDING, LIVE flush 가 실제 발송 | **DONE**(라운드43) |
| P3-LOOP-AICALLS-ACCOUNTING | 실행 aiCalls ≠ 체크포인트 aiCalls(리뷰 호출 수 하드코딩 +2) | 라운드42 실측 3 vs 2 | **DONE**(라운드43) |
| P3-LOOP-NO-CANDIDATE-REASON | 비보호 후보 0건일 때 BLOCKED_SAFETY 만 남고 사유(원장) 없음 | candidates=[] 실행 실측 | OPEN(비보호, 다음 후보) |
- 같은 항목 2건을 재병합(dryRun) → **`skipped=[2건], added=[]`** = dedupeKey 중복 차단 실동작. 기존 항목 삭제·덮어쓰기 **0**.

## 3. 자동 선택 · 연속 반복 (한 실행에서 2건)
`run-ai-dev-cycle.mjs` 에 **연속 모드**(`--task` 없이 큐에서 비보호 OPEN 자동 선택, `--max-tasks N`)를 추가하고 실행:
- 후보: `[P3-TELEGRAM-PENDING-SENDER-KIND, P3-LOOP-AICALLS-ACCOUNTING]` — **승인 대기 9건·BLOCKED 8건은 후보에서 제외**.
- 1번: 패치 적용 → 테스트 → **AGREED** → 체크포인트 → `STAGE_COMPLETE` SENT → **큐 DONE**. 적용 내용: pending 에 `sender` 기록, flush 가 **mode 별로 보류분을 구분**(dry-run 보류는 LIVE flush 대상 아님), 중복 제거 키에 sender 포함.
  - 사후 프로브: dry 보류 → LIVE 판정 `DEFER_QUIET_HOURS`(차단 아님) / LIVE flush `NO_DUE_PENDING`(발송 0) / dry flush `FLUSHED`·실발송 0.
- 2번: 1차 `DEEPSEEK_PATCH_UNPARSEABLE(length, chars=0)` → 실패 격리 → 재시도에서 **AGREED**, 큐 DONE. 적용 내용: aiCalls 증가분을 `review.aiCallCount` 로 통일(실행·체크포인트 동일 소스).
- 추가 보정(이번 라운드): diff **hunk 헤더 줄 수 불일치를 실제 라인 수로 보정**(안전성은 컨텍스트 원문 검증이 담당, empty hunk 만 오류) · `deepseek-flash` 추론 토큰 대응 **max_tokens 32000** · 연속 모드에서 **작업별 파일 세트**(이전엔 첫 작업 파일 고정).

## 4. 중단 · 재개 · 텔레그램
- 피크: 15:00–19:00 KST(+10분 버퍼) → `PEAK_OVERRIDE` 원장 기록 후 1회 진행(라운드41에서는 `PEAK_PAUSE` + `resumeAtMs` 기록 확인).
- 재시도 간격: `RETRY_TOO_SOON(gapMs=202290 < 300000)` 으로 1회 보류 → **다른 작업은 계속**(작업 단위 격리).
- 야간: 23:00 KST 알림 `DEFER_QUIET_HOURS` + pending 적재, 08:00 이후 flush 경로 검증(실발송 0 확인).
- 재개 판정 프로브: 같은 작업 중단 → `RESUME_FROM_PHASE(TEST)`, 다른 작업 → `START_NEW_TASK`, 5분 내 중복 → `DUPLICATE_RESUME`, 이미 완료 → `ALREADY_DONE`.
- 텔레그램(주입 채널, 스레드 1635): `STAGE_COMPLETE` SENT ×2, `FAILURE` SENT ×2, `LOOP_START` DUPLICATE_SUPPRESSED. **`RESEARCH_OPS_TELEGRAM_*` 401 은 미해결 유지**(토큰 무변경, 값 미출력).

## 5. 잔여 큐 · 연속 자율 개발 가능 여부
- 큐: **70건 = OPEN 10 / DONE 52 / BLOCKED 8**, round 43, sha256 `77b52121d400…`.
- OPEN 10건 중 **비보호 1건**(`P3-LOOP-NO-CANDIDATE-REASON`), **승인 대기 9건**(P1-1-LOOP-SCHEDULER, P2-DEEPSEEK-INTEGRATION, P2-AUTO-DEV-LOOP-RESUME, P2-AI-REVIEW-TO-TASK-PIPELINE, P2-DUAL-AI-VERIFY-DEDUPE, P2-RESEARCH-QUOTA-GATE-SCHEDULER, P2-VIDEO-AI-REVIEW-RESILIENCE, P3-AI-RETRY-AFTER-ADHERENCE, P3-VIDEO-AI-REVIEW-STALE-ENV-MODEL).
- 판정: **연속 자율 개발 능력 = YES(구조·실행 확인)**. 단 **굶주림 상태** — 비보호 항목이 0건이면 실행기는 아무 것도 실행하지 않고 멈춘다(이번에 그 상태를 실측: `candidates=[]`, executed 0, 큐 무변경).
- 계속 돌리려면: ①비보호 결함 추가 발견·등록 ②승인 항목 승인 ③(운영) ops 텔레그램 토큰 조치.

산출물: `tools/app-audit/out/ai-dev-loop-round43.json`, 본 보고서.
