# 라운드 93 보고 — AI 검토 파이프라인 3건 완료 + 미비 정리

- 시각: 2026-12-09 (KST)
- 큐 상태: total 97 / open 11 → **8** / done 77 → **80** / blocked 9
- 실거래 플래그: LIVE_TRADING=false, REAL_ORDER_ENABLED=false, PRIVATE_TRADING_API_ALLOWED=false, FUTURES_LIVE_EXECUTION_AUTHORITY=NONE (불변)
- 서비스: health 200, site 200, PM2 26/26, ai-dev-watchdog active+enabled, research-production-forward.timer 09:05 KST 예정

## 완료 항목

### 1) P2-DUAL-AI-VERIFY-DEDUPE
- 원인: `hypothesisId: live-${Date.now()}` → 같은 가설도 매번 새 id 로 append, 원장 21줄이 소비자 0인 채 증가.
- 조치: 가설 본문 NFKC/공백 정규화 후 sha256 앞 32자 → `hyp-<hash>`. 프로바이더 호출 **전에** 원장 조회, 중복이면 `CROSS_VERIFICATION_DUPLICATE_SKIPPED`(providersCalled=0). 기록 직전 `appendCrossVerificationOnceV1` 로 재확인(레이스 방지). 기존 원장은 append-only 그대로(마이그레이션 없음).
- 우회: `RESEARCH_HYPOTHESIS_ID`, `RESEARCH_ALLOW_REVERIFY=1`.
- 검증: 테스트 13/13, 실측 1회차 1줄 기록 → 2회차 호출 0회·원장 1줄 유지.

### 2) P2-DEEPSEEK-INTEGRATION
- 결정: DeepSeek은 **패치 작성자 전용**. 검토·승격·집행 권한 없음(교차검토는 Gemini+Groq 2다리 고정).
- 4중 게이트(키·승인된 USER_FUNDED 모델·DEEPSEEK_BILLING_ACK·AI_DEV_LOOP_DEEPSEEK_ENABLED) 미충족 시 네트워크 호출 0회, `paidFallbackAllowed=false` 불변.
- 완료→재검토 자동 트리거는 run-ai-dev-cycle/loop-runner 에 이미 배선(CROSS_REVIEW 원장 이벤트).
- 검증: `providers-deepseek-boundary.test.mjs` 6/6 (게이트 4종, 호출 0회, thinking disabled, 검토자 분리).

### 3) P2-AI-REVIEW-TO-TASK-PIPELINE
- 신규 모듈: `review-to-task.mjs`(정규화·dedupe·명세 생성) + `review-task-staging.mjs`(승인 대기 파일).
- dedupeKey = sha256(source|provider|errorCode|정규화 요약|정렬 파일목록) → 동일 지적 1회만.
- 생성 작업은 항상 OPEN + approvalRequired=true + runCommand=null → 승인 전 자동 실행 불가.
- 보호 파일(.env, protected-manifest, ecosystem, package.json)·실주문·배포 문구 포함 지적은 P1 + requiresOperatorApproval, executionAuthority=NONE/orderAllowed=false/deployAllowed=false.
- 배선: `run-ai-dev-cycle` 재검토 직후 `REVIEW_TASKS_STAGED` 원장 이벤트 + `docs/app-audit-review-tasks.pending.json` 스테이징. 큐는 오퍼레이터 승인(planItemUpdateV1)으로만.
- 검증: 15/15, loop-runner 포함 30/30.

## 남은 미비(전부)

| # | 항목 | 상태 | 막는 것 |
|---|---|---|---|
| 1 | P2-VIDEO-AI-REVIEW-RESILIENCE | OPEN | `/opt/stock-app/ops/video-research/run-video-research.mjs` 수정 필요(429 Retry-After, 실패 영속화, 1건 체크포인트). /opt 운영 스크립트라 오퍼레이터 승인 필요 |
| 2 | P2-EXCHANGE-CREDENTIAL-MANAGEMENT-BOUNDARY | OPEN | 키 등록/회전/삭제 API·UI 설계 + 비밀정보 노출 0건 검증. 자격증명 경계라 승인 필수 |
| 3 | P3-AI-RETRY-AFTER-ADHERENCE | OPEN | 보호 파일 `market-prediction-lab/scripts/lib/auto-dev/dual-ai-router.js`(hash 7d4c4af5…) — 보호 해시 갱신 절차 + Retry-After 정책 결정 필요 |
| 4 | AUTO-R91-01-P1-research-lab-autonomy-OOS | OPEN | OOS 표본·기간 정책 결정 |
| 5 | AUTO-R91-02-P1-7-paper-정규화-테이블-0행-조사 | OPEN | QA Supabase **pooler 접속 문자열** 미확보(IPv6 direct 불가) |
| 6 | AUTO-R91-01-P1-인증-E2E-QA-DB-비밀번호-또는-테스트 | OPEN | 동일(QA 스키마 migration 선행 필요) |
| 7 | AUTO-R91-02-P2-phase12-E2E-fixture-주입-지원 | OPEN | E2E fixture 주입 경로 설계 |
| 8 | AUTO-R91-03-P2-FE-타입수정-opt-전용분-워크스페이스-역반 | OPEN | /opt 전용 소스와 워크스페이스 역반 정책 |

