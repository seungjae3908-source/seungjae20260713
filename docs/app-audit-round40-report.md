# 라운드 40 — 위험도 분리형 무인 AI 개발·연구 루프 기반 구축

기준 시각: 2026-12-04 16:15 KST / 브랜치 `agent/research-ui-markets-20261202` / HEAD `1c9124231`

## 한 줄 결론

큐를 **append-only 병합 라이터**로만 갱신하도록 고정하고(기존 63건 보존, build-next-queue.mjs 동결), **위험도 분류 → 실행 게이트(피크·한도) → 원자적 체크포인트·lease → 작업 단위 실패 격리 → Gemini+Groq 교차검토 통과 조건 → 텔레그램 알림(dry-run)** 파이프라인을 코드와 70개 테스트로 고정했다. **DeepSeek 은 무료 allowlist 미등록 + 키 부재로 의도적으로 비활성**이며, 승인 전에는 무인 실행이 실제로 일어나지 않는다.

## 1. 보호 무결성(전후 동일)

| 항목 | 기준값 | 결과 |
|---|---|---|
| HEAD / 브랜치 | 1c9124231 / agent/research-ui-markets-20261202 | 동일 |
| crontab | 42줄 / sha1 d4fb761517bd… | 동일 |
| systemd timer | research-production-ai-review.timer | disabled / inactive |
| BTC Grid daemon | PID 4022323 | 생존 |
| PM2 | 26 online | 26 online |
| healthz | 200 | 200 |
| protected-manifest | 40개 | 불일치 1건(`scripts/run-research-loop.js`, **선행 불일치·미변경**) |
| 안전 잠금 | executionAuthority=NONE / liveTrading=false / paidFallback=false | 유지 |

검색기 sha256(`e2194b3f…`)은 이번 라운드 파일 탐색에 실패해 **재확인하지 못했다**(수정 0건, 기존 기록 유지). 추정으로 채우지 않는다.

## 2. 큐: 백업 → 병합(삭제/덮어쓰기 0)

- 백업: `tools/app-audit/out/queue-backups/app-audit-next-queue.2026-12-04T06-41-06-356Z.json`
  - sha256 `86d8a84c…6405` (= 병합 전 원본), 63건 / OPEN 9 / DONE 46 / BLOCKED 8, 72,837 bytes
- 병합 결과: `86d8a84c…` → `78e0000a…` (이후 라운드 표기 갱신으로 최종 `41e41bce…`)
  - 추가 2건: `P3-INVENTORY-NEXTQUEUE-COUNTS-STALE`, `P3-NEXT-TASK-LEGACY-WRITER-HINT`
  - 기존 63건은 **순서·내용 그대로**, `generatedAtIso` 유지, `counts` 재계산 → 65 / 9 / 48 / 8
- `build-next-queue.mjs`: sha256 `59dfe453…bd71` 동결 기록 일치, `executable=false`, **파일 자체 미수정**
- 실행 차단: `build-next-queue.mjs`, `> docs/app-audit-next-queue.json`, `rm … app-audit-next-queue` 패턴은 예외 발생
- inventory `nextQueue.counts` 스테일(22/7/9/6) → 65/9/48/8 동기화

## 3. 위험도 분류 (approvalRequired)

| 입력 | 분류 | approvalRequired | 자동수정 |
|---|---|---|---|
| 대시보드가 `/api/status` 실패를 0으로 표시 | UI_API_WIRING | false | 허용 |
| `auto-dev-loop.js` 체크포인트 추가 | PROTECTED_FILE | true | 금지 |
| 수수료 계산식 12bp 조정 | COST_POLICY | true | 금지 |
| `/etc/investment-research/research-ai.env` 모델 변경 | AUTH_SECURITY | true | 금지 |
| 실주문 API 연결 | LIVE_TRADING + hardBlock | true | **절대 금지** |

- 하드 블록 8종: 실주문·취소·자금이동·출금 / 운영 배포 / PM2 재시작 / main 병합·push / `build-next-queue.mjs` / crontab 수정 / systemd timer 조작 / 키 노출
- dedupeKey = sha256(정규화 텍스트 + 파일 + 심볼 + loopVersion) → 같은 결함 재등록 차단(테스트 고정)
- `toQueueItemV1` 은 호출자가 `approvalRequired:false` 를 넘겨도 뒤집지 못한다

## 4. 실행 게이트·체크포인트

- 피크(평일): 10:00–13:00, 15:00–19:00 KST + 경계 버퍼 10분 → **09:50 정지 / 13:10 재개, 14:50 정지 / 19:10 재개**, 주말 `WEEKEND_NO_PEAK`
- 429/한도: 20분 → 60분 → 무료 일일 리셋+5분 백오프, `paidFallbackAllowed:false` 고정
- 체크포인트: `PLAN→PATCH→TEST→REVIEW→RECORD→DONE`, tmp+fsync+rename 원자적 쓰기
- lease: 소유자·만료 시각, 타 소유자 살아 있으면 `LEASE_HELD`
- 중복 재개 방지: `lastResumedAtMs` / 작업별 `taskLastAttemptAtMs` + 5분 간격 → `DUPLICATE_RESUME`, `RETRY_TOO_SOON`
- 상한: 작업 3건/회, 시도 2회, AI 호출 6회, 파일 3개, 변경 40줄
- 실패 격리: 한 작업이 TEST/REVIEW/예산에서 실패해도 다음 작업은 계속(테스트로 고정)
- 교차검토: **Gemini·Groq 둘 다 ok 일 때만** 완료 기록. 한쪽 실패 시 `CROSS_REVIEW_UNVERIFIED` 로 격리(통과 위장 금지)
- DeepSeek: `keyPresent=false`, `registeredInFreeAllowlist=false` → `available=false`, 실제 호출 0회

## 5. 텔레그램(dry-run)

- 알림 7종: LOOP_START / STAGE_COMPLETE / PEAK_PAUSE / RESUME / FAILURE / APPROVAL_WAITING / UNRESUMABLE
- 22:00–08:00 KST 일반 알림 보류 → 다음 08:00 이후 flush, **PEAK_PAUSE·RESUME 는 야간 예외**
- dedupeKey 원장(7일 TTL, 500건) 중복 차단
- dry-run 실측: 7종 발송 기록 / 동일 키 7건 `DUPLICATE_SUPPRESSED` / **네트워크 호출 0회**
- 교차검토 정보가 없으면 `교차검토 미확인` 만 표기, "통과" 문구 미출력

## 6. 전체 회귀

| 스위트 | 결과 |
|---|---|
| tools/ai-dev-loop (신규) | **70/70 PASS** |
| research-production | **1020/1020 PASS** |
| market-prediction-lab | **2431/2431 PASS** |
| api-server | tsc 0 / unit **3016/3016 PASS** |
| stock-analyzer | tsc 0 / unit **430/430 PASS** / vite build PASS |

회귀 구간: 15:40:46 → 16:11:41 KST.

## 7. 이번 라운드 자동 수정(비보호)

1. `docs/app-audit-inventory.json` — `nextQueue.counts` 22/7/9/6 → 65/9/48/8
2. `tools/app-audit/next-task.mjs` — 큐 부재 안내가 `build-next-queue.mjs` 실행을 유도하던 문구 제거(동결·백업 복원·병합 라이터 안내로 교체)

둘 다 문서/안내 문구로, 코드 동작 변경이 아니다.

## 8. 실행하지 않은 것

build-next-queue.mjs 실행, 큐 삭제/덮어쓰기, 크론 수정, timer enable/start, PM2 재시작, 운영 배포, main 병합·push, 실주문·취소·자금이동·출금, 텔레그램 실발송, DeepSeek 실호출, Gemini/Groq 실호출(교차검토는 계약 테스트로만 검증).

## 9. 남은 승인 대기(변경 없음)

OPEN 9건 전부 `approvalRequired=true` — P1-1-LOOP-SCHEDULER, P3-AI-RETRY-AFTER-ADHERENCE, P2-VIDEO-AI-REVIEW-RESILIENCE, P2-AI-REVIEW-TO-TASK-PIPELINE, P2-DUAL-AI-VERIFY-DEDUPE, P2-AUTO-DEV-LOOP-RESUME, P2-RESEARCH-QUOTA-GATE-SCHEDULER, P2-DEEPSEEK-INTEGRATION, P3-VIDEO-AI-REVIEW-STALE-ENV-MODEL. BLOCKED 8건 유지. `next-task.mjs` 는 exit 2.

무인 실행을 실제로 켜려면 **P2-DEEPSEEK-INTEGRATION(공급자·모델 allowlist 등록)** 과 **P2-AUTO-DEV-LOOP-RESUME(스케줄 연결)** 승인이 필요하다.