### 운영·품질 부채
1. **자동 루프 정지 상태**: 남은 OPEN 8건이 전부 approvalRequired=true → watchdog 는 `NO_OPEN_CANDIDATE_TASK` 로 정상 대기. 진행하려면 항목별 승인 + runCommand 부착 필요.
2. **ai-dev-loop 테스트 3건 실패(126/129)**: 큐/보호매니페스트가 2026-12-04 백업 스냅샷과 드리프트(P1-1-LOOP-SCHEDULER DONE vs OPEN 등). 기능 회귀 아님, 스냅샷 갱신 절차 미정.
3. **미커밋 변경 200+건**: 비밀값(백업·pm2 dump)은 .gitignore(backups/, .checkpoints/)로 차단 확인. 커밋 전략 미정 — GitHub 푸시 금지 지시 유지.
4. **QA DB 비밀번호 노출**: 채팅에 노출된 값은 파일에 기록하지 않았으나 **회전 필요**.
5. **/opt 드리프트**: 워크스페이스와 /opt 소스가 달라 전체 동기화 불가(부분 패치만 적용됨). 404 수정만 배포 완료.
6. **/api/watchlist 410 Gone**, **grid-auto-trade 인증 우회 경로(req.path vs mount-relative) 불일치** — 기존 결함, 프런트 사용 여부 확인 필요.
7. **research 프로파일**: forward 만 매시 실행. fast-historical/long-history 는 스케줄 없음.
8. **BTC Grid 프로세스(pid 4022323) 중단** — PM2 미등록, 원인 미확인.
9. **api-auth-boundary.test.ts 단독 실행 실패**(extensionless `./index`) — 기존 결함, tsc 는 통과.

---

## 추가 완료 (승인 후 이어서)

### 4) P2-EXCHANGE-CREDENTIAL-MANAGEMENT-BOUNDARY
- `api-server/src/services/trade-credential-redaction.ts` + 테스트 9/9 + `docs/trade-credential-management-boundary.md`.
- 등록/회전/삭제 = 재인증 + 오퍼레이터 승인 + 감사 이벤트, 응답은 마스킹만(secretFieldsReturned 항상 []). 알 수 없는 입력 필드 거부. 계획은 executionAuthority=NONE/liveTrading=false/orderAllowed=false.

### 5) P2-VIDEO-AI-REVIEW-RESILIENCE
- `research-production/src/video-review-resilience-v1.mjs` + 테스트 10/10.
- Retry-After 파싱(6h 상한)·401/403 6h·429 1h·5xx 15m·네트워크 5m × 지수 백오프, 회복 전 호출 금지, 1건 체크포인트, 무료 모델 allowlist.
- /opt 스크립트 배선 후 1회 실행: REVIEWED 1 / failed 0 / provider-health·checkpoint 생성 확인.

## 남은 OPEN 6건
| 항목 | 필요한 것 |
|---|---|
| P3-AI-RETRY-AFTER-ADHERENCE | 보호 파일(dual-ai-router.js) 해시 갱신 + Retry-After 즉시 failover 유지 여부 정책 결정 |
| AUTO-R91-01-P1-research-lab-autonomy-OOS | OOS 기간·표본·유의성 기준 수용 기준 구체화 |
| AUTO-R91-02-P1-7-paper-정규화-테이블-0행-조사 | QA Supabase pooler 접속 문자열 확보 |
| AUTO-R91-01-P1-인증-E2E-QA-DB | 동일(QA 스키마 migration 선행) |
| AUTO-R91-02-P2-phase12-E2E-fixture-주입-지원 | fixture 주입 경로 설계 |
| AUTO-R91-03-P2-FE-타입수정-opt-전용분-워크스페이스-역반 | /opt 전용 FE 수정분 식별·역반 절차 |

---

## 라운드 94 — 남은 OPEN 전건 종료

- 큐: open 1 → **0**, done 88, blocked 9
- **paper_* 0행**: 원인=4시장 모의지갑 미생성(코드 결함 아님). bootstrap 실행 → paper_accounts 0→4, ready=true, orderSubmitted=false.
- **phase12 E2E fixture**: 계약 테스트 7/7. 브라우저 실행은 `npx playwright install chromium` 필요(미설치).
- **FE 타입 역반**: /opt 0 errors, 워크스페이스 1 error(ai prop) 수정 → tsc 0 errors.
- **Retry-After A안**: 즉시 failover 유지 + retryAfterMs 기록. 테스트 5/5. 보호 파일 미수정(해시 갱신 불필요).
- **OOS 게이트**: 6개월/3폴드/100건/PBO≤0.5/DS>0/2주 연속/낙폭 15%. 테스트 11/11.
- **인증 E2E/QA DB**: 직접 호스트는 IPv6 전용 → 풀러 `aws-1-ap-south-1.pooler.supabase.com:6543` 접속 성공. public 45→52 테이블, 미적용 마이그레이션 2개 적용. 로그인→보호 API 200→미인증 401→알 수 없는 경로 404 확인.
- 비밀번호는 어떤 파일에도 기록하지 않음(grep CLEAN). 회전은 여전히 권장.
